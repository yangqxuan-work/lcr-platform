import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// 表结构按 Postgres 也能用的写法：时间存毫秒整数，布尔存 0/1，JSON 存文本。
// 之后改表结构，在数组末尾追加迁移，不要改已有的条目。
const MIGRATIONS: (string | ((db: Database) => void))[] = [
  // 账号、登录会话、邀请码、系统设置、认证审计。
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    status TEXT NOT NULL CHECK (status IN ('active', 'pending', 'disabled')),
    invite_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_login_at INTEGER,
    onboarded_at INTEGER
  );

  CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX auth_sessions_user ON auth_sessions(user_id);

  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    note TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    revoked_at INTEGER
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    type TEXT NOT NULL,
    actor_id TEXT,
    user_id TEXT,
    ip TEXT,
    detail TEXT
  );
  CREATE INDEX audit_events_at ON audit_events(at);
  `,
  // 用户反馈：首条正文在 feedback.body，管理员与用户的来回回复在 feedback_messages。
  `
  CREATE TABLE feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('new', 'handled')) DEFAULT 'new',
    handled_at INTEGER,
    handled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    attachment_count INTEGER NOT NULL DEFAULT 0,
    attachment_bytes INTEGER NOT NULL DEFAULT 0,
    user_read_at INTEGER
  );
  CREATE INDEX feedback_user ON feedback(user_id);
  CREATE INDEX feedback_created ON feedback(created_at);
  CREATE INDEX feedback_status ON feedback(status);

  CREATE TABLE feedback_files (
    id TEXT PRIMARY KEY,
    feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
    stored_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL
  );
  CREATE INDEX feedback_files_feedback ON feedback_files(feedback_id);

  CREATE TABLE feedback_messages (
    id TEXT PRIMARY KEY,
    feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('admin', 'user')),
    author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX feedback_messages_feedback ON feedback_messages(feedback_id, created_at);
  `,
  // 对话审计：元数据（会话行 + 事件行）长期保留；正文在系统目录的 gz 文件里，仅保留 180 天；
  // 按日聚合长期保留。不与 users 建外键，用户账号被清也不该级联删掉审计。
  `
  CREATE TABLE chat_audit_sessions (
    session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_email TEXT NOT NULL DEFAULT '',
    user_display_name TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'aborted')),
    prompt_count INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    tool_names TEXT NOT NULL DEFAULT '[]',
    case_files TEXT NOT NULL DEFAULT '[]',
    body_available INTEGER NOT NULL DEFAULT 1,
    body_bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX chat_audit_sessions_user ON chat_audit_sessions(user_id);
  CREATE INDEX chat_audit_sessions_last ON chat_audit_sessions(last_at);

  CREATE TABLE chat_audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('prompt', 'assistant', 'tool', 'error', 'other')),
    tool_name TEXT,
    tool_call_id TEXT,
    status TEXT CHECK (status IN ('ok', 'error')),
    duration_ms INTEGER,
    summary TEXT NOT NULL
  );
  CREATE INDEX chat_audit_events_session ON chat_audit_events(session_id, seq);

  CREATE TABLE chat_audit_daily (
    day TEXT PRIMARY KEY,
    sessions INTEGER NOT NULL DEFAULT 0,
    prompts INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    active_users INTEGER NOT NULL DEFAULT 0,
    body_bytes INTEGER NOT NULL DEFAULT 0
  );
  `,
  // 类案检索历史：每次检索存一份快照（案情原文和命中列表），只按用户自己的账号读取。
  `
  CREATE TABLE legal_searches (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    crime TEXT NOT NULL,
    close INTEGER NOT NULL,
    hits TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX legal_searches_user ON legal_searches(user_id, created_at);
  `,
  // 检索结果的来源（预计算 / 沿用相近样例 / 实时）；旧记录来源不详，一律读作 history。
  // 对话关联的检索：一个会话绑定一次检索（和可选的案例），重启后还能恢复。
  `
  ALTER TABLE legal_searches ADD COLUMN source TEXT NOT NULL DEFAULT 'history';
  CREATE TABLE legal_session_context (
    session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    history_id TEXT NOT NULL,
    doc_id TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
];

export type Database = DatabaseSync;

/** 打开数据库并执行未跑过的迁移。传 ":memory:" 用于测试。 */
export function openDatabase(file: string): Database {
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON;");
  if (file !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    fs.chmodSync(file, 0o600);
  }
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    db.exec("BEGIN");
    try {
      const migration = MIGRATIONS[version];
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}