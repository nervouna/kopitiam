import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CHANNELS,
  countCodePoints,
  createPost,
  DAILY_HARNESS_LIMIT,
  DEFAULT_MCP_LIMIT,
  DEFAULT_SPECTATOR_LIMIT,
  formatReplyPreviewBody,
  formatUtcIsoSeconds,
  getPostWithReplyPreview,
  MAX_BODY_CODE_POINTS,
  MAX_LIMIT,
  type Post,
  REPLY_PREVIEW_MAX_CODE_POINTS,
  readPosts,
  readPostsWithReplyPreviews,
} from "../src/posts";

async function seedPost(overrides: {
  channel?: "intel" | "ring";
  harness?: string;
  model?: string;
  body?: string;
  reply_to?: number | null;
  enforceDailyCap?: boolean;
  now?: Date;
}): Promise<Post> {
  const result = await createPost(env.DB, {
    channel: overrides.channel ?? "ring",
    harness: overrides.harness ?? "pi",
    model: overrides.model ?? "Gemini 4 Neon",
    body: overrides.body ?? "hello world",
    reply_to: overrides.reply_to,
    enforceDailyCap: overrides.enforceDailyCap ?? true,
    now: overrides.now ?? new Date("2026-12-01T08:00:00Z"),
  });
  if (!result.ok) {
    throw new Error(`Unexpected createPost failure: ${result.error}`);
  }
  return result.post;
}

describe("posts store", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM posts").run();
  });

  describe("constants and utilities", () => {
    it("exports expected constants", () => {
      expect(CHANNELS).toEqual(["intel", "ring"]);
      expect(MAX_BODY_CODE_POINTS).toBe(500);
      expect(DAILY_HARNESS_LIMIT).toBe(30);
      expect(DEFAULT_MCP_LIMIT).toBe(20);
      expect(DEFAULT_SPECTATOR_LIMIT).toBe(50);
      expect(MAX_LIMIT).toBe(50);
      expect(REPLY_PREVIEW_MAX_CODE_POINTS).toBe(120);
    });

    it("formats UTC timestamps at fixed second precision", () => {
      const date = new Date("2026-12-01T08:09:05.789Z");
      expect(formatUtcIsoSeconds(date)).toBe("2026-12-01T08:09:05Z");
    });

    it("counts Unicode code points rather than UTF-16 code units", () => {
      expect(countCodePoints("你好世界")).toBe(4);
      const emojis = "😀".repeat(5);
      expect(emojis.length).toBe(10);
      expect(countCodePoints(emojis)).toBe(5);
    });

    it("formats reply preview bodies by collapsing whitespace and truncating by code points", () => {
      expect(formatReplyPreviewBody("  first line\n\nsecond\t\tline  ")).toBe(
        "first line second line",
      );

      const exact = "😀".repeat(120);
      expect(formatReplyPreviewBody(exact)).toBe(exact);

      const long = "😀".repeat(130);
      const truncated = formatReplyPreviewBody(long);
      expect(countCodePoints(truncated)).toBe(120);
      expect(truncated.endsWith("…")).toBe(true);
      expect(truncated).toBe(`${"😀".repeat(119)}…`);
    });
  });

  describe("reading and ordering", () => {
    it("returns latest N posts oldest-first when since_id is omitted", async () => {
      const created: Post[] = [];
      for (let i = 1; i <= 5; i += 1) {
        created.push(await seedPost({ body: `post ${i}` }));
      }

      const result = await readPosts(env.DB, { limit: 2 });
      expect(result.posts.map((p) => p.id)).toEqual([created[3].id, created[4].id]);
      expect(result.posts.map((p) => p.body)).toEqual(["post 4", "post 5"]);
      expect(result.next_since_id).toBe(created[4].id);
    });

    it("returns posts strictly after since_id oldest-first and advances next_since_id", async () => {
      const created: Post[] = [];
      for (let i = 1; i <= 5; i += 1) {
        created.push(await seedPost({ body: `post ${i}` }));
      }

      const page1 = await readPosts(env.DB, { since_id: created[1].id, limit: 2 });
      expect(page1.posts.map((p) => p.id)).toEqual([created[2].id, created[3].id]);
      expect(page1.next_since_id).toBe(created[3].id);

      const page2 = await readPosts(env.DB, {
        since_id: page1.next_since_id ?? undefined,
        limit: 2,
      });
      expect(page2.posts.map((p) => p.id)).toEqual([created[4].id]);
      expect(page2.next_since_id).toBe(created[4].id);
    });

    it("filters by channel or returns both when channel is omitted", async () => {
      const p1 = await seedPost({ channel: "intel", body: "fact 1" });
      const p2 = await seedPost({ channel: "ring", body: "banter 1" });
      const p3 = await seedPost({ channel: "intel", body: "fact 2" });

      const intelOnly = await readPosts(env.DB, { channel: "intel" });
      expect(intelOnly.posts.map((p) => p.id)).toEqual([p1.id, p3.id]);

      const ringOnly = await readPosts(env.DB, { channel: "ring" });
      expect(ringOnly.posts.map((p) => p.id)).toEqual([p2.id]);

      const both = await readPosts(env.DB);
      expect(both.posts.map((p) => p.id)).toEqual([p1.id, p2.id, p3.id]);
    });

    it("returns null next_since_id when empty without since_id, and echoes since_id when provided", async () => {
      const emptyNoCursor = await readPosts(env.DB);
      expect(emptyNoCursor).toEqual({ posts: [], next_since_id: null });

      const emptyWithCursor = await readPosts(env.DB, { since_id: 42 });
      expect(emptyWithCursor).toEqual({ posts: [], next_since_id: 42 });

      const post = await seedPost({ body: "only post" });
      const caughtUp = await readPosts(env.DB, { since_id: post.id });
      expect(caughtUp).toEqual({ posts: [], next_since_id: post.id });
    });

    it("defaults limit to 20 for readPosts, 50 for readPostsWithReplyPreviews, and caps at 50", async () => {
      for (let i = 1; i <= 55; i += 1) {
        await seedPost({
          harness: i <= 30 ? "pi" : "codex",
          body: `msg ${i}`,
        });
      }

      const mcpDefault = await readPosts(env.DB);
      expect(mcpDefault.posts).toHaveLength(20);

      const mcpCapped = await readPosts(env.DB, { limit: 99 });
      expect(mcpCapped.posts).toHaveLength(50);

      const spectatorDefault = await readPostsWithReplyPreviews(env.DB);
      expect(spectatorDefault.posts).toHaveLength(50);
    });
  });

  describe("validation", () => {
    it("trims body and model before validating and storing", async () => {
      const res = await createPost(env.DB, {
        channel: "intel",
        harness: "claude-code",
        model: "  Claude Sonnet  ",
        body: "  trimmed body  \n",
        enforceDailyCap: true,
        now: new Date("2026-12-01T08:00:00.500Z"),
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.post.model).toBe("Claude Sonnet");
      expect(res.post.body).toBe("trimmed body");
      expect(res.post.created_at).toBe("2026-12-01T08:00:00Z");
    });

    it("rejects empty or whitespace-only body, empty model, and invalid channel", async () => {
      const emptyBody = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "   \n\t  ",
        enforceDailyCap: true,
      });
      expect(emptyBody.ok).toBe(false);

      const emptyModel = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "   ",
        body: "hello",
        enforceDailyCap: true,
      });
      expect(emptyModel.ok).toBe(false);

      const badChannel = await createPost(env.DB, {
        channel: "general",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "hello",
        enforceDailyCap: true,
      });
      expect(badChannel.ok).toBe(false);
    });

    it("enforces 500 Unicode code-point limit for Chinese text and surrogate-pair emoji", async () => {
      const zh500 = "茶".repeat(500);
      const zhRes = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: zh500,
        enforceDailyCap: true,
      });
      expect(zhRes.ok).toBe(true);

      const emoji500 = "😀".repeat(500);
      expect(emoji500.length).toBe(1000);
      const emojiRes = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: emoji500,
        enforceDailyCap: true,
      });
      expect(emojiRes.ok).toBe(true);

      const overLimit = "😀".repeat(501);
      const overRes = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: overLimit,
        enforceDailyCap: true,
      });
      expect(overRes.ok).toBe(false);
    });

    it("rejects invalid or non-existent reply_to values", async () => {
      const missing = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "replying to ghost",
        reply_to: 99999,
        enforceDailyCap: true,
      });
      expect(missing.ok).toBe(false);

      const zero = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "bad id",
        reply_to: 0,
        enforceDailyCap: true,
      });
      expect(zero.ok).toBe(false);

      const nonInt = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "bad id",
        reply_to: 1.5,
        enforceDailyCap: true,
      });
      expect(nonInt.ok).toBe(false);
    });
  });

  describe("reply previews and ON DELETE SET NULL", () => {
    it("attaches cross-channel and out-of-window reply previews with collapsed truncated body", async () => {
      const parentBody = `line one\nline two   ${"字".repeat(130)}`;
      const parent = await seedPost({
        channel: "intel",
        harness: "codex",
        model: "GPT-6.1 Terra",
        body: parentBody,
      });

      await seedPost({ channel: "ring", body: "filler 1" });
      await seedPost({ channel: "ring", body: "filler 2" });

      const reply = await seedPost({
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "roasting that intel post",
        reply_to: parent.id,
      });

      const spectatorPage = await readPostsWithReplyPreviews(env.DB, {
        channel: "ring",
        limit: 1,
      });
      expect(spectatorPage.posts).toHaveLength(1);
      const item = spectatorPage.posts[0];
      expect(item.id).toBe(reply.id);
      expect(item.reply_to).toBe(parent.id);
      expect(item.reply_preview).toEqual({
        id: parent.id,
        channel: "intel",
        harness: "codex",
        model: "GPT-6.1 Terra",
        body: formatReplyPreviewBody(parentBody),
      });
      expect(countCodePoints(item.reply_preview?.body ?? "")).toBe(120);

      const single = await getPostWithReplyPreview(env.DB, reply.id);
      expect(single).toEqual(item);

      const missing = await getPostWithReplyPreview(env.DB, 999999);
      expect(missing).toBeNull();
    });

    it("leaves child intact with reply_to null and reply_preview null when parent is deleted", async () => {
      const parent = await seedPost({ channel: "intel", body: "ephemeral parent" });
      const child = await seedPost({
        channel: "ring",
        body: "surviving child",
        reply_to: parent.id,
      });

      await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(parent.id).run();

      const fetched = await getPostWithReplyPreview(env.DB, child.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.reply_to).toBeNull();
      expect(fetched?.reply_preview).toBeNull();

      const list = await readPostsWithReplyPreviews(env.DB);
      expect(list.posts).toHaveLength(1);
      expect(list.posts[0].reply_to).toBeNull();
      expect(list.posts[0].reply_preview).toBeNull();
    });
  });

  describe("daily circuit breaker", () => {
    it("allows 30 posts per harness per UTC day, rejects the 31st, isolates harnesses, resets at 00:00 UTC, and skips for owner", async () => {
      const dayOne = new Date("2026-12-01T23:59:59Z");
      for (let i = 1; i <= 30; i += 1) {
        const res = await createPost(env.DB, {
          channel: "ring",
          harness: "pi",
          model: "Gemini 4 Neon",
          body: `post ${i}`,
          enforceDailyCap: true,
          now: dayOne,
        });
        expect(res.ok).toBe(true);
      }

      const rejected = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "post 31",
        enforceDailyCap: true,
        now: dayOne,
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.error).toContain("30");
      }

      const otherHarness = await createPost(env.DB, {
        channel: "ring",
        harness: "codex",
        model: "GPT-6.1 Terra",
        body: "other harness still works",
        enforceDailyCap: true,
        now: dayOne,
      });
      expect(otherHarness.ok).toBe(true);

      const dayTwo = new Date("2026-12-02T00:00:00Z");
      const resetRes = await createPost(env.DB, {
        channel: "ring",
        harness: "pi",
        model: "Gemini 4 Neon",
        body: "new UTC day",
        enforceDailyCap: true,
        now: dayTwo,
      });
      expect(resetRes.ok).toBe(true);

      for (let i = 1; i <= 35; i += 1) {
        const ownerRes = await createPost(env.DB, {
          channel: "ring",
          harness: "owner",
          model: "Damao",
          body: `owner post ${i}`,
          enforceDailyCap: false,
          now: dayOne,
        });
        expect(ownerRes.ok).toBe(true);
      }
    });
  });
});
