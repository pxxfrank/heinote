import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { PINNED_VERSION_LIMIT } from "../schema.ts";
import { startServer } from "../server/index.ts";
import { decodeRecord, encodeRecord } from "../server/record-codec.ts";

type Json = any;
interface Reply {
  status: number;
  body: Json;
}

class Client {
  cookie = "";
  constructor(private readonly serverUrl: () => string) {}

  async request(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<Reply> {
    const headers: Record<string, string> = { Origin: this.serverUrl() };
    if (this.cookie && !options.token) headers.Cookie = this.cookie;
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await fetch(`${this.serverUrl()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) {
      const known = new Map(
        this.cookie.split("; ").filter(Boolean).map((part) => {
          const at = part.indexOf("=");
          return [part.slice(0, at), part.slice(at + 1)];
        }),
      );
      for (const cookie of cookies) {
        const first = cookie.split(";", 1)[0];
        const at = first.indexOf("=");
        const key = first.slice(0, at);
        const value = first.slice(at + 1);
        if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) known.delete(key);
        else known.set(key, value);
      }
      this.cookie = [...known].map(([key, value]) => `${key}=${value}`).join("; ");
    }
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    return { status: response.status, body: parsed };
  }
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "notes-pinned-"));
  const server = await startServer({ dataDir: dir, port: 0, host: "127.0.0.1" });
  t.after(async () => {
    await server.close();
    const target = resolve(dir);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.match(basename(target), /^notes-pinned-/);
    await rm(target, { recursive: true, force: true });
  });
  return { dir, server };
}

async function register(serverUrl: string, handle: string) {
  const client = new Client(() => serverUrl);
  const res = await client.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName: handle, password: "Pinned-version-password-2026" },
  });
  assert.equal(res.status, 201);
  return { client, user: res.body.user };
}

async function createWriteToken(client: Client, access: "read" | "write" = "write") {
  const res = await client.request("/api/tokens", {
    method: "POST",
    body: { name: `token-${access}`, access },
  });
  assert.equal(res.status, 201);
  return String(res.body.token);
}

test("manual pinned versions: naming, limit of 10, pruning immunity, restore, and delete", async (t) => {
  const { dir, server } = await setup(t);
  const { client: owner } = await register(server.url, "owner");
  const readToken = await createWriteToken(owner, "read");

  const created = await owner.request("/api/v1/pages", {
    method: "POST",
    body: { title: "版本测试页", text: "第一版内容" },
  });
  assert.equal(created.status, 201);
  const pageId = String(created.body.id);

  // Automatic checkpoint first so page content matches latest auto-checkpoint.
  const auto1 = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "自动" },
  });
  assert.equal(auto1.status, 200);
  assert.equal(auto1.body.pinned, undefined);

  // Manual pinned version still saves even with identical content, and supports custom name or default "手动保存".
  const pin1 = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "v1 定稿", pinned: true },
  });
  assert.equal(pin1.status, 200);
  assert.equal(pin1.body.pinned, true);
  assert.equal(pin1.body.summary, "v1 定稿");
  assert.notEqual(pin1.body.id, auto1.body.id);

  const pin2 = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "   ", pinned: true },
  });
  assert.equal(pin2.status, 200);
  assert.equal(pin2.body.pinned, true);
  assert.equal(pin2.body.summary, "手动保存");

  // Read-only token cannot save or delete pinned versions.
  const readSave = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    token: readToken,
    body: { summary: "forbidden", pinned: true },
  });
  assert.equal(readSave.status, 403);
  const readDel = await owner.request(`/api/v1/pages/${pageId}/versions/${pin1.body.id}`, {
    method: "DELETE",
    token: readToken,
  });
  assert.equal(readDel.status, 403);

  // Fill up to 10 pinned versions; 11th is rejected with 409 pinned_limit_reached.
  const pinnedIds = [String(pin1.body.id), String(pin2.body.id)];
  for (let i = 3; i <= PINNED_VERSION_LIMIT; i += 1) {
    const res = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
      method: "POST",
      body: { summary: `固定-${i}`, pinned: true },
    });
    assert.equal(res.status, 200);
    pinnedIds.push(String(res.body.id));
  }
  const eleventh = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "第11个", pinned: true },
  });
  assert.equal(eleventh.status, 409);
  assert.equal(eleventh.body.code, "pinned_limit_reached");

  // Backdate pin1 to 60 days ago and trigger >22 auto-checkpoints: pinned versions must survive untouched.
  const db = new DatabaseSync(join(dir, "notes.sqlite"));
  const oldDate = new Date(Date.now() - 60 * 86400000).toISOString();
  for (const row of db.prepare(
    "SELECT scope, id, value, payload, payload_codec FROM records WHERE collection='versions' AND json_extract(value,'$.page')=? AND json_extract(value,'$.version')=?",
  ).all(pageId, pin1.body.id) as Array<{ scope: string; id: string; value: string; payload: Uint8Array | null; payload_codec: string | null }>) {
    const val = decodeRecord(row.value, row.payload, row.payload_codec) as Record<string, any>;
    val.created_at = oldDate;
    const payload = JSON.parse(val.payload);
    payload.created_at = oldDate;
    val.payload = JSON.stringify(payload);
    const encoded = encodeRecord(val, "versions");
    db.prepare("UPDATE records SET value=?, payload=?, payload_codec=?, logical_bytes=LENGTH(?) WHERE scope=? AND collection='versions' AND id=?")
      .run(encoded.value, encoded.payload, encoded.payloadCodec, encoded.original, row.scope, row.id);
  }
  db.close();

  for (let i = 0; i < 23; i += 1) {
    const current = await owner.request(`/api/v1/pages/${pageId}`);
    const patched = await owner.request(`/api/v1/pages/${pageId}`, {
      method: "PATCH",
      body: { baseRevision: current.body.revision, text: `自动轮转-${i}` },
    });
    assert.equal(patched.status, 200);
    const cp = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
      method: "POST",
      body: { summary: `自动-${i}` },
    });
    assert.equal(cp.status, 200);
  }

  const afterPrune = await owner.request(`/api/v1/pages/${pageId}/versions`);
  assert.equal(afterPrune.status, 200);
  const keptPinned = afterPrune.body.filter((v: Json) => v.pinned === true);
  const keptAuto = afterPrune.body.filter((v: Json) => !v.pinned);
  assert.equal(keptPinned.length, PINNED_VERSION_LIMIT);
  assert.ok(keptPinned.some((v: Json) => v.id === pin1.body.id), "60-day-old pinned version must survive auto-pruning");
  assert.equal(keptAuto.length, 20, "auto versions remain capped at 20 independently of pinned versions");

  // Deleting an auto version is rejected with 400 not_pinned.
  const delAuto = await owner.request(`/api/v1/pages/${pageId}/versions/${keptAuto[0].id}`, {
    method: "DELETE",
  });
  assert.equal(delAuto.status, 400);
  assert.equal(delAuto.body.code, "not_pinned");

  // Restoring a pinned version works and keeps the pinned version intact.
  const restored = await owner.request(`/api/v1/pages/${pageId}/restore`, {
    method: "POST",
    body: { versionId: pin1.body.id },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.text, "第一版内容");

  // Deleting a pinned version frees a slot so another pinned version can be saved.
  const delPin = await owner.request(`/api/v1/pages/${pageId}/versions/${pin2.body.id}`, {
    method: "DELETE",
  });
  assert.equal(delPin.status, 200);
  assert.deepEqual(delPin.body, { deleted: true, id: pin2.body.id });

  const pinNew = await owner.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "空位补存", pinned: true },
  });
  assert.equal(pinNew.status, 200);
  assert.equal(pinNew.body.pinned, true);
});

test("pinned version ACL in shared spaces: creator or space admin/owner can delete; other editors and viewers cannot", async (t) => {
  const { server } = await setup(t);
  const { client: owner } = await register(server.url, "kbowner");
  const { client: admin } = await register(server.url, "kbadmin");
  const { client: editorA } = await register(server.url, "editora");
  const { client: editorB } = await register(server.url, "editorb");
  const { client: viewer } = await register(server.url, "viewer");

  const kbRes = await owner.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "版本权限知识库" },
  });
  assert.equal(kbRes.status, 201);
  const spaceId = String(kbRes.body.spaceId);
  const homePageId = String(kbRes.body.knowledgeBase.homePageId);

  for (const [handle, role, userClient] of [
    ["kbadmin", "admin", admin],
    ["editora", "editor", editorA],
    ["editorb", "editor", editorB],
    ["viewer", "viewer", viewer],
  ] as const) {
    const invRes = await owner.request(`/api/spaces/${spaceId}/invitations`, {
      method: "POST",
      body: { handle, role },
    });
    assert.equal(invRes.status, 200);
    const list = await userClient.request("/api/invitations");
    assert.equal(list.status, 200);
    const accept = await userClient.request(`/api/invitations/${list.body[0].id}`, {
      method: "POST",
      body: { accept: true },
    });
    assert.equal(accept.status, 200);
  }

  const pageRes = await editorA.request("/api/v1/pages", {
    method: "POST",
    body: { title: "协作页面", text: "初始内容", parentId: homePageId },
  });
  assert.equal(pageRes.status, 201);
  const pageId = String(pageRes.body.id);

  // Viewer cannot save pinned version.
  const viewerSave = await viewer.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "viewer尝试", pinned: true },
  });
  assert.equal(viewerSave.status, 403);

  // Editor A saves two pinned versions, Editor B saves one.
  const pinA1 = await editorA.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "A的版本1", pinned: true },
  });
  assert.equal(pinA1.status, 200);
  const pinA2 = await editorA.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "A的版本2", pinned: true },
  });
  assert.equal(pinA2.status, 200);
  const pinB1 = await editorB.request(`/api/v1/pages/${pageId}/checkpoint`, {
    method: "POST",
    body: { summary: "B的版本1", pinned: true },
  });
  assert.equal(pinB1.status, 200);

  // Editor B cannot delete Editor A's pinned version via API or raw /api/records/batch.
  const bDeletesA = await editorB.request(`/api/v1/pages/${pageId}/versions/${pinA1.body.id}`, {
    method: "DELETE",
  });
  assert.equal(bDeletesA.status, 403);

  const rawRows = await editorB.request(`/api/records/${encodeURIComponent(spaceId)}/versions`);
  assert.equal(rawRows.status, 200);
  const partOfA1 = rawRows.body.find((r: Json) => r.value.version === pinA1.body.id);
  assert.ok(partOfA1);
  const rawDel = await editorB.request("/api/records/batch", {
    method: "POST",
    body: {
      writes: [{
        scope: spaceId,
        collection: "versions",
        id: partOfA1.id,
        action: "delete",
        base: partOfA1.value,
      }],
    },
  });
  assert.equal(rawDel.status, 403);

  // Viewer cannot delete anyone's pinned version.
  const viewerDel = await viewer.request(`/api/v1/pages/${pageId}/versions/${pinA1.body.id}`, {
    method: "DELETE",
  });
  assert.equal(viewerDel.status, 403);

  // Editor A can delete their own pinned version.
  const aDeletesOwn = await editorA.request(`/api/v1/pages/${pageId}/versions/${pinA1.body.id}`, {
    method: "DELETE",
  });
  assert.equal(aDeletesOwn.status, 200);

  // Space admin can delete Editor A's remaining pinned version.
  const adminDeletesA = await admin.request(`/api/v1/pages/${pageId}/versions/${pinA2.body.id}`, {
    method: "DELETE",
  });
  assert.equal(adminDeletesA.status, 200);

  // Space owner can delete Editor B's pinned version.
  const ownerDeletesB = await owner.request(`/api/v1/pages/${pageId}/versions/${pinB1.body.id}`, {
    method: "DELETE",
  });
  assert.equal(ownerDeletesB.status, 200);
});
