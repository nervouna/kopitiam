import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { beforeEach, describe, expect, it } from "vitest";
import { extractHarness, OAuthAccessTokenVerifier } from "../src/auth.js";
import {
  AUTHORIZE_PATH,
  MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  REGISTER_PATH,
  SERVER_NAME,
  TOKEN_PATH,
} from "../src/meta.js";
import {
  authorizationServer,
  challengeMetadataUrl,
  handleAuthorize,
  inferHarness,
  isProtectedResourceMetadataPath,
  isValidHarnessName,
  KNOWN_OAUTH_HARNESSES,
  MAX_PASSWORD_FAILURES,
  MIN_OWNER_PASSWORD_LENGTH,
  oauthTokenLookup,
  PASSWORD_LOCKOUT_SECONDS,
  protectedResourceMetadata,
  resourceUrl,
} from "../src/oauth.js";

const ORIGIN: string = env.PUBLIC_ORIGIN;
const RESOURCE = `${ORIGIN}${MCP_PATH}`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PASSWORD = env.OAUTH_OWNER_PASSWORD;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkce() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

async function dispatch(url: string, init?: RequestInit, workerEnv: Env = env): Promise<Response> {
  const request = new Request(url, init);
  const { pathname } = new URL(request.url);
  if (isProtectedResourceMetadataPath(pathname)) {
    return protectedResourceMetadata(workerEnv);
  }
  if (pathname === AUTHORIZE_PATH) {
    return handleAuthorize(request, workerEnv);
  }
  return authorizationServer(workerEnv).fetch(request, workerEnv, createExecutionContext());
}

async function register(redirectUri = REDIRECT, clientName = "Claude"): Promise<string> {
  const res = await dispatch(`${ORIGIN}${REGISTER_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function openPage(clientId: string, challenge: string, redirectUri = REDIRECT) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    scope: "offline_access",
  });
  const url = `${ORIGIN}${AUTHORIZE_PATH}?${params}`;
  const res = await dispatch(url);
  expect(res.status).toBe(200);
  return readPage(res, url);
}

async function readPage(res: Response, url: string) {
  const html = await res.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const cookie = (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  expect(handle).toBeTruthy();
  return { html, res, handle: handle as string, cookie, url };
}

function submit(
  page: { handle: string; cookie: string; url: string },
  fields: Record<string, string>,
  workerEnv: Env = env,
) {
  const form = new URLSearchParams({
    handle: page.handle,
    ...fields,
  });
  return dispatch(
    page.url,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: page.cookie },
      body: form,
      redirect: "manual",
    },
    workerEnv,
  );
}

async function exchange(clientId: string, code: string, verifier: string, redirectUri = REDIRECT) {
  const res = await dispatch(`${ORIGIN}${TOKEN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token?: string };
}

beforeEach(async () => {
  await env.OAUTH_KV.delete("owner-gate:failures");
});

describe("OAuth constants and helpers", () => {
  it("exports expected security and harness constants", () => {
    expect(MIN_OWNER_PASSWORD_LENGTH).toBe(16);
    expect(MAX_PASSWORD_FAILURES).toBe(10);
    expect(PASSWORD_LOCKOUT_SECONDS).toBe(15 * 60);
    expect(KNOWN_OAUTH_HARNESSES).toEqual([
      "claude-web",
      "chatgpt",
      "grok",
      "claude-code",
      "codex",
      "pi",
      "antigravity",
      "alfred",
    ]);
    expect(resourceUrl(env)).toBe(RESOURCE);
  });

  it("validates harness names and rejects owner", () => {
    expect(isValidHarnessName("claude-web")).toBe(true);
    expect(isValidHarnessName("  pi  ")).toBe(true);
    expect(isValidHarnessName("a")).toBe(true);
    expect(isValidHarnessName("a".repeat(32))).toBe(true);

    expect(isValidHarnessName("")).toBe(false);
    expect(isValidHarnessName("   ")).toBe(false);
    expect(isValidHarnessName("owner")).toBe(false);
    expect(isValidHarnessName("  owner  ")).toBe(false);
    expect(isValidHarnessName("OWNER")).toBe(false);
    expect(isValidHarnessName("-leading-hyphen")).toBe(false);
    expect(isValidHarnessName("UpperCase")).toBe(false);
    expect(isValidHarnessName("under_score")).toBe(false);
    expect(isValidHarnessName("a".repeat(33))).toBe(false);
  });

  it("infers default harness from clientDomain and redirectHost", () => {
    const desc = (overrides: Partial<ConsentDescription>): ConsentDescription => ({
      clientId: "client-1",
      clientName: "Test Client",
      redirectUri: REDIRECT,
      redirectHost: "claude.ai",
      redirectIsLoopback: false,
      scope: [],
      ...overrides,
    });

    expect(inferHarness(desc({ clientDomain: "claude.ai", redirectHost: "localhost" }))).toBe(
      "claude-web",
    );
    expect(inferHarness(desc({ clientDomain: "app.claude.ai", redirectHost: "localhost" }))).toBe(
      "claude-web",
    );
    expect(
      inferHarness(desc({ clientDomain: "api.anthropic.com", redirectHost: "localhost" })),
    ).toBe("claude-web");
    expect(inferHarness(desc({ redirectHost: "chatgpt.com" }))).toBe("chatgpt");
    expect(inferHarness(desc({ redirectHost: "sub.chatgpt.com" }))).toBe("chatgpt");
    expect(inferHarness(desc({ redirectHost: "openai.com" }))).toBe("chatgpt");
    expect(inferHarness(desc({ redirectHost: "platform.openai.com" }))).toBe("chatgpt");
    expect(inferHarness(desc({ redirectHost: "grok.com" }))).toBe("grok");
    expect(inferHarness(desc({ redirectHost: "sub.grok.com" }))).toBe("grok");
    expect(inferHarness(desc({ redirectHost: "x.ai" }))).toBe("grok");
    expect(inferHarness(desc({ redirectHost: "console.x.ai" }))).toBe("grok");
    expect(inferHarness(desc({ redirectHost: "notclaude.ai" }))).toBe("claude-web");
    expect(inferHarness(desc({ redirectHost: "127.0.0.1", redirectIsLoopback: true }))).toBe(
      "claude-web",
    );
  });
});

describe("OAuth discovery", () => {
  it("recognizes protected resource metadata paths", () => {
    expect(isProtectedResourceMetadataPath(PROTECTED_RESOURCE_METADATA_PATH)).toBe(true);
    expect(isProtectedResourceMetadataPath(`${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`)).toBe(
      true,
    );
    expect(isProtectedResourceMetadataPath("/.well-known/oauth-authorization-server")).toBe(false);
    expect(isProtectedResourceMetadataPath("/mcp")).toBe(false);
  });

  it("points challengeMetadataUrl only on PUBLIC_ORIGIN and not on workers.dev", () => {
    expect(challengeMetadataUrl(new Request(`${ORIGIN}${MCP_PATH}`), env)).toBe(
      `${ORIGIN}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`,
    );
    expect(
      challengeMetadataUrl(new Request(`https://kopitiam.example.workers.dev${MCP_PATH}`), env),
    ).toBeUndefined();
  });

  it.each([`${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`, PROTECTED_RESOURCE_METADATA_PATH])(
    "serves protected resource metadata at %s",
    async (path) => {
      const res = await dispatch(`${ORIGIN}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Cache-Control")).toBe("max-age=300");
      expect(await res.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        bearer_methods_supported: ["header"],
        resource_name: SERVER_NAME,
      });
    },
  );

  it("serves RFC 8414 authorization server metadata", async () => {
    const res = await dispatch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}${AUTHORIZE_PATH}`,
      token_endpoint: `${ORIGIN}${TOKEN_PATH}`,
      registration_endpoint: `${ORIGIN}${REGISTER_PATH}`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      scopes_supported: ["offline_access"],
    });
  });
});

describe("OAuth authorization", () => {
  it("completes register -> authorize -> token -> oauthTokenLookup with inferred and custom harness", async () => {
    const clientId = await register(REDIRECT, "Claude");
    const { verifier, challenge } = await pkce();
    const page = await openPage(clientId, challenge);

    expect(page.html).toContain(`Connect Claude to ${SERVER_NAME}?`);
    expect(page.html).toContain("<strong>claude.ai</strong>");
    expect(page.html).toContain('name="harness"');
    expect(page.html).toContain('value="claude-web"');
    expect(page.html).toContain("<datalist");
    for (const harness of KNOWN_OAUTH_HARNESSES) {
      expect(page.html).toContain(`value="${harness}"`);
    }
    expect(page.res.headers.get("Cache-Control")).toBe("no-store");
    expect(page.res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(page.res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(page.res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(page.html.match(/<button[^>]*value="(\w+)"/)?.[1]).toBe("approve");

    const res = await submit(page, {
      decision: "approve",
      harness: "  codex  ",
      password: PASSWORD,
    });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe("state-1");
    expect(location.searchParams.get("iss")).toBe(ORIGIN);

    const tokens = await exchange(clientId, location.searchParams.get("code") ?? "", verifier);
    expect(tokens.refresh_token).toBeTruthy();

    const lookup = oauthTokenLookup(env);
    const lookedUp = await lookup(tokens.access_token);
    expect(lookedUp).toMatchObject({
      clientId,
      scope: ["offline_access"],
      harness: "codex",
    });
    expect(lookedUp?.expiresAt).toBeGreaterThan(Date.now() / 1000);

    const auth = await new OAuthAccessTokenVerifier(lookup).verifyAccessToken(tokens.access_token);
    expect(extractHarness(auth)).toBe("codex");

    const refreshRes = await dispatch(`${ORIGIN}${TOKEN_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token ?? "",
        client_id: clientId,
        resource: RESOURCE,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    expect((await lookup(refreshed.access_token))?.harness).toBe("codex");
  });

  it.each([
    ["https://claude.ai/api/mcp/auth_callback", "claude-web"],
    ["https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt"],
    ["https://grok.com/callback", "grok"],
  ])("pre-fills harness on GET /authorize for %s as %s", async (redirectUri, expectedHarness) => {
    const clientId = await register(redirectUri, "Web Client");
    const { challenge } = await pkce();
    const page = await openPage(clientId, challenge, redirectUri);
    expect(page.html).toContain(`value="${expectedHarness}"`);
  });

  it("rejects owner or invalid harness on POST /authorize without incrementing lockout counter", async () => {
    const clientId = await register();
    const { verifier, challenge } = await pkce();
    let page = await openPage(clientId, challenge);

    for (const badHarness of ["owner", "OWNER", "  owner  ", "", "-bad", "BadName"]) {
      const res = await submit(page, {
        decision: "approve",
        harness: badHarness,
        password: "wrong-password-should-not-count",
      });
      expect(res.status).toBe(400);
      expect(await env.OAUTH_KV.get("owner-gate:failures")).toBeNull();
      page = await readPage(res, page.url);
    }

    const wrongPwd = await submit(page, {
      decision: "approve",
      harness: "claude-web",
      password: "wrong",
    });
    expect(wrongPwd.status).toBe(401);
    expect(await env.OAUTH_KV.get("owner-gate:failures")).toBe("1");
    page = await readPage(wrongPwd, page.url);

    const invalidAfterFailure = await submit(page, {
      decision: "approve",
      harness: "owner",
      password: "wrong",
    });
    expect(invalidAfterFailure.status).toBe(400);
    expect(await env.OAUTH_KV.get("owner-gate:failures")).toBe("1");
    page = await readPage(invalidAfterFailure, page.url);

    const ok = await submit(page, {
      decision: "approve",
      harness: "claude-web",
      password: PASSWORD,
    });
    expect(ok.status).toBe(302);
    expect(await env.OAUTH_KV.get("owner-gate:failures")).toBeNull();
    const code = new URL(ok.headers.get("Location") ?? "").searchParams.get("code") ?? "";
    const tokens = await exchange(clientId, code, verifier);
    expect((await oauthTokenLookup(env)(tokens.access_token))?.harness).toBe("claude-web");
  });

  it("keeps the exact loopback callback origin on a password retry", async () => {
    const callback = "http://127.0.0.1:49152/callback";
    const clientId = await register("http://127.0.0.1/callback");
    const { challenge } = await pkce();
    const page = await openPage(clientId, challenge, callback);
    expect(page.html).toContain("an app on a computer");

    const wrong = await submit(page, {
      decision: "approve",
      harness: "pi",
      password: "not-the-password",
    });
    for (const response of [page.res, wrong]) {
      const sources = response.headers
        .get("Content-Security-Policy")
        ?.match(/form-action ([^;]+)/)?.[1];
      expect(sources?.split(/\s+/).sort()).toEqual(["'self'", "http://127.0.0.1:49152", "https:"]);
    }
    expect(wrong.status).toBe(401);
    const retry = await readPage(wrong, page.url);
    expect(retry.html).toContain("Wrong password.");
    expect(retry.html).toContain('value="pi"');

    const right = await submit(retry, {
      decision: "approve",
      harness: "pi",
      password: PASSWORD,
    });
    expect(right.status).toBe(302);
    expect(right.headers.get("Location")).toMatch(`${callback}?`);
  });

  it("locks after 10 wrong passwords", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    let page = await openPage(clientId, challenge);
    for (let i = 0; i < MAX_PASSWORD_FAILURES; i++) {
      const wrong = await submit(page, {
        decision: "approve",
        harness: "claude-web",
        password: "nope",
      });
      expect(wrong.status).toBe(401);
      page = await readPage(wrong, page.url);
    }
    const locked = await submit(page, {
      decision: "approve",
      harness: "claude-web",
      password: PASSWORD,
    });
    expect(locked.status).toBe(429);
  });

  it("sends access_denied back when the owner denies", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await openPage(clientId, challenge);
    const res = await submit(page, { decision: "deny" });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location") ?? "").searchParams.get("error")).toBe(
      "access_denied",
    );
  });

  it("rejects missing cookie, forged/empty handle, and reused handle without counting failures", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await openPage(clientId, challenge);

    const noCookie = await submit(
      { ...page, cookie: "" },
      { decision: "approve", harness: "claude-web", password: PASSWORD },
    );
    expect(noCookie.status).toBe(400);

    const emptyHandle = await submit(
      { ...page, handle: "" },
      { decision: "approve", harness: "claude-web", password: "wrong" },
    );
    expect(emptyHandle.status).toBe(400);

    const forgedHandle = await submit(
      { ...page, handle: "forged-handle" },
      { decision: "approve", harness: "claude-web", password: "wrong" },
    );
    expect(forgedHandle.status).toBe(400);
    expect(await env.OAUTH_KV.get("owner-gate:failures")).toBeNull();

    const ok = await submit(page, {
      decision: "approve",
      harness: "claude-web",
      password: PASSWORD,
    });
    expect(ok.status).toBe(302);

    const reused = await submit(page, {
      decision: "approve",
      harness: "claude-web",
      password: "wrong",
    });
    expect(reused.status).toBe(400);
    expect(await env.OAUTH_KV.get("owner-gate:failures")).toBeNull();
  });

  it("escapes self-asserted client_name and invalid harness values against XSS", async () => {
    const clientId = await register(REDIRECT, "<script>alert(1)</script>");
    const { challenge } = await pkce();
    const page = await openPage(clientId, challenge);
    expect(page.html).not.toContain("<script>alert");
    expect(page.html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");

    const bad = await submit(page, {
      decision: "approve",
      harness: '"><script>alert(2)</script>',
      password: PASSWORD,
    });
    expect(bad.status).toBe(400);
    const badHtml = await bad.text();
    expect(badHtml).not.toContain("<script>alert(2)");
    expect(badHtml).toContain("&#60;script&#62;alert(2)&#60;/script&#62;");
  });

  it("returns 503 when OAUTH_OWNER_PASSWORD is shorter than 16 chars or unset", async () => {
    const shortRes = await dispatch(`${ORIGIN}${AUTHORIZE_PATH}?response_type=code`, undefined, {
      ...env,
      OAUTH_OWNER_PASSWORD: "short",
    });
    expect(shortRes.status).toBe(503);

    const emptyRes = await dispatch(`${ORIGIN}${AUTHORIZE_PATH}?response_type=code`, undefined, {
      ...env,
      OAUTH_OWNER_PASSWORD: "",
    });
    expect(emptyRes.status).toBe(503);
  });

  it("returns 405 with Allow: GET, POST for unsupported methods", async () => {
    const res = await dispatch(`${ORIGIN}${AUTHORIZE_PATH}`, { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, POST");
  });

  it("rejects an unknown client on the page itself without redirecting", async () => {
    const res = await dispatch(
      `${ORIGIN}${AUTHORIZE_PATH}?response_type=code&client_id=nope&redirect_uri=${encodeURIComponent(REDIRECT)}`,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });

  it("oauthTokenLookup rejects tokens with missing or owner harness props", async () => {
    const clientId = await register();
    const { verifier, challenge } = await pkce();
    const page = await openPage(clientId, challenge);
    const oauth = authorizationServer(env).getOAuthApi(env);
    const approved = await oauth.approveConsent(
      new Request(page.url, {
        method: "POST",
        headers: { Cookie: page.cookie },
      }),
      page.handle,
    );
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: {},
      scope: approved.request.scope,
      props: { harness: "owner" },
    });
    const code = new URL(redirectTo).searchParams.get("code") ?? "";
    const tokens = await exchange(clientId, code, verifier);

    expect(await oauthTokenLookup(env)(tokens.access_token)).toBeNull();
    expect(await oauthTokenLookup(env)("not-a-valid-token")).toBeNull();
  });
});
