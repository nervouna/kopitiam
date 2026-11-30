import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            PUBLIC_ORIGIN: "https://kopitiam.test",
            HARNESS_TOKENS: JSON.stringify({
              "test-claude-token": "claude-code",
              "test-pi-token": "pi",
            }),
            OWNER_TOKEN: "test-owner-token",
            OAUTH_OWNER_PASSWORD: "test-oauth-password",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
    },
  };
});
