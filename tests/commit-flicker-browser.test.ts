import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

// Finishing an inline edit must not put the old words back on screen while the
// save is in flight: the deleted last character would flash and disappear.
type App = Awaited<ReturnType<typeof startServer>>;
const password = "Commit-flicker-browser-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-commit-flicker-browser-"));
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
      expect(basename(target)).toMatch(/^notes-commit-flicker-browser-/);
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

function navigation(page: Page) {
  return page.getByRole("navigation", { name: "HeiNote navigation", exact: true });
}

/** Hold the first PATCH matching `pattern` until the test has looked at the
 *  page as it stands mid-save. */
async function holdPatch(page: Page, pattern: string) {
  let release!: () => void;
  let arrived!: () => void;
  const arrivedAt = new Promise<void>((resolve) => { arrived = resolve; });
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    arrived();
    await new Promise<void>((resolve) => { release = resolve; });
    await route.continue();
  });
  return { arrivedAt, release: () => release?.() };
}

test("finishing a todo title shows the new words before the save answers", async ({ page, app }) => {
  await register(page, app, "commit_flicker_todo");
  await navigation(page).getByRole("tab", { name: "Todos", exact: true }).click();
  const composer = page.getByRole("textbox", { name: "新建待办", exact: true });
  await composer.fill("abcdef");
  await composer.press("Enter");
  const row = page.locator(".todo-row").first();
  await expect(row).toContainText("abcdef");
  await expect(row).toBeVisible();

  const gate = await holdPatch(page, "**/api/v1/todos/*");
  await row.locator(".todo-row__title").click();
  await expect(row.locator(".todo-row__title-input")).toBeVisible();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  try {
    await gate.arrivedAt;
    await expect(row.locator(".todo-row__title-input")).toHaveCount(0);
    // The old title with the just-deleted "f" must not flash back while the
    // PATCH is still unanswered.
    await expect(row.locator(".todo-row__title")).toHaveText("abcde");
    await expect(row).not.toContainText("abcdef");
  } finally {
    gate.release();
  }
  await expect(row.locator(".todo-row__title")).toHaveText("abcde");
});

test("finishing a memo edit keeps the new words while the save answers", async ({ page, app }) => {
  await register(page, app, "commit_flicker_memo");
  await navigation(page).getByRole("tab", { name: "Memos", exact: true }).click();
  const composer = page.locator('.memo-composer .block__editable[contenteditable="true"]').first();
  await composer.click();
  await page.keyboard.type("abcdef");
  await page.locator(".memo-composer__foot").getByRole("button", { name: "发送", exact: true }).click();
  const card = page.locator(".memo-entry").first();
  await expect(card).toContainText("abcdef");
  await expect(card).toBeVisible();

  const gate = await holdPatch(page, "**/api/v1/memos/*");
  await card.locator(".memo-body").click();
  const inline = card.getByLabel("编辑闪念", { exact: true });
  const editable = inline.locator('.block__editable[contenteditable="true"]').first();
  await expect(editable).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.locator(".memo-head__title").click();
  try {
    await gate.arrivedAt;
    await expect(inline).toHaveCount(0);
    await expect(card).toContainText("abcde");
    await expect(card).not.toContainText("abcdef");
  } finally {
    gate.release();
  }
  await expect(card).toContainText("abcde");
});

test("finishing a memo comment keeps the new words while the save answers", async ({ page, app }) => {
  await register(page, app, "commit_flicker_comment");
  await navigation(page).getByRole("tab", { name: "Memos", exact: true }).click();
  const composer = page.locator('.memo-composer .block__editable[contenteditable="true"]').first();
  await composer.click();
  await page.keyboard.type("comment target");
  await page.locator(".memo-composer__foot").getByRole("button", { name: "发送", exact: true }).click();
  const card = page.locator(".memo-entry").first();
  await expect(card).toBeVisible();
  await card.hover();
  await card.getByRole("button", { name: "批注", exact: true }).click();
  await card.getByLabel("添加批注", { exact: true }).fill("comment abcdef");
  await card.locator(".memo-comment-composer").getByRole("button", { name: "发送", exact: true }).click();
  const comment = card.locator(".memo-comment-item").first();
  await expect(comment).toContainText("comment abcdef");

  const gate = await holdPatch(page, "**/api/v1/memos/*");
  await comment.locator(".memo-comment-item__body").click();
  const inline = card.getByLabel("编辑批注内容", { exact: true });
  const editable = inline.locator('.block__editable[contenteditable="true"]').first();
  await expect(editable).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.locator(".memo-head__title").click();
  try {
    await gate.arrivedAt;
    await expect(inline).toHaveCount(0);
    await expect(comment).toContainText("comment abcde");
    await expect(comment).not.toContainText("comment abcdef");
  } finally {
    gate.release();
  }
  await expect(comment).toContainText("comment abcde");
});
