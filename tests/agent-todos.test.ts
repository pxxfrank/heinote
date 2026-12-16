import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

type Json = any;
type Server = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<Reply> {
    const headers: Record<string, string> = {
      Origin: this.url(),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
    };
    let payload: BodyInit | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(options.body);
    }
    const response = await fetch(this.url() + path, {
      method: options.method ?? "GET",
      headers,
      body: payload,
      redirect: "manual",
    });
    if (!options.token) {
      for (const entry of response.headers.getSetCookie()) {
        const first = entry.split(";", 1)[0];
        if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
      }
    }
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null };
  }
}

function ok(reply: Reply, expected = 200): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

class Agent {
  constructor(readonly browser: Browser, readonly token: string) {}
  request(path: string, options: { method?: string; body?: unknown } = {}) {
    return this.browser.request(`/api/v1${path}`, { ...options, token: this.token });
  }
}

async function register(browser: Browser, handle: string) {
  ok(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName: handle, password: "Agent-todos-acceptance-2026!" },
  }), 201);
  return ok(await browser.request("/api/session")).user;
}

async function makeToken(browser: Browser, access: "read" | "write") {
  return ok(await browser.request("/api/tokens", { method: "POST", body: { name: `ITEM-73 ${access}`, access } }), 201);
}

async function makeKb(owner: Browser, name: string) {
  return ok(await owner.request("/api/knowledge-bases", { method: "POST", body: { requestId: crypto.randomUUID(), name } }), 201);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-agent-todos-http-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-agent-todos-http-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const browser = () => new Browser(() => server!.url);
  const owner = browser();
  await register(owner, "todo_owner");
  const writer = (await makeToken(owner, "write")).token;
  const reader = (await makeToken(owner, "read")).token;
  return { server, owner, agent: new Agent(owner, writer), reader: new Agent(owner, reader) };
}

test("ITEM-73 todos HTTP API lifecycle, multi-page linking, completion dates, backfill, search & isolation", async (t) => {
  const f = await fixture(t);

  // Seed personal and team KB pages
  const docA = ok(await f.agent.request("/pages", {
    method: "POST",
    body: { title: "需求评审文档", markdown: "方案初稿内容" },
  }), 201);
  const docB = ok(await f.agent.request("/pages", {
    method: "POST",
    body: { title: "测试验收清单", markdown: "回归检查项" },
  }), 201);
  const docC = ok(await f.agent.request("/pages", {
    method: "POST",
    body: { title: "上线手册", markdown: "发布步骤" },
  }), 201);
  const kb = await makeKb(f.owner, "团队研发空间");
  const kbDoc = ok(await f.agent.request("/pages", {
    method: "POST",
    body: { spaceId: kb.spaceId, title: "团队架构指南", markdown: "共享指南" },
  }), 201);

  // Read-only token rejects writes, permits reads
  ok(await f.reader.request("/todos"), 200);
  ok(await f.reader.request("/todos", { method: "POST", body: { title: "只读拦截" } }), 403);

  // KB scope explicitly rejected (todos are personal only)
  ok(await f.agent.request(`/todos?space=${kb.spaceId}`), 400);
  ok(await f.agent.request("/todos", { method: "POST", body: { spaceId: kb.spaceId, title: "禁止进库" } }), 400);

  // Create active todo with multi-page links (personal + KB doc, deduplicated)
  const todo1 = ok(await f.agent.request("/todos", {
    method: "POST",
    body: {
      title: "联调极简待办与多页关联",
      note: "检查日期分栏与分钟精度",
      linkedPageIds: [docA.id, docB.id, docA.id, kbDoc.id],
      pinned: true,
    },
  }), 201);
  assert.equal(todo1.title, "联调极简待办与多页关联");
  assert.equal(todo1.note, "检查日期分栏与分钟精度");
  assert.equal(todo1.pinned, true);
  assert.equal(todo1.completed, false);
  assert.equal(todo1.completedAt, null);
  assert.deepEqual(todo1.linkedPageIds, [docA.id, docB.id, kbDoc.id]);
  assert.equal(todo1.linkedPages.length, 3);
  assert.equal(todo1.linkedPages[0].title, "需求评审文档");
  assert.equal(todo1.linkedPages[2].title, "团队架构指南");

  // Create another active todo (unpinned)
  const todo2 = ok(await f.agent.request("/todos", {
    method: "POST",
    body: { title: "准备发布说明" },
  }), 201);

  // Isolation: GET /pages, /api/records/personal/pages, POST /api/shares do not expose todos
  const listedPages = ok(await f.agent.request("/pages"));
  assert.equal(listedPages.some((p: Json) => p.id === todo1.id || p.id === todo2.id), false);

  const personalRecords = ok(await f.owner.request("/api/records/personal/pages"));
  assert.equal(personalRecords.some((r: Json) => r.id === todo1.id || r.id === todo2.id), false);

  ok(await f.owner.request("/api/shares", {
    method: "POST",
    body: { pageId: todo1.id },
  }), 400);

  // Reject creating kind:"todo" inside a team knowledge base via batch API
  const kbWrite = await f.owner.request("/api/records/batch", {
    method: "POST",
    body: {
      writes: [{
        scope: kb.spaceId,
        collection: "pages",
        id: "todo-in-kb",
        action: "put",
        value: {
          id: "todo-in-kb",
          kind: "todo",
          title: "非法库待办",
          title_content: [{ text: "非法库待办" }],
          parent_id: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          created_by: "todo_owner",
          updated_by: "todo_owner",
        },
      }],
    },
  });
  assert.equal(kbWrite.status, 400);

  // Filter by linked pageId & q
  const byPage = ok(await f.agent.request(`/todos?pageId=${docB.id}`));
  assert.equal(byPage.todos.length, 1);
  assert.equal(byPage.todos[0].id, todo1.id);

  // Search indexes todo title, note, and linked page title
  const searchByTitle = ok(await f.agent.request(`/search?q=${encodeURIComponent("极简待办")}`));
  assert.ok(searchByTitle.hits.some((h: Json) => h.id === todo1.id && h.kind === "todo" && h.completed === false));
  const searchByNote = ok(await f.agent.request(`/search?q=${encodeURIComponent("分钟精度")}`));
  assert.ok(searchByNote.hits.some((h: Json) => h.id === todo1.id && h.kind === "todo"));
  const searchByLinked = ok(await f.agent.request(`/search?q=${encodeURIComponent("需求评审文档")}`));
  assert.ok(searchByLinked.hits.some((h: Json) => h.id === todo1.id && h.kind === "todo"));

  // Complete todo1 with exact timestamp and test tzOffset day grouping
  // 2026-11-30T14:20:00.000Z in UTC+8 (tzOffset=-480) is 2026-11-30 22:20
  // 2026-11-29T16:30:00.000Z in UTC+8 (tzOffset=-480) is 2026-11-30 00:30
  const completed1 = ok(await f.agent.request(`/todos/${todo1.id}`, {
    method: "PATCH",
    body: { completed: true, completedAt: "2026-11-29T16:30:00.000Z" },
  }));
  assert.equal(completed1.completed, true);
  assert.equal(completed1.completedAt, "2026-11-29T16:30:00.000Z");

  // Complete todo2 cleanly without explicit completedAt (auto timestamp), then backfill to 2026-11-28
  const completed2Auto = ok(await f.agent.request(`/todos/${todo2.id}`, {
    method: "PATCH",
    body: { completed: true },
  }));
  assert.equal(completed2Auto.completed, true);
  assert.ok(completed2Auto.completedAt);

  ok(await f.agent.request(`/todos/${todo2.id}`, {
    method: "PATCH",
    body: { completedAt: "2026-11-28T05:15:00.000Z" },
  }));

  const utcList = ok(await f.agent.request("/todos?status=completed&tzOffset=0"));
  assert.deepEqual(utcList.days, [
    { date: "2026-11-29", count: 1 },
    { date: "2026-11-28", count: 1 },
  ]);

  const utc8List = ok(await f.agent.request("/todos?status=completed&tzOffset=-480"));
  assert.deepEqual(utc8List.days, [
    { date: "2026-11-30", count: 1 },
    { date: "2026-11-28", count: 1 },
  ]);

  const nov30 = ok(await f.agent.request("/todos?status=completed&date=2026-11-30&tzOffset=-480"));
  assert.equal(nov30.todos.length, 1);
  assert.equal(nov30.todos[0].id, todo1.id);

  // Trash & permanent delete of linked pages -> degraded status preserved & new links still allowed
  ok(await f.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [docB.id, docA.id] },
  }));
  ok(await f.owner.request(`/api/pages/${docA.id}/purge`, { method: "POST", body: {} }), 202);

  const updatedWithDegraded = ok(await f.agent.request(`/todos/${todo1.id}`, {
    method: "PATCH",
    body: { linkedPageIds: [docA.id, docB.id, docC.id] },
  }));
  assert.equal(updatedWithDegraded.linkedPages[0].status, "deleted");
  assert.equal(updatedWithDegraded.linkedPages[1].status, "trashed");
  assert.equal(updatedWithDegraded.linkedPages[2].status, "active");

  // Uncomplete todo2 clears completedAt & updates days count
  const uncompleted2 = ok(await f.agent.request(`/todos/${todo2.id}`, {
    method: "PATCH",
    body: { completed: false, completedAt: null },
  }));
  assert.equal(uncompleted2.completed, false);
  assert.equal(uncompleted2.completedAt, null);
  const afterUncomplete = ok(await f.agent.request("/todos?tzOffset=-480"));
  assert.equal(afterUncomplete.counts.active, 1);
  assert.equal(afterUncomplete.counts.completed, 1);

  // Soft delete, list trashed, restore, permanent delete
  ok(await f.agent.request(`/todos/${todo2.id}`, { method: "DELETE" }));
  const trashed = ok(await f.agent.request("/todos?status=trashed"));
  assert.equal(trashed.todos.length, 1);
  assert.equal(trashed.todos[0].id, todo2.id);
  assert.equal(trashed.counts.trashed, 1);

  const restored = ok(await f.agent.request(`/todos/${todo2.id}/restore`, { method: "POST" }));
  assert.equal(restored.archived, false);

  ok(await f.agent.request(`/todos/${todo2.id}`, { method: "DELETE" }));
  ok(await f.agent.request(`/todos/${todo2.id}?permanent=true`, { method: "DELETE" }));
  const afterPurge = ok(await f.agent.request("/todos?status=trashed"));
  assert.equal(afterPurge.todos.length, 0);
});

test("todos support rich title links, blockTree, image & file attachments, preservation on toggle, and filename search", async (t) => {
  const f = await fixture(t);

  // Upload one image and one PDF file to personal scope
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const imgRes = await fetch(`${f.server.url}/api/v1/files/personal?name=${encodeURIComponent("screenshot-ui.png")}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${f.agent.token}`, "Content-Type": "image/png" },
    body: pngBytes,
  });
  assert.equal(imgRes.status, 201);
  const uploadedImg = await imgRes.json();

  const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
  const pdfRes = await fetch(`${f.server.url}/api/v1/files/personal?name=${encodeURIComponent("Q4-budget-report.pdf")}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${f.agent.token}`, "Content-Type": "application/pdf" },
    body: pdfBytes,
  });
  assert.equal(pdfRes.status, 201);
  const uploadedPdf = await pdfRes.json();

  // 1. Auto-link URL in title + Markdown note + image & non-image attachments
  const richTodo = ok(await f.agent.request("/todos", {
    method: "POST",
    body: {
      title: "检查 https://example.com/docs 发布状态",
      note: "参考 [发布清单](https://example.com/checklist)\n- [ ] 确认静态资源",
      attachments: [uploadedImg, uploadedPdf],
    },
  }), 201);
  assert.equal(richTodo.title, "检查 https://example.com/docs 发布状态");
  assert.ok(richTodo.titleContent.some((r: Json) => r.text === "https://example.com/docs" && r.marks?.link === "https://example.com/docs"));
  assert.equal(richTodo.attachments.length, 2);
  assert.equal(richTodo.attachments[0].name, "screenshot-ui.png");
  assert.equal(richTodo.attachments[1].name, "Q4-budget-report.pdf");
  assert.ok(richTodo.noteMarkdown.includes("[发布清单](https://example.com/checklist)"));
  assert.ok(Object.values(richTodo.blockTree.by_id).some((b: Json) => b.kind === "file" && b.file?.name === "Q4-budget-report.pdf"));

  // 2. Patching unrelated fields (completed, pinned) preserves rich titleContent and blockTree/attachments
  const customTitleContent = [
    { text: "核对 " },
    { text: "官方文档", marks: { link: "https://docs.example.com" } },
  ];
  const editedTitle = ok(await f.agent.request(`/todos/${richTodo.id}`, {
    method: "PATCH",
    body: { titleContent: customTitleContent },
  }));
  assert.equal(editedTitle.title, "核对 官方文档");
  assert.deepEqual(editedTitle.titleContent, customTitleContent);
  assert.equal(editedTitle.attachments.length, 2);

  const toggled = ok(await f.agent.request(`/todos/${richTodo.id}`, {
    method: "PATCH",
    body: { pinned: true, completed: true },
  }));
  assert.equal(toggled.pinned, true);
  assert.equal(toggled.completed, true);
  assert.deepEqual(toggled.titleContent, customTitleContent);
  assert.equal(toggled.attachments.length, 2);

  // 3. Attachment-only creation synthesizes fallback title
  const attachOnly = ok(await f.agent.request("/todos", {
    method: "POST",
    body: { attachments: [uploadedPdf] },
  }), 201);
  assert.equal(attachOnly.title, "Q4-budget-report.pdf");
  assert.equal(attachOnly.attachments.length, 1);

  // 4. Search by attachment filename hits in both /todos?q= and /search?q=
  const todoSearch = ok(await f.agent.request(`/todos?q=${encodeURIComponent("Q4-budget-report")}`));
  assert.ok(todoSearch.todos.some((item: Json) => item.id === richTodo.id));
  const globalSearch = ok(await f.agent.request(`/search?q=${encodeURIComponent("Q4-budget-report")}`));
  assert.ok(globalSearch.hits.some((h: Json) => h.id === richTodo.id && h.kind === "todo"));
});

test("todos support all 9 background colors, filtering, custom type labels, and trash preservation", async (t) => {
  const f = await fixture(t);
  const allColors = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;

  // Reject invalid color on create and list filter
  ok(await f.agent.request("/todos", { method: "POST", body: { title: "非法色", color: "neon" } }), 400);
  ok(await f.agent.request("/todos?color=neon"), 400);

  // Create todos across all 9 colors + 1 untinted
  const createdIds: Record<string, string> = {};
  for (const color of allColors) {
    const created = ok(await f.agent.request("/todos", {
      method: "POST",
      body: { title: `颜色待办 ${color}`, color },
    }), 201);
    assert.equal(created.color, color);
    createdIds[color] = created.id;
  }
  const untinted = ok(await f.agent.request("/todos", {
    method: "POST",
    body: { title: "无色待办" },
  }), 201);
  assert.equal(untinted.color, null);

  // Filter by specific color & none; global counts stay intact
  const blueList = ok(await f.agent.request("/todos?status=active&color=blue"));
  assert.equal(blueList.todos.length, 1);
  assert.equal(blueList.todos[0].id, createdIds.blue);
  assert.equal(blueList.counts.active, 10);

  const noneList = ok(await f.agent.request("/todos?status=active&color=none"));
  assert.equal(noneList.todos.length, 1);
  assert.equal(noneList.todos[0].id, untinted.id);

  // Update color & clear via null / empty string
  const recolored = ok(await f.agent.request(`/todos/${untinted.id}`, {
    method: "PATCH",
    body: { color: "pink" },
  }));
  assert.equal(recolored.color, "pink");

  const clearedNull = ok(await f.agent.request(`/todos/${recolored.id}`, {
    method: "PATCH",
    body: { color: null },
  }));
  assert.equal(clearedNull.color, null);

  const recolored2 = ok(await f.agent.request(`/todos/${untinted.id}`, {
    method: "PATCH",
    body: { color: "brown" },
  }));
  assert.equal(recolored2.color, "brown");
  const clearedEmpty = ok(await f.agent.request(`/todos/${recolored2.id}`, {
    method: "PATCH",
    body: { color: "" },
  }));
  assert.equal(clearedEmpty.color, null);

  // Trash + restore preserves color
  ok(await f.agent.request(`/todos/${createdIds.purple}`, { method: "DELETE" }));
  const restored = ok(await f.agent.request(`/todos/${createdIds.purple}/restore`, { method: "POST" }));
  assert.equal(restored.color, "purple");

  // Custom type labels: read-only token forbidden, validation enforced, merge & clear work
  ok(await f.reader.request("/todos/colors", { method: "PUT", body: { labels: { blue: "研发" } } }), 403);
  ok(await f.agent.request("/todos/colors", { method: "PUT", body: { labels: { neon: "非法" } } }), 400);
  ok(await f.agent.request("/todos/colors", { method: "PUT", body: { labels: { blue: "a".repeat(25) } } }), 400);

  const setLabels1 = ok(await f.agent.request("/todos/colors", {
    method: "PUT",
    body: { labels: { blue: " 研发 ", red: "紧急" } },
  }));
  assert.deepEqual(setLabels1.colorLabels, { blue: "研发", red: "紧急" });

  // Merge another color & clear red
  const setLabels2 = ok(await f.agent.request("/todos/colors", {
    method: "PUT",
    body: { labels: { pink: "生活", red: null } },
  }));
  assert.deepEqual(setLabels2.colorLabels, { blue: "研发", pink: "生活" });

  const listAfterLabels = ok(await f.agent.request("/todos"));
  assert.deepEqual(listAfterLabels.colorLabels, { blue: "研发", pink: "生活" });
});

test("an Agent can put a to-do line in a simple table cell", async (t) => {
  const f = await fixture(t);
  const doc = ok(await f.agent.request("/pages", {
    method: "POST",
    body: { title: "表格待办", markdown: "| 列A | 列B |\n| --- | --- |\n| 文本 |  |" },
  }), 201);
  const read = ok(await f.agent.request(`/pages/${doc.id}`));
  const table = Object.values(read.page.block_tree.by_id as Record<string, Json>)
    .find((block) => block.kind === "table");
  assert.ok(table);
  const rowId = Object.keys(table.table.rows)[0];
  const columnId = table.table.columns[0].id;
  const insert = async (payload: Json) => f.agent.request(`/pages/${doc.id}/operations`, {
    method: "POST",
    body: {
      requestId: crypto.randomUUID(),
      generation: read.collaboration.generation,
      baseRevision: read.collaboration.revision,
      mode: "apply",
      operations: [payload],
    },
  });

  // Only a todo block, in an existing cell, with a table as its parent.
  ok(await insert({ type: "insert_block", kind: "text", text: "x", parentId: table.id, tableCell: `${rowId}:${columnId}` }), 400);
  ok(await insert({ type: "insert_block", kind: "todo", text: "x", parentId: table.id, tableCell: "nope:nope" }), 400);

  const inserted = ok(await insert({
    type: "insert_block",
    kind: "todo",
    text: "表内待办",
    parentId: table.id,
    tableCell: `${rowId}:${columnId}`,
  }));
  const todoBlock = Object.values(inserted.page.block_tree.by_id as Record<string, Json>)
    .find((block) => block.kind === "todo" && block.table_cell === `${rowId}:${columnId}`);
  assert.ok(todoBlock);
  assert.equal(todoBlock.parent_id, table.id);

  // The block auto-syncs like any other to-do line in a personal document.
  const todos = ok(await f.agent.request("/todos?status=all&limit=50"));
  const linked = todos.todos.find((todo: Json) => todo.sourceBlockId === todoBlock.id);
  assert.ok(linked);
  assert.equal(linked.title, "表内待办");

  // The readable projection keeps it inside the cell.
  const markdown = ok(await f.agent.request(`/pages/${doc.id}/markdown`));
  assert.match(markdown.markdown, /\|.*表内待办.*\|/);
  assert.match(markdown.markdown, /- \[ \] 表内待办/);
});

test("GET /todos reports the due-day view counts for unfinished todos", async (t) => {
  const f = await fixture(t);
  const today = new Date();
  const day = (offset: number, hour = 12) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, hour, 0, 0, 0).toISOString();
  const create = (title: string, body: Json = {}) => f.agent.request("/todos", {
    method: "POST",
    body: { title, ...body },
  });
  ok(await create("今天", { dueAt: day(0) }), 201);
  ok(await create("逾期", { dueAt: day(-1) }), 201);
  ok(await create("明天", { dueAt: day(1) }), 201);
  ok(await create("无日期"), 201);
  ok(await create("两天后", { dueAt: day(2) }), 201);
  ok(await create("今天已完成", { dueAt: day(0, 9), completed: true }), 201);

  const listUrl = `/todos?status=active&tzOffset=${today.getTimezoneOffset()}`;
  const list = ok(await f.agent.request(listUrl));
  assert.deepEqual(list.dueCounts, { today: 1, overdue: 1, tomorrow: 1 });

  // Changing a due date and completing a task move the counts with it.
  const moving = ok(await create("待改期", { dueAt: day(0) }), 201);
  ok(await f.agent.request(`/todos/${moving.id}`, { method: "PATCH", body: { dueAt: day(1) } }));
  ok(await f.agent.request(`/todos/${list.todos.find((todo: Json) => todo.title === "今天")!.id}`, {
    method: "PATCH",
    body: { completed: true },
  }));
  const after = ok(await f.agent.request(listUrl));
  assert.deepEqual(after.dueCounts, { today: 0, overdue: 1, tomorrow: 2 });
});
