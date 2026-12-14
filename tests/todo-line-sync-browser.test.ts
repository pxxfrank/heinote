import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// A to-do line in a document syncs with the personal todo it makes —
// the page's menu makes the todo, the line's chip sets the due moment, and
// both the line and the todo tick each other.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Item99-todo-line-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-item99-todo-line-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: directory,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-item99-todo-line-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "切换空间", exact: true })
      .or(page.getByRole("navigation", { name: "移动端命令坞", exact: true })),
  ).toBeVisible();
}

test("a document's to-do line and its todo stay in step, both ways", async ({ page, app }) => {
  await register(page, app, "todo_line_sync");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "todo-line-sync", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const readTodo = async (todoId: string): Promise<{ title: string; completed: boolean; dueAt: string | null }> => {
    const body = await page.request.get(`${app.url}/api/v1/todos?status=all`, { headers: auth }).then((response) => response.json());
    return body.todos.find((item: { id: string }) => item.id === todoId);
  };

  const created = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: auth,
    data: { title: "待办同步", markdown: "- [ ] 写周报" },
  }).then((response) => response.json());
  const doc = await page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth }).then((response) => response.json());
  const line = Object.values(doc.page.block_tree.by_id as Record<string, { id: string; kind: string }>)
    .find((block) => block.kind === "todo");
  expect(line).toBeTruthy();

  await page.goto(`${app.url}/?page=${created.id}`);
  const row = page.locator(`.block[data-block-id="${line!.id}"]`);
  await expect(row).toBeVisible();

  // The line's menu makes the todo.
  await row.hover();
  await row.locator(".block__handle").click();
  await page.getByRole("menuitem", { name: "同步到待办", exact: true }).click();
  await expect(page.getByText("已同步到待办", { exact: true })).toBeVisible();
  // The server's reset brings the link onto the line.
  await expect(row.locator(".block__todo-synced")).toBeVisible();
  const listed = await page.request.get(`${app.url}/api/v1/todos?status=all`, { headers: auth }).then((response) => response.json());
  const todo = listed.todos.find((item: { sourcePageId: string | null }) => item.sourcePageId === created.id);
  expect(todo?.title).toBe("写周报");

  // The line's chip sets the due moment; the todo follows.
  await row.locator(".block__todo-due").click();
  const dialog = page.getByRole("dialog", { name: "到期时间" });
  await dialog.getByLabel("到期日期").fill("2031-03-05");
  await dialog.getByLabel("到期时间").fill("09:30");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(row.locator(".block__todo-due")).toContainText("2031年3月5日 09:30");
  await expect.poll(async () => (await readTodo(todo.id))?.dueAt).toBeTruthy();
  const due = (await readTodo(todo.id))?.dueAt;
  const after = await page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth }).then((response) => response.json());
  expect(after.page.block_tree.by_id[line!.id].due_at).toBe(due);

  // The todo is listed with the same due moment, and ticking it ticks the line.
  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true }).click();
  const todoRow = page.locator(`.todo-row[data-todo-id="${todo.id}"]`);
  await expect(todoRow).toBeVisible();
  await expect(todoRow).toContainText("2031年3月5日 09:30");
  await todoRow.locator(".todo-check").click();
  await expect.poll(async () => (await readTodo(todo.id))?.completed).toBe(true);
  // The Todos view stays open across reloads: go back to the page list first.
  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Files", exact: true }).click();
  await page.goto(`${app.url}/?page=${created.id}`);
  const checkbox = page.locator(`.block[data-block-id="${line!.id}"] .checkbox`);
  await expect(checkbox).toHaveClass(/is-checked/);

  // Unticking the line unt ticks the todo.
  await checkbox.click();
  await expect.poll(async () => (await readTodo(todo.id))?.completed).toBe(false);
  await expect(checkbox).not.toHaveClass(/is-checked/);
});
