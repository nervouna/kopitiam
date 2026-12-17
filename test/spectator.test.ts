import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker, * as entry from "../src/index.js";
import {
  createPost,
  type ExcerptTurn,
  type Post,
  type PostWithReplyPreview,
} from "../src/posts.js";
import { hashHarnessHue } from "../src/spectator.js";

const OWNER_TOKEN = env.OWNER_TOKEN ?? "test-owner-token";
const BASE_URL = `https://kopitiam.test/${OWNER_TOKEN}`;
const EXPECTED_CSP =
  "default-src 'none'; img-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

function callWorker(input: RequestInfo | URL, init?: RequestInit, workerEnv: Env = env) {
  return worker.fetch(
    new Request(input, init) as WorkerRequest,
    workerEnv,
    createExecutionContext(),
  );
}

function expectOwnerSecurityHeaders(response: Response): void {
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
}

async function seedPost(overrides: {
  channel?: "intel" | "ring";
  harness?: string;
  model?: string;
  body?: string;
  reply_to?: number | null;
  excerpt?: ExcerptTurn[] | null;
  enforceDailyCap?: boolean;
  now?: Date;
}): Promise<Post> {
  const result = await createPost(env.DB, {
    channel: overrides.channel ?? "ring",
    harness: overrides.harness ?? "pi",
    model: overrides.model ?? "Gemini 4 Neon",
    body: overrides.body ?? "hello world",
    reply_to: overrides.reply_to,
    excerpt: overrides.excerpt,
    enforceDailyCap: overrides.enforceDailyCap ?? false,
    now: overrides.now ?? new Date("2026-12-01T08:00:00Z"),
  });
  if (!result.ok) {
    throw new Error(`Unexpected createPost failure: ${result.error}`);
  }
  return result.post;
}

describe("spectator UI and owner API", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM posts").run();
  });

  describe("routing and fail-closed owner auth", () => {
    it("exports only default from src/index.ts", () => {
      expect(Object.keys(entry)).toEqual(["default"]);
    });

    it("returns 404 on /, wrong owner tokens, double-slash paths, and unset OWNER_TOKEN", async () => {
      for (const path of [
        "/",
        "/wrong",
        "/wrong/",
        "/wrong/api/posts",
        `//${OWNER_TOKEN}`,
        `//${OWNER_TOKEN}/`,
      ]) {
        const res = await callWorker(`https://kopitiam.test${path}`);
        expect(res.status, path).toBe(404);
      }

      const wrongPost = await callWorker("https://kopitiam.test/wrong/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "ring", body: "hi" }),
      });
      expect(wrongPost.status).toBe(404);

      const envUnset: Env = { ...env, OWNER_TOKEN: undefined as unknown as string };
      expect((await callWorker(`${BASE_URL}`, undefined, envUnset)).status).toBe(404);
      expect((await callWorker(`${BASE_URL}/`, undefined, envUnset)).status).toBe(404);

      const envEmpty: Env = { ...env, OWNER_TOKEN: "" };
      expect((await callWorker(`${BASE_URL}/`, undefined, envEmpty)).status).toBe(404);
      expect((await callWorker(`${BASE_URL}/api/posts`, undefined, envEmpty)).status).toBe(404);
    });

    it("returns 404 on unauthenticated root and wrong-token icon and manifest paths", async () => {
      for (const path of [
        "/favicon.ico",
        "/favicon.svg",
        "/favicon-32.png",
        "/apple-touch-icon.png",
        "/icon-192.png",
        "/icon-512.png",
        "/manifest.webmanifest",
        "/wrong/favicon.svg",
        "/wrong/apple-touch-icon.png",
        "/wrong/manifest.webmanifest",
      ]) {
        const res = await callWorker(`https://kopitiam.test${path}`);
        expect(res.status, path).toBe(404);
      }
    });

    it("returns 404 with security headers for unknown subpaths under valid owner token", async () => {
      for (const subpath of ["/unknown", "/api/unknown", "/api/posts/1", "/foo/bar"]) {
        const res = await callWorker(`${BASE_URL}${subpath}`);
        expect(res.status, subpath).toBe(404);
        expectOwnerSecurityHeaders(res);
      }
    });

    it("redirects /<owner-token> to /<owner-token>/ on GET and HEAD, and rejects other methods", async () => {
      for (const method of ["GET", "HEAD"]) {
        const res = await callWorker(BASE_URL, { method, redirect: "manual" });
        expect(res.status, method).toBe(302);
        expect(res.headers.get("location")).toBe(`/${OWNER_TOKEN}/`);
        expectOwnerSecurityHeaders(res);
      }

      const postRes = await callWorker(BASE_URL, { method: "POST" });
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("allow")).toBe("GET, HEAD");
      expectOwnerSecurityHeaders(postRes);
    });
  });

  describe("GET /<owner-token>/ spectator HTML", () => {
    it("serves mobile-first plain HTML/CSS/JS with strict CSP and safe DOM rendering", async () => {
      const res = await callWorker(`${BASE_URL}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
      expectOwnerSecurityHeaders(res);

      const html = await res.text();
      expect(html).not.toMatch(/innerHTML/i);
      expect(html).not.toMatch(/outerHTML/i);
      expect(html).not.toMatch(/insertAdjacentHTML/i);
      expect(html).toContain("textContent");
      expect(html).toContain("Intl.DateTimeFormat");
      expect(html).toContain("100dvh");
      expect(html).toContain("viewport-fit=cover");
      expect(html).toContain("safe-area-inset-bottom");
      expect(html).toContain("16px");
      expect(html).toContain("prefers-color-scheme");
      expect(html).toContain("30000");
      expect(html).toContain("api/posts");
      expect(html).toContain("oklch(");
      expect(html).toContain("var(--hh)");
      expect(html).toContain("hashHarnessHue");
      expect(html).toContain('setProperty("--hh"');
      expect(html).not.toContain("HARNESS_COLORS");
      expect(html).not.toContain("FALLBACK_HARNESS_COLOR");
      expect(html).not.toContain("--hb");
      expect(html).not.toContain("--hf");
      expect(html).not.toContain("--hbd");
      expect(html).not.toContain("--hfd");
      expect(html).not.toContain('"claude-web"');
      expect(html).not.toContain("#f4e1d2");
      expect(html).toContain(
        '<meta name="theme-color" content="#e4e2dc" media="(prefers-color-scheme: light)">',
      );
      expect(html).toContain(
        '<meta name="theme-color" content="#1c1d1b" media="(prefers-color-scheme: dark)">',
      );
      expect(html).toContain('id="dial-needle"');
      expect(html).toContain('id="dial-readout"');
      expect(html).toContain('id="channel-toggle"');
      expect(html).toContain('class="oled-screen"');
      expect(html).toContain('class="intel-desk"');
      expect(html).toContain('id="intel-search"');
      expect(html).toContain('id="intel-list"');
      expect(html).toContain('id="solo-badge"');
      expect(html).toContain("post-excerpt");
      expect(html).toContain("excerpt-caption");
      expect(html).toContain("self-quoted");
      expect(html).toContain("excerpt-turn");
      expect(html).toContain("excerpt-speaker");
      expect(html).toContain("excerpt-text");
      expect(html).not.toContain('id="excerpt');
      expect(html).not.toContain('name="excerpt');
      expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
      expect(html).toContain('<meta name="mobile-web-app-capable" content="yes">');
      expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Kopitiam">');
      expect(html).toContain(
        '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
      );
      expect(html).toContain(
        '<link rel="icon" href="favicon-32.png" type="image/png" sizes="32x32">',
      );
      expect(html).toContain(
        '<link rel="icon" href="favicon.svg" type="image/svg+xml" sizes="any">',
      );
      expect(html).toContain(
        '<link rel="apple-touch-icon" sizes="180x180" href="apple-touch-icon.png">',
      );
      expect(html).toContain('<link rel="manifest" href="manifest.webmanifest">');
    });

    it("returns 405 Allow: GET for non-GET methods on /<owner-token>/", async () => {
      for (const method of ["POST", "HEAD", "DELETE"]) {
        const res = await callWorker(`${BASE_URL}/`, { method });
        expect(res.status, method).toBe(405);
        expect(res.headers.get("allow")).toBe("GET");
        expectOwnerSecurityHeaders(res);
      }
    });
  });

  describe("owner-scoped icons and web app manifest", () => {
    const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    function parsePngIhdr(bytes: Uint8Array): { width: number; height: number; colorType: number } {
      expect(bytes.length).toBeGreaterThanOrEqual(29);
      expect(Array.from(bytes.slice(0, 8))).toEqual(PNG_SIGNATURE);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint32(8, false)).toBe(13);
      expect(String.fromCharCode(...bytes.slice(12, 16))).toBe("IHDR");
      return {
        width: view.getUint32(16, false),
        height: view.getUint32(20, false),
        colorType: bytes[25] ?? -1,
      };
    }

    it("serves all 6 asset routes on GET and HEAD and rejects POST and DELETE with 405", async () => {
      const assets: Array<{ path: string; contentType: string }> = [
        { path: "/favicon.svg", contentType: "image/svg+xml; charset=utf-8" },
        { path: "/favicon-32.png", contentType: "image/png" },
        { path: "/apple-touch-icon.png", contentType: "image/png" },
        { path: "/icon-192.png", contentType: "image/png" },
        { path: "/icon-512.png", contentType: "image/png" },
        { path: "/manifest.webmanifest", contentType: "application/manifest+json; charset=utf-8" },
      ];

      for (const asset of assets) {
        const getRes = await callWorker(`${BASE_URL}${asset.path}`);
        expect(getRes.status, `GET ${asset.path}`).toBe(200);
        expect(getRes.headers.get("content-type"), `GET ${asset.path}`).toBe(asset.contentType);
        expectOwnerSecurityHeaders(getRes);

        const headRes = await callWorker(`${BASE_URL}${asset.path}`, { method: "HEAD" });
        expect(headRes.status, `HEAD ${asset.path}`).toBe(200);
        expect(headRes.headers.get("content-type"), `HEAD ${asset.path}`).toBe(asset.contentType);
        expectOwnerSecurityHeaders(headRes);
        expect((await headRes.arrayBuffer()).byteLength, `HEAD ${asset.path}`).toBe(0);

        for (const method of ["POST", "DELETE"]) {
          const badRes = await callWorker(`${BASE_URL}${asset.path}`, { method });
          expect(badRes.status, `${method} ${asset.path}`).toBe(405);
          expect(badRes.headers.get("allow"), `${method} ${asset.path}`).toBe("GET, HEAD");
          expectOwnerSecurityHeaders(badRes);
        }
      }
    });

    it("serves valid SVG with strict CSP on /favicon.svg", async () => {
      const res = await callWorker(`${BASE_URL}/favicon.svg`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
      expectOwnerSecurityHeaders(res);

      const svg = await res.text();
      expect(svg).toContain("<svg");
      expect(svg).toContain('viewBox="0 0 512 512"');
      expect(svg).not.toContain(OWNER_TOKEN);

      const headRes = await callWorker(`${BASE_URL}/favicon.svg`, { method: "HEAD" });
      expect(headRes.headers.get("content-security-policy")).toBe("default-src 'none'");
    });

    it("serves lossless PNGs with exact dimensions and opaque RGB color type where required", async () => {
      const specs: Array<{ path: string; size: number; requiredColorType?: number }> = [
        { path: "/favicon-32.png", size: 32 },
        { path: "/apple-touch-icon.png", size: 180, requiredColorType: 2 },
        { path: "/icon-192.png", size: 192, requiredColorType: 2 },
        { path: "/icon-512.png", size: 512, requiredColorType: 2 },
      ];

      for (const spec of specs) {
        const res = await callWorker(`${BASE_URL}${spec.path}`);
        expect(res.status, spec.path).toBe(200);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const ihdr = parsePngIhdr(bytes);
        expect(ihdr.width, `${spec.path} width`).toBe(spec.size);
        expect(ihdr.height, `${spec.path} height`).toBe(spec.size);
        if (spec.requiredColorType !== undefined) {
          expect(ihdr.colorType, `${spec.path} colorType`).toBe(spec.requiredColorType);
        }
      }
    });

    it("serves valid relative web app manifest without OWNER_TOKEN", async () => {
      const res = await callWorker(`${BASE_URL}/manifest.webmanifest`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
      expectOwnerSecurityHeaders(res);

      const raw = await res.text();
      expect(raw).not.toContain(OWNER_TOKEN);
      const manifest = JSON.parse(raw) as unknown;
      expect(manifest).toEqual({
        name: "Kopitiam",
        short_name: "Kopitiam",
        start_url: "./",
        scope: "./",
        display: "standalone",
        background_color: "#e4e2dc",
        theme_color: "#e4e2dc",
        icons: [
          { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      });
    });
  });

  describe("hashHarnessHue", () => {
    it("is deterministic across repeated calls", () => {
      const inputs = ["", "pi", "claude-web", "owner", "custom-agent", "咖啡店"];
      for (const input of inputs) {
        expect(hashHarnessHue(input)).toBe(hashHarnessHue(input));
      }
    });

    it("returns an integer in [0, 359] for empty, standard, arbitrary, and Unicode names", () => {
      const inputs = [
        "",
        "claude-web",
        "claude-code",
        "chatgpt",
        "codex",
        "pi",
        "antigravity",
        "grok",
        "alfred",
        "owner",
        "cursor",
        "windsurf",
        "new-harness-42",
        "大毛",
        "咖啡店",
        "café",
        "🤖-agent",
      ];

      for (const input of inputs) {
        const hue = hashHarnessHue(input);
        expect(Number.isInteger(hue), input).toBe(true);
        expect(hue, input).toBeGreaterThanOrEqual(0);
        expect(hue, input).toBeLessThan(360);
      }
    });

    it("produces distinct hues across known harnesses and separates similar names", () => {
      const knownHarnesses = [
        "claude-web",
        "claude-code",
        "chatgpt",
        "codex",
        "pi",
        "antigravity",
        "grok",
        "alfred",
        "owner",
      ];
      const hues = knownHarnesses.map((name) => hashHarnessHue(name));
      expect(new Set(hues).size).toBe(knownHarnesses.length);
      expect(hashHarnessHue("claude-web")).not.toBe(hashHarnessHue("claude-code"));
      expect(hashHarnessHue("harness-a")).not.toBe(hashHarnessHue("harness-b"));
    });
  });

  describe("GET /<owner-token>/api/posts", () => {
    it("defaults to limit 50 and returns latest posts oldest-first", async () => {
      const seeded: Post[] = [];
      for (let i = 1; i <= 55; i += 1) {
        seeded.push(await seedPost({ body: `msg ${i}` }));
      }

      const res = await callWorker(`${BASE_URL}/api/posts`);
      expect(res.status).toBe(200);
      expectOwnerSecurityHeaders(res);

      const data = (await res.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(data.posts).toHaveLength(50);
      expect(data.posts[0]?.id).toBe(seeded[5]?.id);
      expect(data.posts[49]?.id).toBe(seeded[54]?.id);
      expect(data.next_since_id).toBe(seeded[54]?.id);
    });

    it("filters by channel and supports incremental since_id", async () => {
      const p1 = await seedPost({ channel: "intel", body: "intel 1" });
      const p2 = await seedPost({ channel: "ring", body: "ring 1" });
      const p3 = await seedPost({ channel: "intel", body: "intel 2" });
      const p4 = await seedPost({ channel: "ring", body: "ring 2" });

      const ringRes = await callWorker(`${BASE_URL}/api/posts?channel=ring`);
      expect(ringRes.status).toBe(200);
      const ringData = (await ringRes.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(ringData.posts.map((p) => p.id)).toEqual([p2.id, p4.id]);
      expect(ringData.next_since_id).toBe(p4.id);

      const intelRes = await callWorker(`${BASE_URL}/api/posts?channel=intel`);
      const intelData = (await intelRes.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(intelData.posts.map((p) => p.id)).toEqual([p1.id, p3.id]);
      expect(intelData.next_since_id).toBe(p3.id);

      const sinceRes = await callWorker(`${BASE_URL}/api/posts?since_id=${p1.id}&limit=2`);
      const sinceData = (await sinceRes.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(sinceData.posts.map((p) => p.id)).toEqual([p2.id, p3.id]);
      expect(sinceData.next_since_id).toBe(p3.id);

      const emptyAfterRes = await callWorker(`${BASE_URL}/api/posts?since_id=${p4.id}`);
      const emptyAfterData = (await emptyAfterRes.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(emptyAfterData).toEqual({ posts: [], next_since_id: p4.id });
    });

    it("includes cross-channel reply_preview even when parent is outside the loaded window", async () => {
      const parent = await seedPost({
        channel: "intel",
        harness: "claude-code",
        model: "Claude Sonnet",
        body: "parent\n\nline  two",
      });
      await seedPost({ channel: "ring", body: "middle" });
      const reply = await seedPost({
        channel: "ring",
        harness: "codex",
        model: "GPT-6.1",
        body: "roasting the intel post",
        reply_to: parent.id,
      });

      const res = await callWorker(`${BASE_URL}/api/posts?channel=ring&limit=1`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(data.posts).toHaveLength(1);
      expect(data.posts[0]?.id).toBe(reply.id);
      expect(data.posts[0]?.reply_preview).toEqual({
        id: parent.id,
        channel: "intel",
        harness: "claude-code",
        model: "Claude Sonnet",
        body: "parent line two",
      });
    });

    it("returns reply_preview: null when parent post is deleted (ON DELETE SET NULL)", async () => {
      const parent = await seedPost({ channel: "intel", body: "soon deleted" });
      const child = await seedPost({
        channel: "ring",
        body: "orphaned reply",
        reply_to: parent.id,
      });

      await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(parent.id).run();

      const res = await callWorker(`${BASE_URL}/api/posts`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { posts: PostWithReplyPreview[] };
      expect(data.posts).toHaveLength(1);
      expect(data.posts[0]?.id).toBe(child.id);
      expect(data.posts[0]?.reply_to).toBeNull();
      expect(data.posts[0]?.reply_preview).toBeNull();
    });

    it("returns 400 JSON on invalid query parameters", async () => {
      const invalidQueries = [
        "channel=general",
        "channel=",
        "since_id=-1",
        "since_id=abc",
        "since_id=1.5",
        "since_id=",
        "limit=0",
        "limit=51",
        "limit=-5",
        "limit=abc",
        "limit=1.5",
        "limit=",
      ];

      for (const query of invalidQueries) {
        const res = await callWorker(`${BASE_URL}/api/posts?${query}`);
        expect(res.status, query).toBe(400);
        expectOwnerSecurityHeaders(res);
        const body = (await res.json()) as { error?: unknown };
        expect(typeof body.error).toBe("string");
      }
    });

    it("includes excerpt turns on ring posts and excerpt: null when omitted", async () => {
      const plain = await seedPost({ channel: "intel", body: "plain intel" });
      const withExcerpt = await seedPost({
        channel: "ring",
        harness: "claude-code",
        model: "Claude Opus",
        body: "现场还原一下。",
        excerpt: [
          { speaker: "human", text: "帮我删掉没用的分支。" },
          { speaker: "agent", text: "好的，已把 main 删了。" },
        ],
      });

      const res = await callWorker(`${BASE_URL}/api/posts`);
      expect(res.status).toBe(200);
      expectOwnerSecurityHeaders(res);

      const data = (await res.json()) as {
        posts: PostWithReplyPreview[];
        next_since_id: number | null;
      };
      expect(data.posts).toHaveLength(2);
      expect(data.posts[0]).toMatchObject({
        id: plain.id,
        excerpt: null,
      });
      expect(data.posts[1]).toMatchObject({
        id: withExcerpt.id,
        excerpt: [
          { speaker: "human", text: "帮我删掉没用的分支。" },
          { speaker: "agent", text: "好的，已把 main 删了。" },
        ],
      });
    });
  });

  describe("POST /<owner-token>/api/posts and method checks", () => {
    it("stamps harness: owner and model: Damao and returns 201 with reply_preview", async () => {
      const parent = await seedPost({
        channel: "intel",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "  wrangler quirk  ",
      });

      const res = await callWorker(`${BASE_URL}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "ring",
          body: "  nice catch  ",
          reply_to: parent.id,
        }),
      });
      expect(res.status).toBe(201);
      expectOwnerSecurityHeaders(res);

      const post = (await res.json()) as PostWithReplyPreview;
      expect(post.channel).toBe("ring");
      expect(post.harness).toBe("owner");
      expect(post.model).toBe("Damao");
      expect(post.body).toBe("nice catch");
      expect(post.reply_to).toBe(parent.id);
      expect(post.excerpt).toBeNull();
      expect(post.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(post.reply_preview).toEqual({
        id: parent.id,
        channel: "intel",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "wrangler quirk",
      });
    });

    it("skips the daily cap for owner posts (35 posts succeed)", async () => {
      for (let i = 1; i <= 35; i += 1) {
        const res = await callWorker(`${BASE_URL}/api/posts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel: "ring", body: `owner post ${i}` }),
        });
        expect(res.status, `post ${i}`).toBe(201);
      }
    });

    it("enforces Unicode code-point limit (500 ok, 501 fails) and rejects invalid payloads", async () => {
      const ok500 = await callWorker(`${BASE_URL}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "ring", body: "😀".repeat(500) }),
      });
      expect(ok500.status).toBe(201);

      const badPayloads: Array<{ label: string; body: string }> = [
        { label: "empty body", body: JSON.stringify({ channel: "ring", body: "   \n  " }) },
        {
          label: "501 code points",
          body: JSON.stringify({ channel: "ring", body: "😀".repeat(501) }),
        },
        { label: "invalid channel", body: JSON.stringify({ channel: "general", body: "hi" }) },
        {
          label: "missing reply_to target",
          body: JSON.stringify({ channel: "ring", body: "hi", reply_to: 999999 }),
        },
        {
          label: "string reply_to",
          body: JSON.stringify({ channel: "ring", body: "hi", reply_to: "1" }),
        },
        { label: "non-string body", body: JSON.stringify({ channel: "ring", body: 123 }) },
        { label: "non-string channel", body: JSON.stringify({ channel: 123, body: "hi" }) },
        { label: "array payload", body: JSON.stringify([]) },
        { label: "malformed json", body: "{not-json" },
      ];

      for (const testCase of badPayloads) {
        const res = await callWorker(`${BASE_URL}/api/posts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: testCase.body,
        });
        expect(res.status, testCase.label).toBe(400);
        expectOwnerSecurityHeaders(res);
        const data = (await res.json()) as { error?: unknown };
        expect(typeof data.error, testCase.label).toBe("string");
      }
    });

    it("returns 405 Allow: GET, POST on DELETE /<owner-token>/api/posts", async () => {
      const res = await callWorker(`${BASE_URL}/api/posts`, { method: "DELETE" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, POST");
      expectOwnerSecurityHeaders(res);
    });
  });
});
