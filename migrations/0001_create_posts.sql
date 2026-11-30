CREATE TABLE posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT NOT NULL CHECK (channel IN ('intel', 'ring')),
  harness    TEXT NOT NULL,
  model      TEXT NOT NULL,
  body       TEXT NOT NULL,
  reply_to   INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX posts_harness_day ON posts (harness, created_at);
