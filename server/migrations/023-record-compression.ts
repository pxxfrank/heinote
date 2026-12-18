import type { DatabaseSync } from "node:sqlite";
import { encodeRecord } from "../record-codec.ts";
import { DELTA_TRIGGERS } from "../record-delta.ts";
import {
  SCOPE_USAGE_DDL,
  rebuildScopeUsageWithLogical,
  SCOPE_USAGE_TRIGGERS_WITH_LOGICAL,
} from "../scope-usage.ts";
import type { Migration } from "./index.ts";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

/**
 * Split every record into a tiny SQL-visible JSON document plus a compressed
 * payload when that meaningfully shrinks it. The queryable fields stay in
 * `value`, so all existing indexes and filters keep working; Store re-hydrates
 * the full record before returning it. History snapshots, app sources, table
 * cells, and rich text dominate real vaults and compress heavily.
 *
 * The migration also records each row's logical size so quota accounting
 * keeps matching the old LENGTH(value) trigger. Historical migrations keep
 * their value-only variant because they run before that column exists.
 */
export default {
  version: 23,
  description: "压缩记录正文与历史快照，配额仍按原始内容计量",
  migrate(db: DatabaseSync) {
    if (!hasTable(db, "records")) return;
    if (!hasColumn(db, "records", "payload")) {
      db.exec("ALTER TABLE records ADD COLUMN payload BLOB");
    }
    if (!hasColumn(db, "records", "payload_codec")) {
      db.exec("ALTER TABLE records ADD COLUMN payload_codec TEXT");
    }
    if (!hasColumn(db, "records", "logical_bytes")) {
      db.exec("ALTER TABLE records ADD COLUMN logical_bytes INTEGER");
    }

    // Re-encoding changes only the storage form, not the logical record.
    // Keep the changelog quiet so clients are not told every row changed;
    // the quota triggers are rebuilt below once the payloads are in place.
    db.exec([
      "DROP TRIGGER IF EXISTS record_seq_insert;",
      "DROP TRIGGER IF EXISTS record_seq_update;",
      "DROP TRIGGER IF EXISTS record_seq_delete;",
      "DROP TRIGGER IF EXISTS scope_usage_records_insert;",
      "DROP TRIGGER IF EXISTS scope_usage_records_update;",
      "DROP TRIGGER IF EXISTS scope_usage_records_delete;",
    ].join("\n"));

    // Quotas keep counting the logical JSON size, matching the old trigger's
    // LENGTH(value), so optimizing storage does not silently relax limits.
    db.exec("UPDATE records SET logical_bytes=LENGTH(value) WHERE logical_bytes IS NULL");

    const rows = db.prepare("SELECT rowid, collection, value FROM records").all() as Array<{ rowid: number; collection: string; value: unknown }>;
    const update = db.prepare("UPDATE records SET value=?, payload=?, payload_codec=? WHERE rowid=?");
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.value));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const encoded = encodeRecord(parsed as Record<string, unknown>, String(row.collection));
      if (!encoded.payload) continue;
      update.run(encoded.value, encoded.payload, encoded.payloadCodec, row.rowid);
    }

    db.exec(SCOPE_USAGE_DDL);
    db.exec(SCOPE_USAGE_TRIGGERS_WITH_LOGICAL);
    db.exec(DELTA_TRIGGERS);
    rebuildScopeUsageWithLogical(db);
  },
} satisfies Migration;
