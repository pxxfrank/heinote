import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// The date views of the personal todo list: today's tasks, overdue tasks and
// tomorrow's plan. A due time's local day decides the bucket; tomorrow's plan
// rolls into today when the next day arrives.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Todo-due-views-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-todo-due-views-browser-"));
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
      expect(basename(target)).toMatch(/^notes-todo-due-views-browser-/);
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

async function makeToken(page: Page, app: App) {
  return page.request.post(`${app.url}/api/tokens`, { data: { name: "todo-due-views", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
}

function localDay(offsetDays: number, hour = 9, minute = 0): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour, minute, 0, 0);
}

async function addTodo(page: Page, app: App, token: string, body: Record<string, unknown>) {
  const response = await page.request.post(`${app.url}/api/v1/todos`, {
    headers: { Authorization: `Bearer ${token}` },
    data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
}

function todoRailTab(page: Page) {
  return page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true });
}

test("today, overdue and tomorrow are due-day views of the unfinished todos", async ({ page, app }) => {
  await register(page, app, "todo_due_views");
  const token = await makeToken(page, app);
  await addTodo(page, app, token, { title: "今天到期任务", dueAt: localDay(0, 12).toISOString() });
  await addTodo(page, app, token, { title: "昨天逾期任务", dueAt: localDay(-1, 9).toISOString() });
  await addTodo(page, app, token, { title: "明天计划任务", dueAt: localDay(1, 9).toISOString() });
  await addTodo(page, app, token, { title: "无日期任务" });
  await addTodo(page, app, token, { title: "两天后任务", dueAt: localDay(2, 9).toISOString() });
  await addTodo(page, app, token, { title: "今天已完成任务", dueAt: localDay(0, 10).toISOString(), completed: true });

  await todoRailTab(page).click();
  const todoNav = page.getByRole("navigation", { name: "极简待办导航", exact: true });
  const todayNav = todoNav.locator('[data-todo-view="today"]');
  const overdueNav = todoNav.locator('[data-todo-view="overdue"]');
  const tomorrowNav = todoNav.locator('[data-todo-view="tomorrow"]');
  await expect(todayNav.locator(".sidebar__view-count")).toHaveText("1");
  await expect(overdueNav.locator(".sidebar__view-count")).toHaveText("1");
  await expect(tomorrowNav.locator(".sidebar__view-count")).toHaveText("1");

  const main = page.getByRole("main", { name: "极简待办", exact: true });
  const list = main.locator(".todo-list");

  // Today is the local due day, and today's completed tasks are not pending.
  await todayNav.click();
  await expect(main.locator(".todo-header__title")).toHaveText("今日任务");
  await expect(list).toContainText("今天到期任务");
  await expect(list).not.toContainText("昨天逾期任务");
  await expect(list).not.toContainText("明天计划任务");
  await expect(list).not.toContainText("无日期任务");
  await expect(list).not.toContainText("今天已完成任务");
  await expect(todayNav).toHaveAttribute("aria-current", "page");

  await overdueNav.click();
  await expect(main.locator(".todo-header__title")).toHaveText("逾期任务");
  await expect(list).toContainText("昨天逾期任务");
  await expect(list).not.toContainText("今天到期任务");
  await expect(list).not.toContainText("明天计划任务");

  await tomorrowNav.click();
  await expect(main.locator(".todo-header__title")).toHaveText("明日规划");
  await expect(list).toContainText("明天计划任务");
  await expect(list).not.toContainText("今天到期任务");
  await expect(list).not.toContainText("昨天逾期任务");
  await expect(main.locator(".todo-view-hint")).toContainText("明天会自动归入今日任务");
});

test("tomorrow's plan rolls into today when the day turns", async ({ page, app }) => {
  await register(page, app, "todo_due_rollover");
  const token = await makeToken(page, app);
  await addTodo(page, app, token, { title: "今天的任务", dueAt: localDay(0, 20).toISOString() });
  await addTodo(page, app, token, { title: "明天的任务", dueAt: localDay(1, 9).toISOString() });

  await todoRailTab(page).click();
  const todoNav = page.getByRole("navigation", { name: "极简待办导航", exact: true });
  await todoNav.locator('[data-todo-view="today"]').click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  const list = main.locator(".todo-list");
  await expect(list).toContainText("今天的任务");
  await expect(list).not.toContainText("明天的任务");

  // The next morning, as the page is woken up, tomorrow's plan is today's.
  await page.clock.setFixedTime(localDay(1, 8));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(main.locator(".todo-header__title")).toHaveText("今日任务");
  await expect(list).toContainText("明天的任务");
  await expect(list).not.toContainText("今天的任务");
});

test("tomorrow's plan rolls over at local midnight while the page stays open", async ({ page, app }) => {
  await register(page, app, "todo_due_midnight");
  const token = await makeToken(page, app);
  await addTodo(page, app, token, { title: "深夜前的今天", dueAt: localDay(0, 20).toISOString() });
  await addTodo(page, app, token, { title: "午夜后的今天", dueAt: localDay(1, 9).toISOString() });

  await todoRailTab(page).click();
  const todoNav = page.getByRole("navigation", { name: "极简待办导航", exact: true });
  await todoNav.locator('[data-todo-view="today"]').click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  let list = main.locator(".todo-list");
  await expect(list).toContainText("深夜前的今天");
  await expect(list).not.toContainText("午夜后的今天");

  const now = new Date();
  await page.clock.install({ time: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 30) });
  await page.reload();
  await todoRailTab(page).click();
  await todoNav.locator('[data-todo-view="today"]').click();
  list = main.locator(".todo-list");
  await expect(list).toContainText("深夜前的今天");
  await expect(list).not.toContainText("午夜后的今天");

  await page.clock.fastForward(60_000);
  await expect(list).toContainText("午夜后的今天");
  await expect(list).not.toContainText("深夜前的今天");
});
