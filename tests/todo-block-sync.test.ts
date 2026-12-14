import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

// A to-do line in a document or memo makes its own personal todo, and the two
// stay in step both ways.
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
  async todos(): Promise<Json[]> {
    return ok(await this.request("/todos?status=all")).todos;
  }
  async todoOfBlock(pageId: string, blockId: string): Promise<Json | undefined> {
    return (await this.todos()).find((item) => item.sourcePageId === pageId && item.sourceBlockId === blockId);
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

async function readMemo(agent: Agent, memoId: string): Promise<Json> {
  const listed = ok(await agent.request(`/memos?around=${encodeURIComponent(memoId)}`));
  const found = listed.memos.find((item: Json) => item.id === memoId);
  assert.ok(found, "the memo is still listed");
  return found;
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

test("a page's to-do line makes its todo by itself and stays in step both ways", async (t) => {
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

  // Marking the lines as to-dos made their todos; nothing was asked for by hand.
  const openTodo = await agent.todoOfBlock(pageId, openLine.id);
  const doneTodo = await agent.todoOfBlock(pageId, doneLine.id);
  assert.ok(openTodo, "the open line made a todo");
  assert.ok(doneTodo, "the ticked line made a todo");
  assert.equal(openTodo.title, "写周报");
  assert.equal(openTodo.completed, false);
  assert.equal(doneTodo.completed, true);
  assert.ok(doneTodo.completedAt);
  assert.equal(openTodo.sourcePage.title, "周报");
  assert.deepEqual(openTodo.linkedPageIds, [pageId]);
  // Both lines name their todo.
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_id, openTodo.id);
  assert.equal(page.page.block_tree.by_id[doneLine.id].todo_id, doneTodo.id);
  // The line is already linked; asking again is refused rather than doubling it.
  const again = await agent.request("/todos", { method: "POST", body: { sourcePageId: pageId, sourceBlockId: openLine.id } });
  assert.equal(again.status, 409, JSON.stringify(again.body));

  // A due moment set in the page reaches the todo.
  const due = "2026-12-20T09:30:00.000Z";
  await agent.submitOps(page, [{ type: "set_block_fields", blockId: openLine.id, patch: { due_at: due } }]);
  assert.equal((await agent.todos()).find((item) => item.id === openTodo.id)?.dueAt, due);

  // Todo → page: the name, tick and due moment are written back on the line.
  const later = "2026-12-21T10:00:00.000Z";
  ok(await agent.request(`/todos/${openTodo.id}`, {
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
  const synced = (await agent.todos()).find((item) => item.id === openTodo.id);
  assert.equal(synced.title, "写周报（页面改）");
  assert.equal(synced.completed, false);
  assert.equal(synced.completedAt, null);
  assert.equal(synced.dueAt, null);

  // Unlinking the line takes the todo's source away and stops new todos from
  // being made for that line.
  page = await agent.page(pageId);
  await agent.submitOps(page, [{ type: "set_block_fields", blockId: openLine.id, patch: { todo_id: null, todo_unlinked: true } }]);
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_id, undefined);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_unlinked, true);
  const listed = await agent.todos();
  assert.equal(listed.find((item) => item.id === openTodo.id)?.sourcePageId, null);
  const countBeforeEdit = listed.length;
  await agent.submitOps(page, [{ type: "set_block_fields", blockId: openLine.id, patch: { due_at: "2026-12-22T08:00:00.000Z" } }]);
  assert.equal((await agent.todos()).length, countBeforeEdit, "an unlinked line does not make another todo");
  assert.equal(await agent.todoOfBlock(pageId, openLine.id), undefined);

  // Linking it by hand again works and keeps the two in step.
  const relinked = ok(await agent.request("/todos", { method: "POST", body: { sourcePageId: pageId, sourceBlockId: openLine.id } }), 201);
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_id, relinked.id);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_unlinked, undefined);

  // Trashing the todo takes the link off the line and remembers it: editing
  // the line does not make another todo behind the person's back.
  ok(await agent.request(`/todos/${relinked.id}`, { method: "DELETE" }));
  page = await agent.page(pageId);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_id, undefined);
  assert.equal(page.page.block_tree.by_id[openLine.id].todo_unlinked, true);
  const countBeforeTrashEdit = (await agent.todos()).length;
  await agent.submitOps(page, [{ type: "set_block_fields", blockId: openLine.id, patch: { checked: true } }]);
  assert.equal((await agent.todos()).length, countBeforeTrashEdit, "a trashed todo is not remade behind the person's back");
  // Restored, it stands on its own.
  const restored = ok(await agent.request(`/todos/${relinked.id}/restore`, { method: "POST" }));
  assert.equal(restored.sourcePageId, null);
  assert.equal(restored.sourcePage, null);

  // An empty to-do line waits for words before it makes a todo.
  const empty = ok(await agent.request("/pages", { method: "POST", body: { title: "空的", text: "" } }), 201);
  let emptyPage = await agent.page(empty.id);
  const emptyBlock = Object.values(emptyPage.page.block_tree.by_id as Record<string, Json>)[0];
  const beforeEmpty = (await agent.todos()).length;
  await agent.submitOps(emptyPage, [{ type: "set_block_fields", blockId: emptyBlock.id, patch: { kind: "todo" } }]);
  assert.equal((await agent.todos()).length, beforeEmpty, "no todo for an empty line");
  emptyPage = await agent.page(empty.id);
  const emptyRecord = `${empty.id.length}_${empty.id}_${emptyBlock.id}`;
  await agent.submitOps(emptyPage, [{ type: "text", field: `blocks/${encodeURIComponent(emptyRecord)}/content`, ops: [{ insert: "补测试" }] }]);
  const made = await agent.todoOfBlock(empty.id, emptyBlock.id);
  assert.equal(made?.title, "补测试");
  assert.equal(made?.sourcePage.title, "空的");

  // A page in a team space has no personal todo: nothing is made, and the
  // sync is refused.
  const kb = ok(await f.browser.request("/api/knowledge-bases", { method: "POST", body: { requestId: randomUUID(), name: "团队" } }), 201);
  const teamPage = ok(await agent.request("/pages", {
    method: "POST",
    body: { spaceId: kb.spaceId, title: "团队页", markdown: "- [ ] 团队待办" },
  }), 201);
  const teamBlock = todoBlocks(await agent.page(teamPage.id))[0];
  assert.equal(teamBlock.todo_id, undefined);
  const refused = await agent.request("/todos", { method: "POST", body: { sourcePageId: teamPage.id, sourceBlockId: teamBlock.id } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
});

test("a memo's to-do line makes its todo by itself too", async (t) => {
  const f = await fixture(t);
  const { agent } = f;
  const memo = ok(await agent.request("/memos", {
    method: "POST",
    body: { markdown: "- [ ] 闪念待办" },
  }), 201);
  const line = todoBlocks(memo)[0];
  assert.ok(line, JSON.stringify(memo.blockTree));

  const todo = await agent.todoOfBlock(memo.id, line.id);
  assert.ok(todo, "the memo's line made its todo");
  assert.equal(todo.title, "闪念待办");
  assert.ok(todo.sourcePage, "a memo is a valid source page");
  assert.deepEqual(todo.linkedPageIds, []);

  // A memo saves its whole block tree: a tick there reaches the todo.
  const fresh = await readMemo(agent, memo.id);
  assert.equal(fresh.blockTree.by_id[line.id].todo_id, todo.id);
  const due = "2026-12-22T08:00:00.000Z";
  ok(await agent.request(`/memos/${memo.id}`, {
    method: "PATCH",
    body: {
      blockTree: {
        by_id: {
          ...fresh.blockTree.by_id,
          [line.id]: { ...fresh.blockTree.by_id[line.id], checked: true, due_at: due },
        },
      },
    },
  }));
  const afterTick = (await agent.todos()).find((item) => item.id === todo.id);
  assert.equal(afterTick.completed, true);
  assert.equal(afterTick.dueAt, due);

  // The todo's side goes back into the memo's line.
  ok(await agent.request(`/todos/${todo.id}`, { method: "PATCH", body: { title: "闪念待办（改）", dueAt: "2026-12-23T08:00:00.000Z" } }));
  const after = await readMemo(agent, memo.id);
  assert.equal(textOf(after.blockTree.by_id[line.id]), "闪念待办（改）");
  assert.equal(after.blockTree.by_id[line.id].due_at, "2026-12-23T08:00:00.000Z");

  // Unlinking in the memo keeps the todo but stops the line making another.
  ok(await agent.request(`/memos/${memo.id}`, {
    method: "PATCH",
    body: {
      blockTree: {
        by_id: {
          ...after.blockTree.by_id,
          [line.id]: { ...after.blockTree.by_id[line.id], todo_id: undefined, todo_unlinked: true },
        },
      },
    },
  }));
  const unlinked = await readMemo(agent, memo.id);
  assert.equal(unlinked.blockTree.by_id[line.id].todo_id, undefined);
  assert.equal((await agent.todos()).find((item) => item.id === todo.id)?.sourcePageId, null);
  const countBeforeEdit = (await agent.todos()).length;
  ok(await agent.request(`/memos/${memo.id}`, {
    method: "PATCH",
    body: {
      blockTree: {
        by_id: {
          ...unlinked.blockTree.by_id,
          [line.id]: { ...unlinked.blockTree.by_id[line.id], due_at: "2026-12-24T08:00:00.000Z" },
        },
      },
    },
  }));
  assert.equal((await agent.todos()).length, countBeforeEdit, "an unlinked line makes no new todo");

  // Linking it by hand again works.
  const again = ok(await agent.request("/todos", {
    method: "POST",
    body: { sourcePageId: memo.id, sourceBlockId: line.id },
  }), 201);
  assert.equal(again.sourcePage.pageId, memo.id);
});
