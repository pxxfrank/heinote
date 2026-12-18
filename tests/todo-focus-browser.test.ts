import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// The focused todo landing page: a compact summary, a single next step,
// unfinished tasks grouped by quadrant in importance order, the sort mode
// that keeps manual dragging, and its mobile layout.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Todo-focus-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-todo-focus-browser-"));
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
      expect(basename(target)).toMatch(/^notes-todo-focus-browser-/);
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
  return page.request.post(`${app.url}/api/tokens`, { data: { name: "todo-focus", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
}

function localDay(offsetDays: number, hour = 9, minute = 0): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour, minute, 0, 0);
}

async function addTodo(
  page: Page,
  app: App,
  token: string,
  body: Record<string, unknown>,
): Promise<{ id: string }> {
  const response = await page.request.post(`${app.url}/api/v1/todos`, {
    headers: { Authorization: `Bearer ${token}` },
    data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

function todoRailTab(page: Page) {
  return page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true });
}

function todoNav(page: Page) {
  return page.getByRole("navigation", { name: "极简待办导航", exact: true });
}

function summaryValue(page: Page, key: "overdue" | "today" | "q1" | "all") {
  return page.getByRole("main", { name: "极简待办", exact: true })
    .locator(`[data-todo-summary="${key}"] .todo-summary__value`);
}

test("active view groups by quadrant, picks the next step and lets the summary navigate", async ({ page, app }) => {
  await register(page, app, "todo_focus_desktop");
  const token = await makeToken(page, app);

  const pinned = await addTodo(page, app, token, { title: "置顶紧急", quadrant: "q1", pinned: true });
  const overdue = await addTodo(page, app, token, {
    title: "已逾期紧急",
    quadrant: "q1",
    dueAt: localDay(-1, 9).toISOString(),
  });
  await addTodo(page, app, token, { title: "今日紧急", quadrant: "q1", dueAt: localDay(0, 18).toISOString() });
  await addTodo(page, app, token, { title: "无日期紧急 A", quadrant: "q1", order: 10 });
  await addTodo(page, app, token, { title: "无日期紧急 B", quadrant: "q1", order: 20 });
  await addTodo(page, app, token, { title: "重要计划", quadrant: "q2", project: "产品发布" });
  await addTodo(page, app, token, { title: "紧急杂事", quadrant: "q3" });
  await addTodo(page, app, token, { title: "随手小事", quadrant: "q4" });
  await addTodo(page, app, token, { title: "未分象限事项" });
  await addTodo(page, app, token, {
    title: "已完成的紧急",
    quadrant: "q1",
    dueAt: localDay(0, 10).toISOString(),
    completed: true,
  });

  await todoRailTab(page).click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main.locator(".todo-row", { hasText: "置顶紧急" })).toBeVisible();

  // The summary answers "what is left" and excludes finished tasks.
  await expect(summaryValue(page, "overdue")).toHaveText("1");
  await expect(summaryValue(page, "today")).toHaveText("1");
  await expect(summaryValue(page, "q1")).toHaveText("5");
  await expect(summaryValue(page, "all")).toHaveText("9");

  // Groups render in importance order: q1 -> q2 -> q3 -> q4 -> unplaced.
  await expect(main.locator(".todo-group")).toHaveCount(5);
  expect(await main.locator(".todo-group").evaluateAll((groups) => (
    groups.map((group) => group.getAttribute("data-todo-group"))
  ))).toEqual(["q1", "q2", "q3", "q4", "none"]);

  // Inside q1: pinned first, then overdue, today, and undated by manual order.
  const q1 = main.locator('.todo-group[data-todo-group="q1"]');
  expect(await q1.locator(".todo-row__title").allTextContents()).toEqual([
    "置顶紧急",
    "已逾期紧急",
    "今日紧急",
    "无日期紧急 A",
    "无日期紧急 B",
  ]);
  await expect(q1).toContainText("无日期紧急 A");
  await expect(q1).not.toContainText("已完成的紧急");

  // Project labels stay on their rows.
  await expect(main.locator('.todo-group[data-todo-group="q2"]')).toContainText("产品发布");

  // The next step is the top of the most important group, and completing it
  // advances the highlight to the next task.
  const next = main.locator(".todo-next");
  await expect(next).toHaveAttribute("data-next-todo-id", pinned.id);
  await expect(next.locator(".todo-next__title")).toHaveText("置顶紧急");
  await expect(next).toContainText("重要且紧急");
  await expect(next).toContainText("已置顶");
  await next.getByRole("button", { name: "完成 置顶紧急", exact: true }).click();
  await expect(main.locator(".todo-next")).toHaveAttribute("data-next-todo-id", overdue.id);
  await expect(main.locator(".todo-next .todo-next__title")).toHaveText("已逾期紧急");
  await expect(summaryValue(page, "q1")).toHaveText("4");
  await expect(summaryValue(page, "all")).toHaveText("8");
  await expect(main.locator('.todo-group[data-todo-group="q1"]')).not.toContainText("置顶紧急");

  // Summary cards navigate to the matching views.
  await main.locator('[data-todo-summary="overdue"]').click();
  await expect(main.locator(".todo-header__title")).toHaveText("逾期任务");
  await expect(main.locator(".todo-list")).toContainText("已逾期紧急");
  await expect(main.locator(".todo-list")).not.toContainText("今日紧急");
  await expect(todoNav(page).locator('[data-todo-view="overdue"]')).toHaveAttribute("aria-current", "page");

  await todoNav(page).getByRole("button", { name: /^待办/ }).click();
  await main.locator('[data-todo-summary="today"]').click();
  await expect(main.locator(".todo-header__title")).toHaveText("今日任务");
  await expect(main.locator(".todo-list")).toContainText("今日紧急");
  await expect(main.locator(".todo-list")).not.toContainText("已逾期紧急");
  await expect(main.locator('.todo-list .todo-group[data-todo-group="q1"]')).toContainText("今日紧急");

  // "重要且紧急" focuses the list on that group; "全部未完成" clears it.
  await todoNav(page).getByRole("button", { name: /^待办/ }).click();
  await main.locator('[data-todo-summary="q1"]').click();
  await expect(main.locator('[data-todo-summary="q1"]')).toHaveAttribute("aria-pressed", "true");
  await expect(main.locator(".todo-group")).toHaveCount(1);
  await expect(main.locator('.todo-group[data-todo-group="q1"]')).toBeVisible();
  await expect(main.locator(".todo-group")).not.toContainText("重要计划");
  await main.locator('[data-todo-summary="all"]').click();
  await expect(main.locator('[data-todo-summary="q1"]')).toHaveAttribute("aria-pressed", "false");
  await expect(main.locator(".todo-group")).toHaveCount(5);
});

test("manual sort keeps drag reordering and pinning works inside the smart groups", async ({ page, app }) => {
  await register(page, app, "todo_focus_sort");
  const token = await makeToken(page, app);

  await addTodo(page, app, token, { title: "紧急 A", quadrant: "q1", order: 10, dueAt: localDay(1, 9).toISOString() });
  await addTodo(page, app, token, { title: "紧急 B", quadrant: "q1", order: 20, dueAt: localDay(0, 9).toISOString() });
  await addTodo(page, app, token, { title: "紧急 C", quadrant: "q1", order: 30 });

  await todoRailTab(page).click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  const q1 = main.locator('.todo-group[data-todo-group="q1"]');
  await expect(q1.locator(".todo-row__title")).toHaveText(["紧急 B", "紧急 A", "紧急 C"]);

  // Explicit manual mode restores the old order (manual order field).
  await main.getByRole("button", { name: "手动排序", exact: true }).click();
  await expect(main.getByRole("button", { name: "手动排序", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(q1.locator(".todo-row__title")).toHaveText(["紧急 A", "紧急 B", "紧急 C"]);

  // Drag reorder still works within the group in manual mode.
  const rowA = main.locator(".todo-row", { hasText: "紧急 A" }).first();
  const rowC = main.locator(".todo-row", { hasText: "紧急 C" }).first();
  await rowA.dragTo(rowC);
  await expect(q1.locator(".todo-row__title")).toHaveText(["紧急 B", "紧急 A", "紧急 C"]);

  const saved = await page.request.get(`${app.url}/api/v1/todos?status=active&limit=200`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((response) => response.json());
  const moved = saved.todos.find((todo: { title: string }) => todo.title === "紧急 A");
  const previous = saved.todos.find((todo: { title: string }) => todo.title === "紧急 B");
  expect(moved.order).toBeGreaterThan(previous.order);

  // Smart mode goes back to due-date priority, and pinning still lifts a task
  // to the front of its quadrant group.
  await main.getByRole("button", { name: "智能排序", exact: true }).click();
  await expect(q1.locator(".todo-row__title")).toHaveText(["紧急 B", "紧急 A", "紧急 C"]);
  const rowCNow = main.locator(".todo-row", { hasText: "紧急 C" }).first();
  await rowCNow.hover();
  await rowCNow.getByRole("button", { name: "置顶 紧急 C", exact: true }).click();
  await expect(q1.locator(".todo-row__title")).toHaveText(["紧急 C", "紧急 B", "紧急 A"]);
});

test("the focused active view works at 390px and keeps the mobile view sheet", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page, app, "todo_focus_mobile");
  const token = await makeToken(page, app);
  await addTodo(page, app, token, { title: "手机上紧急", quadrant: "q1", dueAt: localDay(0, 18).toISOString() });
  await addTodo(page, app, token, { title: "手机上计划", quadrant: "q2" });
  await addTodo(page, app, token, { title: "手机上随手" });

  const dock = page.getByRole("navigation", { name: "移动端命令坞", exact: true });
  await dock.getByRole("button", { name: "Todos", exact: true }).click();
  const main = page.getByRole("main", { name: "极简待办", exact: true });
  await expect(main.locator(".todo-row", { hasText: "手机上紧急" })).toBeVisible();

  await expect(summaryValue(page, "today")).toHaveText("1");
  await expect(summaryValue(page, "q1")).toHaveText("1");
  await expect(summaryValue(page, "all")).toHaveText("3");
  const next = main.locator(".todo-next");
  await expect(next.locator(".todo-next__title")).toHaveText("手机上紧急");
  await expect(next).toBeVisible();

  // Tapping the summary navigates, and the view sheet still switches back.
  await main.locator('[data-todo-summary="today"]').click();
  await expect(main.locator(".todo-mobile-head__title")).toContainText("今日任务 (1)");
  await expect(main.locator(".todo-list")).toContainText("手机上紧急");
  await main.getByRole("button", { name: "切换待办视图", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "待办视图与完成日志", exact: true });
  await expect(sheet.getByRole("button", { name: /今日任务/ })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /逾期任务/ })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /明日规划/ })).toBeVisible();
  await sheet.getByRole("button", { name: /^待办/ }).click();

  // Completing the next step advances it, and nothing overflows sideways.
  await expect(main.locator(".todo-next .todo-next__title")).toHaveText("手机上紧急");
  await main.locator(".todo-next").getByRole("button", { name: "完成 手机上紧急", exact: true }).click();
  await expect(main.locator(".todo-next .todo-next__title")).toHaveText("手机上计划");
  await expect(main.locator(".todo-summary")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await main.locator(".todo-summary").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
