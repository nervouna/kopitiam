import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";

const STATIC_TOKEN_TTL_SECONDS = 3600;

export type AccessTokenLookup = (token: string) => Promise<{
  clientId: string;
  scope: string[];
  expiresAt: number;
  harness: string;
} | null>;

function normalizeHarness(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "owner") {
    return null;
  }
  return trimmed;
}

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= (viewA[i] ?? 0) ^ (viewB[i] ?? 0);
  }
  return diff === 0;
}

export function parseHarnessTokens(raw: string | undefined): Array<[string, string]> {
  if (!raw?.trim()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const prototype = Object.getPrototypeOf(parsed);
  if (prototype !== Object.prototype && prototype !== null) {
    return [];
  }
  const entries: Array<[string, string]> = [];
  for (const [token, value] of Object.entries(parsed)) {
    if (!token) {
      continue;
    }
    const harness = normalizeHarness(value);
    if (!harness) {
      continue;
    }
    entries.push([token, harness]);
  }
  return entries;
}

export async function resolveHarnessFromToken(
  token: string,
  rawHarnessTokens: string | undefined,
): Promise<string | null> {
  if (!token) {
    return null;
  }
  const entries = parseHarnessTokens(rawHarnessTokens);
  let matched: string | null = null;
  for (const [candidate, harness] of entries) {
    if (await timingSafeEqual(token, candidate)) {
      matched = harness;
    }
  }
  return matched;
}

export async function verifyOwnerToken(
  candidate: string,
  expected: string | undefined,
): Promise<boolean> {
  if (!candidate || !expected) {
    return false;
  }
  return timingSafeEqual(candidate, expected);
}

export class HarnessTokenVerifier implements OAuthTokenVerifier {
  readonly #rawHarnessTokens: string | undefined;

  constructor(rawHarnessTokens: string | undefined) {
    this.#rawHarnessTokens = rawHarnessTokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const harness = await resolveHarnessFromToken(token, this.#rawHarnessTokens);
    if (!harness) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
    }
    return {
      token,
      clientId: "harness-token",
      scopes: [],
      expiresAt: Math.floor(Date.now() / 1000) + STATIC_TOKEN_TTL_SECONDS,
      extra: { harness },
    };
  }
}

export class OAuthAccessTokenVerifier implements OAuthTokenVerifier {
  readonly #lookup: AccessTokenLookup;

  constructor(lookup: AccessTokenLookup) {
    this.#lookup = lookup;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const found = await this.#lookup(token);
    const harness = normalizeHarness(found?.harness);
    if (!found || !harness) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
    }
    return {
      token,
      clientId: found.clientId,
      scopes: found.scope,
      expiresAt: found.expiresAt,
      extra: { harness },
    };
  }
}

export class AnyTokenVerifier implements OAuthTokenVerifier {
  readonly #verifiers: OAuthTokenVerifier[];

  constructor(verifiers: OAuthTokenVerifier[]) {
    this.#verifiers = verifiers;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    for (const verifier of this.#verifiers) {
      try {
        return await verifier.verifyAccessToken(token);
      } catch (error) {
        if (!(error instanceof OAuthError && error.code === OAuthErrorCode.InvalidToken)) {
          throw error;
        }
      }
    }
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
  }
}

export function extractHarness(auth: AuthInfo): string | null {
  return normalizeHarness(auth.extra?.harness);
}
