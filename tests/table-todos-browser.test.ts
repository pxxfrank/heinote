import { test as base, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// A simple table cell can hold a to-do list. The lines are real to-do blocks
// (children of the table), so they take part in the personal todo sync and
// the document's gathered checklist like any other to-do line.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Table-todos-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-table-todos-browser-"));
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
      expect(basename(target)).toMatch(/^notes-table-todos-browser-/);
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

type Todo = {
  id: string;
  title: string;
  completed: boolean;
  dueAt: string | null;
  sourcePageId: string | null;
  sourceBlockId: string | null;
};

/** Drag a cell selection from one cell's words to another's. */
async function dragCells(
  page: Page,
  from: ReturnType<Page["locator"]>,
  to: ReturnType<Page["locator"]>,
) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  expect(a && b).toBeTruthy();
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2);
  await page.mouse.down();
  await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 6 });
  await page.mouse.up();
}

test("a table cell's to-do list is inserted, typed, dated and synced to the todo list", async ({ page, app }) => {
  await register(page, app, "table_todos_owner");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "table-todos", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const created = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: auth,
    data: { title: "表格待办", markdown: "| 列A | 列B |\n| --- | --- |\n| 文本 |  |" },
  }).then((response) => response.json());

  const readPage = async () => page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth })
    .then((response) => response.json());
  const readTodos = async (): Promise<Todo[]> => page.request
    .get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos);
  const todoFromBlock = async (blockId: string) => (await readTodos()).find((todo) => todo.sourceBlockId === blockId);
  const blockText = (block: { content?: Array<{ text: string }> }) => (block.content ?? []).map((run) => run.text).join("");
  const blockByText = async (text: string) => Object.values((await readPage()).page.block_tree.by_id as Record<string, {
    id: string;
    kind: string;
    table_cell?: string;
    content?: Array<{ text: string }>;
  }>).find((block) => block.kind === "todo" && blockText(block) === text);

  await page.goto(`${app.url}/?page=${created.id}`);
  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cellText = table.locator('td[data-row-index="1"][data-column-index="0"] .stbl__text');
  await expect(cellText).toHaveText("文本");

  // Right-press a cell: the cell menu inserts a to-do list into it.
  await cellText.click({ button: "right" });
  const insert = page.getByRole("menuitem", { name: "插入待办列表", exact: true });
  await expect(insert).toBeVisible();
  await insert.click();
  const todoFields = table.locator(".stbl__todo-text");
  await expect(todoFields).toHaveCount(1);
  await expect(todoFields.first()).toBeFocused();

  await page.keyboard.type("表内第一项");
  await expect.poll(async () => (await readTodos()).some((todo) => todo.title === "表内第一项")).toBe(true);
  expect((await blockByText("表内第一项"))?.table_cell).toBeTruthy();
  const checklist = page.locator(".doc-checklist");
  await expect(checklist).toBeVisible();
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(1);
  await expect(checklist).toContainText("表内第一项");
  await expect(checklist).toContainText("已同步");

  // Enter continues the cell's list, as it does an ordinary to-do line.
  await page.keyboard.press("Enter");
  await expect(todoFields).toHaveCount(2);
  await expect(todoFields.nth(1)).toBeFocused();
  await page.keyboard.type("表内第二项");
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(2);

  // The cell's own "+ 添加待办" adds another line below.
  await table.locator(".stbl__todo-add").click();
  await expect(todoFields).toHaveCount(3);
  await expect(todoFields.nth(2)).toBeFocused();
  await page.keyboard.type("表内第三项");
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(3);
  await expect.poll(async () => (await readTodos()).length).toBe(3);

  // The date chip on a cell line dates the line, the checklist row and the todo.
  const second = table.locator(".stbl__todo-item").nth(1);
  await second.hover();
  await second.locator(".stbl__todo-due").click();
  const dueDialog = page.getByRole("dialog", { name: "到期时间", exact: true });
  await dueDialog.getByLabel("到期日期").fill("2031-04-06");
  await dueDialog.getByLabel("到期时间").fill("10:15");
  await dueDialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(second.locator(".stbl__todo-due")).toContainText("2031年4月6日 10:15");
  const datedBlock = await blockByText("表内第二项");
  expect(datedBlock).toBeTruthy();
  await expect.poll(async () => (await todoFromBlock(datedBlock!.id))?.dueAt)
    .toBe((await readPage()).page.block_tree.by_id[datedBlock!.id].due_at);
  await expect(checklist.locator(".doc-checklist__item", { hasText: "表内第二项" }).locator(".doc-checklist__due"))
    .toContainText("2031年4月6日 10:15");

  // Ticking the cell's checkbox ticks the gathered checklist and the todo.
  const first = table.locator(".stbl__todo-item").nth(0);
  await first.locator(".stbl__todo-check").click();
  await expect(first.locator(".stbl__todo-check")).toHaveClass(/is-checked/);
  await expect(checklist.locator(".doc-checklist__count")).toHaveText("2 项未完成 · 共 3 项");
  const firstBlock = await blockByText("表内第一项");
  await expect.poll(async () => (await todoFromBlock(firstBlock!.id))?.completed).toBe(true);

  // And ticking the gathered checklist ticks the line back in the cell.
  const secondChecklistRow = checklist.locator(".doc-checklist__item", { hasText: "表内第二项" });
  await secondChecklistRow.locator(".doc-checklist__check").click();
  await expect(second.locator(".stbl__todo-check")).toHaveClass(/is-checked/);
  await expect(checklist.locator(".doc-checklist__count")).toHaveText("1 项未完成 · 共 3 项");
  await expect.poll(async () => (await todoFromBlock(datedBlock!.id))?.completed).toBe(true);

  // The pending line is in the personal todo list.
  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true }).click();
  await expect(page.locator(".todo-row", { hasText: "表内第三项" }).first()).toBeVisible();
});

test("deleting a table row removes the to-do lines in its cells", async ({ page, app }) => {
  await register(page, app, "table_todos_row_delete");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "table-todos-row", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const created = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: auth,
    data: { title: "删除行待办", markdown: "| 列A | 列B |\n| --- | --- |\n| 文本 |  |" },
  }).then((response) => response.json());
  const readPage = async () => page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth })
    .then((response) => response.json());
  const readTodos = async (): Promise<Todo[]> => page.request
    .get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos);

  await page.goto(`${app.url}/?page=${created.id}`);
  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cellText = table.locator('td[data-row-index="1"][data-column-index="0"] .stbl__text');
  await cellText.click({ button: "right" });
  await page.getByRole("menuitem", { name: "插入待办列表", exact: true }).click();
  const field = table.locator(".stbl__todo-text").first();
  await expect(field).toBeFocused();
  await page.keyboard.type("整行删除待办");
  await expect.poll(async () => (await readTodos()).some((todo) => todo.title === "整行删除待办")).toBe(true);
  const prior = Object.values((await readPage()).page.block_tree.by_id as Record<string, { table_cell?: string }>)
    .filter((block) => block.table_cell);
  expect(prior).toHaveLength(1);

  await cellText.hover();
  const rowGrip = page.locator(".stbl__grip--row").first();
  await expect(rowGrip).toBeVisible();
  await rowGrip.click();
  await page.getByRole("menuitem", { name: "删除行", exact: true }).click();

  await expect(table.locator(".stbl__todo-list")).toHaveCount(0);
  await expect(page.locator(".doc-checklist")).toHaveCount(0);
  await expect.poll(async () => Object.values((await readPage()).page.block_tree.by_id as Record<string, { table_cell?: string }>)
    .some((block) => block.table_cell)).toBe(false);
  // Deleting the line forgets its source, as deleting a to-do line does; the
  // todo itself stays in the personal list.
  await expect.poll(async () => (await readTodos()).find((todo) => todo.title === "整行删除待办")?.sourceBlockId).toBeNull();

  // Undo restores the row together with its cell's to-do line.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(table.locator(".stbl__todo-list")).toHaveCount(1);
});

test("a merge cannot swallow another cell's to-do list", async ({ page, app }) => {
  await register(page, app, "table_todos_merge");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "table-todos-merge", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const created = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: auth,
    data: { title: "合并保护", markdown: "| 列A | 列B |\n| --- | --- |\n| 文本 |  |" },
  }).then((response) => response.json());
  const readTodos = async (): Promise<Todo[]> => page.request
    .get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos);

  await page.goto(`${app.url}/?page=${created.id}`);
  const table = page.locator(".stbl__table").first();
  await expect(table).toBeVisible();
  const cellText = (row: number, column: number) =>
    table.locator(`td[data-row-index="${row}"][data-column-index="${column}"] .stbl__text`);
  await cellText(1, 1).click({ button: "right" });
  await page.getByRole("menuitem", { name: "插入待办列表", exact: true }).click();
  const todo = table.locator(".stbl__todo-text").first();
  await expect(todo).toBeFocused();
  await page.keyboard.type("不能被合并吞掉的待办");
  await expect.poll(async () => (await readTodos()).some((item) => item.title === "不能被合并吞掉的待办")).toBe(true);
  await expect(page.locator(".doc-checklist")).toContainText("已同步");
  // Let the auto-sync page reset settle before selecting cells.
  await page.waitForTimeout(700);

  await dragCells(page, cellText(1, 0), cellText(1, 1));
  await expect(page.getByRole("button", { name: "Merge cells", exact: true })).toBeDisabled();
  // The same selection offers the merge in its cell menu, also disabled.
  const box = await cellText(1, 0).boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2, { button: "right" });
  const mergeItem = page.getByRole("menuitem", { name: /合并.*单元格/ });
  await expect(mergeItem).toBeDisabled();
});

test("a memo's table draws its cell to-do lines in the cell and ticks them", async ({ page, app }) => {
  await register(page, app, "table_todos_memo");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "table-todos-memo", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const readTodos = async (): Promise<Todo[]> => page.request
    .get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos);

  const memo = await page.request.post(`${app.url}/api/v1/memos`, {
    headers: auth,
    data: { markdown: "| 列A | 列B |\n| --- | --- |\n| 文本 |  |" },
  }).then((response) => response.json());
  expect(memo.id).toBeTruthy();
  const tree = structuredClone(memo.blockTree) as {
    by_id: Record<string, {
      id: string;
      kind: string;
      parent_id: string | null;
      order: number;
      content?: Array<{ text: string }>;
      checked?: boolean;
      table_cell?: string;
      table?: { columns: Array<{ id: string }>; rows: Record<string, { order: number }> };
    }>;
  };
  const tableBlock = Object.values(tree.by_id).find((block) => block.kind === "table");
  expect(tableBlock).toBeTruthy();
  const rowId = Object.keys(tableBlock!.table!.rows)[0];
  const columnId = tableBlock!.table!.columns[0].id;
  const todoId = `block_${randomUUID()}`;
  tree.by_id[todoId] = {
    id: todoId,
    kind: "todo",
    parent_id: tableBlock!.id,
    order: 1024,
    content: [{ text: "闪念表内待办" }],
    checked: false,
    table_cell: `${rowId}:${columnId}`,
  };
  const patched = await page.request.patch(`${app.url}/api/v1/memos/${memo.id}`, {
    headers: auth,
    data: { blockTree: tree },
  });
  expect(patched.ok()).toBe(true);
  await expect.poll(async () => (await readTodos()).some((todo) => todo.title === "闪念表内待办")).toBe(true);

  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Memos", exact: true }).click();
  const card = page.locator(".memo-entry").first();
  await expect(card).toBeVisible();
  const row = card.locator(".memo-table-todo", { hasText: "闪念表内待办" });
  await expect(row).toBeVisible();
  await expect(row.locator(".memo-table-todo__text")).toHaveText("闪念表内待办");
  // It is drawn in the table cell, not as an ordinary block under the table.
  await expect(card.locator(".block--todo")).toHaveCount(0);

  await row.locator(".checkbox").click();
  await expect(row.locator(".checkbox")).toHaveClass(/is-checked/);
  await expect.poll(async () => (await readTodos()).find((todo) => todo.title === "闪念表内待办")?.completed).toBe(true);
});
