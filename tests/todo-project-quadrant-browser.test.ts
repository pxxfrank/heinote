import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// Projects (按项目分档) and the four quadrants within each project, driven
// through the real todos page.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Todo-projects-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-todo-projects-browser-"));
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
      expect(basename(target)).toMatch(/^notes-todo-projects-browser-/);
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

test("todos are filed by project and each project is split into four quadrants", async ({ page, app }) => {
  await register(page, app, "todo_projects");
  const token = await page.request.post(`${app.url}/api/tokens`, { data: { name: "todo-projects", access: "write" } })
    .then(async (response) => (await response.json()).token as string);
  const auth = { Authorization: `Bearer ${token}` };
  const create = async (title: string, extra: Record<string, unknown> = {}) =>
    page.request.post(`${app.url}/api/v1/todos`, { headers: auth, data: { title, ...extra } })
      .then((response) => response.json());

  const announce = await create("发布公告", { project: "产品发布", quadrant: "q1" });
  const material = await create("整理素材", { project: "产品发布", quadrant: "q2" });
  const ticket = await create("回复工单", { project: "客户支持", quadrant: "q3" });
  const loose = await create("零散事项");

  await page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tab", { name: "Todos", exact: true }).click();
  await expect(page.locator(`.todo-row[data-todo-id="${loose.id}"]`)).toBeVisible();

  // Each project is a section; inside it, the four quadrants are a grid.
  await page.getByRole("button", { name: "项目四象限", exact: true }).click();
  const release = page.locator('.todo-project[aria-label="产品发布"]');
  await expect(release).toBeVisible();
  await expect(release.locator('.todo-quadrant-card[aria-label^="重要且紧急"]')).toContainText("发布公告");
  await expect(release.locator('.todo-quadrant-card[aria-label^="重要不紧急"]')).toContainText("整理素材");
  const support = page.locator('.todo-project[aria-label="客户支持"]');
  await expect(support.locator('.todo-quadrant-card[aria-label^="紧急不重要"]')).toContainText("回复工单");
  const none = page.locator('.todo-project[aria-label="未分项目"]');
  await expect(none).toContainText("零散事项");

  // A todo without a quadrant or project is filed from the row: project first,
  // then its quadrant, and it shows up in that project's quadrant.
  await page.getByRole("button", { name: "列表", exact: true }).click();
  const looseRow = page.locator(`.todo-row[data-todo-id="${loose.id}"]`);
  await looseRow.hover();
  await looseRow.getByRole("button", { name: `设置项目 ${"零散事项"}`, exact: true }).click();
  const projectDialog = page.getByRole("dialog", { name: "设置项目", exact: true });
  await projectDialog.getByRole("button", { name: "产品发布", exact: true }).click();
  await expect(looseRow.locator(".todo-meta-chip--project")).toContainText("产品发布");

  await looseRow.hover();
  await looseRow.getByRole("button", { name: "设置四象限 零散事项", exact: true }).click();
  const quadrantDialog = page.getByRole("dialog", { name: "设置四象限", exact: true });
  await quadrantDialog.locator('[data-todo-quadrant="q2"]').click();
  await expect(looseRow.locator(".todo-meta-chip--quadrant")).toContainText("重要不紧急");

  const saved = await page.request.get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then((response) => response.json());
  const updated = saved.todos.find((item: { id: string }) => item.id === loose.id);
  expect(updated.project).toBe("产品发布");
  expect(updated.quadrant).toBe("q2");

  // Back in the matrix, it sits in 产品发布's important-not-urgent quadrant.
  await page.getByRole("button", { name: "项目四象限", exact: true }).click();
  await expect(page.locator('.todo-project[aria-label="产品发布"] .todo-quadrant-card[aria-label^="重要不紧急"]'))
    .toContainText("零散事项");
  // The other projects kept their own quadrants.
  await expect(page.locator('.todo-project[aria-label="客户支持"]')).toContainText("回复工单");

  // Projects are set up ahead of time in the manager: add one, rename it,
  // and remove it, without touching a todo.
  await page.getByRole("button", { name: "管理项目", exact: true }).click();
  const manager = page.getByRole("dialog", { name: "管理项目", exact: true });
  await expect(manager).toBeVisible();
  await manager.getByLabel("新项目名称").fill("日常事务");
  await manager.getByRole("button", { name: "添加", exact: true }).click();
  await expect(manager).toContainText("日常事务");
  await manager.getByRole("button", { name: "重命名项目 日常事务", exact: true }).click();
  const renameInput = manager.getByLabel("重命名项目 日常事务");
  await renameInput.fill("生活");
  await renameInput.press("Enter");
  await expect(manager).toContainText("生活");
  await expect(manager).not.toContainText("日常事务");
  await manager.getByRole("button", { name: "删除项目 生活", exact: true }).click();
  await expect(manager).not.toContainText("生活");
  await manager.getByRole("button", { name: "关闭管理项目", exact: true }).click();

  // Dragging a todo straight onto another project's quadrant moves it there,
  // with no picker opened.
  const materialRow = page.locator(`.todo-row[data-todo-id="${material.id}"]`);
  const urgentNotImportant = page.locator('.todo-project[aria-label="客户支持"] .todo-quadrant-card[aria-label^="紧急不重要"]');
  await materialRow.dragTo(urgentNotImportant);
  await expect(urgentNotImportant).toContainText("整理素材");
  const afterDrag = await page.request.get(`${app.url}/api/v1/todos?status=all&limit=200`, { headers: auth })
    .then((response) => response.json());
  const moved = afterDrag.todos.find((item: { id: string }) => item.id === material.id);
  expect(moved.project).toBe("客户支持");
  expect(moved.quadrant).toBe("q3");
});
