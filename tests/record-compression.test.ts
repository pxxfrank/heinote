import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { encodeRecord, decodeRecord, RECORD_QUERY_FIELDS } from "../server/record-codec.ts";
import { Store } from "../server/store.ts";
import { LATEST_VERSION, migrateDatabase } from "../server/migrations/index.ts";
import { DELTA_DDL } from "../server/record-delta.ts";

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-record-compression-"));
  return {
    dir,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
};

test("record codec keeps SQL fields in metadata and round-trips heavy content", () => {
  const value = {
    id: "block_1",
    page: "page_1",
    parent_id: null,
    kind: "text",
    order: 1024,
    checked: false,
    content: [{ text: "一段需要保留的正文内容。".repeat(80) }],
    edited_at: "2026-12-17T10:00:00.000Z",
  };
  const encoded = encodeRecord(value);
  assert.ok(encoded.payload, "large block content should be compressed");
  assert.equal(encoded.value.includes("需要保留"), false, "heavy content must not remain in metadata");
  assert.equal(encoded.value.includes("page_1"), true, "SQL-queryable page must remain in metadata");
  assert.deepEqual(decodeRecord(encoded.value, encoded.payload, encoded.payloadCodec), value);
});

test("Store record storage halves a text-heavy vault while every record still reads back in full", async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const corpus = readFileSync("README.md", "utf8").replace(/\s+/g, " ");
  const text = (length: number, offset: number) => {
    let value = "";
    while (value.length < length) value += corpus.slice(offset % corpus.length, offset % corpus.length + Math.max(1, Math.floor(length / 3)));
    return value.slice(0, length);
  };
  const store = new Store(f.dir);
  const scope = "user:storage-test";
  const originals = new Map<string, Record<string, unknown>>();
  let originalBytes = 0;
  const put = (collection: string, id: string, value: Record<string, unknown>) => {
    originals.set(`${collection}\0${id}`, value);
    originalBytes += Buffer.byteLength(JSON.stringify(value));
    store.put(scope, collection, id, value);
  };
  try {
    for (let page = 0; page < 20; page += 1) {
      const pageId = `page_${page}`;
      const blocks = Array.from({ length: 20 }, (_, block) => ({
        id: `block_${page}_${block}`,
        page: pageId,
        kind: "text",
        order: (block + 1) * 1024,
        content: [{ text: text(260 + (block % 4) * 60, page * 97 + block * 13) }],
        edited_at: "2026-12-17T10:00:00.000Z",
        edited_by: "storage-test",
      }));
      put("pages", pageId, {
        id: pageId,
        kind: "document",
        title_content: [{ text: `Storage page ${page} ${text(60, page * 11)}` }],
        icon: "📝",
        created_at: "2026-12-17T10:00:00.000Z",
        updated_at: "2026-12-17T10:00:00.000Z",
        created_by: "storage-test",
        updated_by: "storage-test",
      });
      for (const block of blocks) put("blocks", block.id, block);
      // A saved version is a full page snapshot; its payload dominates real
      // vaults and is the main reason this compression is worthwhile.
      for (let version = 0; version < 2; version += 1) {
        put("versions", `version_${page}_${version}`, {
          page: pageId,
          version: `v_${version}`,
          generation: "g",
          created_at: "2026-12-17T10:00:00.000Z",
          part: 0,
          parts: 1,
          payload: JSON.stringify({ page: { id: pageId, title: `Storage page ${page}` }, block_tree: blocks }),
          pinned: false,
        });
      }
    }
    const stored = Number(store.one(
      "SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB)) + COALESCE(LENGTH(payload), 0)), 0) AS n FROM records WHERE scope=?",
      scope,
    )?.n ?? 0);
    assert.ok(stored * 2 <= originalBytes, `expected at most 50% of ${originalBytes} bytes, stored ${stored}`);
    assert.equal(Number(store.one("SELECT COALESCE(records_bytes,0) AS n FROM scope_usage WHERE scope=?", scope)?.n), Number(store.one("SELECT COALESCE(SUM(logical_bytes),0) AS n FROM records WHERE scope=?", scope)?.n));
    for (const [key, value] of originals) {
      const [collection, id] = key.split("\0");
      assert.deepEqual(store.record(scope, collection, id), value, `${collection}/${id} must hydrate exactly`);
    }
    assert.equal(Number(store.one("SELECT count(*) AS n FROM records WHERE collection='blocks' AND payload IS NOT NULL")?.n), 400);
    assert.ok(Number(store.one(
      "SELECT count(*) AS n FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=?",
      scope,
      "page_0",
    )?.n));
  } finally {
    store.purge.stop();
    store.maintenance.stop();
    store.db.close();
  }
});

test("migration 023 upgrades a version-22 database and shrinks the living file", async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const page = { id: "p1", kind: "document", title_content: [{ text: "保留标题".repeat(100) }], created_at: "2026-12-17T10:00:00.000Z", updated_at: "2026-12-17T10:00:00.000Z" };
  const block = { id: "b1", page: "p1", kind: "text", order: 1, content: [{ text: "保留正文。".repeat(400) }] };
  const version = { page: "p1", version: "v1", generation: "g", created_at: "2026-12-17T10:00:00.000Z", part: 0, parts: 1, payload: JSON.stringify({ big: "历史快照".repeat(2000) }) };
  const db = new DatabaseSync(join(f.dir, "notes.sqlite"));
  try {
    // The shape a v0.1.131 vault has before the compression migration: the
    // records table, delta changelog, and user_version 22.
    db.exec(`CREATE TABLE records(scope TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,collection,id)); ${DELTA_DDL}`);
    for (const [collection, id, value] of [["pages", "p1", page], ["blocks", "b1", block], ["versions", "v1", version]] as const) {
      db.prepare("INSERT INTO records(scope,collection,id,value) VALUES(?,?,?,?)").run("user:u1", collection, id, JSON.stringify(value));
    }
    db.exec("PRAGMA user_version=22;");
  } finally { db.close(); }
  const before = statSync(join(f.dir, "notes.sqlite")).size;
  await migrateDatabase(f.dir);
  const after = statSync(join(f.dir, "notes.sqlite")).size;
  const check = new DatabaseSync(join(f.dir, "notes.sqlite"));
  try {
    assert.equal(Number((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), LATEST_VERSION);
    assert.equal(Number((check.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum), 2);
    for (const [collection, id, value] of [["pages", "p1", page], ["blocks", "b1", block], ["versions", "v1", version]] as const) {
      const row = check.prepare("SELECT value, payload, payload_codec FROM records WHERE scope='user:u1' AND collection=? AND id=?").get(collection, id) as { value: string; payload: Uint8Array | null; payload_codec: string | null };
      assert.ok(row.payload, `${collection}/${id} should be compressed after upgrade`);
      assert.deepEqual(decodeRecord(row.value, row.payload, row.payload_codec), value);
    }
    assert.ok(after < before, `VACUUM should shrink the file (${before} -> ${after})`);
  } finally { check.close(); }
});

test("every SQL json_extract field remains in the codec metadata whitelist", () => {
  const found = new Set<string>();
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); continue; }
      if (!entry.name.endsWith(".ts")) continue;
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/json_extract\([^,]+,\s*'\$\.([^']+)'\)/g)) found.add(match[1]);
    }
  };
  walk("server");
  assert.deepEqual([...found].sort(), [...RECORD_QUERY_FIELDS].sort());
});
