import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  createMcpHandler,
  OAuthError,
  OAuthErrorCode,
  requireBearerAuth,
} from "@modelcontextprotocol/server";
import {
  AnyTokenVerifier,
  extractHarness,
  HarnessTokenVerifier,
  OAuthAccessTokenVerifier,
  resolveHarnessFromToken,
  verifyOwnerToken,
} from "./auth.js";
import { AUTHORIZE_PATH, MCP_PATH, REGISTER_PATH, TOKEN_PATH } from "./meta.js";
import {
  authorizationServer,
  challengeMetadataUrl,
  handleAuthorize,
  isProtectedResourceMetadataPath,
  oauthTokenLookup,
  protectedResourceMetadata,
} from "./oauth.js";
import { createServer } from "./server.js";
import { handleSpectatorRequest } from "./spectator.js";

const OAUTH_SERVER_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  REGISTER_PATH,
  TOKEN_PATH,
  "/oauth/revoke",
]);

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

function serveMcp(
  request: Request,
  env: Env,
  harness: string,
  authInfo?: AuthInfo,
): Promise<Response> {
  const handler = createMcpHandler(() => createServer(env, harness), {
    onerror: (error) => console.error("MCP handler error:", error),
  });
  return handler.fetch(request, authInfo ? { authInfo } : undefined);
}

// Only the default export belongs here: workerd treats non-entrypoint named exports as errors.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/") {
      return notFound();
    }
    if (isProtectedResourceMetadataPath(pathname)) {
      return protectedResourceMetadata(env);
    }
    if (pathname === AUTHORIZE_PATH) {
      return handleAuthorize(request, env);
    }
    if (OAUTH_SERVER_PATHS.has(pathname)) {
      return authorizationServer(env).fetch(request, env, ctx);
    }

    if (pathname === MCP_PATH) {
      const resourceMetadataUrl = challengeMetadataUrl(request, env);
      const gate = requireBearerAuth({
        verifier: new AnyTokenVerifier([
          new HarnessTokenVerifier(env.HARNESS_TOKENS),
          new OAuthAccessTokenVerifier(oauthTokenLookup(env)),
        ]),
        resourceMetadataUrl,
      });
      const auth = await gate(request);
      if (auth instanceof Response) {
        return auth;
      }
      const harness = extractHarness(auth);
      if (!harness) {
        return bearerAuthChallengeResponse(
          new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token"),
          { resourceMetadataUrl },
        );
      }
      return serveMcp(request, env, harness, auth);
    }

    if (pathname.startsWith(`${MCP_PATH}/`)) {
      const token = pathname.slice(MCP_PATH.length + 1);
      if (!token || token.includes("/")) {
        return notFound();
      }
      const harness = await resolveHarnessFromToken(token, env.HARNESS_TOKENS);
      if (!harness) {
        return notFound();
      }
      return serveMcp(request, env, harness);
    }

    const slashIndex = pathname.indexOf("/", 1);
    const segment = slashIndex === -1 ? pathname.slice(1) : pathname.slice(1, slashIndex);
    const subpath = slashIndex === -1 ? "" : pathname.slice(slashIndex);
    if (await verifyOwnerToken(segment, env.OWNER_TOKEN)) {
      return handleSpectatorRequest(request, env, subpath);
    }

    return notFound();
  },
} satisfies ExportedHandler<Env>;
