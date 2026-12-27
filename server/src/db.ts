import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = "1";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  client_conversation_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner, client_conversation_id)
);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  turn_order INTEGER NOT NULL DEFAULT 0,
  assistant_index INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  reasoning TEXT NOT NULL DEFAULT '',
  process_text TEXT NOT NULL DEFAULT '',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  tool_runs_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT NOT NULL DEFAULT '{}',
  model TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  error TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  server_generated INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_order
  ON messages(conversation_id, turn_order, role, assistant_index);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_assistant_slot
  ON messages(conversation_id, turn_id, assistant_index)
  WHERE role = 'assistant';

CREATE TABLE IF NOT EXISTS turns (
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  user_message_id TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'streaming',
  error TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, turn_id)
);

CREATE INDEX IF NOT EXISTS idx_turns_conv_revision
  ON turns(conversation_id, revision);

CREATE TABLE IF NOT EXISTS turn_requests (
  request_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 1,
  assistant_message_id TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'streaming',
  finish_reason TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_requests_conv_turn
  ON turn_requests(conversation_id, turn_id, status);

CREATE TABLE IF NOT EXISTS turn_events (
  request_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(request_id, seq)
);
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  db.prepare("INSERT OR IGNORE INTO schema_meta(key, value) VALUES('version', ?)").run(SCHEMA_VERSION);
  return db;
}
