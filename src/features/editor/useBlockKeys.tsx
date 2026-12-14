import type { KeyboardEvent } from "react";
import { createId } from "../../core/ids";
import { imeComposing } from "../../core/keyboard";
import { orderedBlocks } from "../../core/block-tree";
import {
  inlineFromText,
  inlinePlainText,
  mountedLink,
  rangeHasMark,
  replaceRange,
  splitInlineContent,
} from "../../core/inline-content";
import type { Block, InlineContent } from "../../core/types";
import { isEnterBlockShortcut } from "./adapters";
import { blockDefinition, blockKindForKey } from "./block-registry";
import { codeIndent, codeNewline } from "./code-editing";
import {
  applyEditorTransaction,
  checkLines,
  convertBlock,
  deleteBlock,
  duplicateBlocks,
  indentBlocks,
  insertBlockAfter,
  isLastInPage,
  leavePage,
  mergeBlockBackward,
  outdentBlocks,
  shiftBlocks,
  splitBlock,
  toggleBlockKind,
  updateBlockContent,
} from "./editor-commands";
import { linkAddressBefore } from "../../core/autolink";
import {
  caretOffset,
  caretOnFirstLine,
  caretOnLastLine,
  caretRect,
  focusAtEnd,
  focusRange,
  selectedBlockRanges,
  selectionOffsets,
  type BlockTextRange,
} from "./selection";
import { CARET_KEYS, type Editor } from "./editor-state";
import type { BlockTyping } from "./useBlockTyping";
import { markForKey, selectionDelimiterMark, selectionMentionOpener, wordsCanQueryMention } from "./marks";
import { pointRect } from "../../hooks/useAnchoredPosition";

/** A key pressed in a block: the slash and mention menus' keys while one is
 *  open, then Notion's — Enter and Backspace at a line's edges, Tab and
 *  Shift+Tab, the arrows across lines and into pages shown here, Escape to
 *  select the block, the shortcuts for marks and moves. */
export function blockKeys(editor: Editor & BlockTyping) {
  const {
    page, tree: renderTree, latestTree, rows, embed, blocksRef, slash, setSlash, slashIndex, setSlashIndex, slashDismissed, commands,
    mention, mentionRef, setMention, mentionIndex, setMentionIndex, mentionDismissed, mentionOptions, setFormat, resume,
    pendingTextSelection, checkpointHistory, execute, selectBlocks, runReplace, replaceSelection, nextEditable,
    moveCaret, applyBlockShortcut, runCommand, openMoveTo, closeMenus, chooseMention, applyMarkToBlocks, openLink,
  } = editor;

  /* Key handlers close over the render-time tree, but a keystroke's record
   *  write lands in the store before React renders it — Enter read through
   *  the old tree would split last frame's text. Handlers read this. */
  const liveTree = () => latestTree?.current ?? renderTree;

  /** One typed character over selected words, as Notion treats them: `` ` ``,
   *  `*`/`_`, `~` and their full-width kin mark the selection — across blocks
   *  too; `[` or `【` makes the words a `[[` page-mention query. It answers
   *  what was intercepted — the caller prevents the character's typing.
   *
   *  Only real words selected qualify: a caret takes the character as typed,
   *  code blocks carry no marks, and a selection that is nothing but
   *  whitespace has nothing to mark. When every selected run already has the
   *  mark, the character takes it back off. A `[` over a selection reaching
   *  past this block — or over words that could never be a `[[` query —
   *  replaces it like any other character.
   *
   *  For `[[` the brackets go in as their own history step first (⌘Z gives
   *  the words back without them) and the caret lands after the words, which
   *  makes the words themselves the menu's query. The menu cannot open by
   *  itself here — `mentionQueryAt` only runs on real input — so its state
   *  is set directly; `chooseMention` then replaces `[[words` with the picked
   *  page as usual. */
  const openSelectionMention = (
    block: Block,
    element: HTMLElement,
    start: number,
    end: number,
    baseContent?: InlineContent,
  ): boolean => {
    if (block.kind === "code") return false;
    const content = baseContent ?? (liveTree().by_id[block.id] ?? block).content;
    const words = inlinePlainText(content).slice(start, end);
    if (!wordsCanQueryMention(words)) return false;
    const anchor = caretRect(element);
    checkpointHistory({ kind: "text", pageId: page.id, ranges: [{ blockId: block.id, start, end: start }] });
    execute(updateBlockContent(liveTree(), block.id, replaceRange(content, start, start, "[[")), {
      id: block.id, start: start + 2 + words.length, force: true,
    });
    setMention({
      blockId: block.id,
      from: start,
      query: words,
      trigger: "[[",
      anchor: pointRect(anchor?.left ?? 0, anchor?.bottom ?? 0),
      absorbSecondOpener: true,
    });
    setMentionIndex(0);
    return true;
  };

  const delimitSelection = (block: Block, element: HTMLElement, char: string): boolean => {
    /* An input method can commit an auto-paired 【】 / ［］ as one event — count
       it as its opener; the closer a typist never meant to type. */
    const ch = char === "【】" ? "【" : char === "［］" ? "［" : char;
    const activeMention = mentionRef.current ?? mention;
    const atActiveMentionEnd = (() => {
      if (activeMention?.trigger !== "[[" || activeMention.blockId !== block.id) return false;
      const end = activeMention.from + activeMention.trigger.length + activeMention.query.length;
      const caret = selectionOffsets(element);
      if (caret && caret.start === end && caret.end === end) return true;
      return Boolean(
        activeMention.absorbSecondOpener
        && (element.textContent ?? "").slice(activeMention.from, activeMention.from + 2) !== "[[",
      );
    })();

    /* A closing bracket right at the end of an open [[ query is almost
       always the one an input method auto-paired with its 【 or [ — swallow
       it and the menu stays. A [[ keeps its own until Escape either way, so
       even a deliberate closer loses nothing. Anywhere else — mid-query, or
       no menu — it is the character it is. */
    if ((ch === "]" || ch === "】" || ch === "］") && atActiveMentionEnd) {
      return true;
    }

    /* A second opener typed immediately after opening from a selection is a
       habitual second bracket of [[ / 【【 — swallow it so the query stays
       clean. */
    if (selectionMentionOpener(char) && activeMention?.absorbSecondOpener && atActiveMentionEnd) {
      setMention({ ...activeMention, absorbSecondOpener: false });
      return true;
    }

    const across = blocksRef.current ? selectedBlockRanges(blocksRef.current).filter((span) => span.start !== span.end) : [];
    const within = across.length ? null : selectionOffsets(element);
    const spans: BlockTextRange[] | null = across.length
      ? across
      : within && within.start !== within.end
        ? [{ blockId: block.id, start: Math.min(within.start, within.end), end: Math.max(within.start, within.end) }]
        : null;
    const singleWords = spans?.length === 1 && spans[0].blockId === block.id
      ? inlinePlainText((liveTree().by_id[block.id] ?? block).content).slice(spans[0].start, spans[0].end)
      : undefined;
    const mark = selectionDelimiterMark(char, singleWords);
    if (mark && spans
      && spans.every((span) => liveTree().by_id[span.blockId] && liveTree().by_id[span.blockId].kind !== "code")
      && spans.some((span) => inlinePlainText(liveTree().by_id[span.blockId]?.content ?? []).slice(span.start, span.end).trim().length > 0)) {
      const enabled = spans.every((span) => rangeHasMark(liveTree().by_id[span.blockId].content, span.start, span.end, mark));
      applyMarkToBlocks(spans, mark, !enabled);
      return true;
    }
    if (spans?.length === 1 && spans[0].blockId === block.id && block.kind !== "code") {
      const liveBlock = liveTree().by_id[block.id] ?? block;
      const words = singleWords ?? inlinePlainText(liveBlock.content).slice(spans[0].start, spans[0].end);
      if (selectionMentionOpener(char, words)) {
        return openSelectionMention(block, element, spans[0].start, spans[0].end, liveBlock.content);
      }
    }
    return false;
  };

  /** The input an input method commits (a Chinese keyboard's `·`, `＊`, `【`,
   *  `～`, full-width space `　`, or a wrapped `【word】` / `·word·`…) reaches
   *  `beforeinput` as `insertText` without a printable keydown — so delimiters
   *  over selections, space-triggered block shortcuts, and cross-block text
   *  replacements are caught here too, where the selection still stands. */
  const onBlockBeforeInput = (block: Block, element: HTMLElement, data: string | null, inputType?: string): boolean => {
    if (inputType === "deleteContentBackward" || inputType === "deleteContentForward" || inputType === "deleteWordBackward" || inputType === "deleteWordForward" || inputType === "deleteSoftLineBackward" || inputType === "deleteHardLineBackward") {
      const across = replaceSelection([]);
      if (across?.focus) {
        runReplace(across);
        return true;
      }
      return false;
    }
    if (inputType === "insertText" && (data === " " || data === "\u3000" || data === "\u00a0")) {
      const across = blocksRef.current ? selectedBlockRanges(blocksRef.current).filter((span) => span.start !== span.end) : [];
      const within = across.length ? null : selectionOffsets(element);
      if (!across.length && (!within || within.start === within.end) && applyBlockShortcut(block, element)) {
        return true;
      }
    }
    if (data !== null && data.length > 0 && delimitSelection(block, element, data)) {
      return true;
    }
    if (inputType === "insertText" && data) {
      const across = replaceSelection(inlineFromText(data));
      if (across?.focus) {
        runReplace(across);
        return true;
      }
    }
    return false;
  };

  const onBlockCompositionCommit = (
    block: Block,
    element: HTMLElement,
    prevContent: InlineContent,
    start: number,
    end: number,
    inserted: string,
  ): boolean => {
    if (block.kind === "code") return false;
    const words = inlinePlainText(prevContent).slice(start, end);
    const mark = selectionDelimiterMark(inserted, words);
    if (mark && words.trim().length > 0) {
      const enabled = rangeHasMark(prevContent, start, end, mark);
      applyMarkToBlocks([{ blockId: block.id, start, end }], mark, !enabled);
      return true;
    }
    if (selectionMentionOpener(inserted, words)) {
      return openSelectionMention(block, element, start, end, prevContent);
    }
    return false;
  };

  const onBlockKeyDown = (block: Block, event: KeyboardEvent<HTMLElement>) => {
    const tree = liveTree();
    // Keys the input method owns are the input method's: the Enter that picks
    // a candidate must not split the block, nor its Backspace delete it.
    if (imeComposing(event)) return;
    if (CARET_KEYS.has(event.key)) resume.current = null;
    const element = event.currentTarget;
    const definition = blockDefinition(block.kind);
    const meta = event.metaKey || event.ctrlKey;

    /* A delimiter over selected words: see onBlockBeforeInput. A key reaches
       here first, so what it intercepts is prevented before the browser ever
       types it — and it is done, or the cross-block replace below would
       still swallow the selection it just marked. */
    if (!meta && !event.altKey && delimitSelection(block, element, event.key)) {
      event.preventDefault();
      return;
    }

    /* A selection across blocks: Delete and Backspace (including ⌘/⌥-Delete)
       take all of it, a typed character replaces all of it, Enter replaces it
       with a new line. Marks (⌘B and the rest) and plain arrow keys fall
       through as usual. */
    const isCrossDelete = event.key === "Backspace" || event.key === "Delete";
    const printable = !meta && !event.altKey && event.key.length === 1;
    const isCrossEnter = !meta && !event.altKey && event.key === "Enter";
    if (isCrossDelete || isCrossEnter || printable) {
      const across = replaceSelection(printable ? inlineFromText(event.key) : []);
      if (across?.focus) {
        event.preventDefault();
        if (!isCrossEnter) {
          runReplace(across);
          return;
        }
        const merged = applyEditorTransaction(tree, across);
        const first = merged.by_id[across.focus.id];
        const split = first
          ? splitBlock(merged, first.id, across.focus.offset, createId("block"), blockDefinition(first.kind).continueAs)
          : null;
        if (!split) {
          runReplace(across);
          return;
        }
        setFormat(null);
        execute({ mutations: [...across.mutations, ...split.mutations], focus: split.focus });
        return;
      }
    }

    if (slash) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setSlashIndex((index) => (index + delta + commands.length) % Math.max(1, commands.length));
        return;
      }
      if (event.key === "Enter" && commands.length) {
        event.preventDefault();
        runCommand(block, commands[Math.min(slashIndex, commands.length - 1)]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        slashDismissed.current = { blockId: slash.blockId, from: slash.from };
        setSlash(null);
        return;
      }
    }

    /* A code block keeps Enter and Tab for itself, as an editor does: a new
       line at the same indent, and indenting the lines selected. ⌘Enter leaves
       it for a new line below. Marks mean nothing in code. */
    if (block.kind === "code" && !event.altKey) {
      const caret = caretOffset(element);
      const range = selectionOffsets(element) ?? { start: caret, end: caret };
      const code = inlinePlainText(block.content);
      const write = (edit: { text: string; start: number; end: number }) => {
        if (edit.text === code) return;
        execute(updateBlockContent(tree, block.id, inlineFromText(edit.text)), {
          id: block.id, start: edit.start, end: edit.end, force: true,
        });
      };
      if (event.key === "Enter") {
        event.preventDefault();
        if (meta) execute(insertBlockAfter(tree, block.id, createId("block")));
        else write(codeNewline(code, range.start, range.end));
        return;
      }
      if (event.key === "Tab" && !meta) {
        event.preventDefault();
        write(codeIndent(code, range.start, range.end, event.shiftKey));
        return;
      }
      const key = event.key.toLowerCase();
      if (meta && (event.shiftKey ? key === "s" : ["b", "i", "u", "e"].includes(key))) {
        event.preventDefault();
        return;
      }
    }

    /* An image or file block's text is its caption. Enter leaves it for a new
       line below; Backspace at its start selects the block, as Notion's media
       blocks do — one more Backspace deletes it, deliberately. */
    if (block.kind === "file" && !meta && !event.altKey && !mention) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        execute(insertBlockAfter(tree, block.id, createId("block")));
        return;
      }
      if (event.key === "Backspace" && caretOffset(element) === 0) {
        const range = selectionOffsets(element);
        if (!range || range.start === range.end) {
          event.preventDefault();
          selectBlocks(block.id);
          return;
        }
      }
    }

    if (mention) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((index) => (index + delta + mentionOptions.length) % Math.max(1, mentionOptions.length));
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && mentionOptions.length) {
        event.preventDefault();
        chooseMention(block, mentionOptions[Math.min(mentionIndex, mentionOptions.length - 1)]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        mentionDismissed.current = { blockId: mention.blockId, from: mention.from };
        setMention(null);
        return;
      }
    }

    if (meta) {
      const targetKind = blockKindForKey(event);
      if (targetKind) {
        event.preventDefault();
        const reached = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
        const several = reached.length > 1;
        const converted = toggleBlockKind(tree, several ? reached.map((range) => range.blockId) : [block.id], targetKind);
        if (!converted) return;
        closeMenus();
        if (several) {
          pendingTextSelection.current = { ranges: reached, forceIds: reached.map((range) => range.blockId) };
          execute(converted);
        } else {
          const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
          execute(converted, { id: block.id, start: range.start, end: range.end, force: true });
        }
        return;
      }
      const shortcut = event.key.toLowerCase();
      // ⌘A selects the block's text; once it is all selected, every block.
      if (shortcut === "a" && !event.shiftKey) {
        const range = selectionOffsets(element);
        const length = element.textContent?.length ?? 0;
        if (!length || (range && range.start === 0 && range.end >= length)) {
          event.preventDefault();
          const last = rows.at(-1);
          if (last) selectBlocks(rows[0].block.id, last.block.id);
          return;
        }
      }
      // ⌘K on selected words links them, as in Notion: the toolbar's Link
      // box, the caret in it. With nothing selected it is Quick Find's.
      if (shortcut === "k" && !event.shiftKey) {
        const selected = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
        if (selected.some((range) => range.start !== range.end) && selected.every((range) => tree.by_id[range.blockId]?.kind !== "code")) {
          event.preventDefault();
          openLink();
          return;
        }
      }
      // ⌘⇧P: Notion's "Move to", for the block with the caret.
      if (shortcut === "p" && event.shiftKey) {
        event.preventDefault();
        openMoveTo([block.id]);
        return;
      }
      const mark = markForKey(event);
      if (mark) {
        // Words selected across blocks, or in this one: the mark on all of
        // them, or off all of them when every one has it.
        const selected = blocksRef.current ? selectedBlockRanges(blocksRef.current).filter((each) => each.start !== each.end) : [];
        const range = selectionOffsets(element);
        const ranges = selected.length > 0 ? selected : range && range.start !== range.end ? [{ blockId: block.id, ...range }] : [];
        if (!ranges.length) return;
        event.preventDefault();
        const enabled = ranges.every((each) => rangeHasMark(tree.by_id[each.blockId].content, each.start, each.end, mark));
        applyMarkToBlocks(ranges, mark, !enabled);
        return;
      }
      if (shortcut === "d") {
        event.preventDefault();
        const duplicated = duplicateBlocks(tree, [block.id], () => createId("block"));
        if (duplicated) execute(duplicated.transaction, { id: duplicated.copies[0], start: inlinePlainText(block.content).length });
        return;
      }
      if (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        execute(shiftBlocks(tree, [block.id], event.key === "ArrowUp" ? -1 : 1), {
          id: block.id,
          start: caretOffset(element),
        });
        return;
      }
    }

    if (event.key === "Escape") {
      event.preventDefault();
      closeMenus();
      selectBlocks(block.id);
      return;
    }

    /* Shift+↑/↓ grows a text selection to the edge of its block, as usual; one
       more press, and the selection becomes blocks — this one and the next. */
    if (event.shiftKey && !meta && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const up = event.key === "ArrowUp";
      const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
      const length = element.textContent?.length ?? 0;
      if (up ? range.start === 0 : range.end >= length) {
        event.preventDefault();
        const position = rows.findIndex((row) => row.block.id === block.id);
        const neighbour = rows[position + (up ? -1 : 1)];
        selectBlocks(block.id, neighbour?.block.id ?? block.id);
        return;
      }
    }

    if (event.key === " " && !event.shiftKey && !meta && !event.altKey) {
      if (applyBlockShortcut(block, element)) {
        event.preventDefault();
        return;
      }
    }

    if (event.key === "Tab") {
      event.preventDefault();
      execute(event.shiftKey ? outdentBlocks(tree, [block.id]) : indentBlocks(tree, [block.id]), {
        id: block.id,
        start: caretOffset(element),
      });
      return;
    }

    /* ⌘Enter, as Notion's: a bulleted line becomes a to-do and a to-do is
       ticked or unticked — every line the selected words reach, the caret
       or the words staying where they are (checkLines). Any other line
       takes ⌘Enter as Enter. */
    if (event.key === "Enter" && meta && !event.shiftKey && !event.altKey) {
      const reached = blocksRef.current ? selectedBlockRanges(blocksRef.current) : [];
      const several = reached.length > 1;
      const checked = checkLines(tree, several ? reached.map((range) => range.blockId) : [block.id]);
      if (checked) {
        event.preventDefault();
        if (several) {
          pendingTextSelection.current = { ranges: reached, forceIds: reached.map((range) => range.blockId) };
          execute(checked);
        } else {
          const range = selectionOffsets(element) ?? { start: caretOffset(element), end: caretOffset(element) };
          execute(checked, { id: block.id, start: range.start, end: range.end, force: true });
        }
        return;
      }
    }

    if (event.key === "Enter") {
      event.preventDefault();
      // A fence (```, ```python, ···python) or block equation opener ($$, ¥¥) closed by Enter becomes that block.
      const plainInput = element.textContent ?? "";
      const marker = plainInput.slice(0, caretOffset(element));
      if (!event.shiftKey && isEnterBlockShortcut(marker) && applyBlockShortcut(block, element)) return;
      if (event.shiftKey) {
        const caret = caretOffset(element);
        execute(updateBlockContent(tree, block.id, replaceRange(block.content, caret, caret, "\n")), {
          id: block.id,
          start: caret + 1,
          force: true,
        });
        return;
      }
      if (!inlinePlainText(block.content) && block.kind !== "text") {
        execute(convertBlock(tree, block.id, "text"));
        return;
      }
      // A quote holds together what is written in it, as a code block does:
      // Enter is a new line inside it, and Enter on the empty line that
      // leaves at its end — the second Enter — steps out into a paragraph.
      if (block.kind === "quote") {
        const text = inlinePlainText(block.content);
        const caret = caretOffset(element);
        if (caret === text.length && text.endsWith("\n")) {
          const trimmed = updateBlockContent(tree, block.id, replaceRange(block.content, text.length - 1, text.length, ""));
          const after = trimmed ? insertBlockAfter(applyEditorTransaction(tree, trimmed), block.id, createId("block")) : null;
          if (trimmed && after) execute({ mutations: [...trimmed.mutations, ...after.mutations], focus: after.focus });
          return;
        }
        execute(updateBlockContent(tree, block.id, replaceRange(block.content, caret, caret, "\n")), { id: block.id, start: caret + 1, force: true });
        return;
      }
      // A page shown in another by a link: its empty last line steps out into
      // THAT page — never below the page where it lives. It only goes when
      // the page keeps a line without it.
      if (!inlinePlainText(block.content) && embed?.mount && !block.parent_id && orderedBlocks(tree).at(-1)?.id === block.id) {
        if (orderedBlocks(tree).length > 1) execute({ ...deleteBlock(tree, block.id)!, focus: undefined });
        embed.mount.stepOut();
        return;
      }
      // An empty last line of a block steps out of it, as an empty item
      // leaves a list.
      if (!inlinePlainText(block.content) && isLastInPage(tree, block.id)) {
        execute(leavePage(tree, block.id));
        return;
      }
      const caret = caretOffset(element);
      const newId = createId("block");
      const split = splitBlock(tree, block.id, caret, newId, definition.continueAs);
      // A web address the line ends in is linked as Enter finishes it, as a
      // space after it would — a step of its own, so ⌘Z gives back the words
      // and keeps the new line.
      const linked = split ? linkAddressBefore(splitInlineContent(block.content, caret)[0], caret) : null;
      if (!split || !linked) {
        execute(split);
        return;
      }
      // Only marks change on the line left behind: it is redrawn, with the
      // new one, before the caret goes to the new line.
      pendingTextSelection.current = { ranges: [{ blockId: newId, start: 0, end: 0 }], forceIds: [block.id, newId] };
      execute({ mutations: split.mutations, semantic: split.semantic });
      checkpointHistory({ kind: "text", pageId: page.id, ranges: [{ blockId: newId, start: 0, end: 0 }] });
      execute(updateBlockContent(tree, block.id, linked));
      return;
    }

    if (event.key === "Backspace" && caretOffset(element) === 0) {
      const range = selectionOffsets(element);
      if (range && range.start !== range.end) return;
      event.preventDefault();
      // Code with anything in it stays code: its lines would make a strange
      // paragraph. An empty one turns back into text, like any block.
      if (block.kind === "code" && inlinePlainText(block.content)) return;
      if (block.kind !== "text") {
        execute(convertBlock(tree, block.id, "text"));
        return;
      }
      // Nested under a paragraph, it comes out a level first. At the top of
      // the page or of a block, an empty line goes; words join the line
      // above — unless nothing comes before them there, the start of a page
      // or of a block, which Backspace never crosses.
      if (block.parent_id && tree.by_id[block.parent_id]?.kind !== "page") {
        execute(outdentBlocks(tree, [block.id]), { id: block.id, start: 0 });
        return;
      }
      const siblings = orderedBlocks(tree, block.parent_id);
      if (!inlinePlainText(block.content)) {
        execute(deleteBlock(tree, block.id));
        return;
      }
      if (siblings[0]?.id === block.id) return;
      // Right after a block shown here from another page, whose words are that
      // page's too — or a table, whose words are its cells': the block is
      // selected, as a picture would be.
      const previous = siblings[siblings.findIndex((item) => item.id === block.id) - 1];
      if (previous && (mountedLink(previous.content) || previous.kind === "table")) {
        selectBlocks(previous.id);
        return;
      }
      execute(mergeBlockBackward(tree, block.id));
      return;
    }

    if (event.key === "ArrowUp" && !event.shiftKey && caretOnFirstLine(element)) {
      if (moveCaret(block, -1, element)) event.preventDefault();
      return;
    }
    if (event.key === "ArrowDown" && !event.shiftKey && caretOnLastLine(element)) {
      if (moveCaret(block, 1, element)) event.preventDefault();
      return;
    }
    if (event.key === "ArrowLeft" && !event.shiftKey && caretOffset(element) === 0) {
      const previous = nextEditable(block.id, -1);
      if (previous) {
        event.preventDefault();
        focusAtEnd(previous);
      }
      return;
    }
    if (event.key === "ArrowRight" && !event.shiftKey && caretOffset(element) === inlinePlainText(block.content).length) {
      const next = nextEditable(block.id, 1);
      if (next) {
        event.preventDefault();
        focusRange(next, 0);
      }
    }
  };
  return { onBlockKeyDown, onBlockBeforeInput, onBlockCompositionCommit };
}
