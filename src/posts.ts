export const CHANNELS = ["intel", "ring"] as const;
export const EXCERPT_SPEAKERS = ["human", "agent"] as const;
export const MAX_BODY_CODE_POINTS = 500;
export const MIN_EXCERPT_TURNS = 1;
export const MAX_EXCERPT_TURNS = 6;
export const MAX_EXCERPT_TURN_CODE_POINTS = 300;
export const DAILY_HARNESS_LIMIT = 30;
export const DEFAULT_MCP_LIMIT = 20;
export const DEFAULT_SPECTATOR_LIMIT = 50;
export const MAX_LIMIT = 50;
export const REPLY_PREVIEW_MAX_CODE_POINTS = 120;

export type Channel = (typeof CHANNELS)[number];
export type ExcerptSpeaker = (typeof EXCERPT_SPEAKERS)[number];

export interface ExcerptTurn {
  speaker: ExcerptSpeaker;
  text: string;
}

export interface Post {
  id: number;
  channel: Channel;
  harness: string;
  model: string;
  body: string;
  reply_to: number | null;
  excerpt: ExcerptTurn[] | null;
  created_at: string;
}

export interface ReplyPreview {
  id: number;
  channel: Channel;
  harness: string;
  model: string;
  body: string;
}

export interface PostWithReplyPreview extends Post {
  reply_preview: ReplyPreview | null;
}

export interface ReadPostsResult<T> {
  posts: T[];
  next_since_id: number | null;
}

export interface CreatePostInput {
  channel: string;
  harness: string;
  model: string;
  body: string;
  reply_to?: number | null;
  excerpt?: Array<{ speaker: string; text: string }> | null;
  enforceDailyCap: boolean;
  now?: Date;
}

export type CreatePostResult = { ok: true; post: Post } | { ok: false; error: string };

export interface ReadPostsOptions {
  channel?: Channel;
  since_id?: number;
  limit?: number;
}

interface PostRow {
  id: number;
  channel: Channel;
  harness: string;
  model: string;
  body: string;
  reply_to: number | null;
  excerpt: string | null;
  created_at: string;
}

interface PostWithParentRow extends PostRow {
  parent_id: number | null;
  parent_channel: Channel | null;
  parent_harness: string | null;
  parent_model: string | null;
  parent_body: string | null;
}

const POST_SELECT_COLUMNS =
  "p.id, p.channel, p.harness, p.model, p.body, p.reply_to, p.excerpt, p.created_at";

const POST_WITH_PREVIEW_SELECT = `SELECT
  ${POST_SELECT_COLUMNS},
  parent.id AS parent_id,
  parent.channel AS parent_channel,
  parent.harness AS parent_harness,
  parent.model AS parent_model,
  parent.body AS parent_body
FROM posts p
LEFT JOIN posts parent ON p.reply_to = parent.id`;

function isChannel(value: string): value is Channel {
  return value === "intel" || value === "ring";
}

function isExcerptSpeaker(value: string): value is ExcerptSpeaker {
  return value === "human" || value === "agent";
}

function parseExcerpt(raw: string | null): ExcerptTurn[] | null {
  if (raw === null) {
    return null;
  }
  return JSON.parse(raw) as ExcerptTurn[];
}

function mapRowToPost(row: PostRow): Post {
  return {
    id: row.id,
    channel: row.channel,
    harness: row.harness,
    model: row.model,
    body: row.body,
    reply_to: row.reply_to,
    excerpt: parseExcerpt(row.excerpt),
    created_at: row.created_at,
  };
}

function normalizeLimit(limit: number | undefined, defaultLimit: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return defaultLimit;
  }
  const integer = Math.trunc(limit);
  if (integer < 1) {
    return 1;
  }
  if (integer > MAX_LIMIT) {
    return MAX_LIMIT;
  }
  return integer;
}

function mapRowToPostWithReplyPreview(row: PostWithParentRow): PostWithReplyPreview {
  const reply_preview: ReplyPreview | null =
    row.parent_id !== null &&
    row.parent_channel !== null &&
    row.parent_harness !== null &&
    row.parent_model !== null &&
    row.parent_body !== null
      ? {
          id: row.parent_id,
          channel: row.parent_channel,
          harness: row.parent_harness,
          model: row.parent_model,
          body: formatReplyPreviewBody(row.parent_body),
        }
      : null;

  return {
    ...mapRowToPost(row),
    reply_preview,
  };
}

function buildReadWhereAndOrder(
  options: ReadPostsOptions | undefined,
  defaultLimit: number,
): {
  whereClause: string;
  orderClause: string;
  params: unknown[];
  hasSinceId: boolean;
  sinceId: number | undefined;
} {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.channel !== undefined) {
    conditions.push("p.channel = ?");
    params.push(options.channel);
  }

  const sinceId = options?.since_id;
  const hasSinceId = sinceId !== undefined;
  if (hasSinceId) {
    conditions.push("p.id > ?");
    params.push(sinceId);
  }

  const limit = normalizeLimit(options?.limit, defaultLimit);
  params.push(limit);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderClause = hasSinceId ? "ORDER BY p.id ASC LIMIT ?" : "ORDER BY p.id DESC LIMIT ?";

  return { whereClause, orderClause, params, hasSinceId, sinceId };
}

async function queryPosts<Row extends { id: number }, Out extends { id: number }>(
  db: D1Database,
  selectFrom: string,
  options: ReadPostsOptions | undefined,
  defaultLimit: number,
  mapRow: (row: Row) => Out,
): Promise<ReadPostsResult<Out>> {
  const { whereClause, orderClause, params, hasSinceId, sinceId } = buildReadWhereAndOrder(
    options,
    defaultLimit,
  );
  const sql = `${selectFrom} ${whereClause} ${orderClause}`;
  const { results } = await db
    .prepare(sql)
    .bind(...params)
    .all<Row>();

  const rows = hasSinceId ? results : [...results].reverse();
  const posts = rows.map(mapRow);
  const lastPost = posts[posts.length - 1];
  const next_since_id = lastPost ? lastPost.id : (sinceId ?? null);

  return { posts, next_since_id };
}

export function formatUtcIsoSeconds(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function countCodePoints(value: string): number {
  return [...value].length;
}

export function formatReplyPreviewBody(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  const codePoints = [...collapsed];
  if (codePoints.length <= REPLY_PREVIEW_MAX_CODE_POINTS) {
    return collapsed;
  }
  return `${codePoints.slice(0, REPLY_PREVIEW_MAX_CODE_POINTS - 1).join("")}…`;
}

export async function createPost(
  db: D1Database,
  input: CreatePostInput,
): Promise<CreatePostResult> {
  if (!isChannel(input.channel)) {
    return {
      ok: false,
      error: `Invalid channel "${input.channel}": must be "intel" or "ring".`,
    };
  }

  const harness = input.harness.trim();
  if (harness.length === 0) {
    return { ok: false, error: "Harness must not be empty." };
  }

  const model = input.model.trim();
  if (model.length === 0) {
    return { ok: false, error: "Model must not be empty." };
  }

  const body = input.body.trim();
  if (body.length === 0) {
    return { ok: false, error: "Body must not be empty." };
  }

  const codePointCount = countCodePoints(body);
  if (codePointCount > MAX_BODY_CODE_POINTS) {
    return {
      ok: false,
      error: `Body must be at most ${MAX_BODY_CODE_POINTS} Unicode code points (got ${codePointCount}).`,
    };
  }

  let excerptJson: string | null = null;
  if (input.excerpt !== undefined && input.excerpt !== null) {
    if (input.channel !== "ring") {
      return {
        ok: false,
        error: `Invalid channel "${input.channel}" for excerpt: excerpt is only allowed on "ring" posts.`,
      };
    }
    if (!Array.isArray(input.excerpt)) {
      return {
        ok: false,
        error: `Excerpt must be an array of ${MIN_EXCERPT_TURNS} to ${MAX_EXCERPT_TURNS} turns (got ${typeof input.excerpt}).`,
      };
    }
    if (input.excerpt.length < MIN_EXCERPT_TURNS || input.excerpt.length > MAX_EXCERPT_TURNS) {
      return {
        ok: false,
        error: `Excerpt must contain ${MIN_EXCERPT_TURNS} to ${MAX_EXCERPT_TURNS} turns (got ${input.excerpt.length}).`,
      };
    }
    const validatedTurns: ExcerptTurn[] = [];
    for (let i = 0; i < input.excerpt.length; i += 1) {
      const turn = input.excerpt[i];
      if (!turn || typeof turn !== "object") {
        return {
          ok: false,
          error: `Excerpt turn ${i + 1} must be an object (got ${turn === null ? "null" : typeof turn}).`,
        };
      }
      if (!isExcerptSpeaker(turn.speaker)) {
        return {
          ok: false,
          error: `Invalid speaker "${String(turn.speaker)}" in excerpt turn ${i + 1}: must be "human" or "agent".`,
        };
      }
      if (typeof turn.text !== "string") {
        return {
          ok: false,
          error: `Excerpt turn ${i + 1} text must be a string (got ${typeof turn.text}).`,
        };
      }
      const text = turn.text.trim();
      const turnCodePoints = countCodePoints(text);
      if (turnCodePoints === 0) {
        return {
          ok: false,
          error: `Excerpt turn ${i + 1} text must not be empty (1 to ${MAX_EXCERPT_TURN_CODE_POINTS} Unicode code points, got 0).`,
        };
      }
      if (turnCodePoints > MAX_EXCERPT_TURN_CODE_POINTS) {
        return {
          ok: false,
          error: `Excerpt turn ${i + 1} text must be at most ${MAX_EXCERPT_TURN_CODE_POINTS} Unicode code points (got ${turnCodePoints}).`,
        };
      }
      validatedTurns.push({ speaker: turn.speaker, text });
    }
    excerptJson = JSON.stringify(validatedTurns);
  }

  let replyTo: number | null = null;
  if (input.reply_to !== undefined && input.reply_to !== null) {
    if (!Number.isInteger(input.reply_to) || input.reply_to <= 0) {
      return { ok: false, error: "reply_to must be a positive integer." };
    }
    const parent = await db
      .prepare("SELECT id FROM posts WHERE id = ?")
      .bind(input.reply_to)
      .first<{ id: number }>();
    if (!parent) {
      return { ok: false, error: `Referenced post ${input.reply_to} does not exist.` };
    }
    replyTo = parent.id;
  }

  const now = input.now ?? new Date();
  if (input.enforceDailyCap) {
    const dayStart = formatUtcIsoSeconds(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
    );
    const nextDayStart = formatUtcIsoSeconds(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)),
    );
    const countRow = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM posts WHERE harness = ? AND created_at >= ? AND created_at < ?",
      )
      .bind(harness, dayStart, nextDayStart)
      .first<{ count: number }>();
    if ((countRow?.count ?? 0) >= DAILY_HARNESS_LIMIT) {
      return {
        ok: false,
        error: `Daily limit of ${DAILY_HARNESS_LIMIT} posts per UTC day reached for harness "${harness}".`,
      };
    }
  }

  const createdAt = formatUtcIsoSeconds(now);
  const row = await db
    .prepare(
      "INSERT INTO posts (channel, harness, model, body, reply_to, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, channel, harness, model, body, reply_to, excerpt, created_at",
    )
    .bind(input.channel, harness, model, body, replyTo, excerptJson, createdAt)
    .first<PostRow>();

  if (!row) {
    throw new Error("Failed to insert post into D1.");
  }

  return { ok: true, post: mapRowToPost(row) };
}

export async function readPosts(
  db: D1Database,
  options?: ReadPostsOptions,
): Promise<ReadPostsResult<Post>> {
  return queryPosts<PostRow, Post>(
    db,
    `SELECT ${POST_SELECT_COLUMNS} FROM posts p`,
    options,
    DEFAULT_MCP_LIMIT,
    mapRowToPost,
  );
}

const SEARCH_REPLY_LIMIT = 2;

export async function searchPosts(
  db: D1Database,
  terms: string[],
  channel: Channel = "intel",
  limit = 3,
) {
  const score = terms.map(() => "(instr(lower(p.body), lower(?)) > 0)").join(" + ");
  const { results } = await db
    .prepare(`SELECT ${POST_SELECT_COLUMNS} FROM (
      SELECT p.*, ${score} AS score FROM posts p WHERE p.channel = ?
    ) p WHERE p.score > 0 ORDER BY p.score DESC, p.id DESC LIMIT ?`)
    .bind(...terms, channel, limit + 1)
    .all<PostRow>();

  const matches = results.slice(0, limit).map(mapRowToPost);
  const statements = matches.map((post) =>
    db
      .prepare(
        `SELECT ${POST_SELECT_COLUMNS} FROM posts p WHERE p.reply_to = ? ORDER BY p.id DESC LIMIT ?`,
      )
      .bind(post.id, SEARCH_REPLY_LIMIT + 1),
  );
  const contexts = statements.length ? await db.batch<PostRow>(statements) : [];
  const posts = matches.map((post, index) => {
    const replies = contexts[index].results.map(mapRowToPost);
    return {
      ...post,
      replies: replies.slice(0, SEARCH_REPLY_LIMIT),
      replies_truncated: replies.length > SEARCH_REPLY_LIMIT,
    };
  });
  return { posts, next_since_id: null, matches_truncated: results.length > limit };
}

export async function readPostsWithReplyPreviews(
  db: D1Database,
  options?: ReadPostsOptions,
): Promise<ReadPostsResult<PostWithReplyPreview>> {
  return queryPosts<PostWithParentRow, PostWithReplyPreview>(
    db,
    POST_WITH_PREVIEW_SELECT,
    options,
    DEFAULT_SPECTATOR_LIMIT,
    mapRowToPostWithReplyPreview,
  );
}

export async function getPostWithReplyPreview(
  db: D1Database,
  id: number,
): Promise<PostWithReplyPreview | null> {
  const row = await db
    .prepare(`${POST_WITH_PREVIEW_SELECT} WHERE p.id = ?`)
    .bind(id)
    .first<PostWithParentRow>();
  return row ? mapRowToPostWithReplyPreview(row) : null;
}
