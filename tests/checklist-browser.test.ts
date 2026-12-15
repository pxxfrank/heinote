import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// The gathered checklist in a document: every to-do line listed above the
// body, ticked, dated and linked (or kept local) in one place.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Checklist-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-checklist-browser-"));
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
      expect(basename(target)).toMatch(/^notes-checklist-browser-/);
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

test("a document gathers its to-do lines into a checklist that can be tucked, ticked, dated and unlinked", async ({ page, app }) => {
  await register(page, app, "checklist_owner");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "checklist", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };

  const created = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: auth,
    data: { title: "周报整理", markdown: "- [ ] 写周报\n- [ ] 准备评审\n- [ ] 购买礼物" },
  }).then((response) => response.json());

  const pageBody = await page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth })
    .then((response) => response.json());
  const blocks = Object.values(pageBody.page.block_tree.by_id as Record<string, {
    id: string;
    kind: string;
    content: Array<{ text: string }>;
  }>);
  const idOf = (text: string) => {
    const block = blocks.find((candidate) => candidate.kind === "todo"
      && candidate.content.map((run) => run.text).join("") === text);
    expect(block, `todo block ${text}`).toBeTruthy();
    return block!.id;
  };
  const weekly = idOf("写周报");
  const review = idOf("准备评审");
  const gift = idOf("购买礼物");

  const readPage = async () => page.request.get(`${app.url}/api/v1/pages/${created.id}`, { headers: auth })
    .then((response) => response.json());
  const readTodos = async (): Promise<Todo[]> => page.request
    .get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos);
  const todoFromLine = async (blockId: string) => (await readTodos()).find((todo) => todo.sourceBlockId === blockId);

  await page.goto(`${app.url}/?page=${created.id}`);
  const checklist = page.locator(".doc-checklist");
  await expect(checklist).toBeVisible();
  await expect(checklist.locator(".doc-checklist__toggle")).toContainText("待办清单");
  await expect(checklist.locator(".doc-checklist__count")).toHaveText("3 项未完成 · 共 3 项");
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(3);
  for (const text of ["写周报", "准备评审", "购买礼物"]) {
    await expect(checklist.locator(".doc-checklist__title", { hasText: text })).toBeVisible();
  }

  // Every gathered line has its todo, and every row says so.
  for (const blockId of [weekly, review, gift]) {
    await expect.poll(async () => Boolean(await todoFromLine(blockId))).toBe(true);
  }
  await expect(checklist.locator(".doc-checklist__sync", { hasText: "已同步" })).toHaveCount(3);

  // Ticking in the gathered list ticks the line and its todo.
  const weeklyRow = checklist.locator(`.doc-checklist__item[data-checklist-item="${weekly}"]`);
  await weeklyRow.locator(".doc-checklist__check").click();
  await expect(weeklyRow).toHaveClass(/is-done/);
  await expect(checklist.locator(".doc-checklist__count")).toHaveText("2 项未完成 · 共 3 项");
  await expect.poll(async () => {
    const p = await readPage();
    return p.page.block_tree.by_id[weekly].checked;
  }).toBe(true);
  await expect.poll(async () => (await todoFromLine(weekly))?.completed).toBe(true);

  // The date chip sets the due moment; the todo follows.
  const reviewRow = checklist.locator(`.doc-checklist__item[data-checklist-item="${review}"]`);
  await reviewRow.locator(".doc-checklist__due").click();
  const dueDialog = page.getByRole("dialog", { name: "设置截止时间", exact: true });
  await dueDialog.getByLabel("到期日期").fill("2031-04-06");
  await dueDialog.getByLabel("到期时间").fill("10:15");
  await dueDialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(reviewRow.locator(".doc-checklist__due")).toContainText("2031年4月6日 10:15");
  await expect.poll(async () => {
    const p = await readPage();
    return p.page.block_tree.by_id[review].due_at;
  }).toBeTruthy();
  expect((await todoFromLine(review))?.dueAt).toBe((await readPage()).page.block_tree.by_id[review].due_at);

  // A line can be kept out of the todo list; it stays in the checklist and
  // its tick and date stay local. Turning it back on makes its todo again.
  const giftRow = checklist.locator(`.doc-checklist__item[data-checklist-item="${gift}"]`);
  await expect(giftRow.locator(".doc-checklist__sync")).toContainText("已同步");
  await giftRow.locator(".doc-checklist__sync").click();
  await expect(giftRow.locator(".doc-checklist__sync")).toContainText("仅本文档");
  await expect.poll(async () => {
    const p = await readPage();
    const block = p.page.block_tree.by_id[gift];
    return { linked: block.todo_id ?? null, unlinked: block.todo_unlinked === true };
  }).toEqual({ linked: null, unlinked: true });
  await expect.poll(async () => (await todoFromLine(gift))).toBeUndefined();
  await expect.poll(async () => (await readTodos()).some((todo) => todo.title === "购买礼物")).toBe(false);
  await expect.poll(async () => page.request
    .get(`${app.url}/api/v1/todos?status=trashed&limit=200`, { headers: auth })
    .then(async (response) => ((await response.json()) as { todos: Todo[] }).todos
      .some((todo) => todo.title === "购买礼物" && todo.sourcePageId === null))).toBe(true);

  await giftRow.locator(".doc-checklist__check").click();
  await expect(giftRow).toHaveClass(/is-done/);
  await expect.poll(async () => (await readPage()).page.block_tree.by_id[gift].checked).toBe(true);

  await giftRow.locator(".doc-checklist__sync").click();
  await expect(giftRow.locator(".doc-checklist__sync")).toContainText("已同步");
  await expect.poll(async () => {
    const todo = await todoFromLine(gift);
    return { isBack: Boolean(todo), completed: todo?.completed };
  }).toEqual({ isBack: true, completed: true });

  // The whole gathered list tucks away behind its header and opens again.
  await checklist.locator(".doc-checklist__toggle").click();
  await expect(checklist.locator(".doc-checklist__list")).toHaveCount(0);
  await expect(checklist.locator(".doc-checklist__count")).toBeVisible();
  await checklist.locator(".doc-checklist__toggle").click();
  await expect(checklist.locator(".doc-checklist__list")).toHaveCount(1);
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(3);

  // A to-do line made in the document joins the gathered list by itself, and
  // its newly made todo is marked as synced.
  const lastLine = page.locator(".block--todo .block__editable").last();
  await lastLine.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("新的清单事项");
  await expect(checklist.locator(".doc-checklist__title", { hasText: "新的清单事项" })).toBeVisible();
  await expect(checklist.locator(".doc-checklist__item")).toHaveCount(4);
  await expect.poll(async () => {
    const p = await readPage();
    const block = Object.values(p.page.block_tree.by_id as Record<string, {
      id: string;
      kind: string;
      content: Array<{ text: string }>;
      todo_id?: string;
    }>).find((candidate) => candidate.kind === "todo"
      && candidate.content.map((run) => run.text).join("") === "新的清单事项");
    return Boolean(block?.todo_id);
  }).toBe(true);
});
