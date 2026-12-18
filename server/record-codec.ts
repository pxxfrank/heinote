import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";

/** Fields SQL filters, indexes, and retention queries read straight from the
 *  JSON row. Everything else can live in the compressed payload and is merged
 *  back before any application code sees the record. Keep this list aligned
 *  with the JSON-extraction expressions in server code. */
export const RECORD_QUERY_FIELDS: ReadonlySet<string> = new Set([
  "archived",
  "completed_at",
  "created_at",
  "kind",
  "page",
  "parent_id",
  "pinned",
  "purging",
  "share_space_id",
  "shelved",
  "source_block_id",
  "updated_at",
  "version",
]);

export type RecordStorageCodec = "br" | "zstd";

export interface EncodedRecord {
  /** JSON holding the SQL-visible fields, or the complete record when
   *  compression would not make it smaller. */
  value: string;
  payload: Buffer | null;
  payloadCodec: RecordStorageCodec | null;
  /** The full pre-split JSON. Quotas continue to count logical content, not
   *  the smaller on-disk form, so compression never silently raises a limit. */
  original: string;
}

/** Most records, including 12 KB history parts, stay on fast zstd. Only
 *  very large payloads (app sources, big tables) use the slower brotli
 *  encoder where its extra ratio is worth the migration/write cost. */
const BROTLI_MIN_BYTES = 65536;
/** Don't pay a decompression for a handful of saved bytes. Small metadata
 *  rows stay inline; substantial text and history snapshots still shrink
 *  heavily. Pages are queried across a whole vault (page lists, database
 *  rows), so only compress a page when the saving is clearly worthwhile. */
const MIN_SAVED_BYTES = 96;
const MIN_SAVED_PAGE_BYTES = 256;

const compress = (raw: Buffer, codec: RecordStorageCodec): Buffer =>
  codec === "br"
    ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
    : zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });

const decompress = (payload: Buffer, codec: RecordStorageCodec): Buffer =>
  codec === "br" ? brotliDecompressSync(payload) : zstdDecompressSync(payload);

/** Split a record into the tiny queryable JSON and a compressed payload.
 *  The original JSON is kept whenever splitting would not be meaningfully
 *  smaller, so small records never pay a decompression cost for nothing. */
export function encodeRecord(record: Record<string, unknown>, collection = ""): EncodedRecord {
  const original = JSON.stringify(record);
  const originalBytes = Buffer.byteLength(original);
  const meta: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (RECORD_QUERY_FIELDS.has(key)) meta[key] = value;
    else rest[key] = value;
  }
  if (!Object.keys(rest).length) {
    return { value: original, payload: null, payloadCodec: null, original };
  }
  const raw = Buffer.from(JSON.stringify(rest));
  const minSaved = collection === "pages" ? MIN_SAVED_PAGE_BYTES : MIN_SAVED_BYTES;
  // The maximum possible saving is bounded by the removed JSON; skip the
  // compression work for rows that can never clear the threshold.
  if (raw.length < minSaved) {
    return { value: original, payload: null, payloadCodec: null, original };
  }
  const codec: RecordStorageCodec = raw.length >= BROTLI_MIN_BYTES ? "br" : "zstd";
  let payload: Buffer;
  try {
    payload = compress(raw, codec);
  } catch {
    return { value: original, payload: null, payloadCodec: null, original };
  }
  const metaText = JSON.stringify(meta);
  if (originalBytes - (Buffer.byteLength(metaText) + payload.length) < minSaved) {
    return { value: original, payload: null, payloadCodec: null, original };
  }
  return { value: metaText, payload, payloadCodec: codec, original };
}

/** Rebuild the full record from the row's JSON and optional compressed
 *  payload. Uncompressed rows read exactly as before. */
export function decodeRecord(value: unknown, payload: unknown, payloadCodec: unknown): Record<string, unknown> {
  const valueText = typeof value === "string" ? value : value == null ? "{}" : String(value);
  if (payload == null || payloadCodec == null) return JSON.parse(valueText) as Record<string, unknown>;
  const bytes = Buffer.isBuffer(payload)
    ? payload
    : payload instanceof Uint8Array
      ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
      : Buffer.from(String(payload));
  const codec: RecordStorageCodec = payloadCodec === "br" ? "br" : "zstd";
  const restText = decompress(bytes, codec).toString("utf8").trim();
  const metaText = valueText.trim();
  // Both halves are compact JSON objects. Splice their braces and parse once:
  // hydration costs one JSON.parse, not one per half plus an object merge.
  if (!metaText.startsWith("{") || !metaText.endsWith("}") || !restText.startsWith("{") || !restText.endsWith("}")) {
    return { ...(JSON.parse(metaText) as Record<string, unknown>), ...(JSON.parse(restText) as Record<string, unknown>) };
  }
  if (metaText === "{}") return JSON.parse(restText) as Record<string, unknown>;
  if (restText === "{}") return JSON.parse(metaText) as Record<string, unknown>;
  return JSON.parse(`${metaText.slice(0, -1)},${restText.slice(1)}`) as Record<string, unknown>;
}
