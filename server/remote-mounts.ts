import type { IncomingMessage } from "node:http";
import type { Express, Request } from "express";
import { z } from "zod";
import type { SpaceRole, SpaceSummary } from "../src/core/types.ts";
import { spaceSummary } from "./knowledge-bases.ts";
import { parseHttpOrigin, upsertPeerUser, verifyPeerAssertion } from "./peer-auth.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { fail, hash, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";
import { transferPageTree } from "./tree-transfer.ts";
import type { SocketCredentials } from "./collaboration-socket.ts";

/** ITEM-89: Cross-instance remote space / knowledge base / database mounting.
 *
 *  Zero server-to-server HTTP calls:
 *  - Instance B (host) remains the single source of truth for space content,
 *    OT collaboration, permissions, and attachments.
 *  - Instance B issues space-scoped, origin-bound `hm_` mount grants after an
 *    offline-verified Ed25519 Browser Messenger handshake (reusing ITEM-86).
 *  - Instance A (mounter) stores only lightweight `remote_mounts` pointers;
 *    A's browser connects directly to B with Bearer `hm_` auth + short-lived
 *    WS/media tickets. */

export const MOUNT_TOKEN_PREFIX = "hm_";
const MOUNT_BROWSER_COOKIE = "notes_mount_browser";
const FLOW_TTL_MS = 10 * 60 * 1000;
const REQUEST_TTL_MS = 14 * 86_400_000;
const WS_TICKET_TTL_MS = 2 * 60 * 1000;
const MEDIA_TICKET_TTL_MS = 15 * 60 * 1000;
const MAX_FLOWS = 1000;
const MAX_TICKETS = 20_000;

export type MountSpaceKind = "knowledge_base" | "database" | "space";

export interface MountLinkDto {
  id: string;
  token: string;
  spaceId: string;
  rootPageId: string | null;
  spaceName: string;
  spaceKind: MountSpaceKind;
  defaultRole: "editor" | "viewer";
  requireApproval: boolean;
  allowAgent: boolean;
  enabled: boolean;
  mountPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface MountGrantDto {
  id: string;
  spaceId: string;
  userId: string;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  peerOrigin: string;
  role: SpaceRole;
  allowAgent: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MountJoinRequestDto {
  id: string;
  linkId: string;
  spaceId: string;
  spaceName: string;
  spaceKind: MountSpaceKind;
  peerOrigin: string;
  requester: {
    id: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
  };
  note: string;
  createdAt: string;
  expiresAt: string;
}

export interface RemoteMountRecordDto {
  id: string;
  remoteOrigin: string;
  remoteSpaceId: string;
  remoteRootPageId: string | null;
  spaceName: string;
  spaceKind: MountSpaceKind;
  remoteRole: SpaceRole;
  remoteUserId: string;
  allowAgent: boolean;
  createdAt: string;
  updatedAt: string;
  mountToken?: string;
}

interface PendingMountFlow {
  browserHash: string;
  aud: string;
  peerOrigin: string;
  linkToken: string;
  note: string;
  expires: number;
}

interface MountTicketEntry {
  kind: "ws" | "media";
  grantId: string;
  spaceId: string;
  userId: string;
  peerOrigin: string;
  expires: number;
  used?: boolean;
}

export interface RemoteMountsContext {
  store: Store;
  actor: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  publicUrl?: string;
  secure: boolean;
  now?: () => number;
}

export interface RemoteMountsManager {
  isMountTokenHeader(authHeader: string | undefined): boolean;
  isAllowedCorsOrigin(origin: string | undefined): boolean;
  isMountAccessiblePath(path: string, method: string): boolean;
  resolveMountActor(req: Request): Actor | undefined;
  resolveMountSocketCredentials(req: IncomingMessage): SocketCredentials | undefined;
  resolveMountSocketActor(creds: SocketCredentials): Actor;
  revokeGrantsForMember(spaceId: string, userId: string): void;
  revokeGrantsForSpace(spaceId: string): void;
  attach(app: Express): void;
}

const nowIso = (ts: number) => new Date(ts).toISOString();

const mountCookieValue = (req: Request): string | undefined =>
  /(?:^|;\s*)notes_mount_browser=([A-Za-z0-9_-]{20,128})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];

const upsertMountLinkSchema = z.object({
  spaceId: z.string().trim().min(1).max(256).optional(),
  pageId: z.string().trim().min(1).max(256).optional(),
  defaultRole: z.enum(["editor", "viewer"]).optional(),
  requireApproval: z.boolean().optional(),
  allowAgent: z.boolean().optional(),
  enabled: z.boolean().optional(),
  rotateToken: z.boolean().optional(),
}).strict().refine((v) => Boolean(v.spaceId || v.pageId), "请提供 spaceId 或 pageId。");

const mountStartSchema = z.object({
  linkToken: z.string().trim().min(8).max(128),
  peerUrl: z.string().trim().min(1).max(512),
  note: z.string().trim().max(200).optional().default(""),
}).strict();

const mountCompleteSchema = z.object({
  assertion: z.string().trim().min(32).max(120_000),
}).strict();

const resolveMountJoinSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  role: z.enum(["editor", "viewer"]).optional().default("editor"),
}).strict();

const saveRemoteMountSchema = z.object({
  remoteOrigin: z.string().trim().min(1).max(512),
  remoteSpaceId: z.string().trim().min(1).max(256),
  remoteRootPageId: z.string().trim().min(1).max(256).nullable().optional(),
  spaceName: z.string().trim().min(1).max(200),
  spaceKind: z.enum(["knowledge_base", "database", "space"]).default("space"),
  remoteRole: z.enum(["owner", "admin", "editor", "viewer"]).default("editor"),
  remoteUserId: z.string().trim().min(1).max(256),
  mountToken: z.string().trim().min(16).max(256),
  allowAgent: z.boolean().optional().default(false),
}).strict();

const patchRemoteMountSchema = z.object({
  spaceName: z.string().trim().min(1).max(200).optional(),
  remoteRole: z.enum(["owner", "admin", "editor", "viewer"]).optional(),
  remoteRootPageId: z.string().trim().min(1).max(256).nullable().optional(),
  spaceKind: z.enum(["knowledge_base", "database", "space"]).optional(),
  allowAgent: z.boolean().optional(),
}).strict();

const revokeSelfSchema = z.object({
  leave: z.boolean().optional().default(true),
}).strict();

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

const isMediaTicketPath = (path: string, method: string): boolean => {
  if (method !== "GET" && method !== "HEAD") return false;
  if (/^\/api\/files\/[^/]+\/?$/.test(path)) return true;
  if (/^\/api\/account\/avatars\/[^/]+\/[^/]+\/?$/.test(path)) return true;
  if (/^\/api\/tokens\/[^/]+\/avatar\/[^/]+\/?$/.test(path)) return true;
  return false;
};

/** Strict route allowlist for `hm_` cross-instance mount tokens.
 *  Never grants access to admin, account settings, auth, tokens, shares,
 *  KB admin mutations, memos, todos, imports, or other spaces. */
export function isMountAccessiblePath(path: string, method: string): boolean {
  const m = method.toUpperCase();
  if (path === "/api/mount/bootstrap" && m === "GET") return true;
  if ((path === "/api/mount/ticket" || path === "/api/mount/revoke") && m === "POST") return true;
  if (path === "/api/records/locate" && m === "GET") return true;
  if (path === "/api/records/batch" && m === "POST") return true;
  if (/^\/api\/records\/[^/]+\/[^/]+\/?$/.test(path) && m === "GET") return true;
  if (/^\/api\/records\/[^/]+\/[^/]+\/[^/]+\/?$/.test(path) && m === "POST") return true;
  if (/^\/api\/collaboration\/[^/]+\/[^/]+(?:\/ops)?\/?$/.test(path) && m === "GET") return true;
  if (/^\/api\/pages\/[^/]+\/purge\/?$/.test(path) && m === "POST") return true;
  if (/^\/api\/spaces\/[^/]+\/roster\/?$/.test(path) && m === "GET") return true;
  if (/^\/api\/spaces\/[^/]+\/presence\/?$/.test(path) && (m === "GET" || m === "POST")) return true;
  if (/^\/api\/spaces\/[^/]+\/leave\/?$/.test(path) && m === "POST") return true;
  if (/^\/api\/files\/uploads(?:\/[^/]+(?:\/(?:parts\/\d+|complete))?)?\/?$/.test(path)) return true;
  if (path === "/api/files/clone" && m === "POST") return true;
  if (/^\/api\/files\/[^/]+\/list\/?$/.test(path) && m === "GET") return true;
  if (/^\/api\/files\/[^/]+\/?$/.test(path) && (m === "GET" || m === "PUT" || m === "HEAD")) return true;
  if (/^\/api\/account\/avatars\/[^/]+\/[^/]+\/?$/.test(path) && (m === "GET" || m === "HEAD")) return true;
  if (/^\/api\/tokens\/[^/]+\/avatar\/[^/]+\/?$/.test(path) && (m === "GET" || m === "HEAD")) return true;
  if (/^\/api\/v1\/pages\/[^/]+(?:\/.*)?$/.test(path)) return true;
  if (/^\/api\/v1\/databases\/[^/]+(?:\/.*)?$/.test(path)) return true;
  if (path === "/api/v1/search" && m === "GET") return true;
  if (path === "/api/v1/agents" && m === "GET") return true;
  if (path === "/api/v1/chat/unread" && m === "GET") return true;
  if (/^\/api\/v1\/files(?:\/.*)?$/.test(path)) return true;
  return false;
}

function detectSpaceKindAndRoot(store: Store, spaceId: string): { spaceKind: MountSpaceKind; rootPageId: string | null; spaceName: string } {
  const space = store.one("SELECT name FROM spaces WHERE id=?", spaceId);
  const spaceName = space ? String(space.name) : "共享空间";
  const kb = store.knowledgeBases.get(spaceId);
  if (kb) {
    return { spaceKind: "knowledge_base", rootPageId: kb.homePageId, spaceName };
  }
  const rows = store.all(
    "SELECT id, value, payload, payload_codec FROM records WHERE scope=? AND collection='pages' ORDER BY id ASC",
    spaceId,
  );
  const roots: Array<{ id: string; kind: string; title: string; archived: boolean }> = [];
  for (const row of rows) {
    try {
      const value = store.recordFromRow(row);
      if (value.share_space_id === spaceId) {
        roots.push({
          id: String(row.id),
          kind: String(value.kind ?? "document"),
          title: String(value.title ?? "").trim(),
          archived: Boolean(value.archived_at),
        });
      }
    } catch { /* ignore malformed */ }
  }
  const primary = roots.find((r) => !r.archived) ?? roots[0];
  if (primary) {
    return {
      spaceKind: primary.kind === "database" ? "database" : "space",
      rootPageId: primary.id,
      spaceName: primary.title || spaceName,
    };
  }
  return { spaceKind: "space", rootPageId: null, spaceName };
}

function mapLinkRow(store: Store, row: Row): MountLinkDto {
  const spaceId = String(row.space_id);
  const detected = detectSpaceKindAndRoot(store, spaceId);
  const spaceKind = (String(row.space_kind || detected.spaceKind) as MountSpaceKind);
  const rootPageId = row.root_page_id ? String(row.root_page_id) : detected.rootPageId;
  const token = String(row.token);
  return {
    id: String(row.id),
    token,
    spaceId,
    rootPageId,
    spaceName: detected.spaceName,
    spaceKind,
    defaultRole: row.default_role === "viewer" ? "viewer" : "editor",
    requireApproval: Number(row.require_approval) !== 0,
    allowAgent: Number(row.allow_agent) !== 0,
    enabled: Number(row.enabled) !== 0,
    mountPath: `/m/${token}`,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRemoteMountRow(row: Row, includeToken: boolean): RemoteMountRecordDto {
  const base: RemoteMountRecordDto = {
    id: String(row.id),
    remoteOrigin: String(row.remote_origin),
    remoteSpaceId: String(row.remote_space_id),
    remoteRootPageId: row.remote_root_page_id ? String(row.remote_root_page_id) : null,
    spaceName: String(row.space_name),
    spaceKind: (String(row.space_kind) as MountSpaceKind),
    remoteRole: String(row.remote_role) as SpaceRole,
    remoteUserId: String(row.remote_user_id),
    allowAgent: Number(row.allow_agent) !== 0,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  if (includeToken) base.mountToken = String(row.mount_token);
  return base;
}

export function createRemoteMounts(ctx: RemoteMountsContext): RemoteMountsManager {
  const { store } = ctx;
  const now = ctx.now ?? Date.now;
  const flows = new Map<string, PendingMountFlow>();
  const tickets = new Map<string, MountTicketEntry>();
  const startLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 40 });
  const completeLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 40 });

  const selfOrigin = (req: Request): string =>
    ctx.publicUrl ? new URL(ctx.publicUrl).origin : `${req.protocol}://${req.get("host")}`;

  const requireBrowserUser = (req: Request): User => {
    if (req.headers.authorization) fail(403, "此操作仅支持浏览器登录会话。", "forbidden");
    const user = ctx.sessionUser(req);
    if (!user) fail(401, "请先登录。", "unauthorized");
    return user;
  };

  const pruneFlows = () => {
    const ts = now();
    for (const [k, flow] of flows) {
      if (flow.expires <= ts) flows.delete(k);
    }
  };

  const pruneTickets = () => {
    const ts = now();
    for (const [k, entry] of tickets) {
      if (entry.expires <= ts || entry.used) tickets.delete(k);
    }
  };

  const clearTicketsForGrant = (grantId: string) => {
    for (const [k, entry] of tickets) {
      if (entry.grantId === grantId) tickets.delete(k);
    }
  };

  const clearTicketsForMember = (spaceId: string, userId: string) => {
    for (const [k, entry] of tickets) {
      if (entry.spaceId === spaceId && entry.userId === userId) tickets.delete(k);
    }
  };

  const mintTickets = (grant: { id: string; spaceId: string; userId: string; peerOrigin: string }) => {
    pruneTickets();
    if (tickets.size >= MAX_TICKETS) {
      const drop = tickets.size - MAX_TICKETS + 2;
      let removed = 0;
      for (const key of tickets.keys()) {
        tickets.delete(key);
        removed += 1;
        if (removed >= drop) break;
      }
    }
    const ts = now();
    const wsTicket = secret();
    const mediaTicket = secret();
    tickets.set(hash(wsTicket), {
      kind: "ws",
      grantId: grant.id,
      spaceId: grant.spaceId,
      userId: grant.userId,
      peerOrigin: grant.peerOrigin,
      expires: ts + WS_TICKET_TTL_MS,
    });
    const mediaExpires = ts + MEDIA_TICKET_TTL_MS;
    tickets.set(hash(mediaTicket), {
      kind: "media",
      grantId: grant.id,
      spaceId: grant.spaceId,
      userId: grant.userId,
      peerOrigin: grant.peerOrigin,
      expires: mediaExpires,
    });
    return { wsTicket, mediaTicket, expiresAt: nowIso(mediaExpires) };
  };

  const loadActiveGrantById = (grantId: string): { id: string; spaceId: string; userId: string; peerOrigin: string; role: SpaceRole; allowAgent: boolean } | undefined => {
    const row = store.one(
      `SELECT g.id, g.space_id, g.user_id, g.peer_origin, g.allow_agent, m.role
       FROM mount_grants g
       JOIN members m ON m.space_id = g.space_id AND m.user_id = g.user_id
       WHERE g.id=? AND g.revoked_at IS NULL`,
      grantId,
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      spaceId: String(row.space_id),
      userId: String(row.user_id),
      peerOrigin: String(row.peer_origin),
      role: String(row.role) as SpaceRole,
      allowAgent: Number(row.allow_agent) !== 0,
    };
  };

  const loadActiveGrantByToken = (rawToken: string): { id: string; spaceId: string; userId: string; peerOrigin: string; role: SpaceRole; allowAgent: boolean } | undefined => {
    const row = store.one(
      `SELECT g.id, g.space_id, g.user_id, g.peer_origin, g.allow_agent, m.role
       FROM mount_grants g
       JOIN members m ON m.space_id = g.space_id AND m.user_id = g.user_id
       WHERE g.token_hash=? AND g.revoked_at IS NULL`,
      hash(rawToken),
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      spaceId: String(row.space_id),
      userId: String(row.user_id),
      peerOrigin: String(row.peer_origin),
      role: String(row.role) as SpaceRole,
      allowAgent: Number(row.allow_agent) !== 0,
    };
  };

  const buildMountActor = (grant: { id: string; spaceId: string; userId: string; peerOrigin: string; role: SpaceRole }, readOnlyOverride = false): Actor => {
    const user = store.userById(grant.userId);
    if (!user) fail(401, "挂载身份不存在。", "unauthorized");
    if (store.isUserDisabled(user.id)) fail(403, "此账号已被管理员停用。", "account_disabled");
    const access: "read" | "write" = readOnlyOverride || grant.role === "viewer" ? "read" : "write";
    return {
      user,
      tokenAccess: access,
      tokenAllowedScopes: [grant.spaceId],
      mountGrantId: grant.id,
      mountSpaceId: grant.spaceId,
      mountPeerOrigin: grant.peerOrigin,
    };
  };

  const isMountTokenHeader = (authHeader: string | undefined): boolean => {
    if (!authHeader) return false;
    const match = /^Bearer (.+)$/.exec(authHeader);
    return Boolean(match?.[1]?.startsWith(MOUNT_TOKEN_PREFIX));
  };

  const isAllowedCorsOrigin = (origin: string | undefined): boolean => {
    if (!origin) return false;
    // Allow known peer origins (including recently revoked grants) to read CORS
    // error responses such as 401 mount_revoked rather than opaque network errors.
    return Boolean(store.one("SELECT 1 FROM mount_grants WHERE peer_origin=? LIMIT 1", origin));
  };

  const resolveMountActor = (req: Request): Actor | undefined => {
    if (req.headers.authorization && isMountTokenHeader(req.headers.authorization)) {
      const rawToken = /^Bearer (.+)$/.exec(req.headers.authorization)?.[1] ?? "";
      const grant = loadActiveGrantByToken(rawToken);
      if (!grant) fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
      const reqOrigin = req.get("origin");
      if (reqOrigin && reqOrigin !== grant.peerOrigin) {
        fail(403, "挂载来源站点与授权来源不匹配。", "origin_mismatch");
      }
      if (!isMountAccessiblePath(req.path, req.method)) {
        fail(403, "远程挂载凭证不可访问此接口。", "forbidden");
      }
      store.db.prepare("UPDATE mount_grants SET last_used_at=? WHERE id=?").run(nowIso(now()), grant.id);
      return buildMountActor(grant);
    }

    const rawTicket = typeof req.query.mount_ticket === "string" ? req.query.mount_ticket.trim() : "";
    if (rawTicket && isMediaTicketPath(req.path, req.method)) {
      const entry = tickets.get(hash(rawTicket));
      if (!entry || entry.kind !== "media" || entry.expires <= now()) {
        fail(401, "媒体访问票据已过期。", "mount_ticket_expired");
      }
      const reqOrigin = req.get("origin");
      if (reqOrigin && reqOrigin !== entry.peerOrigin) {
        fail(403, "媒体票据来源不匹配。", "origin_mismatch");
      }
      const grant = loadActiveGrantById(entry.grantId);
      if (!grant) {
        clearTicketsForGrant(entry.grantId);
        fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
      }
      return buildMountActor(grant, true);
    }

    return undefined;
  };

  const resolveMountSocketCredentials = (req: IncomingMessage): SocketCredentials | undefined => {
    const rawUrl = req.url ?? "";
    const parsedUrl = new URL(rawUrl, "http://localhost");
    const rawTicket = parsedUrl.searchParams.get("mount_ticket")?.trim();
    if (!rawTicket) return undefined;
    const key = hash(rawTicket);
    const entry = tickets.get(key);
    if (!entry || entry.kind !== "ws" || entry.used || entry.expires <= now()) {
      fail(401, "实时连接票据无效或已过期。", "mount_ticket_expired");
    }
    entry.used = true;
    tickets.delete(key);
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (reqOrigin && reqOrigin !== entry.peerOrigin) {
      fail(403, "实时连接来源与挂载授权不匹配。", "origin_mismatch");
    }
    const grant = loadActiveGrantById(entry.grantId);
    if (!grant) {
      clearTicketsForGrant(entry.grantId);
      fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
    }
    return {
      userId: grant.userId,
      mountGrantId: grant.id,
      mountSpaceId: grant.spaceId,
      mountPeerOrigin: grant.peerOrigin,
    };
  };

  const resolveMountSocketActor = (creds: SocketCredentials): Actor => {
    if (!creds.mountGrantId) fail(401, "挂载实时会话无效。", "unauthorized");
    const grant = loadActiveGrantById(creds.mountGrantId);
    if (!grant) {
      clearTicketsForGrant(creds.mountGrantId);
      fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
    }
    return buildMountActor(grant);
  };

  const revokeGrantsForMember = (spaceId: string, userId: string): void => {
    const ts = nowIso(now());
    store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND revoked_at IS NULL").run(ts, spaceId, userId);
    clearTicketsForMember(spaceId, userId);
  };

  const revokeGrantsForSpace = (spaceId: string): void => {
    const ts = nowIso(now());
    const grants = store.all("SELECT id, user_id FROM mount_grants WHERE space_id=? AND revoked_at IS NULL", spaceId);
    store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND revoked_at IS NULL").run(ts, spaceId);
    for (const row of grants) {
      clearTicketsForGrant(String(row.id));
    }
    store.collaboration.notifyPermissionChange({ scope: spaceId });
  };

  const listGrantsForSpace = (spaceId: string): MountGrantDto[] => {
    const rows = store.all(
      `SELECT g.id, g.space_id, g.user_id, g.peer_origin, g.allow_agent, g.created_at, g.last_used_at, m.role
       FROM mount_grants g
       JOIN members m ON m.space_id = g.space_id AND m.user_id = g.user_id
       WHERE g.space_id=? AND g.revoked_at IS NULL
       ORDER BY g.created_at DESC`,
      spaceId,
    );
    const out: MountGrantDto[] = [];
    for (const row of rows) {
      const user = store.userById(String(row.user_id));
      if (!user) continue;
      out.push({
        id: String(row.id),
        spaceId: String(row.space_id),
        userId: user.id,
        handle: user.handle,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl ?? null,
        peerOrigin: String(row.peer_origin),
        role: String(row.role) as SpaceRole,
        allowAgent: Number(row.allow_agent) !== 0,
        createdAt: String(row.created_at),
        lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      });
    }
    return out;
  };

  const listPendingRequestsForOwner = (ownerId: string, spaceId?: string): MountJoinRequestDto[] => {
    const ts = now();
    const rows = spaceId
      ? store.all(
          `SELECT r.* FROM mount_join_requests r
           JOIN space_mount_links l ON l.id = r.link_id
           WHERE r.space_id=? AND r.status='pending' AND r.expires>? AND l.enabled=1
           ORDER BY r.created_at DESC`,
          spaceId,
          ts,
        )
      : store.all(
          `SELECT r.* FROM mount_join_requests r
           JOIN space_mount_links l ON l.id = r.link_id
           JOIN members m ON m.space_id = r.space_id AND m.user_id=? AND m.role IN ('owner', 'admin')
           WHERE r.status='pending' AND r.expires>? AND l.enabled=1
           ORDER BY r.created_at DESC`,
          ownerId,
          ts,
        );
    const result: MountJoinRequestDto[] = [];
    for (const row of rows) {
      const requester = store.userById(String(row.requester_id));
      if (!requester) continue;
      const detected = detectSpaceKindAndRoot(store, String(row.space_id));
      result.push({
        id: String(row.id),
        linkId: String(row.link_id),
        spaceId: String(row.space_id),
        spaceName: detected.spaceName,
        spaceKind: detected.spaceKind,
        peerOrigin: String(row.peer_origin),
        requester: {
          id: requester.id,
          handle: requester.handle,
          displayName: requester.displayName,
          avatarUrl: requester.avatarUrl ?? null,
        },
        note: String(row.note ?? ""),
        createdAt: String(row.created_at),
        expiresAt: nowIso(Number(row.expires)),
      });
    }
    return result;
  };

  const issueGrantForMember = (
    link: Row,
    userId: string,
    peerOrigin: string,
    pubKeyHash: string,
    role: SpaceRole,
    selfOriginUrl: string,
  ) => {
    const spaceId = String(link.space_id);
    const grantId = id();
    const rawToken = `${MOUNT_TOKEN_PREFIX}${secret()}`;
    const ts = nowIso(now());
    const allowAgent = Number(link.allow_agent ?? 0) !== 0;

    store.transaction(() => {
      const prior = store.all(
        "SELECT id FROM mount_grants WHERE space_id=? AND user_id=? AND peer_origin=? AND revoked_at IS NULL",
        spaceId,
        userId,
        peerOrigin,
      );
      if (prior.length) {
        store.db.prepare(
          "UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND peer_origin=? AND revoked_at IS NULL",
        ).run(ts, spaceId, userId, peerOrigin);
        for (const p of prior) clearTicketsForGrant(String(p.id));
      }
      store.db.prepare(
        `INSERT INTO mount_grants(id, token_hash, link_id, space_id, user_id, peer_origin, peer_public_key_hash, allow_agent, created_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(grantId, hash(rawToken), String(link.id), spaceId, userId, peerOrigin, pubKeyHash, allowAgent ? 1 : 0, ts);
      store.db.prepare(
        `UPDATE mount_join_requests
         SET status='approved', granted_role=?, resolved_at=?
         WHERE space_id=? AND requester_id=? AND status='pending'`,
      ).run(role === "viewer" ? "viewer" : "editor", ts, spaceId, userId);
    });

    const detected = detectSpaceKindAndRoot(store, spaceId);
    const rootPageId = link.root_page_id ? String(link.root_page_id) : detected.rootPageId;
    const spaceKind = (String(link.space_kind || detected.spaceKind) as MountSpaceKind);
    const payload = {
      v: 1,
      remoteOrigin: selfOriginUrl,
      remoteSpaceId: spaceId,
      remoteRootPageId: rootPageId,
      spaceName: detected.spaceName,
      spaceKind,
      remoteRole: role,
      remoteUserId: userId,
      allowAgent,
      mountToken: rawToken,
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return {
      grantId,
      mount: payload,
      redirectUrl: `${peerOrigin}/?mount_complete=1#grant=${encoded}`,
    };
  };

  const attach = (app: Express): void => {
    /* ----------------------------------------------------------------------
     * B-side: Mount link management (Owner / Admin of space or page owner)
     * -------------------------------------------------------------------- */
    app.get("/api/v1/mount-links", (req, res) => {
      const who = ctx.actor(req);
      if (who.mountGrantId) fail(403, "远程挂载凭证不可管理挂载链接。", "forbidden");
      const spaceParam = typeof req.query.space === "string" ? req.query.space.trim() : "";
      const pageParam = typeof req.query.page === "string" ? req.query.page.trim() : "";

      let targetSpaceId = spaceParam;
      if (!targetSpaceId && pageParam) {
        const found = store.page(who, pageParam);
        if (found.scope.startsWith("user:")) {
          res.json({ link: null, spaceId: null, grants: [], pendingRequests: [] });
          return;
        }
        targetSpaceId = found.scope;
      }

      if (targetSpaceId) {
        store.manage(who, targetSpaceId);
        const row = store.one("SELECT * FROM space_mount_links WHERE space_id=?", targetSpaceId);
        const link = row ? mapLinkRow(store, row) : null;
        const origin = selfOrigin(req);
        res.json({
          link: link ? { ...link, mountUrl: `${origin}${link.mountPath}` } : null,
          spaceId: targetSpaceId,
          grants: listGrantsForSpace(targetSpaceId),
          pendingRequests: listPendingRequestsForOwner(who.user.id, targetSpaceId),
        });
        return;
      }

      const rows = store.all(
        `SELECT l.* FROM space_mount_links l
         JOIN members m ON m.space_id = l.space_id AND m.user_id=? AND m.role IN ('owner', 'admin')
         ORDER BY l.updated_at DESC`,
        who.user.id,
      );
      const origin = selfOrigin(req);
      res.json({
        links: rows.map((row) => {
          const dto = mapLinkRow(store, row);
          return { ...dto, mountUrl: `${origin}${dto.mountPath}` };
        }),
      });
    });

    app.post("/api/v1/mount-links", (req, res) => {
      const who = ctx.actor(req);
      if (who.mountGrantId) fail(403, "远程挂载凭证不可创建挂载链接。", "forbidden");
      if (who.tokenAccess === "read") fail(403, "只读令牌不能创建或修改挂载链接。", "read_only");
      const input = parse(upsertMountLinkSchema, req.body ?? {});

      let targetSpaceId = input.spaceId ?? "";
      let rootPageId: string | null = null;
      let spaceKind: MountSpaceKind = "space";
      let promoted = false;

      const result = store.bulkTransaction(() => {
        if (!targetSpaceId && input.pageId) {
          const found = store.page(who, input.pageId);
          if (found.page.kind === "memo" || found.page.kind === "todo") {
            fail(403, "闪念与待办不支持跨实例挂载协作。", "forbidden");
          }
          const trash = store.pageTrashState(found.scope, found.page.id);
          if (trash.archived || trash.purging) {
            fail(409, "回收站中的页面无法开启跨实例挂载。", "conflict");
          }
          if (found.scope === `user:${who.user.id}`) {
            targetSpaceId = id();
            const title = found.page.title.trim() || "Untitled";
            store.db.prepare("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)").run(targetSpaceId, title, who.user.id);
            store.db.prepare("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?)").run(targetSpaceId, who.user.id, "owner");
            transferPageTree(store, who, found.page.id, { action: "share", spaceId: targetSpaceId });
            promoted = true;
            rootPageId = found.page.id;
            spaceKind = found.page.kind === "database" ? "database" : "space";
          } else {
            targetSpaceId = found.scope;
            store.manage(who, targetSpaceId);
            const kb = store.knowledgeBases.get(targetSpaceId);
            if (kb?.archived) fail(409, "已归档的知识库无法开启跨实例挂载。", "conflict");
            rootPageId = kb ? kb.homePageId : found.page.id;
            spaceKind = kb ? "knowledge_base" : found.page.kind === "database" ? "database" : "space";
          }
        } else {
          store.manage(who, targetSpaceId);
          const kb = store.knowledgeBases.get(targetSpaceId);
          if (kb?.archived) fail(409, "已归档的知识库无法开启跨实例挂载。", "conflict");
          const detected = detectSpaceKindAndRoot(store, targetSpaceId);
          rootPageId = detected.rootPageId;
          spaceKind = detected.spaceKind;
        }

        const existing = store.one("SELECT * FROM space_mount_links WHERE space_id=?", targetSpaceId);
        const ts = nowIso(now());
        if (existing) {
          const nextToken = input.rotateToken ? secret() : String(existing.token);
          const nextRole = input.defaultRole ?? (existing.default_role === "viewer" ? "viewer" : "editor");
          const nextApproval = input.requireApproval !== undefined ? (input.requireApproval ? 1 : 0) : Number(existing.require_approval);
          const nextAllowAgent = input.allowAgent !== undefined ? (input.allowAgent ? 1 : 0) : Number(existing.allow_agent);
          const nextEnabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(existing.enabled);
          const nextRoot = rootPageId ?? (existing.root_page_id ? String(existing.root_page_id) : null);
          store.db.prepare(
            `UPDATE space_mount_links
             SET token=?, root_page_id=?, space_kind=?, default_role=?, require_approval=?, allow_agent=?, enabled=?, updated_at=?
             WHERE id=?`,
          ).run(nextToken, nextRoot, spaceKind, nextRole, nextApproval, nextAllowAgent, nextEnabled, ts, String(existing.id));
          return store.one("SELECT * FROM space_mount_links WHERE id=?", String(existing.id))!;
        }

        const linkId = id();
        const token = secret();
        store.db.prepare(
          `INSERT INTO space_mount_links(id, token, space_id, root_page_id, space_kind, created_by, default_role, require_approval, allow_agent, enabled, created_at, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          linkId,
          token,
          targetSpaceId,
          rootPageId,
          spaceKind,
          who.user.id,
          input.defaultRole ?? "editor",
          input.requireApproval === false ? 0 : 1,
          input.allowAgent ? 1 : 0,
          input.enabled === false ? 0 : 1,
          ts,
          ts,
        );
        return store.one("SELECT * FROM space_mount_links WHERE id=?", linkId)!;
      });

      if (promoted) {
        store.collaboration.notifyPermissionChange({ scope: targetSpaceId, userId: who.user.id });
      }
      const dto = mapLinkRow(store, result);
      const origin = selfOrigin(req);
      res.status(201).json({
        link: { ...dto, mountUrl: `${origin}${dto.mountPath}` },
        spaceId: targetSpaceId,
        promoted,
        grants: listGrantsForSpace(targetSpaceId),
        pendingRequests: listPendingRequestsForOwner(who.user.id, targetSpaceId),
      });
    });

    app.delete("/api/v1/mount-links/:id", (req, res) => {
      const who = ctx.actor(req);
      if (who.mountGrantId) fail(403, "远程挂载凭证不可删除挂载链接。", "forbidden");
      if (who.tokenAccess === "read") fail(403, "只读令牌不能删除挂载链接。", "read_only");
      const link = store.one("SELECT * FROM space_mount_links WHERE id=?", String(req.params.id ?? ""));
      if (!link) fail(404, "挂载链接不存在。", "not_found");
      const spaceId = String(link.space_id);
      store.manage(who, spaceId);
      const revokeAll = req.query.revokeGrants === "1" || req.query.revokeGrants === "true";
      store.transaction(() => {
        store.db.prepare("DELETE FROM space_mount_links WHERE id=?").run(String(link.id));
      });
      if (revokeAll) revokeGrantsForSpace(spaceId);
      res.json({ ok: true });
    });

    app.delete("/api/mount-links/grants/:grantId", (req, res) => {
      const user = requireBrowserUser(req);
      const who: Actor = { user };
      const grant = store.one("SELECT * FROM mount_grants WHERE id=?", String(req.params.grantId ?? ""));
      if (!grant) fail(404, "挂载授权不存在。", "not_found");
      const spaceId = String(grant.space_id);
      store.manage(who, spaceId);
      const targetUserId = String(grant.user_id);
      store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE id=?").run(nowIso(now()), String(grant.id));
      clearTicketsForGrant(String(grant.id));
      store.collaboration.notifyPermissionChange({ scope: spaceId, userId: targetUserId });
      res.json({ ok: true });
    });

    app.get("/api/mount-links/join-requests", (req, res) => {
      const user = requireBrowserUser(req);
      const spaceId = typeof req.query.space === "string" ? req.query.space.trim() : undefined;
      if (spaceId) store.manage({ user }, spaceId);
      res.json({ requests: listPendingRequestsForOwner(user.id, spaceId) });
    });

    app.post("/api/mount-links/join-requests/:id/resolve", (req, res) => {
      const user = requireBrowserUser(req);
      const who: Actor = { user };
      const requestId = String(req.params.id ?? "");
      const input = parse(resolveMountJoinSchema, req.body ?? {});

      const outcome = store.transaction(() => {
        const row = store.one("SELECT * FROM mount_join_requests WHERE id=?", requestId);
        if (!row) fail(404, "挂载申请不存在。", "not_found");
        const spaceId = String(row.space_id);
        store.manage(who, spaceId);
        if (row.status !== "pending") fail(409, "该挂载申请已被处理。", "conflict");
        if (Number(row.expires) <= now()) fail(410, "该挂载申请已过期。", "gone");
        const ts = nowIso(now());

        if (input.decision === "reject") {
          store.db.prepare(
            "UPDATE mount_join_requests SET status='rejected', resolved_by=?, resolved_at=? WHERE id=?",
          ).run(user.id, ts, requestId);
          return { status: "rejected" as const, spaceId, requesterId: String(row.requester_id) };
        }

        const kb = store.knowledgeBases.get(spaceId);
        if (kb?.archived) fail(409, "知识库已归档，无法批准加入。", "conflict");
        store.db.prepare(
          "INSERT INTO members(space_id, user_id, role) VALUES(?,?,?) ON CONFLICT(space_id, user_id) DO NOTHING",
        ).run(spaceId, String(row.requester_id), input.role);
        store.db.prepare(
          "UPDATE mount_join_requests SET status='approved', granted_role=?, resolved_by=?, resolved_at=? WHERE space_id=? AND requester_id=? AND status='pending'",
        ).run(input.role, user.id, ts, spaceId, String(row.requester_id));
        return { status: "approved" as const, spaceId, requesterId: String(row.requester_id), role: input.role };
      });

      if (outcome.status === "approved") {
        store.collaboration.notifyPermissionChange({ scope: outcome.spaceId, userId: outcome.requesterId });
      }
      res.json(outcome);
    });

    /* ----------------------------------------------------------------------
     * B-side: Public mount link preview & Ed25519 Browser Messenger handshake
     * -------------------------------------------------------------------- */
    app.get("/api/public/mount/:token", (req, res) => {
      const token = String(req.params.token ?? "").trim();
      const row = store.one("SELECT * FROM space_mount_links WHERE token=?", token);
      if (!row) fail(404, "挂载链接不存在或已失效。", "not_found");
      const spaceId = String(row.space_id);
      const space = store.one("SELECT id, name, owner_id FROM spaces WHERE id=?", spaceId);
      if (!space) fail(404, "挂载空间已不存在。", "not_found");
      const kb = store.knowledgeBases.get(spaceId);
      const owner = store.userById(String(space.owner_id));
      const detected = detectSpaceKindAndRoot(store, spaceId);
      res.json({
        token,
        spaceId,
        spaceName: detected.spaceName,
        spaceKind: String(row.space_kind || detected.spaceKind) as MountSpaceKind,
        defaultRole: row.default_role === "viewer" ? "viewer" : "editor",
        requireApproval: Number(row.require_approval) !== 0,
        allowAgent: Number(row.allow_agent) !== 0,
        enabled: Number(row.enabled) !== 0 && !kb?.archived,
        archived: Boolean(kb?.archived),
        origin: selfOrigin(req),
        owner: owner ? {
          displayName: owner.displayName,
          handle: owner.handle,
          avatarUrl: owner.avatarUrl ?? null,
        } : null,
      });
    });

    app.post("/api/mount/start", (req, res) => {
      startLimiter.consume(clientIpFromRequest(req), "跨实例挂载请求过于频繁，请稍后重试。");
      const input = parse(mountStartSchema, req.body ?? {});
      const link = store.one("SELECT * FROM space_mount_links WHERE token=?", input.linkToken);
      if (!link || Number(link.enabled) === 0) fail(404, "挂载链接不存在或已关闭。", "not_found");
      const spaceId = String(link.space_id);
      if (store.knowledgeBases.get(spaceId)?.archived) fail(409, "该知识库已归档，暂不支持挂载。", "conflict");

      const peerOrigin = parseHttpOrigin(input.peerUrl, "小黑笔记实例地址");
      const aud = selfOrigin(req);
      if (peerOrigin === aud) {
        fail(400, "不能挂载当前站点自身，请填写你的另一个小黑笔记实例地址。", "same_origin");
      }

      pruneFlows();
      if (flows.size >= MAX_FLOWS) fail(429, "挂载握手请求过多，请稍后重试。", "rate_limited");

      const browser = mountCookieValue(req) ?? secret();
      const nonce = secret();
      flows.set(hash(nonce), {
        browserHash: hash(browser),
        aud,
        peerOrigin,
        linkToken: input.linkToken,
        note: input.note,
        expires: now() + FLOW_TTL_MS,
      });

      res.cookie(MOUNT_BROWSER_COOKIE, browser, {
        httpOnly: true,
        sameSite: "lax",
        secure: ctx.secure,
        maxAge: FLOW_TTL_MS,
        path: "/api/mount",
      });

      const returnTo = `${aud}/?mount_callback=1`;
      const redirect = new URL(peerOrigin);
      redirect.searchParams.set("peer_handoff", "1");
      redirect.searchParams.set("mode", "mount");
      redirect.searchParams.set("aud", aud);
      redirect.searchParams.set("nonce", nonce);
      redirect.searchParams.set("return_to", returnTo);
      res.json({ redirectUrl: redirect.toString(), peerOrigin, aud });
    });

    app.post("/api/mount/complete", async (req, res) => {
      completeLimiter.consume(clientIpFromRequest(req), "跨实例挂载验证过于频繁，请稍后重试。");
      const input = parse(mountCompleteSchema, req.body ?? {});
      const ts = now();
      const expectedAud = selfOrigin(req);
      const { payload, pubKeyHash } = verifyPeerAssertion(input.assertion, expectedAud, ts);

      const browser = mountCookieValue(req);
      const flowKey = hash(payload.nonce);
      const flow = flows.get(flowKey);
      if (!flow || !browser || flow.browserHash !== hash(browser)) {
        fail(403, "挂载会话已失效或浏览器不匹配，请重新发起挂载。", "invalid_request");
      }
      flows.delete(flowKey);
      if (flow.expires <= ts || flow.aud !== expectedAud) {
        fail(400, "挂载请求已过期，请重新发起。", "expired");
      }
      if (payload.iss !== flow.peerOrigin) {
        fail(403, "身份签发站点与发起挂载的实例地址不一致。", "origin_mismatch");
      }

      const link = store.one("SELECT * FROM space_mount_links WHERE token=?", flow.linkToken);
      if (!link || Number(link.enabled) === 0) fail(404, "挂载链接已关闭或失效。", "not_found");
      const spaceId = String(link.space_id);
      const space = store.one("SELECT id, name, owner_id FROM spaces WHERE id=?", spaceId);
      if (!space) fail(404, "目标空间不存在。", "not_found");
      if (store.knowledgeBases.get(spaceId)?.archived) fail(409, "该知识库已归档，无法挂载。", "conflict");

      const { userId } = await upsertPeerUser(store, {
        payload,
        pubKeyHash,
        ts,
        allowProvision: true,
      });

      res.clearCookie(MOUNT_BROWSER_COOKIE, { path: "/api/mount" });

      const existingMember = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, userId);
      const requireApproval = Number(link.require_approval) !== 0;

      if (existingMember || !requireApproval) {
        const effectiveRole: SpaceRole = existingMember
          ? (String(existingMember.role) as SpaceRole)
          : (link.default_role === "viewer" ? "viewer" : "editor");
        if (!existingMember) {
          store.db.prepare("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?) ON CONFLICT DO NOTHING")
            .run(spaceId, userId, effectiveRole);
          store.collaboration.notifyPermissionChange({ scope: spaceId, userId });
        }
        const issued = issueGrantForMember(link, userId, payload.iss, pubKeyHash, effectiveRole, expectedAud);
        res.json({
          status: "granted",
          redirectUrl: issued.redirectUrl,
          mount: issued.mount,
        });
        return;
      }

      // Require owner/admin approval before issuing a grant.
      const existingReq = store.one(
        `SELECT * FROM mount_join_requests
         WHERE space_id=? AND requester_id=? AND status='pending' AND expires>?
         ORDER BY created_at DESC LIMIT 1`,
        spaceId,
        userId,
        ts,
      );
      let requestId: string;
      if (existingReq) {
        requestId = String(existingReq.id);
        if (flow.note && flow.note !== String(existingReq.note ?? "")) {
          store.db.prepare("UPDATE mount_join_requests SET note=?, peer_origin=? WHERE id=?")
            .run(flow.note, payload.iss, requestId);
        }
      } else {
        requestId = id();
        store.db.prepare(
          `INSERT INTO mount_join_requests(id, link_id, space_id, owner_id, requester_id, peer_origin, peer_public_key_hash, note, status, created_at, expires)
           VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
        ).run(
          requestId,
          String(link.id),
          spaceId,
          String(space.owner_id),
          userId,
          payload.iss,
          pubKeyHash,
          flow.note,
          nowIso(ts),
          ts + REQUEST_TTL_MS,
        );
      }
      store.collaboration.notifyPermissionChange({ scope: spaceId });
      const detected = detectSpaceKindAndRoot(store, spaceId);
      res.json({
        status: "pending",
        requestId,
        spaceName: detected.spaceName,
        linkToken: flow.linkToken,
        peerOrigin: payload.iss,
      });
    });

    /* ----------------------------------------------------------------------
     * B-side: Active mount runtime (Bearer hm_... authenticated)
     * -------------------------------------------------------------------- */
    app.get("/api/mount/bootstrap", (req, res) => {
      const who = ctx.actor(req);
      if (!who.mountGrantId || !who.mountSpaceId || !who.mountPeerOrigin) {
        fail(403, "需要有效的跨实例挂载凭证。", "forbidden");
      }
      const grant = loadActiveGrantById(who.mountGrantId);
      if (!grant) fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
      const spaceRow = store.one("SELECT * FROM spaces WHERE id=?", grant.spaceId);
      if (!spaceRow) fail(404, "空间不存在。", "not_found");
      const summary: SpaceSummary = spaceSummary(store, { ...spaceRow, role: grant.role });
      const detected = detectSpaceKindAndRoot(store, grant.spaceId);
      const link = store.one("SELECT root_page_id, space_kind FROM space_mount_links WHERE space_id=?", grant.spaceId);
      const ticketBundle = mintTickets(grant);
      res.json({
        space: summary,
        remoteUserId: grant.userId,
        rootPageId: link?.root_page_id ? String(link.root_page_id) : detected.rootPageId,
        spaceName: detected.spaceName,
        spaceKind: (link?.space_kind ? String(link.space_kind) : detected.spaceKind) as MountSpaceKind,
        allowAgent: grant.allowAgent,
        wsTicket: ticketBundle.wsTicket,
        mediaTicket: ticketBundle.mediaTicket,
        ticketExpiresAt: ticketBundle.expiresAt,
      });
    });

    app.post("/api/mount/ticket", (req, res) => {
      const who = ctx.actor(req);
      if (!who.mountGrantId || !who.mountSpaceId || !who.mountPeerOrigin) {
        fail(403, "需要有效的跨实例挂载凭证。", "forbidden");
      }
      const grant = loadActiveGrantById(who.mountGrantId);
      if (!grant) fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
      res.json(mintTickets(grant));
    });

    app.post("/api/mount/revoke", (req, res) => {
      const who = ctx.actor(req);
      if (!who.mountGrantId || !who.mountSpaceId) {
        fail(403, "需要有效的跨实例挂载凭证。", "forbidden");
      }
      const input = parse(revokeSelfSchema, req.body ?? {});
      const grantId = who.mountGrantId;
      const spaceId = who.mountSpaceId;
      store.transaction(() => {
        store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE id=?").run(nowIso(now()), grantId);
        if (input.leave) {
          const member = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, who.user.id);
          if (member && member.role !== "owner") {
            store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, who.user.id);
          }
        }
      });
      clearTicketsForGrant(grantId);
      store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
      res.json({ ok: true });
    });

    /* ----------------------------------------------------------------------
     * A-side: User's mounted remote spaces pointer store
     * -------------------------------------------------------------------- */
    app.get("/api/remote-mounts", (req, res) => {
      const user = requireBrowserUser(req);
      const rows = store.all("SELECT * FROM remote_mounts WHERE user_id=? ORDER BY created_at ASC", user.id);
      res.json({ mounts: rows.map((row) => mapRemoteMountRow(row, true)) });
    });

    app.post("/api/remote-mounts", (req, res) => {
      const user = requireBrowserUser(req);
      const input = parse(saveRemoteMountSchema, req.body ?? {});
      const origin = parseHttpOrigin(input.remoteOrigin, "远程实例地址");
      if (origin === selfOrigin(req)) {
        fail(400, "不能挂载当前实例自身。", "same_origin");
      }
      if (!input.mountToken.startsWith(MOUNT_TOKEN_PREFIX)) {
        fail(400, "挂载凭证格式无效。", "bad_request");
      }
      const ts = nowIso(now());
      const saved = store.transaction(() => {
        const existing = store.one(
          "SELECT id FROM remote_mounts WHERE user_id=? AND remote_origin=? AND remote_space_id=?",
          user.id,
          origin,
          input.remoteSpaceId,
        );
        if (existing) {
          store.db.prepare(
            `UPDATE remote_mounts
             SET remote_root_page_id=?, space_name=?, space_kind=?, remote_role=?, remote_user_id=?, mount_token=?, allow_agent=?, updated_at=?
             WHERE id=?`,
          ).run(
            input.remoteRootPageId ?? null,
            input.spaceName,
            input.spaceKind,
            input.remoteRole,
            input.remoteUserId,
            input.mountToken,
            input.allowAgent ? 1 : 0,
            ts,
            String(existing.id),
          );
          return store.one("SELECT * FROM remote_mounts WHERE id=?", String(existing.id))!;
        }
        const mountId = id();
        store.db.prepare(
          `INSERT INTO remote_mounts(id, user_id, remote_origin, remote_space_id, remote_root_page_id, space_name, space_kind, remote_role, remote_user_id, mount_token, allow_agent, created_at, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          mountId,
          user.id,
          origin,
          input.remoteSpaceId,
          input.remoteRootPageId ?? null,
          input.spaceName,
          input.spaceKind,
          input.remoteRole,
          input.remoteUserId,
          input.mountToken,
          input.allowAgent ? 1 : 0,
          ts,
          ts,
        );
        return store.one("SELECT * FROM remote_mounts WHERE id=?", mountId)!;
      });
      store.collaboration.notifyPermissionChange({ userId: user.id });
      res.status(201).json({ mount: mapRemoteMountRow(saved, true) });
    });

    app.patch("/api/remote-mounts/:id", (req, res) => {
      const user = requireBrowserUser(req);
      const mountId = String(req.params.id ?? "");
      const input = parse(patchRemoteMountSchema, req.body ?? {});
      const existing = store.one("SELECT * FROM remote_mounts WHERE id=? AND user_id=?", mountId, user.id);
      if (!existing) fail(404, "远程挂载不存在。", "not_found");
      const ts = nowIso(now());
      store.db.prepare(
        `UPDATE remote_mounts
         SET space_name=?, remote_role=?, remote_root_page_id=?, space_kind=?, allow_agent=?, updated_at=?
         WHERE id=?`,
      ).run(
        input.spaceName ?? String(existing.space_name),
        input.remoteRole ?? String(existing.remote_role),
        input.remoteRootPageId !== undefined ? input.remoteRootPageId : (existing.remote_root_page_id ? String(existing.remote_root_page_id) : null),
        input.spaceKind ?? String(existing.space_kind),
        input.allowAgent !== undefined ? (input.allowAgent ? 1 : 0) : Number(existing.allow_agent),
        ts,
        mountId,
      );
      const updated = store.one("SELECT * FROM remote_mounts WHERE id=?", mountId)!;
      res.json({ mount: mapRemoteMountRow(updated, true) });
    });

    app.delete("/api/remote-mounts/:id", (req, res) => {
      const user = requireBrowserUser(req);
      const mountId = String(req.params.id ?? "");
      const existing = store.one("SELECT id FROM remote_mounts WHERE id=? AND user_id=?", mountId, user.id);
      if (!existing) fail(404, "远程挂载不存在。", "not_found");
      store.db.prepare("DELETE FROM remote_mounts WHERE id=? AND user_id=?").run(mountId, user.id);
      store.collaboration.notifyPermissionChange({ userId: user.id });
      res.json({ ok: true });
    });

    /* ----------------------------------------------------------------------
     * A-side: Agent / CLI metadata API (never leaks mount_token!)
     * -------------------------------------------------------------------- */
    app.get("/api/v1/remote-mounts", (req, res) => {
      const who = ctx.actor(req);
      if (who.mountGrantId) fail(403, "远程挂载凭证不可读取挂载列表。", "forbidden");
      const rows = store.all("SELECT * FROM remote_mounts WHERE user_id=? ORDER BY created_at ASC", who.user.id);
      res.json({ mounts: rows.map((row) => mapRemoteMountRow(row, false)) });
    });

    app.delete("/api/v1/remote-mounts/:id", (req, res) => {
      const who = ctx.actor(req);
      if (who.mountGrantId) fail(403, "远程挂载凭证不可卸载其他挂载。", "forbidden");
      if (who.tokenAccess === "read") fail(403, "只读令牌不能卸载远程空间。", "read_only");
      const mountId = String(req.params.id ?? "");
      const existing = store.one("SELECT id FROM remote_mounts WHERE id=? AND user_id=?", mountId, who.user.id);
      if (!existing) fail(404, "远程挂载不存在。", "not_found");
      store.db.prepare("DELETE FROM remote_mounts WHERE id=? AND user_id=?").run(mountId, who.user.id);
      store.collaboration.notifyPermissionChange({ userId: who.user.id });
      res.json({ ok: true });
    });
  };

  return {
    isMountTokenHeader,
    isAllowedCorsOrigin,
    isMountAccessiblePath,
    resolveMountActor,
    resolveMountSocketCredentials,
    resolveMountSocketActor,
    revokeGrantsForMember,
    revokeGrantsForSpace,
    attach,
  };
}
