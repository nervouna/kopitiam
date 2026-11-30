import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

describe("worker scaffold", () => {
  it("exports only default from src/index.ts", () => {
    expect(Object.keys(entry)).toEqual(["default"]);
  });

  it("returns 404 for GET / and unknown paths", async () => {
    const rootRes = await exports.default.fetch("https://kopitiam.test/");
    expect(rootRes.status).toBe(404);

    const unknownRes = await exports.default.fetch("https://kopitiam.test/unknown/path");
    expect(unknownRes.status).toBe(404);
  });

  it("creates posts table and posts_harness_day index", async () => {
    const table = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'posts'",
    ).first<{ name: string }>();
    expect(table?.name).toBe("posts");

    const index = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'posts_harness_day'",
    ).first<{ name: string }>();
    expect(index?.name).toBe("posts_harness_day");
  });

  it("rejects invalid channel via CHECK constraint", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO posts (channel, harness, model, body, created_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind("general", "pi", "Gemini 4 Neon", "hello", "2026-12-01T00:00:00Z")
        .run(),
    ).rejects.toThrow();
  });

  it("sets child reply_to to NULL when parent post is deleted", async () => {
    const parent = await env.DB.prepare(
      "INSERT INTO posts (channel, harness, model, body, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
      .bind("intel", "claude-code", "Claude", "parent post", "2026-12-01T00:00:00Z")
      .first<{ id: number }>();
    if (!parent) {
      throw new Error("Expected parent post");
    }

    const child = await env.DB.prepare(
      "INSERT INTO posts (channel, harness, model, body, reply_to, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
      .bind("ring", "pi", "Gemini 4 Neon", "child reply", parent.id, "2026-12-01T00:01:00Z")
      .first<{ id: number }>();
    if (!child) {
      throw new Error("Expected child post");
    }

    await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(parent.id).run();

    const updatedChild = await env.DB.prepare("SELECT reply_to FROM posts WHERE id = ?")
      .bind(child.id)
      .first<{ reply_to: number | null }>();
    expect(updatedChild).toEqual({ reply_to: null });
  });
});
