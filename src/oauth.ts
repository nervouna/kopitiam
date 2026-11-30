import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  OAuthAuthorizationServer,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type AccessTokenLookup, timingSafeEqual } from "./auth.js";
import {
  AUTHORIZE_PATH,
  MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  REGISTER_PATH,
  SERVER_NAME,
  TOKEN_PATH,
} from "./meta.js";

export const MIN_OWNER_PASSWORD_LENGTH = 16;
export const MAX_PASSWORD_FAILURES = 10;
export const PASSWORD_LOCKOUT_SECONDS = 15 * 60;
export const KNOWN_OAUTH_HARNESSES = [
  "claude-web",
  "chatgpt",
  "grok",
  "claude-code",
  "codex",
  "pi",
  "antigravity",
  "alfred",
] as const;

const FAILURES_KEY = "owner-gate:failures";
const OWNER_USER_ID = "owner";
const DAY_SECONDS = 24 * 60 * 60;
const HARNESS_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function resourceUrl(env: Env): string {
  return `${env.PUBLIC_ORIGIN}${MCP_PATH}`;
}

export function authorizationServer(env: Env): OAuthAuthorizationServer<Env> {
  return new OAuthAuthorizationServer<Env>({
    issuer: env.PUBLIC_ORIGIN,
    resources: [resourceUrl(env)],
    defaultResource: resourceUrl(env),
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    // CIMD requires the global_fetch_strictly_public compatibility flag in wrangler.jsonc.
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: REGISTER_PATH,
    // claude.ai requests a refresh token only when offline_access is advertised.
    scopesSupported: ["offline_access"],
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * DAY_SECONDS,
    refreshTokenIdleTTL: 30 * DAY_SECONDS,
  });
}

export function oauthTokenLookup(env: Env): AccessTokenLookup {
  const server = authorizationServer(env);
  return async (token) => {
    const found = await server.validateToken<{ harness?: string }>(resourceUrl(env), token, env);
    if (!found) {
      return null;
    }
    const harness = typeof found.props?.harness === "string" ? found.props.harness.trim() : "";
    if (!harness || harness.toLowerCase() === "owner") {
      return null;
    }
    return {
      clientId: found.clientId,
      scope: found.scope,
      expiresAt: found.expiresAt,
      harness,
    };
  };
}

export function protectedResourceMetadata(env: Env): Response {
  return Response.json(
    {
      resource: resourceUrl(env),
      authorization_servers: [env.PUBLIC_ORIGIN],
      bearer_methods_supported: ["header"],
      resource_name: SERVER_NAME,
    },
    { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "max-age=300" } },
  );
}

export function isProtectedResourceMetadataPath(pathname: string): boolean {
  return (
    pathname === PROTECTED_RESOURCE_METADATA_PATH ||
    pathname === `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`
  );
}

export function challengeMetadataUrl(request: Request, env: Env): string | undefined {
  if (new URL(request.url).origin !== env.PUBLIC_ORIGIN) {
    return undefined;
  }
  return `${env.PUBLIC_ORIGIN}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`;
}

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function safeHostname(uri: string | undefined): string | undefined {
  if (!uri) {
    return undefined;
  }
  try {
    return new URL(uri).hostname;
  } catch {
    return undefined;
  }
}

function matchHarnessForHost(rawHost: string | undefined): string | null {
  if (!rawHost) {
    return null;
  }
  const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
  if (!host) {
    return null;
  }
  if (matchesDomain(host, "claude.ai") || matchesDomain(host, "anthropic.com")) {
    return "claude-web";
  }
  if (matchesDomain(host, "chatgpt.com") || matchesDomain(host, "openai.com")) {
    return "chatgpt";
  }
  if (matchesDomain(host, "grok.com") || matchesDomain(host, "x.ai")) {
    return "grok";
  }
  return null;
}

export function inferHarness(details: ConsentDescription): string {
  const candidates = [details.clientDomain, details.redirectHost, safeHostname(details.clientUri)];
  for (const candidate of candidates) {
    const matched = matchHarnessForHost(candidate);
    if (matched) {
      return matched;
    }
  }
  return "claude-web";
}

export function isValidHarnessName(value: string): boolean {
  const trimmed = value.trim();
  return HARNESS_NAME_PATTERN.test(trimmed) && trimmed !== "owner";
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if ((env.OAUTH_OWNER_PASSWORD ?? "").length < MIN_OWNER_PASSWORD_LENGTH) {
    console.error(
      `OAUTH_OWNER_PASSWORD is unset or shorter than ${MIN_OWNER_PASSWORD_LENGTH} characters; refusing to authorize`,
    );
    return message("Not configured", "This server's owner has not set up sign-in yet.", 503);
  }
  const oauth = authorizationServer(env).getOAuthApi(env);
  try {
    return request.method === "GET"
      ? await showPage(request, oauth)
      : await submitPage(request, env, oauth);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return message("Cannot authorize", error.description, 400);
    }
    if (error instanceof CimdFetchError) {
      return message("Cannot authorize", "This app could not be verified.", 400);
    }
    throw error;
  }
}

interface ShowPageOptions {
  error?: string;
  status?: number;
  harness?: string;
}

async function showPage(
  request: Request,
  oauth: OAuthHelpers,
  options: ShowPageOptions = {},
): Promise<Response> {
  const authRequest = await oauth.parseAuthRequest(request);
  // Call describeConsent before beginConsent so a failing lookup leaves no KV transaction.
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const callback = new URL(details.redirectUri);
  const loopbackOrigin =
    details.redirectIsLoopback && callback.protocol === "http:" ? callback.origin : undefined;
  const harness = options.harness ?? inferHarness(details);
  return page(
    consentPage(details, consent.handle, harness, options.error),
    options.status ?? 200,
    consent.headers,
    loopbackOrigin,
  );
}

async function submitPage(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  if (!(await consentSessionIsLive(request, env, handle))) {
    return message(
      "Cannot authorize",
      "This page expired or was opened elsewhere. Start again.",
      400,
    );
  }
  const failures = Number((await env.OAUTH_KV.get(FAILURES_KEY)) ?? 0);
  if (failures >= MAX_PASSWORD_FAILURES) {
    return message(
      "Locked",
      `Too many wrong passwords. Try again in ${PASSWORD_LOCKOUT_SECONDS / 60} minutes.`,
      429,
    );
  }

  const rawHarness = String(form.get("harness") ?? "");
  const harness = rawHarness.trim();
  if (!isValidHarnessName(harness)) {
    return showPage(request, oauth, {
      error:
        harness.toLowerCase() === "owner"
          ? 'Harness "owner" is reserved.'
          : "Harness must be 1–32 lowercase letters, numbers, or hyphens.",
      status: 400,
      harness: rawHarness,
    });
  }

  const password = String(form.get("password") ?? "");
  if (!(await timingSafeEqual(password, env.OAUTH_OWNER_PASSWORD))) {
    await env.OAUTH_KV.put(FAILURES_KEY, String(failures + 1), {
      expirationTtl: PASSWORD_LOCKOUT_SECONDS,
    });
    console.warn(`Wrong owner password on the authorization page (${failures + 1} in a row)`);
    return showPage(request, oauth, {
      error: "Wrong password.",
      status: 401,
      harness,
    });
  }

  await env.OAUTH_KV.delete(FAILURES_KEY);
  const approved = await oauth.approveConsent(request, handle);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER_USER_ID,
    metadata: {},
    scope: approved.request.scope,
    props: { harness },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

// Mirrors workers-oauth-provider 1.2.x approveConsent storage (`__Host-oauth-consent-<hash16>`
// cookie and `transaction:<hash>` KV key) so forged requests never touch the lockout counter.
async function consentSessionIsLive(request: Request, env: Env, handle: string): Promise<boolean> {
  if (!handle) {
    return false;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(handle));
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const name = `__Host-oauth-consent-${hash.slice(0, 16)}`;
  const bound = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  if (bound !== hash) {
    return false;
  }
  return (await env.OAUTH_KV.get(`transaction:${hash}`)) !== null;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark;--bg:#faf7f2;--fg:#2b2118;--muted:#6f6257;--card:#fff;--line:#e4dccf;--accent:#6b3e1f;--warn:#a8321e}
@media (prefers-color-scheme:dark){:root{--bg:#17120e;--fg:#f1e9df;--muted:#b5a797;--card:#221b15;--line:#3a3028;--accent:#d9a066;--warn:#ff8a70}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:420px;margin:0 auto;padding:40px 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
h1{font-size:1.3rem;margin:0 0 12px}p{margin:0 0 12px}.muted{color:var(--muted);font-size:.9rem}.warn{color:var(--warn)}
label{display:block;font-weight:600;margin:16px 0 6px}
input[type=text],input[type=password]{width:100%;font:inherit;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--fg)}
.row{display:flex;flex-direction:row-reverse;gap:12px;margin-top:20px}button{flex:1;font:inherit;font-weight:600;padding:12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--card)}
`;

function consentPage(
  details: ConsentDescription,
  handle: string,
  harness: string,
  error?: string,
): string {
  const name = escapeHtml(details.clientName);
  const verified = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? '<p class="warn">This sends access to an app on a computer. Continue only if you just started connecting from it.</p>'
    : "";
  const datalistOptions = KNOWN_OAUTH_HARNESSES.map(
    (item) => `<option value="${escapeHtml(item)}"></option>`,
  ).join("");
  return `<h1>Connect ${name} to ${SERVER_NAME}?</h1>
<p>Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>. ${verified}</p>
${loopback}
<p class="muted">Only ${SERVER_NAME}'s owner can approve this. ${name} will be able to read and post on ${SERVER_NAME} as the selected harness.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <input type="hidden" name="username" value="${SERVER_NAME}" autocomplete="username">
  <label for="harness">Harness</label>
  <input type="text" id="harness" name="harness" list="known-harnesses" value="${escapeHtml(harness)}" required pattern="[a-z0-9][a-z0-9-]{0,31}" autocapitalize="none" autocomplete="off" spellcheck="false">
  <datalist id="known-harnesses">${datalistOptions}</datalist>
  <label for="password">Owner password</label>
  <input type="password" id="password" name="password" autocomplete="current-password" autofocus>
  ${error ? `<p class="warn" role="alert">${escapeHtml(error)}</p>` : ""}
  <div class="row">
    <button class="primary" name="decision" value="approve">Allow</button>
    <button name="decision" value="deny" formnovalidate>Deny</button>
  </div>
</form>`;
}

function page(
  body: string,
  status: number,
  headers = new Headers(),
  loopbackOrigin?: string,
): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  // Browsers enforce form-action against the redirect destination following a form POST.
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:${loopbackOrigin ? ` ${loopbackOrigin}` : ""}; frame-ancestors 'none'; base-uri 'none'`,
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${SERVER_NAME}</title><style>${STYLE}</style></head><body><main><div class="card">${body}</div></main></body></html>`,
    { status, headers },
  );
}

function message(title: string, text: string, status: number): Response {
  return page(`<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`, status);
}
