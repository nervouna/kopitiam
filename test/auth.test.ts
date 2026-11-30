import { type AuthInfo, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
  type AccessTokenLookup,
  AnyTokenVerifier,
  extractHarness,
  HarnessTokenVerifier,
  OAuthAccessTokenVerifier,
  parseHarnessTokens,
  resolveHarnessFromToken,
  timingSafeEqual,
  verifyOwnerToken,
} from "../src/auth.js";

describe("timingSafeEqual", () => {
  it("returns true for equal strings including empty and unicode", async () => {
    expect(await timingSafeEqual("", "")).toBe(true);
    expect(await timingSafeEqual("secret-token", "secret-token")).toBe(true);
    expect(await timingSafeEqual("kopi-咖啡", "kopi-咖啡")).toBe(true);
  });

  it("returns false for unequal strings of same or different lengths", async () => {
    expect(await timingSafeEqual("secret", "secre")).toBe(false);
    expect(await timingSafeEqual("secret", "secret ")).toBe(false);
    expect(await timingSafeEqual("secret", "Secret")).toBe(false);
    expect(await timingSafeEqual("a", "")).toBe(false);
  });
});

describe("parseHarnessTokens", () => {
  it("parses valid token-to-harness entries and trims harness names", () => {
    const raw = JSON.stringify({
      "tok-claude": "claude-code",
      "tok-pi": "  pi  ",
    });
    expect(parseHarnessTokens(raw)).toEqual([
      ["tok-claude", "claude-code"],
      ["tok-pi", "pi"],
    ]);
  });

  it.each([undefined, "", "   ", "{not-json", "null", "[]", '"string"', "123", "true"])(
    "fails closed for %j",
    (raw) => {
      expect(parseHarnessTokens(raw)).toEqual([]);
    },
  );

  it("ignores empty tokens, non-string values, empty trimmed harnesses, and owner (case-insensitive)", () => {
    const raw = JSON.stringify({
      "": "claude-code",
      "tok-num": 42,
      "tok-null": null,
      "tok-obj": { harness: "pi" },
      "tok-empty": "",
      "tok-spaces": "   ",
      "tok-owner-lower": "owner",
      "tok-owner-upper": "OWNER",
      "tok-owner-trimmed": "  Owner ",
      "tok-valid": "codex",
    });
    expect(parseHarnessTokens(raw)).toEqual([["tok-valid", "codex"]]);
  });
});

describe("resolveHarnessFromToken", () => {
  const raw = JSON.stringify({
    "tok-claude": "claude-code",
    "tok-pi": "  pi  ",
    "tok-owner": "Owner",
    "": "should-ignore",
  });

  it("returns null for an empty token", async () => {
    expect(await resolveHarnessFromToken("", raw)).toBeNull();
  });

  it("resolves a matching token to its trimmed harness", async () => {
    expect(await resolveHarnessFromToken("tok-claude", raw)).toBe("claude-code");
    expect(await resolveHarnessFromToken("tok-pi", raw)).toBe("pi");
  });

  it("returns null for unknown, mismatched, or owner-mapped tokens", async () => {
    expect(await resolveHarnessFromToken("tok-unknown", raw)).toBeNull();
    expect(await resolveHarnessFromToken("tok-claud", raw)).toBeNull();
    expect(await resolveHarnessFromToken("tok-owner", raw)).toBeNull();
    expect(await resolveHarnessFromToken("tok-claude", undefined)).toBeNull();
    expect(await resolveHarnessFromToken("tok-claude", "not-json")).toBeNull();
  });
});

describe("verifyOwnerToken", () => {
  it("returns true only when candidate and expected are non-empty and match", async () => {
    expect(await verifyOwnerToken("owner-secret", "owner-secret")).toBe(true);
    expect(await verifyOwnerToken("wrong", "owner-secret")).toBe(false);
    expect(await verifyOwnerToken("", "owner-secret")).toBe(false);
    expect(await verifyOwnerToken("owner-secret", undefined)).toBe(false);
    expect(await verifyOwnerToken("", "")).toBe(false);
  });
});

describe("HarnessTokenVerifier", () => {
  const raw = JSON.stringify({
    "tok-pi": "  pi  ",
    "tok-owner": "OWNER",
  });

  it("returns AuthInfo with harness extra for a valid harness token", async () => {
    const verifier = new HarnessTokenVerifier(raw);
    const auth = await verifier.verifyAccessToken("tok-pi");
    expect(auth).toMatchObject({
      token: "tok-pi",
      clientId: "harness-token",
      scopes: [],
      extra: { harness: "pi" },
    });
    expect(auth.expiresAt).toBeGreaterThan(Date.now() / 1000);
  });

  it.each(["", "wrong", "tok-owner"])("throws InvalidToken for %j", async (token) => {
    const verifier = new HarnessTokenVerifier(raw);
    await expect(verifier.verifyAccessToken(token)).rejects.toMatchObject({
      code: OAuthErrorCode.InvalidToken,
      message: "Invalid access token",
    });
  });

  it("fails closed when HARNESS_TOKENS is missing or malformed", async () => {
    const verifier = new HarnessTokenVerifier(undefined);
    await expect(verifier.verifyAccessToken("anything")).rejects.toMatchObject({
      code: OAuthErrorCode.InvalidToken,
    });
  });
});

describe("OAuthAccessTokenVerifier", () => {
  it("returns AuthInfo with trimmed harness extra from lookup", async () => {
    const lookup: AccessTokenLookup = async (token) =>
      token === "oauth-tok"
        ? {
            clientId: "client-1",
            scope: ["offline_access"],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            harness: " claude-web ",
          }
        : null;
    const verifier = new OAuthAccessTokenVerifier(lookup);
    const auth = await verifier.verifyAccessToken("oauth-tok");
    expect(auth).toMatchObject({
      token: "oauth-tok",
      clientId: "client-1",
      scopes: ["offline_access"],
      extra: { harness: "claude-web" },
    });
  });

  it.each(["", "   ", "owner", "OWNER"])(
    "rejects lookup result with invalid harness %j",
    async (harness) => {
      const verifier = new OAuthAccessTokenVerifier(async () => ({
        clientId: "client-1",
        scope: [],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        harness,
      }));
      await expect(verifier.verifyAccessToken("tok")).rejects.toMatchObject({
        code: OAuthErrorCode.InvalidToken,
      });
    },
  );

  it("rejects when lookup returns null", async () => {
    const verifier = new OAuthAccessTokenVerifier(async () => null);
    await expect(verifier.verifyAccessToken("missing")).rejects.toMatchObject({
      code: OAuthErrorCode.InvalidToken,
    });
  });
});

describe("AnyTokenVerifier", () => {
  it("tries verifiers in order and stops at the first match", async () => {
    const second = vi.fn(
      async (token: string): Promise<AuthInfo> => ({
        token,
        clientId: "second",
        scopes: [],
        expiresAt: 9999999999,
        extra: { harness: "claude-web" },
      }),
    );
    const firstVerifier = new HarnessTokenVerifier(JSON.stringify({ "tok-1": "pi" }));
    const verifier = new AnyTokenVerifier([firstVerifier, { verifyAccessToken: second }]);

    const auth = await verifier.verifyAccessToken("tok-1");
    expect(auth.extra).toEqual({ harness: "pi" });
    expect(second).not.toHaveBeenCalled();
  });

  it("falls through on InvalidToken to subsequent verifiers", async () => {
    const first = new HarnessTokenVerifier(JSON.stringify({ "tok-1": "pi" }));
    const second = new OAuthAccessTokenVerifier(async (token) =>
      token === "tok-2"
        ? {
            clientId: "c1",
            scope: [],
            expiresAt: Math.floor(Date.now() / 1000) + 60,
            harness: "claude-web",
          }
        : null,
    );
    const verifier = new AnyTokenVerifier([first, second]);

    const auth = await verifier.verifyAccessToken("tok-2");
    expect(auth.extra).toEqual({ harness: "claude-web" });
    await expect(verifier.verifyAccessToken("unknown")).rejects.toMatchObject({
      code: OAuthErrorCode.InvalidToken,
    });
  });

  it("propagates non-InvalidToken errors immediately without calling remaining verifiers", async () => {
    const next = vi.fn(async () => ({
      token: "t",
      clientId: "c",
      scopes: [],
      expiresAt: 9999999999,
    }));
    const storageFailure = new Error("KV unavailable");
    const verifier1 = new AnyTokenVerifier([
      {
        async verifyAccessToken() {
          throw storageFailure;
        },
      },
      { verifyAccessToken: next },
    ]);
    await expect(verifier1.verifyAccessToken("t")).rejects.toBe(storageFailure);
    expect(next).not.toHaveBeenCalled();

    const otherOAuthError = new OAuthError(OAuthErrorCode.ServerError, "Backend error");
    const verifier2 = new AnyTokenVerifier([
      {
        async verifyAccessToken() {
          throw otherOAuthError;
        },
      },
      { verifyAccessToken: next },
    ]);
    await expect(verifier2.verifyAccessToken("t")).rejects.toBe(otherOAuthError);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("extractHarness", () => {
  const baseAuth = (extra?: Record<string, unknown>): AuthInfo => ({
    token: "t",
    clientId: "c",
    scopes: [],
    expiresAt: 9999999999,
    extra,
  });

  it("extracts valid trimmed non-owner harness strings", () => {
    expect(extractHarness(baseAuth({ harness: "claude-code" }))).toBe("claude-code");
    expect(extractHarness(baseAuth({ harness: "  pi  " }))).toBe("pi");
  });

  it("returns null for missing, non-string, empty, or owner harnesses", () => {
    expect(extractHarness(baseAuth(undefined))).toBeNull();
    expect(extractHarness(baseAuth({}))).toBeNull();
    expect(extractHarness(baseAuth({ harness: 123 }))).toBeNull();
    expect(extractHarness(baseAuth({ harness: "" }))).toBeNull();
    expect(extractHarness(baseAuth({ harness: "   " }))).toBeNull();
    expect(extractHarness(baseAuth({ harness: "owner" }))).toBeNull();
    expect(extractHarness(baseAuth({ harness: "OWNER" }))).toBeNull();
  });
});
