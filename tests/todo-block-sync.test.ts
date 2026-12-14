import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

// A to-do line in a document or memo and the personal todo it is
// kept in step with — made from the line, then both ways.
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
  async page(id: string) {
    return ok(await this.request(`/pages/${id}`));
  }
  async submitOps(page: Json, ops: Json[]) {
    return ok(await this.browser.request("/api/records/batch", {
      method: "POST",
      body: {
        requestId: randomUUID(),
        writes: [],
        pageOps: [{
          scope: page.collaboration.scope,
          pageId: page.id,
          epoch: page.collaboration.epoch,
          baseSeq: page.collaboration.seq,
          ops,
        }],
        protocol: 2,
      },
    }));
  }
}

function textOf(block: Json): string {
  return (block.content as Json[]).map((run) => run.text ?? "").join("");
}

function todoBlocks(value: Json): Json[] {
  const tree = value.blockTree ?? value.page?.block_tree ?? value.block_tree ?? { by_id: {} };
  return Object.values(tree.by_id as Record<string, Json>)
    .filter((block) => block.kind === "todo")
    .sort((left, right) => left.order - right.order);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-todo-block-sync-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-todo-block-sync-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const browser = new Browser(() => server!.url);
  ok(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle: "todo_block_owner", displayName: "待办同步", password: "Todo-block-sync-2026!" },
  }), 201);
  const token = ok(await browser.request("/api/tokens", { method: "POST", body: { name: "todo-block-sync", access: "write" } }), 201).token as string;
  return { browser, agent: new Agent(browser, token) };
}

test("a page's to-do line links to a todo and stays in step both ways", async (t) => {
  const f = await fixture(t);
  const { agent } = f;
  const created = ok(await agent.request("/pages", {
    method: "POST",
    body: { title: "周报", markdown: "- [ ] 写周报\n- [x] 已完成的" },
  }), 201);
  const pageId = created.id as string;
  let page = await agent.page(pageId);
  const [openLine, doneLine] = todoBlocks(page);
  assert.ok(openLine && doneLine, JSON.stringify(page.page.block_tree));
  assert.equal(textOf(openLine), "写周报");
  assert.equal(doneLine.checked, true);

  // The page sets a due moment on its own line.
  const due = "2026-12-20T09:30:00.000Z";
  await agent.submitOps(page, [{ type: "set_block_fields", blockId: openLine.id, patch: { due_at: due } }]);

  // Syncing makes the todo: its name, tick and due moment come from the line.
  const todo = ok(await agent.request("/todos", {
    method: "POST",
    body: { sourcePageId: pageId, sourceBlockId: openLine.id },
  }), 201);
  assert.equal(todo.title, "写周报");
  assert.equal(todo.dueAt, due);
  assert.equal(todo.completed, false);
  assert.equal(todo.sourcePageId, pageId);
  assert.equal(todo.sourceBlockId, openLine.id);
  assert.equal(todo.sourcePage.pageId, pageId);
  assert.equal(todo.sourcePage.title, "周报");
  assert.deepEqual(todo.linkedPageIds, [pageId]);

  // The line now names that todo, and the same due moment.
  page = await agent.page(pageId);
  const linked = page.page.block_tree.by_id[openLine.id];
  assert.equal(linked.todo_id, todo.id);
  assert.equal(linked.due_at, due);

  // The same line cannot be synced twice.
  const again = await agent.request("/todos", { method: "POST", body: { sourcePageId: pageId, sourceBlockId: openLine.id } });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  // A ticked line makes a completed todo.
  const doneTodo = ok(await agent.request("/todos", {
    method: "POST",
    body: { sourcePageId: pageId, sourceBlockId: doneLine.id },
  }), 201);
  assert.equal(doneTodo.completed, true);
  assert.ok(doneTodo.completedAt);
  // A plain paragraph is not a to-do line.
  const plain = ok(await agent.request("/pages", { method: "POST", body: { title: "普通", markdown: "只是文字" } }), 201);
  const plainBlock = Object.values((await agent.page(plain.id)).page.block_tree.by_id as Record<string, Json>)[0];
  const notLine = await agent.request("/todos", { method: "POST", body: { sourcePageId: plain.id, sourceBlockId: plainBlock.id } });
  assert.equal(notLine.status, 400, JSON.stringify(notLine.body));

  // Todo → page: the name, tick and due moment are written back on the line.
  const later = "2026-12-21T10:00:00.000Z";
  ok(await agent.request(`/todos/${todo.id}`, {
    method: "PATCH",
    body: { title: "写周报（待办改）", completed: true, dueAt: later },
  }));
  page = await agent.page(pageId);
  const fromTodo = page.page.block_tree.by_id[openLine.id];
  assert.equal(textOf(fromTodo), "写周报（待办改）");
  assert.equal(fromTodo.checked, true);
  assert.equal(fromTodo.due_at, later);

  // Page → todo: what is typed and ticked in the page goes back to the todo.
  const recordId = `${pageId.length}_${pageId}_${openLine.id}`;
  await agent.submitOps(page, [
    { type: "set_block_fields", blockId: openLine.id, patch: { checked: false, due_at: null } },
    { type: "text", field: `blocks/${encodeURIComponent(recordId)}/content`, ops: [{ delete: textOf(fromTodo).length }, { insert: "写周报（页面改）" }] },
  ]);
  const listed = ok(await agent.request("/todos?status=all"));
  const synced = listed.todos.find((item: Json) => item.id === todo.id);
  assert.equal(synced.title, "写周报（页面改）");
  assert.equal(synced.completed, false);
  assert.equal(synced.completedAt, null);
  assert.equal(synced.dueAt, null);

  // The todo's own due moment goes back to the line.
  ok(await agent.request(`/todos/${todo.id}`, { method: "PATCH", body: { dueAt: later } }));
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].due_at, later);

  // Trashing the todo takes the link off the line; the line stays.
  ok(await agent.request(`/todos/${todo.id}`, { method: "DELETE" }));
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_id, undefined);
  assert.equal(textOf(page.page.block_tree.by_id[openLine.id]), "写周报（页面改）");
  // Restored, it stands on its own.
  const restored = ok(await agent.request(`/todos/${todo.id}/restore`, { method: "POST" }));
  assert.equal(restored.sourcePageId, null);
  assert.equal(restored.sourcePage, null);

  // A page in a team space has no personal todo: the sync is refused.
  const kb = ok(await f.browser.request("/api/knowledge-bases", { method: "POST", body: { requestId: randomUUID(), name: "团队" } }), 201);
  const teamPage = ok(await agent.request("/pages", {
    method: "POST",
    body: { spaceId: kb.spaceId, title: "团队页", markdown: "- [ ] 团队待办" },
  }), 201);
  const teamBlock = todoBlocks(await agent.page(teamPage.id))[0];
  const refused = await agent.request("/todos", { method: "POST", body: { sourcePageId: teamPage.id, sourceBlockId: teamBlock.id } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
});

test("a memo's to-do line syncs with its todo too", async (t) => {
  const f = await fixture(t);
  const { agent } = f;
  const memo = ok(await agent.request("/memos", {
    method: "POST",
    body: { markdown: "- [ ] 闪念待办" },
  }), 201);
  const line = todoBlocks(memo)[0];
  assert.ok(line, JSON.stringify(memo.blockTree));

  const todo = ok(await agent.request("/todos", {
    method: "POST",
    body: { sourcePageId: memo.id, sourceBlockId: line.id },
  }), 201);
  assert.equal(todo.title, "闪念待办");
  assert.ok(todo.sourcePage, "a memo is a valid source page");

  // A memo saves its whole block tree: a tick there reaches the todo. (Read
  // the memo again: the page's side wrote its `todo_id` into the line.)
  const fresh = ok(await agent.request(`/memos?around=${encodeURIComponent(memo.id)}`)).memos.find((item: Json) => item.id === memo.id);
  assert.equal(fresh.blockTree.by_id[line.id].todo_id, todo.id);
  const due = "2026-12-22T08:00:00.000Z";
  const nextTree = {
    by_id: {
      ...fresh.blockTree.by_id,
      [line.id]: { ...fresh.blockTree.by_id[line.id], checked: true, due_at: due },
    },
  };
  ok(await agent.request(`/memos/${memo.id}`, { method: "PATCH", body: { blockTree: nextTree } }));
  let listed = ok(await agent.request("/todos?status=all"));
  let synced = listed.todos.find((item: Json) => item.id === todo.id);
  assert.equal(synced.completed, true);
  assert.equal(synced.dueAt, due);

  // And the todo's side goes back into the memo's line.
  ok(await agent.request(`/todos/${todo.id}`, { method: "PATCH", body: { title: "闪念待办（改）", dueAt: "2026-12-23T08:00:00.000Z" } }));
  const after = ok(await agent.request(`/memos?around=${encodeURIComponent(memo.id)}`)).memos.find((item: Json) => item.id === memo.id);
  assert.ok(after, "the memo is still listed");
  assert.equal(textOf(after.blockTree.by_id[line.id]), "闪念待办（改）");
  assert.equal(after.blockTree.by_id[line.id].due_at, "2026-12-23T08:00:00.000Z");
});
