import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrateDatabase, LATEST_VERSION } from "../server/migrations/index.ts";
import { Store } from "../server/store.ts";
import { decodeRecord } from "../server/record-codec.ts";

const dir = () => mkdtempSync(join(tmpdir(), "heinote-migrations-"));
const dbPath = (dataDir: string) => join(dataDir, "notes.sqlite");
const versionOf = (path: string): number => {
  const db = new DatabaseSync(path);
  try { return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version); }
  finally { db.close(); }
};
const columnsOf = (path: string, table: string): string[] => {
  const db = new DatabaseSync(path);
  try { return (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).map((row) => row.name); }
  finally { db.close(); }
};
const snapshots = (dataDir: string): string[] =>
  readdirSync(join(dataDir, "update-log")).filter((file) => file.startsWith("notes-pre-migration-"));

/** The schema a user_version=1 database carried before token identity and quotas. */
const createOldDatabase = (dataDir: string, { patchedTokens = false, patchedQuotas = false } = {}) => {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE users(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password TEXT NOT NULL, site_role TEXT NOT NULL${patchedQuotas ? ", created_at TEXT, storage_limit INTEGER, team_creation_limit INTEGER" : ""});
      CREATE TABLE sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
      CREATE TABLE spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id));
      CREATE TABLE members(space_id TEXT NOT NULL REFERENCES spaces(id), user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL, PRIMARY KEY(space_id,user_id));
      CREATE TABLE invitations(id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), user_id TEXT NOT NULL REFERENCES users(id), inviter_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL, status TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE records(scope TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,collection,id));
      CREATE TABLE tokens(id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL${patchedTokens ? ", display_name TEXT, avatar TEXT" : ""}, access TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT);
      CREATE TABLE token_events(id TEXT PRIMARY KEY, token_id TEXT NOT NULL REFERENCES tokens(id), action TEXT NOT NULL, page_id TEXT NOT NULL, page_title TEXT NOT NULL, version_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE shares(id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), scope TEXT NOT NULL, page_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE requests(user_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(user_id,request_id));
      ${patchedQuotas ? "CREATE TABLE site_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);" : ""}
      PRAGMA user_version=1;`);
    db.prepare("INSERT INTO users(id,handle,display_name,password,site_role) VALUES(?,?,?,?,?)")
      .run("u1", "alice", "Alice", "hash", "admin");
  } finally {
    db.close();
  }
};

test("AC-01：version=1 旧库按序迁移到最新版本且数据保留", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  await migrateDatabase(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.deepEqual(["created_at", "storage_limit", "team_creation_limit"].every((c) => columnsOf(dbPath(dataDir), "users").includes(c)), true);
  assert.deepEqual(["display_name", "avatar"].every((c) => columnsOf(dbPath(dataDir), "tokens").includes(c)), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("allow_join"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("slug"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("presentation"), true);
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    assert.equal((db.prepare("SELECT handle FROM users WHERE id='u1'").get() as { handle: string }).handle, "alice");
    assert.equal((db.prepare("SELECT value FROM site_settings WHERE key='personalStorageGB'").get() as { value: string }).value, "5");
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='share_join_requests'").get());
  } finally { db.close(); }
  assert.equal(snapshots(dataDir).length, 1);
  // Migrated database opens through Store without complaint.
  const store = new Store(dataDir);
  assert.ok(store.one("SELECT id FROM users WHERE id='u1'"));
});

test("兼容上游 0.1.131：数据库版本 22 的库可正常打开", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  await migrateDatabase(dataDir);
  assert.equal(LATEST_VERSION >= 22, true);
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runner_agents'").get());
  } finally { db.close(); }
  const store = new Store(dataDir);
  assert.equal((store.one("SELECT id FROM users WHERE id='u1'") as { id: string }).id, "u1");
});

test("遗留库 user_version=0 且已有表：按基线迁移而非误当新库", async () => {
  const dataDir = dir();
  // A database from before the version stamp existed: tables but version 0.
  const db = new DatabaseSync(dbPath(dataDir));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE users(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password TEXT NOT NULL, site_role TEXT NOT NULL);
    CREATE TABLE sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE files(scope TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(scope,path));`);
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u0", "legacy", "Legacy", "h", "admin");
  db.close();
  await migrateDatabase(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.equal(columnsOf(dbPath(dataDir), "users").includes("created_at"), true);
  const check = new DatabaseSync(dbPath(dataDir));
  try {
    assert.ok(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='share_join_requests'").get());
  } finally { check.close(); }
  const store = new Store(dataDir);
  assert.ok(store.one("SELECT id FROM users WHERE id='u0'"));
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("allow_join"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("slug"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("presentation"), true);
  assert.equal(snapshots(dataDir).length, 1);
});

test("AC-02：版本一致时不迁移、不产生快照", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  await migrateDatabase(dataDir);
  await migrateDatabase(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.equal(snapshots(dataDir).length, 1);
});

test("AC-03：迁移失败回滚该迁移且版本不涨，快照可用于恢复", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  const broken = [{
    version: 2,
    description: "故意失败的迁移",
    migrate(db: DatabaseSync) {
      db.exec("ALTER TABLE users ADD COLUMN probe TEXT");
      db.exec("ALTER TABLE users ADD COLUMN probe TEXT"); // duplicate column fails
    },
  }];
  await assert.rejects(() => migrateDatabase(dataDir, broken), /迁移 2.*失败/);
  assert.equal(versionOf(dbPath(dataDir)), 1);
  assert.equal(columnsOf(dbPath(dataDir), "users").includes("probe"), false);
  assert.equal(snapshots(dataDir).length, 1);
  // The snapshot restores a working database.
  const snapshotPath = join(dataDir, "update-log", snapshots(dataDir)[0]);
  assert.equal(versionOf(snapshotPath), 1);
});

test("AC-05：迁移链不连续时拒绝启动", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  const gapped = [
    { version: 2, description: "正常", migrate() {} },
    { version: 4, description: "跳号", migrate() {} },
  ];
  await assert.rejects(() => migrateDatabase(dataDir, gapped), /迁移链不完整/);
});

test("AC-04：数据库版本高于代码版本时拒绝", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  const db = new DatabaseSync(dbPath(dataDir));
  db.exec(`PRAGMA user_version=${LATEST_VERSION + 1}`);
  db.close();
  await assert.rejects(() => migrateDatabase(dataDir), /高于本应用支持的版本/);
});

test("AC-06：含既有 ALTER 补丁的旧库迁移幂等", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir, { patchedTokens: true, patchedQuotas: true });
  await migrateDatabase(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.deepEqual(["display_name", "avatar"].every((c) => columnsOf(dbPath(dataDir), "tokens").includes(c)), true);
  assert.deepEqual(["created_at", "storage_limit", "team_creation_limit"].every((c) => columnsOf(dbPath(dataDir), "users").includes(c)), true);
});

test("AC-07：新库不跑迁移，Store 置为最高版本", async () => {
  const dataDir = dir();
  await migrateDatabase(dataDir);
  const store = new Store(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.deepEqual(["created_at", "storage_limit", "team_creation_limit"].every((c) => columnsOf(dbPath(dataDir), "users").includes(c)), true);
  assert.equal((store.one("SELECT value FROM site_settings WHERE key='personalStorageGB'") as { value: string }).value, "5");
});

test("未迁移的旧库构造 Store 被拒绝", () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  assert.throws(() => new Store(dataDir), /migrateDatabase/);
});

test("UC-60 迁移 009：清理旧 Yjs 表、建立语义操作日志表并重建 records_bytes 用量", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  // Seed legacy Yjs tables and pre-009 user_version=8 state with an existing record.
  await migrateDatabase(dataDir);
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    db.exec(`
      DROP TABLE IF EXISTS collaboration_ops;
      DROP TABLE IF EXISTS collaboration_pages;
      CREATE TABLE collaboration_documents(scope TEXT NOT NULL, page_id TEXT NOT NULL, generation TEXT NOT NULL, state BLOB NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(scope,page_id));
      CREATE TABLE collaboration_archives(scope TEXT NOT NULL, page_id TEXT NOT NULL, generation TEXT NOT NULL, state BLOB NOT NULL, archived_at TEXT NOT NULL, PRIMARY KEY(scope,page_id,generation));
      CREATE TABLE collaboration_dirty(scope TEXT NOT NULL, page_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(scope,page_id));
      INSERT INTO records(scope,collection,id,value) VALUES('user:u1','pages','p1','{"id":"p1","kind":"document","title_content":[{"text":"Keep"}]}');
      INSERT INTO collaboration_documents VALUES('user:u1','p1','g1',X'01020304','2026-11-20T00:00:00.000Z');
      INSERT INTO scope_usage(scope,records_bytes,docs_bytes,archives_bytes) VALUES('user:u1',1,999,888) ON CONFLICT(scope) DO UPDATE SET docs_bytes=999, archives_bytes=888;
      PRAGMA user_version=8;
    `);
  } finally {
    db.close();
  }

  await migrateDatabase(dataDir);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  const check = new DatabaseSync(dbPath(dataDir));
  try {
    const tables = new Set(
      (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    assert.equal(tables.has("collaboration_documents"), false);
    assert.equal(tables.has("collaboration_archives"), false);
    assert.equal(tables.has("collaboration_dirty"), false);
    assert.equal(tables.has("collaboration_pages"), true);
    assert.equal(tables.has("collaboration_ops"), true);

    const rec = check.prepare("SELECT value, payload, payload_codec FROM records WHERE scope='user:u1' AND id='p1'").get() as { value: string; payload: unknown; payload_codec: unknown };
    assert.ok(JSON.stringify(decodeRecord(rec.value, rec.payload, rec.payload_codec)).includes("Keep"));
    const usage = check.prepare("SELECT records_bytes, docs_bytes, archives_bytes FROM scope_usage WHERE scope='user:u1'").get() as { records_bytes: number; docs_bytes: number; archives_bytes: number };
    const logical = check.prepare("SELECT COALESCE(logical_bytes, LENGTH(value)) AS n FROM records WHERE scope='user:u1' AND id='p1'").get() as { n: number };
    assert.equal(usage.records_bytes, logical.n);
    assert.equal(usage.docs_bytes, 0);
    assert.equal(usage.archives_bytes, 0);
  } finally {
    check.close();
  }
});

test("ITEM-78 迁移 011：为既有 shares 补齐 allow_join=1 并创建 share_join_requests 表", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    db.prepare(
      "INSERT INTO shares(id,token,user_id,scope,page_id,created_at) VALUES(?,?,?,?,?,?)",
    ).run("s-old", "tok-old-1", "u1", "user:u1", "p1", "2026-11-20T00:00:00.000Z");
  } finally {
    db.close();
  }

  await migrateDatabase(dataDir);
  assert.equal(LATEST_VERSION >= 11, true);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("allow_join"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("slug"), true);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("presentation"), true);
  assert.deepEqual(
    ["id", "share_id", "owner_id", "page_id", "requester_id", "note", "status", "granted_role", "resolved_by", "created_at", "expires", "resolved_at"].every(
      (col) => columnsOf(dbPath(dataDir), "share_join_requests").includes(col),
    ),
    true,
  );

  const check = new DatabaseSync(dbPath(dataDir));
  try {
    const row = check.prepare("SELECT allow_join FROM shares WHERE id='s-old'").get() as { allow_join: number };
    assert.equal(row.allow_join, 1);
  } finally {
    check.close();
  }

  // Migrated database opens cleanly via Store and accepts queries on share_join_requests.
  const store = new Store(dataDir);
  assert.equal(store.all("SELECT id FROM share_join_requests").length, 0);
});

test("ITEM-80 迁移 012：为 shares 补齐 chat_mode='open' 并创建页面聊天室三张表", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  const db = new DatabaseSync(dbPath(dataDir));
  try {
    db.prepare(
      "INSERT INTO shares(id,token,user_id,scope,page_id,created_at) VALUES(?,?,?,?,?,?)",
    ).run("s-chat-old", "tok-chat-1", "u1", "user:u1", "p1", "2026-11-25T00:00:00.000Z");
  } finally {
    db.close();
  }

  await migrateDatabase(dataDir);
  assert.equal(LATEST_VERSION >= 12, true);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.equal(columnsOf(dbPath(dataDir), "shares").includes("chat_mode"), true);
  assert.ok(columnsOf(dbPath(dataDir), "page_messages").includes("body"));
  assert.ok(columnsOf(dbPath(dataDir), "page_messages").includes("attachments_json"));
  assert.ok(columnsOf(dbPath(dataDir), "page_message_reactions").includes("emoji"));
  assert.ok(columnsOf(dbPath(dataDir), "page_chat_reads").includes("last_read_at"));

  const store = new Store(dataDir);
  const share = store.one("SELECT chat_mode FROM shares WHERE id='s-chat-old'");
  assert.equal(share?.chat_mode, "open");
});

test("ITEM-84 迁移 015：为既有 users/sessions 补齐治理与活跃列并创建登录、日活与审计表", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  await migrateDatabase(dataDir);

  assert.equal(LATEST_VERSION >= 15, true);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  const userCols = columnsOf(dbPath(dataDir), "users");
  assert.ok(userCols.includes("disabled"));
  assert.ok(userCols.includes("disabled_at"));
  assert.ok(userCols.includes("last_login_at"));
  assert.ok(userCols.includes("last_active_at"));
  const sessionCols = columnsOf(dbPath(dataDir), "sessions");
  assert.ok(sessionCols.includes("created_at"));
  assert.ok(sessionCols.includes("last_seen_at"));
  assert.ok(sessionCols.includes("user_agent"));
  assert.ok(columnsOf(dbPath(dataDir), "login_events").includes("method"));
  assert.ok(columnsOf(dbPath(dataDir), "user_daily_activity").includes("web_hits"));
  assert.ok(columnsOf(dbPath(dataDir), "admin_audit_logs").includes("action"));

  const store = new Store(dataDir);
  const user = store.one("SELECT disabled FROM users WHERE id='u1'");
  assert.equal(Number(user?.disabled), 0);
});

test("ITEM-84-1 迁移 016：为既有 tokens 补齐 admin_read=0 列", async () => {
  const dataDir = dir();
  createOldDatabase(dataDir);
  await migrateDatabase(dataDir);

  assert.equal(LATEST_VERSION >= 16, true);
  assert.equal(versionOf(dbPath(dataDir)), LATEST_VERSION);
  assert.ok(columnsOf(dbPath(dataDir), "tokens").includes("admin_read"));
});
