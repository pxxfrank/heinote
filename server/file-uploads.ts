import type { Request, Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline, type Readable } from "node:stream";
import { z } from "zod";
import { downloadFileName, fileCategory, normalizeMediaType, validStoredFilePath, type FileCategory } from "../src/core/files.ts";
import type { StoredFile } from "../src/core/types.ts";
import {
  FileTooLargeError,
  fileUploadLimits,
  formatLimitLabel,
  fsyncFile,
  MAX_UPLOAD_PART_SIZE_BYTES,
  maxAttachmentBytes,
  MIN_UPLOAD_PART_SIZE_BYTES,
  type PreparedBlob,
} from "./files.ts";
import { externalScope } from "./mutation.ts";
import { fail, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

export const UPLOAD_SESSION_TTL_MS = 6 * 3600_000;
const STALE_TEMP_AGE_MS = 2 * 3600_000;
const UPLOAD_DISK_RESERVE_BYTES = 32 * 1024 * 1024;
const MAX_OPEN_UPLOAD_SESSIONS_PER_USER = 10;
const MAX_OPEN_UPLOAD_SESSIONS_GLOBAL = 40;
const UPLOAD_ID_RE = /^[a-f0-9-]{8,64}$/i;
const FORCE_DOWNLOAD_MIME = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

const pathSchema = z.string().min(1).max(320)
  .refine(
    (value) => validStoredFilePath(value) || (value.startsWith("chat/") && validStoredFilePath(`files/${value}`)),
    "附件路径无效：需以 files/ 开头；段内不能含 \\ : * ? \" < > | 或控制字符，不能以空格或点结尾，不能用 con、nul、com1 这类设备名。",
  );
const scopeParam = z.string().min(1).max(256);
const nameParam = z.string().trim().min(1).max(255);
const mediaTypeParam = z.string().trim().min(1).max(125);

export function safeUploadFileName(name: string): string {
  const sanitize = (value: string) => value.normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  const ext = /\.[^./]{1,10}$/.exec(name)?.[0] ?? "";
  const stem = sanitize(ext ? name.slice(0, -ext.length) : name) || "file";
  return `${stem}${ext}`.slice(-80);
}

export function generatedUploadPath(prefix: "agent" | "uploads", name: string): string {
  return `files/${prefix}/${randomUUID().replaceAll("-", "")}/${safeUploadFileName(name)}`;
}

interface UploadSessionMeta {
  id: string;
  userId: string;
  scope: string;
  externalScope: string;
  path: string;
  name: string;
  type: string;
  size: number;
  partSize: number;
  totalParts: number;
  createdAt: number;
  expiresAt: number;
}

export interface UploadSessionDto {
  id: string;
  scope: string;
  path: string;
  name: string;
  type: string;
  size: number;
  partSize: number;
  totalParts: number;
  receivedParts: number[];
  expiresAt: number;
}

function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return "invalid";
  const spec = trimmed.slice(6).trim();
  // Only handle single-range requests; multi-range falls back cleanly.
  if (!spec || spec.includes(",")) return "invalid";
  const dash = spec.indexOf("-");
  if (dash < 0) return "invalid";
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();
  if (size <= 0) return "invalid";
  if (!startRaw) {
    // Suffix range: bytes=-500
    if (!/^\d+$/.test(endRaw)) return "invalid";
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  if (!/^\d+$/.test(startRaw)) return "invalid";
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  if (!endRaw) return { start, end: size - 1 };
  if (!/^\d+$/.test(endRaw)) return "invalid";
  const end = Math.min(size - 1, Number(endRaw));
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  return { start, end };
}

/** Serves an immutable stored attachment with optional `?download=1`, optional
 *  `?name=...`, HTTP `Range` (`206 Partial Content`), `ETag` (`304`), and
 *  strict sandbox CSP. Shared across browser, public share, and Agent APIs. */
export function serveStoredFile(
  req: Request,
  res: Response,
  store: Store,
  scope: string,
  path: string,
  options: { immutable?: boolean; publicCache?: boolean; defaultName?: string } = {},
): void {
  const meta = store.files.stat(scope, path);
  if (!meta) fail(404, "附件不存在。", "not_found");

  const downloadQuery = typeof req.query.download === "string" ? req.query.download.toLowerCase() : "";
  const mimeLower = meta.type.split(";", 1)[0]!.trim().toLowerCase();
  const forceDownload = downloadQuery === "1" || downloadQuery === "true" || FORCE_DOWNLOAD_MIME.has(mimeLower);
  const requestedName = typeof req.query.name === "string"
    ? req.query.name.replace(/[\r\n\u0000-\u001f]/g, "").trim().slice(0, 255)
    : "";
  const filename = downloadFileName({
    name: requestedName || options.defaultName,
    path,
    type: meta.type,
  });

  const etag = `"${meta.hash}"`;
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", etag);
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (options.immutable === false) {
    res.setHeader("Cache-Control", "no-store");
  } else if (options.publicCache) {
    res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
  } else {
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  }
  res.setHeader(
    "Content-Disposition",
    `${forceDownload ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  );

  const rangeHeader = req.get("range");
  if (!rangeHeader && req.get("if-none-match") === etag) {
    res.status(304).end();
    return;
  }

  const range = parseByteRange(rangeHeader, meta.size);
  if (range === "invalid") {
    res.status(416);
    res.setHeader("Content-Range", `bytes */${meta.size}`);
    res.end();
    return;
  }

  if (range) {
    const file = store.files.read(scope, path, range);
    if (!file) fail(404, "附件不存在。", "not_found");
    res.status(206);
    res.setHeader("Content-Type", file.type);
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${file.size}`);
    res.setHeader("Content-Length", String(range.end - range.start + 1));
    pipeline(file.stream, res, (error) => { if (error) res.destroy(error); });
    return;
  }

  const file = store.files.read(scope, path);
  if (!file) fail(404, "附件不存在。", "not_found");
  res.setHeader("Content-Type", file.type);
  res.setHeader("Content-Length", String(file.size));
  pipeline(file.stream, res, (error) => { if (error) res.destroy(error); });
}

function quotaSubjectForScope(store: Store, who: Actor, scope: string): string {
  if (store.knowledgeBases.get(scope)) return `kb:${scope}`;
  if (scope.startsWith("user:")) return scope;
  const row = store.one("SELECT owner_id FROM spaces WHERE id=?", scope);
  return row ? `user:${String(row.owner_id)}` : `user:${who.user.id}`;
}

function summarizeOpenUploadSessions(
  store: Store,
  who: Actor,
  targetSubject: string,
): { userOpen: number; globalOpen: number; reservedForSubject: number } {
  const now = Date.now();
  let userOpen = 0;
  let globalOpen = 0;
  let reservedForSubject = 0;
  let entries;
  try {
    entries = readdirSync(store.files.uploadsDirectory, { withFileTypes: true });
  } catch {
    return { userOpen, globalOpen, reservedForSubject };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(store.files.uploadsDirectory, entry.name);
    const meta = readSessionMeta(store, entry.name);
    if (!meta || meta.expiresAt <= now) {
      if (meta && meta.expiresAt <= now) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      continue;
    }
    globalOpen += 1;
    if (meta.userId === who.user.id) userOpen += 1;
    const subject = quotaSubjectForScope(store, who, meta.scope);
    if (subject === targetSubject) reservedForSubject += meta.size;
  }
  return { userOpen, globalOpen, reservedForSubject };
}

/** Streams a direct PUT body directly to disk, then commits metadata & quota
 *  inside a short SQLite transaction. Cleans up any unreferenced blob if the
 *  transaction fails (e.g. quota exceeded or 409 path conflict). */
export async function streamDirectFileUpload(
  req: Request,
  store: Store,
  who: Actor,
  scope: string,
  path: string,
  type: string,
  options: { allowEmpty?: boolean; name?: string; auditToken?: boolean } = {},
): Promise<StoredFile> {
  req.setTimeout(0);
  const limit = maxAttachmentBytes();
  const declaredLength = Number(req.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    req.resume();
    fail(413, `附件不能超过 ${formatLimitLabel(limit)}。`, "too_large");
  }
  if (store.quotas && Number.isFinite(declaredLength) && declaredLength > 0) {
    const subject = quotaSubjectForScope(store, who, scope);
    const effective = store.quotas.effectiveLimit(subject);
    if (declaredLength > effective.limit) {
      req.resume();
      fail(413, `超出存储限额：单个文件大小已超过空间总限额。`, "quota_exceeded");
    }
    const { freeBytes } = store.quotas.diskUsage();
    if (freeBytes !== null && freeBytes < declaredLength + UPLOAD_DISK_RESERVE_BYTES) {
      req.resume();
      fail(507, "磁盘可用空间不足，无法完成上传。", "insufficient_storage");
    }
  }

  let prepared: PreparedBlob;
  try {
    prepared = await store.files.streamToTemp(req, limit);
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      fail(413, error.message, "too_large");
    }
    throw error;
  }

  if (!options.allowEmpty && prepared.size === 0) {
    rmSync(prepared.tempPath, { force: true });
    fail(400, "需要附件内容。", "bad_request");
  }

  const normalizedType = normalizeMediaType(type);
  const displayName = options.name ?? path.split("/").at(-1) ?? "file";
  try {
    return store.transaction((): StoredFile => {
      if (!store.files.writePrepared(scope, path, normalizedType, prepared)) {
        fail(409, "附件路径已存在。", "conflict");
      }
      const stored: StoredFile = {
        path,
        owner: who.user.id,
        ...(scope.startsWith("user:") ? {} : { space: scope }),
        name: displayName,
        size: prepared.size,
        type: normalizedType,
      };
      if (options.auditToken) {
        recordTokenEvent(store.db, who.tokenId, { action: "upload", pageId: path, pageTitle: displayName });
      }
      return stored;
    });
  } catch (error) {
    // If quota enforcement or conflict rolled back SQLite, unlink any newly
    // moved blob that has no surviving index row.
    store.files.unlinkIfUnreferenced(prepared.hash);
    throw error;
  }
}

/* ── Chunked upload sessions (for files larger than single-request threshold) ── */

const createSessionSchema = z.object({
  scope: scopeParam.default("personal"),
  path: pathSchema.optional(),
  name: nameParam.optional(),
  type: mediaTypeParam.optional().default("application/octet-stream"),
  size: z.number().int().min(1),
  partSize: z.number().int().min(MIN_UPLOAD_PART_SIZE_BYTES).max(MAX_UPLOAD_PART_SIZE_BYTES).optional(),
}).strict();

function sessionDir(store: Store, uploadId: string): string {
  if (!UPLOAD_ID_RE.test(uploadId)) fail(404, "上传会话不存在。", "not_found");
  return join(store.files.uploadsDirectory, uploadId);
}

function readSessionMeta(store: Store, uploadId: string): UploadSessionMeta | null {
  const dir = sessionDir(store, uploadId);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as UploadSessionMeta;
    if (!parsed || parsed.id !== uploadId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function receivedPartsOf(dir: string, totalParts: number): number[] {
  if (!existsSync(dir)) return [];
  const received: number[] = [];
  for (const name of readdirSync(dir)) {
    const match = /^part-(\d+)$/.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    if (Number.isInteger(index) && index >= 0 && index < totalParts) received.push(index);
  }
  received.sort((a, b) => a - b);
  return received;
}

function toSessionDto(dir: string, meta: UploadSessionMeta): UploadSessionDto {
  return {
    id: meta.id,
    scope: meta.externalScope,
    path: meta.path,
    name: meta.name,
    type: meta.type,
    size: meta.size,
    partSize: meta.partSize,
    totalParts: meta.totalParts,
    receivedParts: receivedPartsOf(dir, meta.totalParts),
    expiresAt: meta.expiresAt,
  };
}

function requireOwnedSession(store: Store, who: Actor, uploadId: string): { dir: string; meta: UploadSessionMeta } {
  const dir = sessionDir(store, uploadId);
  const meta = readSessionMeta(store, uploadId);
  if (!meta) fail(404, "上传会话不存在或已过期。", "not_found");
  if (meta.userId !== who.user.id) fail(403, "无权访问此上传会话。", "forbidden");
  if (meta.expiresAt < Date.now()) {
    rmSync(dir, { recursive: true, force: true });
    fail(410, "上传会话已过期，请重新上传。", "upload_expired");
  }
  // Re-verify write access to target scope (permissions may have changed).
  store.scope(who, meta.externalScope, true);
  return { dir, meta };
}

export function createFileUploadSession(
  store: Store,
  who: Actor,
  rawInput: unknown,
  pathPrefix: "agent" | "uploads" = "uploads",
): UploadSessionDto {
  const input = createSessionSchema.parse(rawInput);
  const scope = store.scope(who, input.scope, true);
  const limit = maxAttachmentBytes();
  if (input.size > limit) {
    fail(413, `附件不能超过 ${formatLimitLabel(limit)}。`, "too_large");
  }

  const subject = quotaSubjectForScope(store, who, scope);
  const open = summarizeOpenUploadSessions(store, who, subject);
  if (open.userOpen >= MAX_OPEN_UPLOAD_SESSIONS_PER_USER) {
    fail(429, `同时进行的上传会话过多（上限 ${MAX_OPEN_UPLOAD_SESSIONS_PER_USER} 个），请先完成或取消旧会话。`, "too_many_uploads");
  }
  if (open.globalOpen >= MAX_OPEN_UPLOAD_SESSIONS_GLOBAL) {
    fail(503, "当前站点上传会话已满，请稍后再试。", "too_many_uploads");
  }
  if (store.quotas) {
    const quota = store.quotas.quota(subject);
    if (quota.used + open.reservedForSubject + input.size > quota.limit) {
      fail(413, `超出存储限额：${store.quotas.describe(subject)} 剩余空间不足。`, "quota_exceeded");
    }
    const { freeBytes } = store.quotas.diskUsage();
    if (freeBytes !== null && freeBytes < input.size + UPLOAD_DISK_RESERVE_BYTES) {
      fail(507, "磁盘可用空间不足，无法接纳本次上传。", "insufficient_storage");
    }
  }

  const limits = fileUploadLimits();
  const partSize = input.partSize ?? limits.partSizeBytes;
  const totalParts = Math.ceil(input.size / partSize);
  const name = input.name ?? input.path?.split("/").at(-1) ?? "file";
  const path = input.path ?? generatedUploadPath(pathPrefix, name);
  const type = normalizeMediaType(input.type);
  const id = randomUUID();
  const now = Date.now();
  const meta: UploadSessionMeta = {
    id,
    userId: who.user.id,
    scope,
    externalScope: externalScope(scope),
    path,
    name,
    type,
    size: input.size,
    partSize,
    totalParts,
    createdAt: now,
    expiresAt: now + UPLOAD_SESSION_TTL_MS,
  };

  const dir = join(store.files.uploadsDirectory, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
  return toSessionDto(dir, meta);
}

export function getFileUploadSession(store: Store, who: Actor, uploadId: string): UploadSessionDto {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  return toSessionDto(dir, meta);
}

export async function uploadFilePart(
  store: Store,
  who: Actor,
  uploadId: string,
  partIndex: number,
  readable: Readable,
): Promise<{ id: string; index: number; size: number; receivedParts: number[] }> {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= meta.totalParts) {
    fail(400, `分片序号超出范围（0..${meta.totalParts - 1}）。`, "bad_request");
  }
  const expectedSize = partIndex === meta.totalParts - 1
    ? meta.size - partIndex * meta.partSize
    : meta.partSize;

  const tempPath = join(dir, `.part-${partIndex}-${randomUUID()}.tmp`);
  const finalPath = join(dir, `part-${partIndex}`);
  const out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
  let size = 0;
  try {
    for await (const rawChunk of readable) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      size += chunk.length;
      if (size > expectedSize) {
        fail(413, `分片 ${partIndex} 超出预期大小（${expectedSize} 字节）。`, "too_large");
      }
      if (!out.write(chunk)) {
        await new Promise<void>((resolveWrite, rejectWrite) => {
          const onDrain = () => { out.off("error", onErr); resolveWrite(); };
          const onErr = (err: Error) => { out.off("drain", onDrain); rejectWrite(err); };
          out.once("drain", onDrain);
          out.once("error", onErr);
        });
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    if (size !== expectedSize) {
      fail(400, `分片 ${partIndex} 大小不符：期望 ${expectedSize} 字节，实际 ${size} 字节。`, "bad_request");
    }
    fsyncFile(tempPath);
    renameSync(tempPath, finalPath);
    return { id: meta.id, index: partIndex, size, receivedParts: receivedPartsOf(dir, meta.totalParts) };
  } catch (error) {
    out.destroy();
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export async function completeFileUploadSession(
  store: Store,
  who: Actor,
  uploadId: string,
  options: { auditToken?: boolean } = {},
): Promise<StoredFile> {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  const missing: number[] = [];
  for (let i = 0; i < meta.totalParts; i += 1) {
    const partFile = join(dir, `part-${i}`);
    if (!existsSync(partFile)) {
      missing.push(i);
      continue;
    }
    const expected = i === meta.totalParts - 1 ? meta.size - i * meta.partSize : meta.partSize;
    if (statSync(partFile).size !== expected) missing.push(i);
  }
  if (missing.length) {
    fail(400, `尚有分片未完成上传：${missing.slice(0, 10).join(", ")}${missing.length > 10 ? "…" : ""}。`, "incomplete_upload");
  }

  const assembledPath = join(store.files.uploadsDirectory, `.assembled-${randomUUID()}.tmp`);
  const hash = createHash("sha256");
  let total = 0;
  const out = createWriteStream(assembledPath, { flags: "wx", mode: 0o600 });
  try {
    for (let i = 0; i < meta.totalParts; i += 1) {
      const partStream = createReadStream(join(dir, `part-${i}`));
      for await (const rawChunk of partStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        total += chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            const onDrain = () => { out.off("error", onErr); resolveWrite(); };
            const onErr = (err: Error) => { out.off("drain", onDrain); rejectWrite(err); };
            out.once("drain", onDrain);
            out.once("error", onErr);
          });
        }
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    if (total !== meta.size) {
      fail(400, "合并后文件大小与声明不符。", "bad_request");
    }
    fsyncFile(assembledPath);
  } catch (error) {
    out.destroy();
    rmSync(assembledPath, { force: true });
    throw error;
  }

  const prepared: PreparedBlob = { tempPath: assembledPath, size: total, hash: hash.digest("hex") };
  try {
    const stored = store.transaction((): StoredFile => {
      if (!store.files.writePrepared(meta.scope, meta.path, meta.type, prepared)) {
        fail(409, "附件路径已存在。", "conflict");
      }
      const record: StoredFile = {
        path: meta.path,
        owner: who.user.id,
        ...(meta.scope.startsWith("user:") ? {} : { space: meta.scope }),
        name: meta.name,
        size: prepared.size,
        type: meta.type,
      };
      if (options.auditToken) {
        recordTokenEvent(store.db, who.tokenId, { action: "upload", pageId: meta.path, pageTitle: meta.name });
      }
      return record;
    });
    rmSync(dir, { recursive: true, force: true });
    return stored;
  } catch (error) {
    store.files.unlinkIfUnreferenced(prepared.hash);
    throw error;
  }
}

export function abortFileUploadSession(store: Store, who: Actor, uploadId: string): boolean {
  const dir = sessionDir(store, uploadId);
  const meta = readSessionMeta(store, uploadId);
  if (!meta) return false;
  if (meta.userId !== who.user.id) fail(403, "无权取消此上传会话。", "forbidden");
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Sweeps expired chunked upload session directories and stale temp files. */
export function sweepUploadSessions(uploadsDirectory: string, nowMs = Date.now()): number {
  if (!existsSync(uploadsDirectory)) return 0;
  let removed = 0;
  for (const entry of readdirSync(uploadsDirectory, { withFileTypes: true })) {
    const full = join(uploadsDirectory, entry.name);
    try {
      if (entry.isDirectory()) {
        const metaPath = join(full, "meta.json");
        let expired = false;
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { expiresAt?: number };
            if (typeof meta.expiresAt === "number" && meta.expiresAt <= nowMs) expired = true;
          } catch {
            expired = true;
          }
        } else {
          const age = nowMs - statSync(full).mtimeMs;
          if (age >= STALE_TEMP_AGE_MS) expired = true;
        }
        if (expired) {
          rmSync(full, { recursive: true, force: true });
          removed += 1;
        }
      } else if (entry.name.startsWith(".")) {
        const age = nowMs - statSync(full).mtimeMs;
        if (age >= STALE_TEMP_AGE_MS) {
          rmSync(full, { force: true });
          removed += 1;
        }
      }
    } catch {
      // Ignore concurrent cleanup races.
    }
  }
  return removed;
}

/* ── Zero-copy cross-scope attachment cloning ──────────────────────────────── */

const cloneSchema = z.object({
  fromScope: scopeParam,
  fromPath: pathSchema,
  toScope: scopeParam,
  toPath: pathSchema.optional(),
}).strict();

export function cloneStoredFile(store: Store, who: Actor, rawInput: unknown): { ok: true; scope: string; path: string } {
  const input = cloneSchema.parse(rawInput);
  const fromScope = store.scope(who, input.fromScope, false);
  const toScope = store.scope(who, input.toScope, true);
  const targetPath = input.toPath ?? input.fromPath;
  store.transaction(() => {
    const result = store.files.clone(fromScope, input.fromPath, toScope, targetPath);
    if (result === "missing") fail(404, "源附件不存在。", "not_found");
    if (result === "conflict") fail(409, "目标附件路径已存在不同内容。", "conflict");
  });
  return { ok: true, scope: externalScope(toScope), path: targetPath };
}

/* ── Space attachment inventory & page reference reverse-lookup (M3) ──────── */

const listFilesQuerySchema = z.object({
  sort: z.enum(["size_desc", "created_desc"]).optional().default("size_desc"),
  category: z.enum(["all", "image", "pdf", "document", "media", "archive", "other"]).optional().default("all"),
  q: z.string().max(200).optional().default(""),
  offset: z.coerce.number().int().min(0).optional().default(0),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export interface ScopeFilePageRef {
  id: string;
  title: string;
  archived: boolean;
}

export interface ScopeFileItemDto {
  path: string;
  name: string;
  type: string;
  category: FileCategory;
  size: number;
  createdAt: string | null;
  pages: ScopeFilePageRef[];
  inChat: boolean;
  onlyInHistory: boolean;
}

export interface ScopeFileListDto {
  scope: string;
  totalCount: number;
  filteredCount: number;
  totalBytes: number;
  items: ScopeFileItemDto[];
  hasMore: boolean;
  nextOffset: number | null;
}

const FILE_PATH_RE = /"path":"((?:\\.|[^"\\])*)"/g;

function extractMentionedFileRefs(
  raw: unknown,
  onRef: (path: string, name?: string) => void,
): void {
  if (!raw || typeof raw !== "object") return;
  if (Array.isArray(raw)) {
    for (const item of raw) extractMentionedFileRefs(item, onRef);
    return;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.path === "string" && (obj.path.startsWith("files/") || obj.path.startsWith("chat/"))) {
    onRef(obj.path, typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined);
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") extractMentionedFileRefs(value, onRef);
  }
}

function pageTitleFromValue(value: Record<string, unknown>): string {
  if (typeof value.title === "string" && value.title.trim()) return value.title.trim();
  const runs = value.title_content;
  if (Array.isArray(runs)) {
    const joined = runs
      .map((run) => (run && typeof run === "object" && typeof (run as { text?: unknown }).text === "string" ? (run as { text: string }).text : ""))
      .join("")
      .trim();
    if (joined) return joined;
  }
  return "未命名页面";
}

function matchesCategoryFilter(category: FileCategory, filter: z.infer<typeof listFilesQuerySchema>["category"]): boolean {
  if (filter === "all") return true;
  if (filter === "image") return category === "image";
  if (filter === "pdf") return category === "pdf";
  if (filter === "document") return category === "pdf" || category === "document" || category === "spreadsheet" || category === "text" || category === "code";
  if (filter === "media") return category === "video" || category === "audio";
  if (filter === "archive") return category === "archive";
  return category === "other";
}

export function listScopeFiles(
  store: Store,
  who: Actor,
  requestedScope: string,
  rawQuery: unknown = {},
): ScopeFileListDto {
  const scope = store.scope(who, requestedScope, false);
  const query = listFilesQuerySchema.parse(rawQuery);
  const rows = store.all(
    "SELECT path, type, size, hash, created_at FROM files WHERE scope=?",
    scope,
  ).map((row) => ({
    path: String(row.path),
    type: String(row.type),
    size: Number(row.size),
    hash: String(row.hash),
    createdAt: row.created_at == null ? null : String(row.created_at),
  })).filter((row) => !row.path.endsWith(".page"));

  // Deduplicated storage bytes by content hash (matches server/quotas.ts).
  const hashBytes = new Map<string, number>();
  for (const row of rows) {
    if (!hashBytes.has(row.hash)) hashBytes.set(row.hash, row.size);
  }
  let totalBytes = 0;
  for (const size of hashBytes.values()) totalBytes += size;

  const knownPaths = new Set(rows.map((row) => row.path));
  const displayNames = new Map<string, string>();
  const pageRefs = new Map<string, Map<string, ScopeFilePageRef>>();
  const chatRefs = new Set<string>();
  const historyRefs = new Set<string>();

  const recordName = (path: string, name?: string) => {
    if (name && !displayNames.has(path)) displayNames.set(path, name);
  };
  const recordPageRef = (path: string, page: ScopeFilePageRef) => {
    let map = pageRefs.get(path);
    if (!map) { map = new Map(); pageRefs.set(path, map); }
    map.set(page.id, page);
  };

  if (rows.length) {
    // 1. Scan active pages in this scope.
    const pageMeta = new Map<string, ScopeFilePageRef>();
    for (const row of store.all("SELECT id, value, payload, payload_codec FROM records WHERE scope=? AND collection='pages'", scope)) {
      const pageId = String(row.id);
      try {
        const parsed = store.recordFromRow(row);
        const info: ScopeFilePageRef = {
          id: pageId,
          title: pageTitleFromValue(parsed),
          archived: Boolean(parsed.archived),
        };
        pageMeta.set(pageId, info);
        extractMentionedFileRefs(parsed, (path, name) => {
          if (!knownPaths.has(path)) return;
          recordName(path, name);
          recordPageRef(path, info);
        });
      } catch { /* ignore corrupt JSON */ }
    }

    // 2. Scan active blocks in this scope.
    for (const row of store.all("SELECT value, payload, payload_codec FROM records WHERE scope=? AND collection='blocks'", scope)) {
      try {
        const parsed = store.recordFromRow(row);
        const text = JSON.stringify(parsed);
        if (!text.includes("files/") && !text.includes("chat/")) continue;
        const pageId = typeof parsed.page === "string" ? parsed.page : "";
        const info = pageMeta.get(pageId);
        extractMentionedFileRefs(parsed, (path, name) => {
          if (!knownPaths.has(path)) return;
          recordName(path, name);
          if (info) recordPageRef(path, info);
        });
      } catch { /* ignore */ }
    }

    // 3. Scan page chat messages in this scope.
    const hasChat = Boolean(store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_messages'"));
    if (hasChat) {
      for (const row of store.all("SELECT page_id, attachments_json FROM page_messages WHERE scope=? AND attachments_json != '[]'", scope)) {
        const pageId = String(row.page_id);
        const info = pageMeta.get(pageId);
        try {
          const attachments = JSON.parse(String(row.attachments_json)) as unknown;
          extractMentionedFileRefs(attachments, (path, name) => {
            if (!knownPaths.has(path)) return;
            recordName(path, name);
            chatRefs.add(path);
            if (info) recordPageRef(path, info);
          });
        } catch { /* ignore */ }
      }
    }

    // 4. Scan historical version snapshots (reassembling multi-part payloads so
    //    escaped JSON inside `payload` and part boundaries are decoded cleanly).
    const versionGroups = new Map<string, Array<{ part: number; payload: string }>>();
    for (const row of store.all("SELECT value, payload, payload_codec FROM records WHERE scope=? AND collection='versions'", scope)) {
      try {
        const parsed = store.recordFromRow(row) as { page?: string; version?: string; generation?: string; part?: number; payload?: string };
        if (typeof parsed.payload !== "string") continue;
        const key = `${parsed.page ?? ""}\0${parsed.version ?? ""}\0${parsed.generation ?? ""}`;
        const list = versionGroups.get(key);
        if (list) list.push({ part: Number(parsed.part ?? 0), payload: parsed.payload });
        else versionGroups.set(key, [{ part: Number(parsed.part ?? 0), payload: parsed.payload }]);
      } catch {
        // Ignore malformed legacy version record.
      }
    }
    for (const parts of versionGroups.values()) {
      parts.sort((a, b) => a.part - b.part);
      const joined = parts.map((entry) => entry.payload).join("");
      if (!joined.includes("files/") && !joined.includes("chat/")) continue;
      FILE_PATH_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = FILE_PATH_RE.exec(joined)) !== null) {
        let candidate = match[1];
        if (candidate.includes("\\")) {
          try { candidate = JSON.parse(`"${candidate}"`) as string; } catch { /* keep raw */ }
        }
        if (knownPaths.has(candidate)) historyRefs.add(candidate);
      }
    }
  }

  const needle = query.q.trim().toLowerCase();
  const mapped: ScopeFileItemDto[] = rows.map((row) => {
    const name = displayNames.get(row.path) ?? row.path.split("/").at(-1) ?? "file";
    const category = fileCategory({ name, path: row.path, type: row.type });
    const pages = [...(pageRefs.get(row.path)?.values() ?? [])];
    const inChat = chatRefs.has(row.path);
    const onlyInHistory = pages.length === 0 && !inChat && historyRefs.has(row.path);
    return {
      path: row.path,
      name,
      type: row.type,
      category,
      size: row.size,
      createdAt: row.createdAt,
      pages,
      inChat,
      onlyInHistory,
    };
  });

  const filtered = mapped.filter((item) => {
    if (!matchesCategoryFilter(item.category, query.category)) return false;
    if (needle && !item.name.toLowerCase().includes(needle) && !item.path.toLowerCase().includes(needle)) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (query.sort === "created_desc") {
      return (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.size - a.size || a.path.localeCompare(b.path);
    }
    return b.size - a.size || (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.path.localeCompare(b.path);
  });

  const pageSlice = filtered.slice(query.offset, query.offset + query.limit);
  const hasMore = query.offset + pageSlice.length < filtered.length;

  return {
    scope: externalScope(scope),
    totalCount: mapped.length,
    filteredCount: filtered.length,
    totalBytes,
    items: pageSlice,
    hasMore,
    nextOffset: hasMore ? query.offset + pageSlice.length : null,
  };
}
