import type { BlockKind } from "../../core/types";
import { blockShortcut } from "./block-registry";
import { codeLanguage } from "./code-highlight";

const CODE_FENCE_TRIGGER = /^[`·｀]{3}([^\s`·｀]*)$/;

/** Whether pressing Enter on `value` triggers a block shortcut (code fence
 *  ```` ``` ```` / `···` / `｀｀｀`, optionally naming a language, or block equation
 *  `$$` / `¥¥` / `￥￥`). */
export function isEnterBlockShortcut(value: string): boolean {
  return CODE_FENCE_TRIGGER.test(value) || /^[$¥￥]{2}$/.test(value);
}

/** What a line typed so far turns into when it is closed — by a space, or,
 *  for a fence/equation, Enter too: the block registry's shortcuts, and a code
 *  fence naming its language (```python, ···ts), as Markdown writes one. */
export function markdownShortcut(value: string): { kind: BlockKind; checked?: boolean; language?: string } | null {
  const fence = CODE_FENCE_TRIGGER.exec(value);
  if (fence && fence[1]) return { kind: "code", language: codeLanguage(fence[1]).id };
  return blockShortcut(value);
}

/** The block shortcut a line stands for when its marker was typed at the very
 *  start of the line — `#` before the words it heads, `##` before a heading's
 *  words to turn it into a second-level heading — and `caret` sits right
 *  after the marker. The words after it are the line's own and stay. */
export function markdownShortcutAtStart(value: string, caret: number): { kind: BlockKind; checked?: boolean; language?: string } | null {
  if (caret <= 0 || caret > value.length) return null;
  return markdownShortcut(value.slice(0, caret));
}

/** Markdown → paragraphs lives in core/markdown-blocks.ts (the importer on
 *  the server uses it too); a tree's Markdown and HTML-clipped forms live in
 *  core/export-markdown.ts. Kept here for the window's imports. */
export { markdownToBlockTree } from "../../core/markdown-blocks";
export { blockTreeToMarkdown, inlineContentToMarkdown, readableTree } from "../../core/export-markdown";
