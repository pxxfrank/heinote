import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

// Projects (分档) and the four quadrants of importance and urgency on personal todos.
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
  async todo(id: string): Promise<Json> {
    const listed = ok(await this.request("/todos?status=all&limit=200"));
    return listed.todos.find((item: Json) => item.id === id);
  }
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-todo-projects-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-todo-projects-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const browser = new Browser(() => server!.url);
  ok(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle: "todo_project_owner", displayName: "项目待办", password: "Todo-projects-2026!" },
  }), 201);
  const token = ok(await browser.request("/api/tokens", { method: "POST", body: { name: "todo-projects", access: "write" } }), 201).token as string;
  return { browser, agent: new Agent(browser, token) };
}

test("todos carry a project and a four-quadrant place, and can be filtered by either", async (t) => {
  const f = await fixture(t);
  const { agent } = f;
  const create = async (title: string, extra: Json = {}) =>
    ok(await agent.request("/todos", { method: "POST", body: { title, ...extra } }), 201);

  const announce = await create("发布公告", { project: "产品发布", quadrant: "q1" });
  const material = await create("整理素材", { project: "产品发布", quadrant: "q2" });
  const ticket = await create("回复工单", { project: "客户支持", quadrant: "q3" });
  const loose = await create("零散事项");
  assert.equal(announce.project, "产品发布");
  assert.equal(announce.quadrant, "q1");
  assert.equal(loose.project, null);
  assert.equal(loose.quadrant, null);

  // A project is a grouping: only its todos come back.
  const release = ok(await agent.request(`/todos?status=all&project=${encodeURIComponent("产品发布")}`));
  assert.deepEqual(release.todos.map((item: Json) => item.id).sort(), [announce.id, material.id].sort());
  // And each quadrant is its own slice.
  const importantNotUrgent = ok(await agent.request("/todos?status=all&quadrant=q2"));
  assert.deepEqual(importantNotUrgent.todos.map((item: Json) => item.id), [material.id]);
  const urgentNotImportant = ok(await agent.request("/todos?status=all&quadrant=q3"));
  assert.deepEqual(urgentNotImportant.todos.map((item: Json) => item.id), [ticket.id]);

  // A project a todo takes on joins the person's project list, to be picked
  // and managed later.
  const preferences = ok(await f.browser.request("/api/records/personal/workspace_settings?ids=preferences"));
  assert.deepEqual(preferences.find((row: Json) => row.id === "preferences")?.value.todo_projects, ["产品发布", "客户支持"]);

  // Managing the list: a rename follows every todo, a removal unfiles it.
  const renamedProjects = ok(await agent.request("/todos/projects", {
    method: "PUT",
    body: { projects: ["发布", "客户支持"], rename: { from: "产品发布", to: "发布" } },
  }));
  assert.equal(renamedProjects.renamed, 2);
  assert.deepEqual(renamedProjects.projects, ["发布", "客户支持"]);
  assert.equal((await agent.todo(announce.id)).project, "发布");
  assert.equal((await agent.todo(material.id)).project, "发布");
  const removedProjects = ok(await agent.request("/todos/projects", {
    method: "PUT",
    body: { projects: ["客户支持"], clear: ["发布"] },
  }));
  assert.equal(removedProjects.cleared, 2);
  assert.equal((await agent.todo(announce.id)).project, null);
  assert.equal((await agent.todo(material.id)).project, null);
  const badRename = await agent.request("/todos/projects", {
    method: "PUT",
    body: { projects: ["客户支持"], rename: { from: "", to: "改名" } },
  });
  assert.equal(badRename.status, 400, JSON.stringify(badRename.body));

  // Moving a todo between projects and quadrants, then clearing both.
  ok(await agent.request(`/todos/${announce.id}`, { method: "PATCH", body: { project: " 客户支持 ", quadrant: "q4" } }), 200);
  const moved = await agent.todo(announce.id);
  assert.equal(moved.project, "客户支持");
  assert.equal(moved.quadrant, "q4");
  assert.ok(!ok(await agent.request(`/todos?status=all&project=${encodeURIComponent("产品发布")}`)).todos.some((item: Json) => item.id === announce.id));
  ok(await agent.request(`/todos/${announce.id}`, { method: "PATCH", body: { project: null, quadrant: null } }), 200);
  const cleared = await agent.todo(announce.id);
  assert.equal(cleared.project, null);
  assert.equal(cleared.quadrant, null);

  // Bad quadrants are refused; an empty project clears rather than making a "" project.
  const bad = await agent.request("/todos", { method: "POST", body: { title: "坏象限", quadrant: "q5" } });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  const blank = await create("空项目", { project: "   " });
  assert.equal(blank.project, null);

  // A todo made from a page's to-do line starts with neither, ready to be filed.
  const page = ok(await agent.request("/pages", {
    method: "POST",
    body: { title: "项目页", markdown: "- [ ] 页面里的任务" },
  }), 201);
  const listed = ok(await agent.request("/todos?status=all&limit=200"));
  const fromPage = listed.todos.find((item: Json) => item.sourcePageId === page.id);
  assert.ok(fromPage);
  assert.equal(fromPage.project, null);
  assert.equal(fromPage.quadrant, null);
});
