/* A to-do line in a page and the personal todo it stays in step with.

   Two directions, one write each:

   - a line's words, its tick and its due moment go to the todo that line is
     linked to (`todo_id` on the block);
   - the todo's name, its completion and its due moment go back to the line
     (the todo names its page and line — `source_page_id`, `source_block_id`).

   Each direction writes the other record directly — never through savePage,
   an edit batch or `updatePersonalTodo` — so a change lands once and never
   bounces back. A write to a block outside the edit pipeline rotates that
   page's collaboration epoch and resets open editors, as `savePage` already
   does for whole-page writes.

   Only personal pages and memos take part: a todo is one person's, and a
   block in a shared space cannot hold a link that means one person's todo. */

import { inlineFromText, inlinePlainText } from "../src/core/inline-content.ts";
import { contentOfRuns, storedRuns } from "../src/core/stored-runs.ts";
import { titleRuns } from "../src/core/title.ts";
import { normalizeDueAt, normalizeTodoId } from "../src/core/todos.ts";
import type { InlineContent } from "../src/core/types.ts";
import { blockRecordId } from "../src/platform/record-ids.ts";
import type { Actor, Row, Store } from "./store.ts";
import { fail, id } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const stamp = (): string => new Date().toISOString();
const authorOf = (actor: Actor): string => actor.displayName ?? actor.user.displayName;

/** A block's words, mentions left out: what a todo's name can hold. */
function wordsOf(content: InlineContent): string {
  return content.filter((run) => !run.mention).map((run) => run.text).join("");
}

/** A todo's name as a to-do line keeps it: words and links, no mentions. */
function titleRunsOfTodo(todo: Row): InlineContent {
  return titleRuns(contentOfRuns(todo.title_content).filter((run) => !run.mention));
}

/** A to-do line's words, mentions left out: what a todo's name can hold. */
function lineContentOfBlock(block: Row): InlineContent {
  return titleRuns(contentOfRuns(block.content).filter((run) => !run.mention));
}

/** The name a fresh todo takes from the line it is made from. */
export function todoTitleFromBlock(store: Store, scope: string, pageId: string, blockId: string): InlineContent | null {
  const block = store.record(scope, "blocks", blockRecordId(pageId, blockId));
  if (!block || block.kind !== "todo") return null;
  return lineContentOfBlock(block);
}

/** A fresh todo's name and words from the line, or null when the line is
 *  empty — an empty to-do line waits for words before it makes a todo. */
function freshTodoTitle(block: Row): { content: InlineContent; words: string } | null {
  const content = lineContentOfBlock(block);
  const words = wordsOf(content).trim();
  if (!words) return null;
  if (words.length <= 500) return { content, words };
  const clipped = words.slice(0, 500);
  return { content: titleRuns(inlineFromText(clipped)), words: clipped };
}

/** Where a new active todo stands: before the ones already there, as
 *  createPersonalTodo puts one. */
function freshTodoOrder(store: Store, scope: string): number {
  const rows = store.all(
    "SELECT value, payload, payload_codec FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo'",
    scope,
  );
  let min = 1024;
  for (const row of rows) {
    const value = store.recordFromRow(row);
    if (value.archived || value.completed_at || value.purging) continue;
    const order = typeof value.todo_order === "number" && Number.isFinite(value.todo_order) ? value.todo_order : 0;
    if (order < min) min = order;
  }
  return min - 1024;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function personalScopeOf(actor: Actor): string {
  return `user:${actor.user.id}`;
}

/** Every personal todo that names this line as its source. */
function todosSourcedFromBlock(store: Store, scope: string, blockId: string): Row[] {
  return store
    .all(
      "SELECT value, payload, payload_codec FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo'"
      + " AND json_extract(value,'$.source_block_id')=?",
      scope,
      blockId,
    )
    .map((row) => store.recordFromRow(row))
    .filter((row) => !row.purging);
}

/** The todo a `changed` line is linked to, when it belongs here and still exists. */
function linkedTodoOf(store: Store, scope: string, pageId: string, block: Row): Row | null {
  const todoId = normalizeTodoId(block.todo_id);
  if (!todoId) return null;
  const todo = store.record(scope, "pages", todoId);
  if (!todo || todo.kind !== "todo" || todo.purging) return null;
  if (normalizeTodoId(todo.source_page_id) !== pageId) return null;
  if (normalizeTodoId(todo.source_block_id) !== String(block.id)) return null;
  return todo;
}

/** What a line says, as its todo reads it. */
function todoFromBlock(todo: Row, block: Row, nowIso: string, author: string): Row {
  const content = lineContentOfBlock(block);
  const words = wordsOf(content).trim();
  const next: Row = { ...todo, updated_at: nowIso, updated_by: author };
  if (words) {
    next.title = words.slice(0, 500);
    next.title_content = titleRuns(content);
  }
  const due = normalizeDueAt(block.due_at);
  if (due) next.due_at = due;
  else delete next.due_at;
  if (block.checked === true) {
    if (typeof todo.completed_at !== "string" || !todo.completed_at) next.completed_at = nowIso;
  } else {
    delete next.completed_at;
  }
  return next;
}

function todoNeedsWrite(before: Row, after: Row): boolean {
  return !sameJson(before.title, after.title)
    || !sameJson(before.title_content, after.title_content)
    || !sameJson(before.due_at, after.due_at)
    || !sameJson(before.completed_at, after.completed_at);
}

/** Forget the source of every todo that named this line: the line is gone, or
 *  its link was taken off in the page. The todo itself stays. */
function forgetLine(store: Store, scope: string, pageId: string, blockId: string, nowIso: string): void {
  for (const todo of todosSourcedFromBlock(store, scope, blockId)) {
    if (normalizeTodoId(todo.source_page_id) !== pageId) continue;
    const next: Row = { ...todo, updated_at: nowIso };
    delete next.source_page_id;
    delete next.source_block_id;
    store.put(scope, "pages", String(todo.id), next);
  }
}

/** Take a line's link off — the todo went to the trash, or is being deleted.
 *  The line remembers it was let go, so an edit does not make a new todo. */
export function unlinkBlockFromTodo(store: Store, scope: string, pageId: string, blockId: string, todoId: string): void {
  const recordId = blockRecordId(pageId, blockId);
  const block = store.record(scope, "blocks", recordId);
  if (!block || normalizeTodoId(block.todo_id) !== todoId) return;
  const next: Row = { ...block, todo_unlinked: true };
  delete next.todo_id;
  store.put(scope, "blocks", recordId, next);
  store.collaboration.reset(scope, pageId);
  store.collaboration.noteScope(scope);
}

/** A to-do line with words, written in a personal page or memo, makes its own
 *  todo: the line's name, tick and due moment go to it, and the line names it
 *  back. A line the person unlinked by hand (`todo_unlinked`) is left alone. */
function makeTodoForBlock(
  store: Store,
  actor: Actor,
  scope: string,
  pageId: string,
  recordId: string,
  block: Row,
  page: Row,
  nowIso: string,
  author: string,
  order: number,
): boolean {
  const title = freshTodoTitle(block);
  if (!title) return false;
  const todoId = id();
  const todo: Row = {
    id: todoId,
    icon: "",
    kind: "todo",
    title_content: title.content,
    created_at: nowIso,
    updated_at: nowIso,
    created_by: author,
    updated_by: author,
    todo_order: order,
    source_page_id: pageId,
    source_block_id: String(block.id),
  };
  const due = normalizeDueAt(block.due_at);
  if (due) todo.due_at = due;
  if (block.checked === true) todo.completed_at = nowIso;
  if (page.kind !== "memo") todo.linked_page_ids = [pageId];
  store.put(scope, "pages", todoId, todo);
  const nextBlock: Row = { ...block, todo_id: todoId };
  delete nextBlock.todo_unlinked;
  store.put(scope, "blocks", recordId, nextBlock);
  recordTokenEvent(store.db, actor.tokenId, { action: "create", pageId: todoId, pageTitle: title.words });
  return true;
}

/** Keep the todos of these to-do lines in step with them. Called after a
 *  page's blocks were saved: `changed` lines whose words, tick or due moment
 *  may have moved, `deleted` ones that are gone. A to-do line with words and
 *  no todo yet makes one — that is how marking a line a to-do in a page puts
 *  it in the todo list. */
export function syncTodosForBlocks(
  store: Store,
  scope: string,
  pageId: string,
  changes: { changed?: readonly string[]; deleted?: readonly string[]; unlinked?: readonly string[] },
  actor: Actor,
): void {
  if (scope !== personalScopeOf(actor)) return;
  const nowIso = stamp();
  const author = authorOf(actor);
  let touched = false;
  let pendingOrder: number | null = null;
  // A line whose link was taken off: its todo keeps its name, tick and due
  // moment, and stands on its own. The line remembers it was let go, so an
  // edit does not quietly make a new todo for it.
  for (const blockId of changes.unlinked ?? []) {
    forgetLine(store, scope, pageId, blockId, nowIso);
    const recordId = blockRecordId(pageId, blockId);
    const block = store.record(scope, "blocks", recordId);
    if (block && block.kind === "todo" && block.todo_unlinked !== true) {
      store.put(scope, "blocks", recordId, { ...block, todo_unlinked: true });
      touched = true;
    }
  }
  for (const blockId of changes.changed ?? []) {
    const recordId = blockRecordId(pageId, blockId);
    const block = store.record(scope, "blocks", recordId);
    if (!block || block.kind !== "todo") continue;
    // A to-do line with words that no todo names yet: it makes one. Only a
    // document or a memo does this on its own; a canvas card or a database
    // page keeps its lines to itself until one is linked by hand.
    if (!normalizeTodoId(block.todo_id) && block.todo_unlinked !== true) {
      const page = store.record(scope, "pages", pageId);
      if (
        page && (page.kind === "document" || page.kind === "memo")
        && !page.purging && !page.archived
      ) {
        pendingOrder ??= freshTodoOrder(store, scope);
        if (makeTodoForBlock(store, actor, scope, pageId, recordId, block, page, nowIso, author, pendingOrder)) {
          pendingOrder -= 1024;
          touched = true;
          continue;
        }
      }
    }
    const todo = linkedTodoOf(store, scope, pageId, block);
    if (!todo) {
      // A line that names no todo here: its link is stale (the todo is gone),
      // or it was taken off in the page leaving the todo's source behind.
      if (normalizeTodoId(block.todo_id)) {
        const next: Row = { ...block };
        delete next.todo_id;
        store.put(scope, "blocks", recordId, next);
        touched = true;
      }
      continue;
    }
    const nextTodo = todoFromBlock(todo, block, nowIso, author);
    if (!todoNeedsWrite(todo, nextTodo)) continue;
    store.put(scope, "pages", String(todo.id), nextTodo);
  }
  for (const blockId of changes.deleted ?? []) forgetLine(store, scope, pageId, blockId, nowIso);
  if (touched) {
    store.collaboration.reset(scope, pageId);
    store.collaboration.noteScope(scope);
  }
}

/** Write a change to a line outside the edit pipeline, so the page's editors
 *  reload it: the todo's side of the sync, and a link being made. */
function writeBlockOutsideEdits(store: Store, scope: string, pageId: string, recordId: string, block: Row, nowIso: string): void {
  store.put(scope, "blocks", recordId, block);
  const page = store.record(scope, "pages", pageId);
  if (page) store.put(scope, "pages", pageId, { ...page, updated_at: nowIso });
  store.collaboration.reset(scope, pageId);
  store.collaboration.noteScope(scope);
}

/** Put a todo's name, tick and due moment on the page's line. Answers whether
 *  the page's line is still there. */
export function applyTodoToSourceBlock(store: Store, actor: Actor, todo: Row): "written" | "missing" | "none" {
  const pageId = normalizeTodoId(todo.source_page_id);
  const blockId = normalizeTodoId(todo.source_block_id);
  if (!pageId || !blockId) return "none";
  const scope = personalScopeOf(actor);
  const page = store.record(scope, "pages", pageId);
  if (!page || page.purging) return "missing";
  const recordId = blockRecordId(pageId, blockId);
  const block = store.record(scope, "blocks", recordId);
  if (!block || block.kind !== "todo") return "missing";
  if (normalizeTodoId(block.todo_id) !== String(todo.id)) return "none";

  const nowIso = stamp();
  const next: Row = { ...block };
  const checked = Boolean(todo.completed_at);
  if (Boolean(block.checked) !== checked) next.checked = checked;
  const due = normalizeDueAt(todo.due_at);
  if (due) next.due_at = due;
  else delete next.due_at;
  const content = titleRunsOfTodo(todo);
  const words = inlinePlainText(content).trim();
  if (words && words !== wordsOf(contentOfRuns(block.content)).trim()) {
    next.content = storedRuns(titleRuns(content));
  }
  if (sameJson(block, next)) return "written";
  writeBlockOutsideEdits(store, scope, pageId, recordId, next, nowIso);
  return "written";
}

/** Link a fresh todo to the line it was made from, and put the todo on it. */
export function linkTodoToBlock(
  store: Store,
  actor: Actor,
  input: { pageId: string; blockId: string; todo: Row },
): void {
  const scope = personalScopeOf(actor);
  const recordId = blockRecordId(input.pageId, input.blockId);
  const block = store.record(scope, "blocks", recordId);
  if (!block || block.kind !== "todo") {
    fail(400, "要同步的待办行不存在。", "bad_request");
  }
  const next: Row = { ...block, todo_id: String(input.todo.id) };
  // Linking by hand takes back an earlier "don't keep a todo for this line".
  delete next.todo_unlinked;
  const due = normalizeDueAt(input.todo.due_at);
  if (due) next.due_at = due;
  else delete next.due_at;
  next.checked = Boolean(input.todo.completed_at);
  writeBlockOutsideEdits(store, scope, input.pageId, recordId, next, stamp());
}
