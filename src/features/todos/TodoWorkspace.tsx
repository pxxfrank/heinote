import {
  ArrowRight,
  AtSign,
  Ban,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FilePlus2,
  FileText,
  FolderKanban,
  Grid2x2,
  GripVertical,
  Image as ImageIcon,
  List,
  ListTodo,
  Palette,
  Paperclip,
  Pencil,
  Pin,
  Plus,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { BottomSheet } from "../../components/BottomSheet";
import { DueDatePopover } from "../../components/DueDatePopover";
import { Modal } from "../../components/Modal";
import { BLOCK_ORDER_STEP, createBlock, orderedBlocks, pageName } from "../../core/block-tree";
import { clipboardFiles, copyText, isFilePaste } from "../../core/clipboard";
import { isImageType } from "../../core/files";
import { createId } from "../../core/ids";
import { inlineFromText, inlinePlainText, MENTION_CHAR } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import { inTrash } from "../../core/page-tree";
import { navigationSpaceOf } from "../../core/space-navigation";
import { titleRuns } from "../../core/title";
import {
  buildLocalIso,
  extractInlineMentionTrigger,
  formatTodoCompletedSpan,
  formatTodoCreated,
  formatTodoDayFull,
  formatTodoDayLabel,
  formatTodoDue,
  formatTodoDuration,
  formatTodosDayMarkdown,
  isTodoDueOverdue,
  localDateKey,
  localTimeHHMM,
  normalizeLinkedPageIds,
  stripInlineMentionFromContent,
  TODO_COLOR_DEFAULT_NAMES,
  TODO_COLOR_LABEL_MAX_LENGTH,
  TODO_COLORS,
  TODO_QUADRANT_OPTIONS,
  todoColorDisplayName,
  todoDueViewOf,
  todoQuadrantLabel,
  type InlineMentionTrigger,
  type TodoDueView,
  type TodoQuadrant,
} from "../../core/todos";
import type { Block, BlockTree, ColorName, InlineContent, LoadedNotePage, NotePage, SpaceSummary, StoredFile } from "../../core/types";
import { useAnchoredPosition, rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useDismiss } from "../../hooks/useDismiss";
import { useFold } from "../../hooks/useFold";
import { DocumentEditor } from "../editor/DocumentEditor";
import { refuseFiles } from "../editor/file-store";
import { foldSearchText } from "../editor/landing";
import { pageFromLink } from "../editor/mentions";
import { followHref } from "../editor/RichField";
import { caretOffset, focusRange, selectionOffsets } from "../editor/selection";
import { linkedWordsAt, NameWords, TitleField } from "../editor/TitleField";
import {
  createTodo,
  listTodos,
  restoreTodo,
  todoFileUrl,
  trashTodo,
  updateTodo,
  updateTodoColorLabels,
  updateTodoProjects,
  uploadTodoFile,
  type TodoCounts,
  type TodoDaySummary,
  type TodoDueCounts,
  type TodoDto,
  type TodoLinkedPageDto,
  type TodoNavTarget,
} from "./todo-api";
import { useTodayKey } from "./useTodayKey";
import { TodoProjectManager, TodoProjectPicker, TodoQuadrantPicker } from "./TodoMetaPickers";
import "./todos.css";

interface PageOption {
  id: string;
  title: string;
  spaceId: string;
  spaceLabel: string;
  updatedAt: string;
}

type InlineMentionEntry =
  | { kind: "page"; option: PageOption }
  | { kind: "create"; title: string };

const INLINE_MENTION_LIMIT = 8;

function hasTodoTreeContent(tree: BlockTree): boolean {
  return Object.values(tree.by_id).some((block) => (
    block.kind === "divider"
    || (block.kind === "file" && Boolean(block.file))
    || (block.kind === "embed" && Boolean(block.embed))
    || block.kind === "table"
    || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
  ));
}

function ensureEditableTree(tree: BlockTree | undefined): BlockTree {
  if (tree && Object.keys(tree.by_id).length > 0) return structuredClone(tree);
  const id = createId("block");
  return { by_id: { [id]: createBlock(id) } };
}

function makeTodoStandalonePage(id: string, tree: BlockTree): LoadedNotePage {
  const now = new Date().toISOString();
  return {
    id,
    kind: "document",
    icon: "",
    title: "",
    title_content: [],
    parent_id: null,
    created_at: now,
    updated_at: now,
    created_by: "",
    updated_by: "",
    block_tree: tree,
  };
}

function treeSignature(tree: BlockTree): string {
  return JSON.stringify(orderedBlocks(tree));
}

function todoTitleRuns(todo: Pick<TodoDto, "title" | "titleContent">): InlineContent {
  if (todo.titleContent?.length) return titleRuns(todo.titleContent);
  return todo.title ? titleRuns(inlineFromText(todo.title)) : [];
}

function titleContentSignature(content: InlineContent): string {
  return JSON.stringify(titleRuns(content));
}

function appendFilesToTodoTree(tree: BlockTree, files: readonly StoredFile[]): BlockTree {
  if (!files.length) return tree;
  const byId: Record<string, Block> = { ...tree.by_id };
  const roots = orderedBlocks(tree, null);
  // If the tree has only one blank text block, reuse its slot for the first attachment.
  let order = (roots.at(-1)?.order ?? 0) + BLOCK_ORDER_STEP;
  let reusableBlank = roots.length === 1
    && roots[0].kind === "text"
    && roots[0].content.length === 0
    ? roots[0]
    : null;
  for (const file of files) {
    const isImg = isImageType(file.type);
    if (reusableBlank) {
      const id = reusableBlank.id;
      byId[id] = isImg
        ? { ...reusableBlank, kind: "text", content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }] }
        : { ...reusableBlank, kind: "file", file, content: [] };
      reusableBlank = null;
      continue;
    }
    const id = createId("block");
    byId[id] = isImg
      ? createBlock(id, "text", { order, content: [{ text: MENTION_CHAR, mention: { kind: "image", file } }] })
      : createBlock(id, "file", { order, file, content: [] });
    order += BLOCK_ORDER_STEP;
  }
  return { by_id: byId };
}

function hasDataTransferFiles(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  if (data.files && data.files.length > 0) return true;
  return Array.from(data.types ?? []).includes("Files");
}

function rankPageMatch(title: string, needle: string): number {
  if (!needle) return 0;
  const folded = foldSearchText(title);
  if (folded.startsWith(needle)) return 0;
  if (folded.split(/[\s\-_/]+/).some((word) => word.startsWith(needle))) return 1;
  return folded.includes(needle) ? 2 : -1;
}

function useTodoPageOptions(
  pages: Record<string, NotePage>,
  spaces: Record<string, SpaceSummary>,
  activeSpaceId: string,
): PageOption[] {
  return useMemo(() => {
    const out: PageOption[] = [];
    for (const page of Object.values(pages)) {
      if (page.kind === "memo" || page.kind === "todo" || inTrash(pages, page.id)) continue;
      const spaceId = navigationSpaceOf(pages, spaces, page.id);
      const space = spaces[spaceId];
      out.push({
        id: page.id,
        title: pageName(page) || "Untitled",
        spaceId,
        spaceLabel: space?.knowledgeBase ? space.name : "个人空间",
        updatedAt: page.updated_at || page.created_at || "",
      });
    }
    out.sort((left, right) => {
      const leftPersonal = left.spaceId === activeSpaceId ? 0 : 1;
      const rightPersonal = right.spaceId === activeSpaceId ? 0 : 1;
      if (leftPersonal !== rightPersonal) return leftPersonal - rightPersonal;
      return right.updatedAt.localeCompare(left.updatedAt) || left.title.localeCompare(right.title);
    });
    return out;
  }, [activeSpaceId, pages, spaces]);
}

function buildInlineMentionItems(
  options: readonly PageOption[],
  query: string,
): InlineMentionEntry[] {
  const trimmed = query.trim();
  const needle = foldSearchText(trimmed);
  const ranked: Array<{ option: PageOption; score: number; index: number }> = [];
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i];
    if (!needle) {
      ranked.push({ option: opt, score: 0, index: i });
      continue;
    }
    const titleScore = rankPageMatch(opt.title, needle);
    const spaceScore = titleScore >= 0 ? titleScore : foldSearchText(opt.spaceLabel).includes(needle) ? 3 : -1;
    if (spaceScore >= 0) ranked.push({ option: opt, score: spaceScore, index: i });
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  const items: InlineMentionEntry[] = ranked
    .slice(0, INLINE_MENTION_LIMIT)
    .map((entry) => ({ kind: "page", option: entry.option }));
  if (trimmed) {
    items.push({ kind: "create", title: trimmed });
  }
  return items;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

const DUE_VIEW_TITLES: Record<TodoDueView, string> = {
  today: "今日任务",
  overdue: "逾期任务",
  tomorrow: "明日规划",
};

function dueViewOfNav(nav: TodoNavTarget): TodoDueView | null {
  return nav.kind === "today" || nav.kind === "overdue" || nav.kind === "tomorrow" ? nav.kind : null;
}

/** The ordered buckets the active list (and the due-day views) are shown in:
 *  important & urgent first, then down to what was never placed. */
type TodoQuadrantGroupKey = TodoQuadrant | "none";

const TODO_QUADRANT_GROUPS: ReadonlyArray<{ id: TodoQuadrantGroupKey; label: string; hint: string }> = [
  ...TODO_QUADRANT_OPTIONS,
  { id: "none", label: "未分象限", hint: "还没放入四象限" },
];

type TodoSortMode = "smart" | "manual";

function comparePinnedThenOrder(left: TodoDto, right: TodoDto): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  const orderDiff = left.order - right.order;
  if (orderDiff !== 0) return orderDiff;
  return right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id);
}

/** Smart order inside a quadrant: pinned first, then the soonest due moment
 *  (overdue before today before later days), with tasks that have no due date
 *  last, and the existing manual order as the final tiebreak. */
function compareSmartTodo(left: TodoDto, right: TodoDto): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  const leftDue = left.dueAt ? Date.parse(left.dueAt) : Number.POSITIVE_INFINITY;
  const rightDue = right.dueAt ? Date.parse(right.dueAt) : Number.POSITIVE_INFINITY;
  if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1;
  return comparePinnedThenOrder(left, right);
}

function groupTodosByQuadrant(
  items: readonly TodoDto[],
  mode: TodoSortMode,
): Array<{ id: TodoQuadrantGroupKey; label: string; hint: string; items: TodoDto[] }> {
  const compare = mode === "smart" ? compareSmartTodo : comparePinnedThenOrder;
  return TODO_QUADRANT_GROUPS.map((group) => ({
    ...group,
    items: items
      .filter((item) => (item.quadrant ?? "none") === group.id)
      .sort(compare),
  }));
}

interface PagePickerPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  selectedIds: readonly string[];
  existingRefs?: readonly TodoLinkedPageDto[];
  defaultNewTitle?: string;
  onChange(nextIds: string[]): void;
  onCreateAndLink(title: string): Promise<void>;
  onClose(): void;
}

function PagePickerPopover({
  open,
  anchor,
  popGroup,
  pageOptions,
  activeSpaceId,
  selectedIds,
  existingRefs,
  defaultNewTitle = "",
  onChange,
  onCreateAndLink,
  onClose,
}: PagePickerPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!open) {
      setQuery("");
      setCreating(false);
      return;
    }
    const timer = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(timer);
  }, [open]);

  const sortedOptions = useMemo(() => {
    const selectedSet = new Set(selectedIds);
    return [...pageOptions].sort((left, right) => {
      const leftSelected = selectedSet.has(left.id) ? 0 : 1;
      const rightSelected = selectedSet.has(right.id) ? 0 : 1;
      if (leftSelected !== rightSelected) return leftSelected - rightSelected;
      return 0;
    });
  }, [pageOptions, selectedIds]);

  const missingRefs = useMemo(() => {
    if (!existingRefs?.length) return [];
    const known = new Set(pageOptions.map((o) => o.id));
    return existingRefs.filter((ref) => !known.has(ref.pageId));
  }, [existingRefs, pageOptions]);

  const filtered = useMemo(() => {
    const needle = foldSearchText(query);
    if (!needle) return sortedOptions;
    return sortedOptions.filter((opt) => foldSearchText(opt.title).includes(needle) || foldSearchText(opt.spaceLabel).includes(needle));
  }, [sortedOptions, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const toggleId = (pageId: string) => {
    if (selectedSet.has(pageId)) {
      onChange(selectedIds.filter((id) => id !== pageId));
    } else {
      onChange([...selectedIds, pageId]);
    }
  };

  const newTitle = query.trim() || defaultNewTitle.trim();

  const handleCreate = async () => {
    if (!newTitle || creating) return;
    setCreating(true);
    try {
      await onCreateAndLink(newTitle);
      setQuery("");
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover"
      role="dialog"
      aria-label="关联小黑笔记页面"
    >
      <div className="todo-popover__search">
        <AtSign size={14} aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="todo-popover__input"
          value={query}
          placeholder="搜索页面，可多选关联…"
          aria-label="筛选要关联的页面"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (imeComposing(event)) return;
            if (event.key === "Enter" && !filtered.length && newTitle) {
              event.preventDefault();
              void handleCreate();
            }
          }}
        />
        {selectedIds.length > 0 ? (
          <span className="todo-popover__badge">已选 {selectedIds.length}</span>
        ) : null}
      </div>

      <div className="todo-popover__list" role="listbox" aria-multiselectable="true" aria-label="可关联页面列表">
        {missingRefs.map((ref) => {
          const checked = selectedSet.has(ref.pageId);
          return (
            <button
              key={ref.pageId}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""} is-degraded`}
              onClick={() => toggleId(ref.pageId)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{ref.title || "已删除页面"}</span>
              <span className="todo-popover__meta">{ref.status === "deleted" ? "已删除" : "回收站"}</span>
            </button>
          );
        })}

        {filtered.map((opt) => {
          const checked = selectedSet.has(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""}`}
              onClick={() => toggleId(opt.id)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{opt.title}</span>
              {opt.spaceId !== activeSpaceId ? (
                <span className="todo-popover__meta">{opt.spaceLabel}</span>
              ) : null}
            </button>
          );
        })}

        {!filtered.length && !missingRefs.length ? (
          <div className="todo-popover__empty">没有匹配的页面</div>
        ) : null}
      </div>

      {newTitle ? (
        <div className="todo-popover__footer">
          <button
            type="button"
            className="todo-popover__create"
            disabled={creating}
            onClick={() => void handleCreate()}
          >
            <FilePlus2 size={14} aria-hidden="true" />
            <span>{creating ? "创建中…" : `新建「${newTitle}」并关联`}</span>
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

interface InlineMentionPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  items: readonly InlineMentionEntry[];
  selectedIds: readonly string[];
  activeSpaceId: string;
  activeIndex: number;
  onHoverIndex(index: number): void;
  onSelectEntry(entry: InlineMentionEntry): void;
  onClose(): void;
}

function InlineMentionPopover({
  open,
  anchor,
  popGroup,
  items,
  selectedIds,
  activeSpaceId,
  activeIndex,
  onHoverIndex,
  onSelectEntry,
  onClose,
}: InlineMentionPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  const clampedIndex = items.length ? ((activeIndex % items.length) + items.length) % items.length : 0;

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-inline-index="${clampedIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, open]);

  if (!open) return null;

  const selectedSet = new Set(selectedIds);

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-mention-pop"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        ref={listRef}
        className="todo-popover__list"
        role="listbox"
        aria-label="提及并关联页面"
      >
        {items.length ? (
          items.map((entry, idx) => {
            const isActive = idx === clampedIndex;
            if (entry.kind === "create") {
              return (
                <button
                  key={`create:${entry.title}`}
                  type="button"
                  role="option"
                  data-inline-index={idx}
                  aria-selected={isActive}
                  className={`todo-popover__create ${isActive ? "is-active" : ""}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelectEntry(entry)}
                >
                  <FilePlus2 size={14} aria-hidden="true" />
                  <span>新建「{entry.title}」并关联</span>
                </button>
              );
            }
            const opt = entry.option;
            const linked = selectedSet.has(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                data-inline-index={idx}
                aria-selected={isActive}
                className={`todo-popover__item ${linked ? "is-checked" : ""} ${isActive ? "is-active" : ""}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelectEntry(entry)}
              >
                <span className={`todo-popover__check ${linked ? "is-checked" : ""}`} aria-hidden="true">
                  {linked ? <Check size={11} /> : null}
                </span>
                <span className="todo-popover__title">{opt.title}</span>
                {opt.spaceId !== activeSpaceId ? (
                  <span className="todo-popover__meta">{opt.spaceLabel}</span>
                ) : linked ? (
                  <span className="todo-popover__meta">已关联</span>
                ) : null}
              </button>
            );
          })
        ) : (
          <div className="todo-popover__empty">暂无可关联页面</div>
        )}
      </div>
      <div className="todo-mention-pop__hint">
        <span>↑↓ 选择 · Enter 关联</span>
        <span>Esc 关闭</span>
      </div>
    </div>,
    document.body,
  );
}

interface TimeBackfillPopoverProps {
  todo: TodoDto | null;
  anchor: AnchorRect | null;
  popGroup: string;
  onSave(todoId: string, completedAtIso: string): Promise<void>;
  onUncomplete(todoId: string): Promise<void>;
  onClose(): void;
}

function TimeBackfillPopover({
  todo,
  anchor,
  popGroup,
  onSave,
  onUncomplete,
  onClose,
}: TimeBackfillPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const twoDaysAgoKey = shiftDateKey(todayKey, -2);

  const [dateVal, setDateVal] = useState(todayKey);
  const [timeVal, setTimeVal] = useState("09:00");
  const [saving, setSaving] = useState(false);

  const open = Boolean(todo && anchor);
  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-end", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!todo) return;
    const baseIso = todo.completedAt ?? new Date().toISOString();
    const d = localDateKey(baseIso, tzOffset) || todayKey;
    const t = localTimeHHMM(baseIso, tzOffset) || "09:00";
    setDateVal(d);
    setTimeVal(t);
    setSaving(false);
  }, [todo, todayKey, tzOffset]);

  if (!todo || !open) return null;

  const handleSave = async () => {
    if (!dateVal || !timeVal || saving) return;
    setSaving(true);
    try {
      const iso = buildLocalIso(dateVal, timeVal, tzOffset);
      await onSave(todo.id, iso);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-time-pop"
      role="dialog"
      aria-label="补录完成时间"
    >
      <div className="todo-time-pop__head">调整完成日期与时刻</div>
      <div className="todo-time-pop__presets" role="group" aria-label="快速选择日期">
        {[
          { label: "今天", value: todayKey },
          { label: "昨天", value: yesterdayKey },
          { label: "前天", value: twoDaysAgoKey },
        ].map((preset) => (
          <button
            key={preset.label}
            type="button"
            className={`todo-time-pop__preset ${dateVal === preset.value ? "is-active" : ""}`}
            onClick={() => setDateVal(preset.value)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="todo-time-pop__fields">
        <label className="todo-time-pop__field">
          <span>日期</span>
          <input
            type="date"
            aria-label="完成日期"
            value={dateVal}
            onChange={(event) => setDateVal(event.target.value)}
          />
        </label>
        <label className="todo-time-pop__field">
          <span>时刻</span>
          <input
            type="time"
            aria-label="完成时刻"
            value={timeVal}
            onChange={(event) => setTimeVal(event.target.value)}
          />
        </label>
      </div>
      <div className="todo-time-pop__actions">
        <button
          type="button"
          className="todo-time-pop__undo"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void onUncomplete(todo.id).finally(() => {
              setSaving(false);
              onClose();
            });
          }}
        >
          设为未完成
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={saving || !dateVal || !timeVal}
          onClick={() => void handleSave()}
        >
          保存
        </button>
      </div>
    </div>,
    document.body,
  );
}

interface TodoColorPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  selectedColor: ColorName | null;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  onSelectColor(color: ColorName | null): void;
  onSaveLabel(color: ColorName, label: string): Promise<void> | void;
  onClose(): void;
}

function TodoColorPopover({
  open,
  anchor,
  popGroup,
  selectedColor,
  colorLabels,
  onSelectColor,
  onSaveLabel,
  onClose,
}: TodoColorPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const cancelEditRef = useRef(false);
  const [editingColor, setEditingColor] = useState<ColorName | null>(null);
  const [labelDraft, setLabelDraft] = useState("");

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-end", 6);
  useDismiss(
    open,
    popRef,
    (reason) => {
      if (reason === "escape" && editingColor !== null) {
        cancelEditRef.current = true;
        setEditingColor(null);
        return;
      }
      onClose();
    },
    { group: popGroup },
  );

  useEffect(() => {
    if (!open) {
      cancelEditRef.current = false;
      setEditingColor(null);
      setLabelDraft("");
    }
  }, [open]);

  useEffect(() => {
    if (!editingColor) return;
    const frame = requestAnimationFrame(() => {
      labelInputRef.current?.focus();
      labelInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingColor]);

  if (!open) return null;

  const commitEdit = () => {
    if (!editingColor) return;
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEditingColor(null);
      return;
    }
    const targetColor = editingColor;
    const nextValue = labelDraft.trim();
    setEditingColor(null);
    void onSaveLabel(targetColor, nextValue);
  };

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-color-pop"
      role="dialog"
      aria-label="选择待办背景颜色类型"
    >
      <button
        type="button"
        className={`todo-color-pop__row ${selectedColor === null ? "is-selected" : ""}`}
        onClick={() => {
          onSelectColor(null);
          onClose();
        }}
      >
        <span className="todo-color-pop__chip todo-color-pop__chip--clear" aria-hidden="true">
          <Ban size={11} />
        </span>
        <span className="todo-color-pop__label">无颜色</span>
        <span className="todo-color-pop__check" aria-hidden="true">
          {selectedColor === null ? <Check size={12} /> : null}
        </span>
      </button>
      <div className="todo-color-pop__divider" />
      <div className="todo-color-pop__list" role="listbox" aria-label="背景颜色类型">
        {TODO_COLORS.map((color) => {
          const isSelected = selectedColor === color;
          const isEditing = editingColor === color;
          const label = todoColorDisplayName(color, colorLabels);
          return (
            <div
              key={color}
              role="option"
              aria-selected={isSelected}
              data-todo-color={color}
              className={`todo-color-pop__row ${isSelected ? "is-selected" : ""}`}
              onClick={() => {
                if (isEditing) return;
                onSelectColor(color);
                onClose();
              }}
            >
              <span className="todo-color-pop__chip" aria-hidden="true">
                <span className="todo-color-pop__dot" />
              </span>
              {isEditing ? (
                <input
                  ref={labelInputRef}
                  type="text"
                  className="todo-color-pop__input"
                  value={labelDraft}
                  placeholder={TODO_COLOR_DEFAULT_NAMES[color]}
                  maxLength={TODO_COLOR_LABEL_MAX_LENGTH}
                  aria-label={`编辑${TODO_COLOR_DEFAULT_NAMES[color]}类型名称`}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => setLabelDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (imeComposing(event)) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      commitEdit();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelEditRef.current = true;
                      setEditingColor(null);
                    }
                  }}
                  onBlur={commitEdit}
                />
              ) : (
                <span className="todo-color-pop__label">{label}</span>
              )}
              <button
                type="button"
                className="todo-color-pop__edit"
                aria-label={`重命名${label}`}
                title="编辑颜色类型名"
                onClick={(event) => {
                  event.stopPropagation();
                  cancelEditRef.current = false;
                  setLabelDraft(colorLabels[color] ?? "");
                  setEditingColor(color);
                }}
              >
                <Pencil size={11} />
              </button>
              <span className="todo-color-pop__check" aria-hidden="true">
                {isSelected ? <Check size={12} /> : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

interface TodoRowProps {
  todo: TodoDto;
  pages: Readonly<Record<string, NotePage>>;
  mobile: boolean;
  expanded: boolean;
  editingTitle: boolean;
  isTarget: boolean;
  canDrag: boolean;
  linkPickerActive: boolean;
  colorPickerActive: boolean;
  colorLabels: Readonly<Partial<Record<ColorName, string>>>;
  onToggleExpand(todoId: string): void;
  onExpandRow(todoId: string): void;
  onStartEditTitle(todoId: string | null): void;
  onSaveTitle(todo: TodoDto, nextTitleContent: InlineContent): Promise<void>;
  onSaveDetail(todo: TodoDto, nextTree: BlockTree): Promise<void>;
  onSaveDue(todo: TodoDto, dueAt: string | null): Promise<void>;
  onSaveProject(todo: TodoDto, project: string | null): Promise<void>;
  onSaveQuadrant(todo: TodoDto, quadrant: TodoQuadrant | null): Promise<void>;
  projectOptions: readonly string[];
  onManageProjects(): void;
  onAttachFilesToTodo(todo: TodoDto, files: File[], baseTree?: BlockTree): Promise<void>;
  onToggleComplete(todo: TodoDto): Promise<void>;
  onTogglePin(todo: TodoDto): Promise<void>;
  onTrash(todo: TodoDto): Promise<void>;
  onUnlinkPage(todo: TodoDto, pageId: string): Promise<void>;
  onOpenPage(ref: TodoLinkedPageDto): void;
  onOpenPageId(pageId: string): void;
  onOpenLinkPicker(todoId: string, anchor: AnchorRect): void;
  onOpenColorPicker(todoId: string, anchor: AnchorRect): void;
  onOpenTimePopover(todo: TodoDto, anchor: AnchorRect): void;
  onCreateLinkedPage(todo: TodoDto): Promise<void>;
  onDragStartRow(todoId: string): void;
  onDragEndRow(): void;
  onDropOnRow(targetTodoId: string, position: "before" | "after"): void;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  onLinkPageFromInline(todo: TodoDto, pageId: string): Promise<void>;
  onCreateAndLinkFromInline(todo: TodoDto, title: string): Promise<void>;
}

function TodoRow({
  todo,
  pages,
  mobile,
  expanded,
  editingTitle,
  isTarget,
  canDrag,
  linkPickerActive,
  colorPickerActive,
  colorLabels,
  onToggleExpand,
  onExpandRow,
  onStartEditTitle,
  onSaveTitle,
  onSaveDetail,
  onSaveDue,
  onSaveProject,
  onSaveQuadrant,
  projectOptions,
  onManageProjects,
  onAttachFilesToTodo,
  onToggleComplete,
  onTogglePin,
  onTrash,
  onUnlinkPage,
  onOpenPage,
  onOpenPageId,
  onOpenLinkPicker,
  onOpenColorPicker,
  onOpenTimePopover,
  onCreateLinkedPage,
  onDragStartRow,
  onDragEndRow,
  onDropOnRow,
  pageOptions,
  activeSpaceId,
  onLinkPageFromInline,
  onCreateAndLinkFromInline,
}: TodoRowProps) {
  const [titleDraft, setTitleDraft] = useState<InlineContent>(() => todoTitleRuns(todo));
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;
  const [detailEpoch, setDetailEpoch] = useState(1);
  const [detailTree, setDetailTree] = useState<BlockTree>(() => ensureEditableTree(todo.blockTree));
  const detailTreeRef = useRef(detailTree);
  detailTreeRef.current = detailTree;
  const detailBaseSigRef = useRef<string>(treeSignature(ensureEditableTree(todo.blockTree)));
  const [detailUploading, setDetailUploading] = useState(false);
  const detailUploadingRef = useRef(false);
  const [uploadingExternal, setUploadingExternal] = useState(false);
  const pendingSaveAfterUploadRef = useRef(false);
  const detailSaveTimerRef = useRef<number | null>(null);
  const wasExpandedRef = useRef(expanded);

  const [dragOverPos, setDragOverPos] = useState<"before" | "after" | null>(null);
  const [fileDropActive, setFileDropActive] = useState(false);
  const [dueAnchor, setDueAnchor] = useState<AnchorRect | null>(null);
  const [projectAnchor, setProjectAnchor] = useState<AnchorRect | null>(null);
  const [quadrantAnchor, setQuadrantAnchor] = useState<AnchorRect | null>(null);
  const dueOverdue = Boolean(todo.dueAt) && !todo.completed && isTodoDueOverdue(todo.dueAt);
  const [rowMention, setRowMention] = useState<InlineMentionTrigger | null>(null);
  const [rowMentionDismissedAt, setRowMentionDismissedAt] = useState<number | null>(null);
  const [rowMentionIndex, setRowMentionIndex] = useState(0);
  const [rowMentionAnchor, setRowMentionAnchor] = useState<AnchorRect | null>(null);
  const prevRowQueryRef = useRef<string | null>(null);
  const pendingRowCaretRef = useRef<number | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const titleFieldRef = useRef<HTMLElement | null>(null);
  const drawerFileInputRef = useRef<HTMLInputElement | null>(null);

  const serverTitleRuns = useMemo(() => todoTitleRuns(todo), [todo.title, todo.titleContent]);
  const serverTitleSig = useMemo(() => titleContentSignature(serverTitleRuns), [serverTitleRuns]);

  useLayoutEffect(() => {
    const pos = pendingRowCaretRef.current;
    if (pos === null || !editingTitle) return;
    pendingRowCaretRef.current = null;
    const el = titleFieldRef.current;
    if (el) {
      focusRange(el, pos, pos);
    }
  }, [editingTitle, titleDraft]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(serverTitleRuns);
  }, [editingTitle, serverTitleRuns, serverTitleSig]);

  // Sync detail tree from server when opening drawer or when server updates externally while clean.
  const serverTreeSig = useMemo(() => treeSignature(ensureEditableTree(todo.blockTree)), [todo.blockTree]);
  useEffect(() => {
    const isDirty = treeSignature(detailTreeRef.current) !== detailBaseSigRef.current;
    if (!expanded || (!isDirty && !detailUploadingRef.current && serverTreeSig !== detailBaseSigRef.current)) {
      const fresh = ensureEditableTree(todo.blockTree);
      detailTreeRef.current = fresh;
      detailBaseSigRef.current = treeSignature(fresh);
      setDetailTree(fresh);
      if (expanded) setDetailEpoch((e) => e + 1);
    }
  }, [expanded, serverTreeSig, todo.blockTree]);

  useEffect(() => {
    if (!editingTitle) {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
    }
  }, [editingTitle]);

  const clearDetailTimer = useCallback(() => {
    if (detailSaveTimerRef.current !== null) {
      window.clearTimeout(detailSaveTimerRef.current);
      detailSaveTimerRef.current = null;
    }
  }, []);

  const commitDetail = useCallback(async () => {
    clearDetailTimer();
    const latest = detailTreeRef.current;
    const nextSig = treeSignature(latest);
    if (nextSig === detailBaseSigRef.current) {
      pendingSaveAfterUploadRef.current = false;
      return;
    }
    if (detailUploadingRef.current) {
      pendingSaveAfterUploadRef.current = true;
      return;
    }
    pendingSaveAfterUploadRef.current = false;
    detailBaseSigRef.current = nextSig;
    const payload: BlockTree = hasTodoTreeContent(latest) ? latest : { by_id: {} };
    await onSaveDetail(todo, payload);
  }, [clearDetailTimer, onSaveDetail, todo]);

  const commitDetailRef = useRef(commitDetail);
  commitDetailRef.current = commitDetail;

  useEffect(() => {
    if (wasExpandedRef.current && !expanded) {
      void commitDetailRef.current();
    }
    wasExpandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => () => {
    clearDetailTimer();
    if (wasExpandedRef.current) {
      void commitDetailRef.current();
    }
  }, [clearDetailTimer]);

  const handleDetailTreeChange = useCallback((nextTree: BlockTree) => {
    detailTreeRef.current = nextTree;
    setDetailTree(nextTree);
    clearDetailTimer();
    if (detailUploadingRef.current) {
      pendingSaveAfterUploadRef.current = true;
      return;
    }
    detailSaveTimerRef.current = window.setTimeout(() => {
      detailSaveTimerRef.current = null;
      void commitDetailRef.current();
    }, 900);
  }, [clearDetailTimer]);

  const handleDetailUploadingChange = useCallback((uploading: boolean) => {
    const wasUploading = detailUploadingRef.current;
    detailUploadingRef.current = uploading;
    setDetailUploading(uploading);
    if (wasUploading && !uploading) {
      if (pendingSaveAfterUploadRef.current || treeSignature(detailTreeRef.current) !== detailBaseSigRef.current) {
        pendingSaveAfterUploadRef.current = false;
        void commitDetailRef.current();
      }
    }
  }, []);

  const detailPage = useMemo(
    () => makeTodoStandalonePage(`todo-detail-${todo.id}-${detailEpoch}`, detailTree),
    [detailEpoch, detailTree, todo.id],
  );

  const rowMentionItems = useMemo(
    () => (editingTitle && rowMention ? buildInlineMentionItems(pageOptions, rowMention.query) : []),
    [editingTitle, pageOptions, rowMention],
  );

  const syncRowMention = (nextContent: InlineContent, caretPos: number | null) => {
    const plain = inlinePlainText(nextContent);
    const trigger = extractInlineMentionTrigger(plain, caretPos ?? plain.length);
    if (!trigger) {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
      return;
    }
    if (rowMentionDismissedAt === trigger.start) return;
    if (titleFieldRef.current) setRowMentionAnchor(rectOf(titleFieldRef.current));
    if (prevRowQueryRef.current !== trigger.query) {
      setRowMentionIndex(0);
      prevRowQueryRef.current = trigger.query;
    }
    setRowMention(trigger);
  };

  const selectRowMentionEntry = async (entry: InlineMentionEntry) => {
    if (!rowMention) return;
    const stripped = stripInlineMentionFromContent(titleDraftRef.current, rowMention.start, rowMention.end);
    pendingRowCaretRef.current = stripped.caret;
    titleDraftRef.current = stripped.content;
    setTitleDraft(stripped.content);
    setRowMention(null);
    setRowMentionDismissedAt(null);
    prevRowQueryRef.current = null;
    if (entry.kind === "page") {
      await onLinkPageFromInline(todo, entry.option.id);
    } else {
      await onCreateAndLinkFromInline(todo, entry.title);
    }
  };

  const timeLabel = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return formatTodoCompletedSpan(todo.createdAt, todo.completedAt);
    }
    return formatTodoCreated(todo.createdAt);
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const timeTooltip = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return `${formatTodoCreated(todo.createdAt)} 创建 · ${formatTodoDuration(todo.createdAt, todo.completedAt)}`;
    }
    return `创建于 ${formatTodoCreated(todo.createdAt)}`;
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const commitTitle = () => {
    setRowMention(null);
    setRowMentionDismissedAt(null);
    const latest = titleRuns(titleDraftRef.current);
    const plain = inlinePlainText(latest).trim();
    onStartEditTitle(null);
    if (!plain || titleContentSignature(latest) === serverTitleSig) {
      setTitleDraft(serverTitleRuns);
      return;
    }
    void onSaveTitle(todo, latest);
  };

  const handleRowTitlePasteFirst = (event: ReactClipboardEvent<HTMLElement>): boolean => {
    const pastedFiles = clipboardFiles(event.clipboardData);
    const plain = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    if (pastedFiles.length && isFilePaste(pastedFiles, plain, html)) {
      event.preventDefault();
      commitTitle();
      onExpandRow(todo.id);
      void onAttachFilesToTodo(todo, pastedFiles);
      return true;
    }
    const sel = titleFieldRef.current ? selectionOffsets(titleFieldRef.current) : null;
    const linked = pageFromLink(plain, pages, window.location);
    if (linked && (!sel || sel.start === sel.end)) {
      event.preventDefault();
      void onLinkPageFromInline(todo, linked);
      return true;
    }
    return false;
  };

  const handleAttachInDrawer = async (files: File[]) => {
    if (!files.length || uploadingExternal) return;
    setUploadingExternal(true);
    try {
      await commitDetail();
      const baseTree = hasTodoTreeContent(detailTreeRef.current) ? detailTreeRef.current : todo.blockTree;
      await onAttachFilesToTodo(todo, files, baseTree);
    } finally {
      setUploadingExternal(false);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (hasDataTransferFiles(event.dataTransfer)) {
      if (expanded && (event.target as Element | null)?.closest?.(".todo-row__editor")) {
        setFileDropActive(false);
        return;
      }
      event.preventDefault();
      setFileDropActive(true);
      setDragOverPos(null);
      return;
    }
    if (!canDrag) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const pos = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    setDragOverPos(pos);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOverPos(null);
      setFileDropActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (hasDataTransferFiles(event.dataTransfer)) {
      setFileDropActive(false);
      if (expanded && (event.target as Element | null)?.closest?.(".todo-row__editor")) {
        return;
      }
      event.preventDefault();
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length) {
        onExpandRow(todo.id);
        void handleAttachInDrawer(files);
      }
      return;
    }
    if (!canDrag) return;
    event.preventDefault();
    const pos = dragOverPos ?? "after";
    setDragOverPos(null);
    onDropOnRow(todo.id, pos);
  };

  const imageCount = useMemo(
    () => todo.attachments.filter((file) => isImageType(file.type)).length,
    [todo.attachments],
  );
  const fileCount = todo.attachments.length - imageCount;
  const hasDetailText = Boolean(todo.note.trim());
  const hasNonAttachmentNote = useMemo(() => {
    if (!hasDetailText) return false;
    if (!todo.attachments.length) return true;
    return Object.values(todo.blockTree.by_id).some((block) => {
      if (block.kind === "file") return block.content.some((r) => Boolean(r.text.trim()));
      if (block.kind === "divider" || block.kind === "table" || block.kind === "embed") return true;
      return block.content.some((r) => (r.mention && r.mention.kind !== "image" && r.mention.kind !== "file") || (!r.mention && Boolean(r.text.trim())));
    });
  }, [hasDetailText, todo.attachments.length, todo.blockTree.by_id]);

  return (
    <div
      ref={rowRef}
      data-todo-id={todo.id}
      data-todo-color={todo.color ?? undefined}
      draggable={canDrag && !editingTitle && !expanded}
      onDragStart={() => onDragStartRow(todo.id)}
      onDragEnd={() => onDragEndRow()}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={[
        "todo-row",
        todo.color ? "is-tinted" : "",
        todo.completed ? "is-done" : "",
        todo.pinned && !todo.completed ? "is-pinned" : "",
        expanded ? "is-expanded" : "",
        isTarget ? "is-target" : "",
        fileDropActive ? "is-file-drop" : "",
        dragOverPos === "before" ? "is-drop-before" : "",
        dragOverPos === "after" ? "is-drop-after" : "",
      ].filter(Boolean).join(" ")}
    >
      <div className="todo-row__main">
        {canDrag && !mobile ? (
          <span className="todo-row__grip" aria-hidden="true" title="拖动调整顺序">
            <GripVertical size={13} />
          </span>
        ) : null}

        <button
          type="button"
          className={`todo-check ${todo.completed ? "is-checked" : ""}`}
          aria-label={todo.completed ? `取消完成 ${todo.title}` : `完成 ${todo.title}`}
          aria-pressed={todo.completed}
          onClick={() => void onToggleComplete(todo)}
        >
          {todo.completed ? <Check size={12} strokeWidth={2.5} /> : null}
        </button>

        <div className="todo-row__body">
          <div className="todo-row__headline">
            {todo.pinned && !todo.completed ? (
              <span className="todo-row__pin-mark" title="已置顶" aria-label="已置顶">
                <Pin size={11} />
              </span>
            ) : null}

            {editingTitle ? (
              <>
                <div
                  className="todo-row__title-edit"
                  data-pop-group={`todo-row-mention-${todo.id}`}
                  onClick={() => {
                    const el = titleFieldRef.current;
                    if (el) syncRowMention(titleDraftRef.current, caretOffset(el));
                  }}
                >
                  <TitleField
                    elementRef={(el) => { titleFieldRef.current = el; }}
                    className="todo-row__title-input"
                    label="编辑待办标题"
                    placeholder="待办内容…"
                    content={titleDraft}
                    focusOnMount="end"
                    onChange={(next) => {
                      titleDraftRef.current = next;
                      setTitleDraft(next);
                      const el = titleFieldRef.current;
                      syncRowMention(next, el ? caretOffset(el) : inlinePlainText(next).length);
                    }}
                    onPasteFirst={handleRowTitlePasteFirst}
                    onOpenPage={(href) => onOpenPageId(href.slice(1))}
                    onBlur={commitTitle}
                    onKeyDown={(event) => {
                      if (imeComposing(event)) return;
                      if (rowMention && rowMentionItems.length > 0) {
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setRowMentionIndex((cur) => (cur + 1) % rowMentionItems.length);
                          return;
                        }
                        if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setRowMentionIndex((cur) => (cur - 1 + rowMentionItems.length) % rowMentionItems.length);
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          const chosen = rowMentionItems[((rowMentionIndex % rowMentionItems.length) + rowMentionItems.length) % rowMentionItems.length];
                          if (chosen) void selectRowMentionEntry(chosen);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setRowMentionDismissedAt(rowMention.start);
                          setRowMention(null);
                          return;
                        }
                      }
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitTitle();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setTitleDraft(serverTitleRuns);
                        onStartEditTitle(null);
                      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                        requestAnimationFrame(() => {
                          const el = titleFieldRef.current;
                          if (el) syncRowMention(titleDraftRef.current, caretOffset(el));
                        });
                      }
                    }}
                  />
                </div>
                <InlineMentionPopover
                  open={Boolean(rowMention && rowMentionAnchor)}
                  anchor={rowMentionAnchor}
                  popGroup={`todo-row-mention-${todo.id}`}
                  items={rowMentionItems}
                  selectedIds={todo.linkedPageIds}
                  activeSpaceId={activeSpaceId}
                  activeIndex={rowMentionIndex}
                  onHoverIndex={setRowMentionIndex}
                  onSelectEntry={(entry) => void selectRowMentionEntry(entry)}
                  onClose={() => {
                    if (rowMention) setRowMentionDismissedAt(rowMention.start);
                    setRowMention(null);
                  }}
                />
              </>
            ) : (
              <span
                className="todo-row__title"
                title="点击编辑标题（支持链接，可输入 @ 关联页面）"
                onClick={(event) => {
                  const href = linkedWordsAt(event.target);
                  if (href) {
                    event.stopPropagation();
                    followHref(href, event.metaKey || event.ctrlKey, (internal) => onOpenPageId(internal.slice(1)));
                    return;
                  }
                  onStartEditTitle(todo.id);
                }}
              >
                <NameWords content={serverTitleRuns} />
              </span>
            )}

            {!expanded && (hasNonAttachmentNote || todo.attachments.length > 0) ? (
              <span className="todo-row__indicators">
                {hasNonAttachmentNote ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={todo.note}
                    aria-label="展开查看备注"
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <StickyNote size={12} />
                  </button>
                ) : null}
                {imageCount > 0 ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={`包含 ${imageCount} 张图片，点击展开查看`}
                    aria-label={`包含 ${imageCount} 张图片`}
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <ImageIcon size={12} />
                    <span>{imageCount}</span>
                  </button>
                ) : null}
                {fileCount > 0 ? (
                  <button
                    type="button"
                    className="todo-row__indicator"
                    title={`包含 ${fileCount} 个附件，点击展开查看`}
                    aria-label={`包含 ${fileCount} 个附件`}
                    onClick={() => onToggleExpand(todo.id)}
                  >
                    <Paperclip size={11.5} />
                    <span>{fileCount}</span>
                  </button>
                ) : null}
              </span>
            ) : null}

            {todo.sourcePage ? (
              <span className="todo-row__chips">
                <span className={`todo-chip todo-chip--source ${todo.sourcePage.status === "deleted" ? "todo-chip--deleted" : todo.sourcePage.status === "trashed" ? "todo-chip--trashed" : ""}`}>
                  <button
                    type="button"
                    className="todo-chip__open"
                    disabled={todo.sourcePage.status === "deleted"}
                    title={
                      todo.sourcePage.status === "deleted"
                        ? "来源页面已永久删除"
                        : `来自 ${todo.sourcePage.title}：与页面中的待办行双向同步`
                    }
                    onClick={() => onOpenPage(todo.sourcePage!)}
                  >
                    <ListTodo size={11} aria-hidden="true" />
                    <span className="todo-chip__label">{todo.sourcePage.title}</span>
                    {todo.sourcePage.status === "trashed" ? <span className="todo-chip__tag">回收站</span> : null}
                  </button>
                </span>
              </span>
            ) : null}

            {todo.linkedPages.some((ref) => ref.pageId !== todo.sourcePageId) ? (
              <span className="todo-row__chips">
                {todo.linkedPages.filter((ref) => ref.pageId !== todo.sourcePageId).map((ref) => {
                  const degraded = ref.status === "deleted";
                  const trashed = ref.status === "trashed";
                  return (
                    <span
                      key={ref.pageId}
                      className={`todo-chip ${degraded ? "todo-chip--deleted" : ""} ${trashed ? "todo-chip--trashed" : ""}`}
                    >
                      <button
                        type="button"
                        className="todo-chip__open"
                        disabled={degraded}
                        title={
                          degraded
                            ? "原页面已永久删除"
                            : trashed
                              ? `${ref.title}（位于回收站，点击侧栏预览）`
                              : `侧栏打开 ${ref.title}`
                        }
                        onClick={() => onOpenPage(ref)}
                      >
                        <span className="todo-chip__at">@</span>
                        <span className="todo-chip__label">{ref.title}</span>
                        {trashed ? <span className="todo-chip__tag">回收站</span> : null}
                      </button>
                      <button
                        type="button"
                        className="todo-chip__remove"
                        aria-label={`取消关联 ${ref.title}`}
                        title="取消关联此页面"
                        onClick={() => void onUnlinkPage(todo, ref.pageId)}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  );
                })}
              </span>
            ) : null}

            {todo.project || todo.quadrant ? (
              <span className="todo-row__chips">
                {todo.project ? (
                  <button
                    type="button"
                    className="todo-meta-chip todo-meta-chip--project"
                    data-pop-group={`todo-project-${todo.id}`}
                    title={`项目：${todo.project}（点击修改）`}
                    aria-label={`项目 ${todo.project}，点击修改`}
                    onClick={(event) => setProjectAnchor(rectOf(event.currentTarget))}
                  >
                    <FolderKanban size={11} aria-hidden="true" />
                    <span>{todo.project}</span>
                  </button>
                ) : null}
                {todo.quadrant ? (
                  <button
                    type="button"
                    className={`todo-meta-chip todo-meta-chip--quadrant todo-quadrant-${todo.quadrant}`}
                    data-pop-group={`todo-quadrant-${todo.id}`}
                    title={`四象限：${todoQuadrantLabel(todo.quadrant)}（点击修改）`}
                    aria-label={`四象限 ${todoQuadrantLabel(todo.quadrant)}，点击修改`}
                    onClick={(event) => setQuadrantAnchor(rectOf(event.currentTarget))}
                  >
                    <Grid2x2 size={11} aria-hidden="true" />
                    <span>{todoQuadrantLabel(todo.quadrant)}</span>
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>

        <div className="todo-row__trail">
          <button
            type="button"
            className={[
              "todo-row__due",
              todo.dueAt ? "has-due" : "",
              dueOverdue ? "is-overdue" : "",
            ].filter(Boolean).join(" ")}
            data-pop-group={`todo-due-${todo.id}`}
            title={todo.dueAt ? `到期时间 ${formatTodoDue(todo.dueAt)}` : "设置到期时间"}
            aria-label={todo.dueAt ? `到期时间 ${formatTodoDue(todo.dueAt)}` : "设置到期时间"}
            onClick={(event) => setDueAnchor(rectOf(event.currentTarget))}
          >
            <CalendarClock size={12} aria-hidden="true" />
            {todo.dueAt ? <span>{formatTodoDue(todo.dueAt)}</span> : null}
          </button>
          <DueDatePopover
            open={Boolean(dueAnchor)}
            anchor={dueAnchor}
            group={`todo-due-${todo.id}`}
            value={todo.dueAt}
            title="到期时间"
            onSave={(iso) => { void onSaveDue(todo, iso).finally(() => setDueAnchor(null)); }}
            onClear={() => { void onSaveDue(todo, null).finally(() => setDueAnchor(null)); }}
            onClose={() => setDueAnchor(null)}
          />
          {todo.completed ? (
            <button
              type="button"
              className="todo-row__time is-editable"
              data-pop-group={`todo-time-${todo.id}`}
              title={`${timeTooltip} · 点击补录时间`}
              onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
            >
              {timeLabel}
            </button>
          ) : (
            <span className="todo-row__time" title={timeTooltip}>
              {timeLabel}
            </span>
          )}

          <div className={`todo-row__actions ${expanded || linkPickerActive || colorPickerActive || mobile ? "is-visible" : ""}`}>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${colorPickerActive ? "is-active" : ""}`}
              data-pop-group={`todo-color-${todo.id}`}
              aria-label={`设置颜色 ${todo.title}`}
              title={todo.color ? `颜色：${todoColorDisplayName(todo.color, colorLabels)}` : "设置背景色"}
              onClick={(event) => onOpenColorPicker(todo.id, rectOf(event.currentTarget))}
            >
              <Palette size={13} />
            </button>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${linkPickerActive ? "is-active" : ""}`}
              data-pop-group={`todo-link-${todo.id}`}
              aria-label={`关联页面 ${todo.title}`}
              title="关联或取消关联页面"
              onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
            >
              <AtSign size={13} />
            </button>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${todo.project ? "is-active" : ""}`}
              data-pop-group={`todo-project-${todo.id}`}
              aria-label={`设置项目 ${todo.title}`}
              title={todo.project ? `项目：${todo.project}` : "设置项目"}
              onClick={(event) => setProjectAnchor(rectOf(event.currentTarget))}
            >
              <FolderKanban size={13} />
            </button>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${todo.quadrant ? "is-active" : ""}`}
              data-pop-group={`todo-quadrant-${todo.id}`}
              aria-label={`设置四象限 ${todo.title}`}
              title={todo.quadrant ? `四象限：${todoQuadrantLabel(todo.quadrant)}` : "设置四象限"}
              onClick={(event) => setQuadrantAnchor(rectOf(event.currentTarget))}
            >
              <Grid2x2 size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={expanded ? `收起备注 ${todo.title}` : `展开备注 ${todo.title}`}
              title={expanded ? "收起详情" : "编辑备注与附件"}
              onClick={() => onToggleExpand(todo.id)}
            >
              <StickyNote size={13} />
            </button>
            {!todo.completed ? (
              <button
                type="button"
                className={`icon-btn icon-btn--sm ${todo.pinned ? "is-active" : ""}`}
                aria-label={todo.pinned ? `取消置顶 ${todo.title}` : `置顶 ${todo.title}`}
                aria-pressed={todo.pinned}
                title={todo.pinned ? "取消置顶" : "置顶待办"}
                onClick={() => void onTogglePin(todo)}
              >
                <Pin size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                data-pop-group={`todo-time-${todo.id}`}
                aria-label={`补录完成时间 ${todo.title}`}
                title="补录或调整完成时间"
                onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
              >
                <Clock size={13} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`编辑标题 ${todo.title}`}
              title="编辑标题"
              onClick={() => onStartEditTitle(todo.id)}
            >
              <Pencil size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`删除待办 ${todo.title}`}
              title="移入回收站"
              onClick={() => void onTrash(todo)}
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>

      <TodoProjectPicker
        open={Boolean(projectAnchor)}
        anchor={projectAnchor}
        group={`todo-project-${todo.id}`}
        value={todo.project}
        projects={projectOptions}
        onSave={(project) => { void onSaveProject(todo, project).finally(() => setProjectAnchor(null)); }}
        onManage={onManageProjects}
        onClose={() => setProjectAnchor(null)}
      />
      <TodoQuadrantPicker
        open={Boolean(quadrantAnchor)}
        anchor={quadrantAnchor}
        group={`todo-quadrant-${todo.id}`}
        value={todo.quadrant}
        onSave={(quadrant) => { void onSaveQuadrant(todo, quadrant).finally(() => setQuadrantAnchor(null)); }}
        onClose={() => setQuadrantAnchor(null)}
      />

      {expanded ? (
        <div className="todo-row__drawer">
          <div className="todo-row__editor">
            <DocumentEditor
              key={`todo-detail-${todo.id}-${detailEpoch}`}
              page={detailPage}
              standalone={{
                compact: true,
                ariaLabel: `待办备注 ${todo.title}`,
                onTreeChange: handleDetailTreeChange,
                onBlurOutside: () => { void commitDetailRef.current(); },
                onShortcut: (event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    void commitDetailRef.current();
                    return true;
                  }
                  return false;
                },
                onFollowLink: (pageId) => onOpenPageId(pageId),
                onUploadingChange: handleDetailUploadingChange,
              }}
            />
          </div>
          <input
            ref={drawerFileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const picked = event.target.files ? Array.from(event.target.files) : [];
              event.target.value = "";
              if (picked.length) void handleAttachInDrawer(picked);
            }}
          />
          <div className="todo-row__drawer-bar">
            <button
              type="button"
              className="todo-drawer-btn"
              disabled={uploadingExternal}
              onClick={() => drawerFileInputRef.current?.click()}
            >
              <Paperclip size={13} aria-hidden="true" />
              <span>{uploadingExternal ? "上传中…" : "添加图片/附件"}</span>
            </button>
            <button
              type="button"
              className="todo-drawer-btn"
              data-pop-group={`todo-link-${todo.id}`}
              onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
            >
              <AtSign size={13} aria-hidden="true" />
              <span>管理关联页面 ({todo.linkedPageIds.length})</span>
            </button>
            <button
              type="button"
              className="todo-drawer-btn"
              onClick={() => {
                void commitDetail().then(() => onCreateLinkedPage(todo));
              }}
            >
              <FilePlus2 size={13} aria-hidden="true" />
              <span>新建关联页</span>
            </button>
            {detailUploading ? (
              <span className="todo-row__drawer-status" role="status">上传中…</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function TodoWorkspace({ onSurfaceRef }: { onSurfaceRef?: (el: HTMLElement | null) => void }) {
  const mobile = useFold();
  const { createPage, updatePage, saveNow, spaces, activeSpaceId, setPreference, preferences } = useWorkspace();
  const pages = useWorkspaceState((s) => s.pages);
  const {
    todoNav,
    setTodoNav,
    todoTarget,
    todoRefreshNonce,
    bumpTodoRefresh,
    todoFocusNonce,
    openPeek,
    toast,
  } = useUi();

  const [loading, setLoading] = useState(true);
  const [todos, setTodos] = useState<TodoDto[]>([]);
  const [counts, setCounts] = useState<TodoCounts>({ active: 0, completed: 0, trashed: 0 });
  const [dueCounts, setDueCounts] = useState<TodoDueCounts>({ today: 0, overdue: 0, tomorrow: 0 });
  const [days, setDays] = useState<TodoDaySummary[]>([]);
  const [colorLabels, setColorLabels] = useState<Partial<Record<ColorName, string>>>({});
  const [colorFilter, setColorFilter] = useState<"all" | "none" | ColorName>("all");
  const [viewMode, setViewMode] = useState<"list" | "matrix">("list");
  const [projectManagerOpen, setProjectManagerOpen] = useState(false);
  const [projectsBusy, setProjectsBusy] = useState(false);
  const [dropZone, setDropZone] = useState<string | null>(null);
  const [draftColor, setDraftColor] = useState<ColorName | null>(null);

  const [draftTitleContent, setDraftTitleContent] = useState<InlineContent>([]);
  const draftTitleContentRef = useRef(draftTitleContent);
  draftTitleContentRef.current = draftTitleContent;
  const draftTitle = useMemo(() => inlinePlainText(draftTitleContent), [draftTitleContent]);
  const [draftLinkedIds, setDraftLinkedIds] = useState<string[]>([]);
  const [draftAttachments, setDraftAttachments] = useState<StoredFile[]>([]);
  const [uploadingDraftCount, setUploadingDraftCount] = useState(0);
  const [draftFileDropActive, setDraftFileDropActive] = useState(false);
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [composerMention, setComposerMention] = useState<InlineMentionTrigger | null>(null);
  const [composerMentionDismissedAt, setComposerMentionDismissedAt] = useState<number | null>(null);
  const [composerMentionIndex, setComposerMentionIndex] = useState(0);
  const [composerMentionAnchor, setComposerMentionAnchor] = useState<AnchorRect | null>(null);
  const prevComposerQueryRef = useRef<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [todayDoneOpen, setTodayDoneOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [todoSort, setTodoSort] = useState<TodoSortMode>("smart");
  const [quadrantFocus, setQuadrantFocus] = useState<TodoQuadrantGroupKey | null>(null);

  const [pickerState, setPickerState] = useState<{ mode: "draft" } | { mode: "row"; todoId: string } | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<AnchorRect | null>(null);
  const [colorPickerState, setColorPickerState] = useState<{ mode: "draft" } | { mode: "row"; todoId: string } | null>(null);
  const [colorPickerAnchor, setColorPickerAnchor] = useState<AnchorRect | null>(null);

  const [timeTarget, setTimeTarget] = useState<{ todo: TodoDto; anchor: AnchorRect } | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const composerFieldRef = useRef<HTMLElement | null>(null);
  const composerFileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingComposerCaretRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const pos = pendingComposerCaretRef.current;
    if (pos === null) return;
    pendingComposerCaretRef.current = null;
    const el = composerFieldRef.current;
    if (el) {
      focusRange(el, pos, pos);
    }
  }, [draftTitleContent]);

  const pageOptions = useTodoPageOptions(pages, spaces, activeSpaceId);
  const composerMentionItems = useMemo(
    () => (composerMention ? buildInlineMentionItems(pageOptions, composerMention.query) : []),
    [composerMention, pageOptions],
  );

  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = useTodayKey(tzOffset);
  const dueViewKind = dueViewOfNav(todoNav);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    try {
      const res =
        dueViewOfNav(todoNav)
          ? await listTodos({ status: "active", limit: 200, ...(signal ? { signal } : {}) })
          : todoNav.kind === "active"
            ? await listTodos({ status: "all", limit: 200, ...(signal ? { signal } : {}) })
            : todoNav.kind === "all-done"
              ? await listTodos({ status: "completed", limit: 200, ...(signal ? { signal } : {}) })
              : todoNav.kind === "day"
                ? await listTodos({ status: "completed", date: todoNav.date, limit: 200, ...(signal ? { signal } : {}) })
                : await listTodos({ status: "completed", limit: 200, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      setTodos(res.todos);
      setCounts(res.counts);
      setDueCounts(res.dueCounts ?? { today: 0, overdue: 0, tomorrow: 0 });
      setDays(res.days);
      setColorLabels(res.colorLabels ?? {});
    } catch {
      /* Preserve visible list if fetch fails transiently. */
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [todoNav]);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData, todoRefreshNonce, todayKey]);

  const lastTodoFocusNonceRef = useRef(0);
  useEffect(() => {
    if (!todoFocusNonce || todoFocusNonce === lastTodoFocusNonceRef.current) return;
    lastTodoFocusNonceRef.current = todoFocusNonce;
    setTodoNav({ kind: "active" });
    requestAnimationFrame(() => composerFieldRef.current?.focus());
  }, [setTodoNav, todoFocusNonce]);

  useEffect(() => {
    if (!todoTarget) return;
    const target = todos.find((item) => item.id === todoTarget.id);
    if (todoTarget.completed) {
      if (todoNav.kind === "active") {
        if (target?.completed && target.completedAt && localDateKey(target.completedAt, tzOffset) === todayKey) {
          setTodayDoneOpen(true);
        } else if (!target) {
          setTodoNav({ kind: "all-done" });
          return;
        }
      } else if (dueViewKind) {
        setTodoNav({ kind: "active" });
        return;
      }
    } else if (dueViewKind) {
      if (!target || todoDueViewOf(target.dueAt, target.completed, todayKey, tzOffset) !== dueViewKind) {
        setTodoNav({ kind: "active" });
        return;
      }
    } else if (todoNav.kind !== "active") {
      setTodoNav({ kind: "active" });
      return;
    } else if (colorFilter !== "all" && target && (colorFilter === "none" ? target.color !== null : target.color !== colorFilter)) {
      setColorFilter("all");
      return;
    } else if (quadrantFocus !== null && target && (target.quadrant ?? "none") !== quadrantFocus) {
      setQuadrantFocus(null);
      return;
    }

    setHighlightId(todoTarget.id);
    const frame = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-todo-id="${todoTarget.id}"]`);
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = window.setTimeout(() => setHighlightId((cur) => (cur === todoTarget.id ? null : cur)), 2200);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [colorFilter, dueViewKind, quadrantFocus, setTodoNav, todayKey, todoNav.kind, todoTarget, todos, tzOffset]);

  const activeTodos = useMemo(() => todos.filter((t) => !t.completed), [todos]);
  const dateViewTodos = useMemo(() => {
    if (!dueViewKind) return [];
    return activeTodos.filter((todo) => todoDueViewOf(todo.dueAt, todo.completed, todayKey, tzOffset) === dueViewKind);
  }, [activeTodos, dueViewKind, todayKey, tzOffset]);
  const activeColorCounts = useMemo(() => {
    const byColor: Record<ColorName, number> = {
      gray: 0,
      brown: 0,
      orange: 0,
      yellow: 0,
      green: 0,
      blue: 0,
      purple: 0,
      pink: 0,
      red: 0,
    };
    let none = 0;
    let colored = 0;
    for (const item of activeTodos) {
      if (item.color) {
        byColor[item.color] += 1;
        colored += 1;
      } else {
        none += 1;
      }
    }
    return { byColor, none, colored };
  }, [activeTodos]);

  useEffect(() => {
    if (colorFilter === "all") return;
    const count = colorFilter === "none" ? activeColorCounts.none : activeColorCounts.byColor[colorFilter];
    if (!count) {
      setColorFilter("all");
      setDraftColor((cur) => (cur === colorFilter ? null : cur));
    }
  }, [activeColorCounts, colorFilter]);

  const visibleActiveTodos = useMemo(() => {
    if (colorFilter === "all") return activeTodos;
    if (colorFilter === "none") return activeTodos.filter((item) => !item.color);
    return activeTodos.filter((item) => item.color === colorFilter);
  }, [activeTodos, colorFilter]);

  // The active list is focused on one quadrant when the person clicks the
  // "important & urgent" summary card, on top of the colour-type filter.
  const focusFilteredActiveTodos = useMemo(() => {
    if (!quadrantFocus) return visibleActiveTodos;
    return visibleActiveTodos.filter((item) => (item.quadrant ?? "none") === quadrantFocus);
  }, [quadrantFocus, visibleActiveTodos]);

  const activeGroups = useMemo(
    () => groupTodosByQuadrant(focusFilteredActiveTodos, todoSort),
    [focusFilteredActiveTodos, todoSort],
  );

  const dateGroups = useMemo(
    () => groupTodosByQuadrant(dateViewTodos, todoSort),
    [dateViewTodos, todoSort],
  );

  /** What to do next: the first unfinished task in importance order, after
   *  the filters currently applied to the active list. */
  const nextTodo = useMemo(() => {
    for (const group of activeGroups) {
      if (group.items.length) return group.items[0];
    }
    return null;
  }, [activeGroups]);

  const activeSummary = useMemo(() => {
    let overdue = 0;
    let today = 0;
    let q1 = 0;
    for (const item of activeTodos) {
      const dueView = todoDueViewOf(item.dueAt, item.completed, todayKey, tzOffset);
      if (dueView === "overdue") overdue += 1;
      else if (dueView === "today") today += 1;
      if (item.quadrant === "q1") q1 += 1;
    }
    return { overdue, today, q1, total: activeTodos.length };
  }, [activeTodos, todayKey, tzOffset]);

  // A quadrant focus only makes sense on the active list; leaving removes it.
  useEffect(() => {
    if (todoNav.kind !== "active") setQuadrantFocus(null);
  }, [todoNav.kind]);

  /** The project names the person has set up, plus any a todo already uses, in
   *  order, for the picker and the project manager. */
  const projectOptions = useMemo(() => {
    const names = [...(preferences.todo_projects ?? [])];
    const seen = new Set(names);
    for (const item of todos) {
      if (!item.project || seen.has(item.project)) continue;
      seen.add(item.project);
      names.push(item.project);
    }
    return names;
  }, [preferences.todo_projects, todos]);

  /** How many active todos each project holds, for the project manager. */
  const projectCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of activeTodos) {
      if (item.project) counts[item.project] = (counts[item.project] ?? 0) + 1;
    }
    return counts;
  }, [activeTodos]);

  /** The active todos under each project, each split into its four quadrants
   *  (with the ones not put in a quadrant kept apart). */
  const projectQuadrants = useMemo(() => {
    const groups = new Map<string, Map<TodoQuadrant | "none", TodoDto[]>>();
    for (const item of visibleActiveTodos) {
      const key = item.project ?? "";
      let matrix = groups.get(key);
      if (!matrix) {
        matrix = new Map<TodoQuadrant | "none", TodoDto[]>([
          ["q1", []], ["q2", []], ["q3", []], ["q4", []], ["none", []],
        ]);
        groups.set(key, matrix);
      }
      matrix.get(item.quadrant ?? "none")?.push(item);
    }
    return [...groups.entries()]
      .map(([name, matrix]) => ({ name, matrix }))
      .sort((left, right) => {
        if (!left.name) return 1;
        if (!right.name) return -1;
        return left.name.localeCompare(right.name, "zh-Hans-CN");
      });
  }, [visibleActiveTodos]);

  const todayDoneTodos = useMemo(
    () => todos.filter((t) => t.completed && t.completedAt && localDateKey(t.completedAt, tzOffset) === todayKey),
    [todayKey, todos, tzOffset],
  );

  const groupedDoneTodos = useMemo(() => {
    const groups: Array<{ date: string; label: string; items: TodoDto[] }> = [];
    const byDate = new Map<string, TodoDto[]>();
    for (const item of todos) {
      if (!item.completed || !item.completedAt) continue;
      const key = localDateKey(item.completedAt, tzOffset) || "未知日期";
      const list = byDate.get(key) ?? [];
      list.push(item);
      byDate.set(key, list);
    }
    const keys = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
    for (const key of keys) {
      groups.push({ date: key, label: formatTodoDayFull(key), items: byDate.get(key)! });
    }
    return groups;
  }, [todos, tzOffset]);

  const draftLinkedPreviews = useMemo(() => {
    return draftLinkedIds.map((pid) => {
      const page = pages[pid];
      if (!page) return { pageId: pid, title: "已删除页面", status: "deleted" as const };
      return {
        pageId: pid,
        title: pageName(page) || "Untitled",
        status: inTrash(pages, pid) ? ("trashed" as const) : ("active" as const),
      };
    });
  }, [draftLinkedIds, pages]);

  const uploadFilesForDraft = useCallback(async (files: File[]) => {
    if (!files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    if (draftAttachments.length + files.length > 30) {
      toast("单条待办最多附带 30 个附件。", "error");
      return;
    }
    setUploadingDraftCount((count) => count + files.length);
    try {
      const uploaded: StoredFile[] = [];
      for (const file of files) {
        uploaded.push(await uploadTodoFile(file));
      }
      setDraftAttachments((cur) => [...cur, ...uploaded]);
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传附件失败", "error");
    } finally {
      setUploadingDraftCount((count) => Math.max(0, count - files.length));
    }
  }, [draftAttachments.length, toast]);

  const handleSubmitDraft = async () => {
    const latestRuns = titleRuns(draftTitleContentRef.current);
    const trimmed = inlinePlainText(latestRuns).trim();
    if ((!trimmed && !draftAttachments.length) || submittingDraft || uploadingDraftCount > 0) return;
    setSubmittingDraft(true);
    try {
      const created = await createTodo({
        ...(trimmed ? { titleContent: latestRuns } : {}),
        ...(draftAttachments.length ? { attachments: draftAttachments } : {}),
        ...(draftLinkedIds.length ? { linkedPageIds: draftLinkedIds } : {}),
        ...(draftColor ? { color: draftColor } : {}),
      });
      setTodos((current) => [created, ...current]);
      draftTitleContentRef.current = [];
      setDraftTitleContent([]);
      setDraftAttachments([]);
      setDraftLinkedIds([]);
      setDraftColor(colorFilter !== "all" && colorFilter !== "none" ? colorFilter : null);
      setPickerState(null);
      setColorPickerState(null);
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "创建待办失败", "error");
    } finally {
      setSubmittingDraft(false);
    }
  };

  const createDocumentAndSave = useCallback(async (title: string): Promise<string | null> => {
    const newId = createPage(null, "document", { select: false, title });
    if (!newId) return null;
    updatePage(newId, { title });
    await saveNow();
    return newId;
  }, [createPage, saveNow, updatePage]);

  const syncComposerMention = (nextContent: InlineContent, caretPos: number | null) => {
    const plain = inlinePlainText(nextContent);
    const trigger = extractInlineMentionTrigger(plain, caretPos ?? plain.length);
    if (!trigger) {
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      return;
    }
    if (composerMentionDismissedAt === trigger.start) return;
    if (composerFieldRef.current) setComposerMentionAnchor(rectOf(composerFieldRef.current));
    setPickerState(null);
    setColorPickerState(null);
    if (prevComposerQueryRef.current !== trigger.query) {
      setComposerMentionIndex(0);
      prevComposerQueryRef.current = trigger.query;
    }
    setComposerMention(trigger);
  };

  const selectComposerMentionEntry = async (entry: InlineMentionEntry) => {
    if (!composerMention) return;
    const stripped = stripInlineMentionFromContent(draftTitleContentRef.current, composerMention.start, composerMention.end);
    pendingComposerCaretRef.current = stripped.caret;
    draftTitleContentRef.current = stripped.content;
    setDraftTitleContent(stripped.content);
    setComposerMention(null);
    setComposerMentionDismissedAt(null);
    prevComposerQueryRef.current = null;
    if (entry.kind === "page") {
      setDraftLinkedIds((cur) => (cur.includes(entry.option.id) ? cur : [...cur, entry.option.id]));
      return;
    }
    try {
      const newId = await createDocumentAndSave(entry.title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  };

  const handleComposerPasteFirst = (event: ReactClipboardEvent<HTMLElement>): boolean => {
    const pastedFiles = clipboardFiles(event.clipboardData);
    const plain = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    if (pastedFiles.length && isFilePaste(pastedFiles, plain, html)) {
      event.preventDefault();
      void uploadFilesForDraft(pastedFiles);
      return true;
    }
    const sel = composerFieldRef.current ? selectionOffsets(composerFieldRef.current) : null;
    const linked = pageFromLink(plain, pages, window.location);
    if (linked && (!sel || sel.start === sel.end)) {
      event.preventDefault();
      setDraftLinkedIds((cur) => (cur.includes(linked) ? cur : [...cur, linked]));
      const target = pages[linked];
      if (target) toast(`已关联页面「${pageName(target) || "Untitled"}」`, "info");
      return true;
    }
    return false;
  };

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (imeComposing(event)) return;
    if (composerMention && composerMentionItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur + 1) % composerMentionItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur - 1 + composerMentionItems.length) % composerMentionItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = composerMentionItems[((composerMentionIndex % composerMentionItems.length) + composerMentionItems.length) % composerMentionItems.length];
        if (chosen) void selectComposerMentionEntry(chosen);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setComposerMentionDismissedAt(composerMention.start);
        setComposerMention(null);
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSubmitDraft();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      requestAnimationFrame(() => {
        const el = composerFieldRef.current;
        if (el) syncComposerMention(draftTitleContentRef.current, caretOffset(el));
      });
    }
  };

  const handleLinkPageToTodo = useCallback(async (todo: TodoDto, pageId: string) => {
    const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, pageId]);
    if (nextIds.length === todo.linkedPageIds.length) return;
    try {
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "关联页面失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleCreateLinkedPageForTodo = useCallback(async (todo: TodoDto, customTitle?: string, shouldOpenPeek = true) => {
    const title = (customTitle ?? todo.title).trim() || "Untitled";
    try {
      const newId = await createDocumentAndSave(title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, newId]);
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      if (shouldOpenPeek) openPeek(newId);
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  }, [bumpTodoRefresh, createDocumentAndSave, openPeek, toast]);

  const handleToggleComplete = async (todo: TodoDto) => {
    const wasCompleted = todo.completed;
    const prevCompletedAt = todo.completedAt;
    try {
      const updated = await updateTodo(todo.id, wasCompleted ? { completed: false, completedAt: null } : { completed: true });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      toast(wasCompleted ? "已撤回为未完成" : "已完成，已归档至完成日志", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void updateTodo(todo.id, wasCompleted ? { completed: true, completedAt: prevCompletedAt } : { completed: false, completedAt: null })
              .then((reverted) => {
                setTodos((cur) => cur.map((item) => (item.id === todo.id ? reverted : item)));
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新状态失败", "error");
    }
  };

  const handleSaveTitle = async (todo: TodoDto, nextTitleContent: InlineContent) => {
    // The row leaves edit mode as soon as this is called, so show the words it
    // was given straight away; waiting for the PATCH would put the old title
    // (the character just deleted, say) back on screen for a frame.
    setTodos((cur) => cur.map((item) => (item.id === todo.id
      ? { ...item, title: inlinePlainText(nextTitleContent).trim(), titleContent: nextTitleContent }
      : item)));
    try {
      const updated = await updateTodo(todo.id, { titleContent: nextTitleContent });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? todo : item)));
      toast(error instanceof Error ? error.message : "保存标题失败", "error");
    }
  };

  const handleSaveDetail = useCallback(async (todo: TodoDto, nextTree: BlockTree) => {
    try {
      const updated = await updateTodo(todo.id, { blockTree: nextTree });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存备注失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleSaveDue = async (todo: TodoDto, dueAt: string | null) => {
    try {
      const updated = await updateTodo(todo.id, { dueAt });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存日期失败", "error");
    }
  };

  const handleSaveProject = async (todo: TodoDto, project: string | null) => {
    try {
      const updated = await updateTodo(todo.id, { project });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存项目失败", "error");
    }
  };

  const handleSaveQuadrant = async (todo: TodoDto, quadrant: TodoQuadrant | null) => {
    try {
      const updated = await updateTodo(todo.id, { quadrant });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存四象限失败", "error");
    }
  };

  /** Saves the project list and renames/removes projects on all todos at once. */
  const saveProjects = async (input: {
    projects?: string[];
    rename?: { from: string; to: string };
    clear?: string[];
  }): Promise<boolean> => {
    if (projectsBusy) return false;
    setProjectsBusy(true);
    try {
      const result = await updateTodoProjects(input);
      setPreference("todo_projects", result.projects);
      bumpTodoRefresh();
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存项目失败", "error");
      return false;
    } finally {
      setProjectsBusy(false);
    }
  };

  const handleAddProject = async (name: string): Promise<boolean> => {
    if (projectOptions.includes(name)) return false;
    const saved = await saveProjects({ projects: [...projectOptions, name] });
    if (saved) toast(`已添加项目「${name}」`, "success");
    return saved;
  };

  const handleRenameProject = async (from: string, to: string): Promise<boolean> => {
    const next = projectOptions.map((name) => (name === from ? to : name));
    const saved = await saveProjects({ projects: next, rename: { from, to } });
    if (saved) toast(`项目已改名为「${to}」`, "success");
    return saved;
  };

  const handleRemoveProject = async (name: string): Promise<boolean> => {
    const saved = await saveProjects({
      projects: projectOptions.filter((item) => item !== name),
      clear: [name],
    });
    if (saved) toast(`已删除项目「${name}」，其待办转为未分项目`, "success");
    return saved;
  };

  /** Drag a todo into a quadrant (or a project's unplaced area): its quadrant
   *  — and the project when the drop is under another project — moves with it. */
  const moveTodoToZone = async (todoId: string, project: string | null, quadrant: TodoQuadrant | null) => {
    const todo = todos.find((item) => item.id === todoId);
    if (!todo) return;
    if ((todo.project ?? null) === project && (todo.quadrant ?? null) === quadrant) return;
    try {
      const updated = await updateTodo(todoId, { project, quadrant });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "移动待办失败", "error");
    }
  };

  const dropIntoZone = (project: string | null, quadrant: TodoQuadrant | null) => {
    const draggedId = draggingIdRef.current;
    draggingIdRef.current = null;
    setDropZone(null);
    if (draggedId) void moveTodoToZone(draggedId, project, quadrant);
  };

  const handleAttachFilesToTodo = useCallback(async (todo: TodoDto, files: File[], baseTree?: BlockTree) => {
    if (!files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    try {
      const uploaded: StoredFile[] = [];
      for (const file of files) {
        uploaded.push(await uploadTodoFile(file));
      }
      const nextTree = appendFilesToTodoTree(baseTree ?? todo.blockTree, uploaded);
      const updated = await updateTodo(todo.id, { blockTree: nextTree });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传附件失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleTogglePin = async (todo: TodoDto) => {
    try {
      const updated = await updateTodo(todo.id, { pinned: !todo.pinned });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "置顶操作失败", "error");
    }
  };

  const handleSetTodoColor = async (todo: TodoDto, nextColor: ColorName | null) => {
    try {
      const updated = await updateTodo(todo.id, { color: nextColor });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "设置颜色失败", "error");
    }
  };

  const handleSaveColorLabel = async (color: ColorName, rawLabel: string) => {
    const trimmed = rawLabel.trim();
    const prev = colorLabels;
    const optimistic = { ...prev };
    if (trimmed) optimistic[color] = trimmed;
    else delete optimistic[color];
    setColorLabels(optimistic);
    try {
      const res = await updateTodoColorLabels({ [color]: trimmed || null });
      setColorLabels(res.colorLabels ?? {});
    } catch (error) {
      setColorLabels(prev);
      toast(error instanceof Error ? error.message : "更新颜色名称失败", "error");
    }
  };

  const handleToggleColorFilter = (target: "all" | "none" | ColorName) => {
    const nextFilter = colorFilter === target ? "all" : target;
    setColorFilter(nextFilter);
    setDraftColor(nextFilter !== "all" && nextFilter !== "none" ? nextFilter : null);
    setColorPickerState(null);
  };

  const handleUnlinkPage = async (todo: TodoDto, pageId: string) => {
    try {
      const updated = await updateTodo(todo.id, {
        linkedPageIds: todo.linkedPageIds.filter((id) => id !== pageId),
      });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "取消关联失败", "error");
    }
  };

  const handleTrash = async (todo: TodoDto) => {
    try {
      await trashTodo(todo.id);
      setTodos((cur) => cur.filter((item) => item.id !== todo.id));
      bumpTodoRefresh();
      toast("已移入回收站", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void restoreTodo(todo.id)
              .then(() => {
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "删除待办失败", "error");
    }
  };

  const handleSaveBackfill = async (todoId: string, completedAtIso: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: true, completedAt: completedAtIso });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已更新完成时间", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新时间失败", "error");
    }
  };

  const handleUncompleteFromPopover = async (todoId: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: false, completedAt: null });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已移回待办清单", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "操作失败", "error");
    }
  };

  const handleDropOnRow = async (targetTodoId: string, position: "before" | "after") => {
    const draggedId = draggingIdRef.current;
    // In the matrix a row is dropped on a quadrant, not between rows: the
    // quadrant card handles the move, so keep the drag id for it.
    if (todoNav.kind === "active" && viewMode === "matrix") return;
    // Smart order is derived from importance, due date and pinning; manual
    // drag reordering is available in the explicit manual sort mode.
    if (todoSort !== "manual") return;
    draggingIdRef.current = null;
    if (!draggedId || draggedId === targetTodoId) return;
    const pool = dueViewKind
      ? dateViewTodos
      : todoNav.kind === "active"
        ? visibleActiveTodos
        : [];
    const dragged = pool.find((t) => t.id === draggedId);
    const target = pool.find((t) => t.id === targetTodoId);
    if (!dragged || !target || dragged.pinned !== target.pinned) return;
    if ((dragged.quadrant ?? "none") !== (target.quadrant ?? "none")) return;

    const sameGroup = pool.filter((t) => (
      t.pinned === dragged.pinned
      && (t.quadrant ?? "none") === (dragged.quadrant ?? "none")
      && t.id !== dragged.id
    ));
    const targetIdx = sameGroup.findIndex((t) => t.id === target.id);
    if (targetIdx < 0) return;
    const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
    const prev = insertIdx > 0 ? sameGroup[insertIdx - 1] : null;
    const next = insertIdx < sameGroup.length ? sameGroup[insertIdx] : null;
    let nextOrder: number;
    if (prev && next) nextOrder = (prev.order + next.order) / 2;
    else if (prev) nextOrder = prev.order + 1024;
    else if (next) nextOrder = next.order - 1024;
    else nextOrder = 0;

    try {
      const updated = await updateTodo(dragged.id, { order: nextOrder });
      setTodos((cur) => cur.map((item) => (item.id === dragged.id ? updated : item)));
      bumpTodoRefresh();
    } catch {
      /* Preserve server state on order error. */
    }
  };

  const handleCopyDayMarkdown = async () => {
    if (todoNav.kind !== "day") return;
    const md = formatTodosDayMarkdown(
      todoNav.date,
      todos.map((item) => ({
        title: item.title,
        titleContent: item.titleContent,
        createdAt: item.createdAt,
        completedAt: item.completedAt ?? item.createdAt,
        linkedPages: item.linkedPages,
        note: item.note,
        noteMarkdown: item.noteMarkdown,
      })),
      new Date(),
      tzOffset,
    );
    try {
      await copyText(md);
      toast("已复制日报 Markdown", "success");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const pickerRowTodo = pickerState?.mode === "row"
    ? todos.find((item) => item.id === pickerState.todoId) ?? null
    : null;

  const pickerOpen = Boolean(
    pickerState && pickerAnchor && (pickerState.mode === "draft" || pickerRowTodo),
  );

  const colorPickerRowTodo = colorPickerState?.mode === "row"
    ? todos.find((item) => item.id === colorPickerState.todoId) ?? null
    : null;

  const colorPickerOpen = Boolean(
    colorPickerState && colorPickerAnchor && (colorPickerState.mode === "draft" || colorPickerRowTodo),
  );

  const mobileHeading =
    todoNav.kind === "active"
      ? `待办 (${counts.active})`
      : todoNav.kind === "today"
        ? `今日任务 (${dueCounts.today})`
        : todoNav.kind === "overdue"
          ? `逾期任务 (${dueCounts.overdue})`
          : todoNav.kind === "tomorrow"
            ? `明日规划 (${dueCounts.tomorrow})`
            : todoNav.kind === "all-done"
              ? `全部已完成 (${counts.completed})`
              : formatTodoDayLabel(todoNav.date);

  const tomorrowKey = shiftDateKey(todayKey, 1);
  const dueViewTitle = dueViewKind ? DUE_VIEW_TITLES[dueViewKind] : "";
  const dueViewSubtitle = dueViewKind === "overdue"
    ? `${dateViewTodos.length} 项逾期 · 截止日期早于今天`
    : dueViewKind === "today"
      ? `${formatTodoDayFull(todayKey, new Date(), tzOffset)} · ${dateViewTodos.length} 项待完成`
      : dueViewKind === "tomorrow"
        ? `明天 · ${formatTodoDayFull(tomorrowKey, new Date(), tzOffset)} · ${dateViewTodos.length} 项已安排`
        : "";
  const dueViewEmpty = dueViewKind === "today"
    ? "今天没有安排任务。"
    : dueViewKind === "overdue"
      ? "没有逾期任务。"
      : "明天还没有安排任务。";
  const dueViewEmptyHint = dueViewKind === "today"
    ? "把待办的截止日期设为今天，它就会出现在这里。"
    : dueViewKind === "overdue"
      ? "截止日期早于今天的未完成任务会留在这里。"
      : dueViewKind === "tomorrow"
        ? "把待办的截止日期设为明天，它会出现在这里；到了明天会自动归入今日任务。"
        : "";

  const renderRow = (todo: TodoDto, canDrag: boolean) => (
    <TodoRow
      key={todo.id}
      todo={todo}
      pages={pages}
      mobile={mobile}
      expanded={expandedId === todo.id}
      editingTitle={editingTitleId === todo.id}
      isTarget={highlightId === todo.id}
      canDrag={canDrag}
      linkPickerActive={pickerState?.mode === "row" && pickerState.todoId === todo.id}
      colorPickerActive={colorPickerState?.mode === "row" && colorPickerState.todoId === todo.id}
      colorLabels={colorLabels}
      onToggleExpand={(id) => setExpandedId((cur) => (cur === id ? null : id))}
      onExpandRow={(id) => setExpandedId(id)}
      onStartEditTitle={setEditingTitleId}
      onSaveTitle={handleSaveTitle}
      onSaveDetail={handleSaveDetail}
      onSaveDue={handleSaveDue}
      onSaveProject={handleSaveProject}
      onSaveQuadrant={handleSaveQuadrant}
      projectOptions={projectOptions}
      onManageProjects={() => setProjectManagerOpen(true)}
      onAttachFilesToTodo={handleAttachFilesToTodo}
      onToggleComplete={handleToggleComplete}
      onTogglePin={handleTogglePin}
      onTrash={handleTrash}
      onUnlinkPage={handleUnlinkPage}
      onOpenPage={(ref) => {
        if (ref.status === "deleted") return;
        if (ref.status === "trashed") {
          setPreference("sidebar_view", "trash");
          toast("该页面位于回收站，已打开回收站", "info");
          return;
        }
        openPeek(ref.pageId);
      }}
      onOpenPageId={(pageId) => {
        if (!pageId || !pages[pageId]) return;
        if (inTrash(pages, pageId)) {
          setPreference("sidebar_view", "trash");
          toast("该页面位于回收站，已打开回收站", "info");
          return;
        }
        openPeek(pageId);
      }}
      onOpenLinkPicker={(todoId, anchor) => {
        setColorPickerState(null);
        setPickerAnchor(anchor);
        setPickerState({ mode: "row", todoId });
      }}
      onOpenColorPicker={(todoId, anchor) => {
        setPickerState(null);
        setColorPickerAnchor(anchor);
        setColorPickerState((cur) => (cur?.mode === "row" && cur.todoId === todoId ? null : { mode: "row", todoId }));
      }}
      onOpenTimePopover={(targetTodo, anchor) => setTimeTarget({ todo: targetTodo, anchor })}
      onCreateLinkedPage={(targetTodo) => handleCreateLinkedPageForTodo(targetTodo)}
      onDragStartRow={(id) => { draggingIdRef.current = id; }}
      onDragEndRow={() => { draggingIdRef.current = null; setDropZone(null); }}
      onDropOnRow={(targetId, pos) => void handleDropOnRow(targetId, pos)}
      pageOptions={pageOptions}
      activeSpaceId={activeSpaceId}
      onLinkPageFromInline={handleLinkPageToTodo}
      onCreateAndLinkFromInline={(targetTodo, title) => handleCreateLinkedPageForTodo(targetTodo, title, false)}
    />
  );

  const filterPills = activeColorCounts.colored > 0 ? (
    <div className="todo-filter-pills" role="group" aria-label="按颜色类型筛选待办">
      <button
        type="button"
        className={`todo-filter-pill ${colorFilter === "all" ? "is-active" : ""}`}
        aria-pressed={colorFilter === "all"}
        onClick={() => handleToggleColorFilter("all")}
      >
        <span>全部</span>
        <span className="todo-filter-pill__count">{activeTodos.length}</span>
      </button>
      {TODO_COLORS.map((color) => {
        const count = activeColorCounts.byColor[color];
        if (!count) return null;
        const active = colorFilter === color;
        return (
          <button
            key={color}
            type="button"
            data-todo-color={color}
            className={`todo-filter-pill is-tinted ${active ? "is-active" : ""}`}
            aria-pressed={active}
            onClick={() => handleToggleColorFilter(color)}
          >
            <span className="todo-filter-pill__dot" aria-hidden="true" />
            <span>{todoColorDisplayName(color, colorLabels)}</span>
            <span className="todo-filter-pill__count">{count}</span>
          </button>
        );
      })}
      {activeColorCounts.none > 0 ? (
        <button
          type="button"
          className={`todo-filter-pill ${colorFilter === "none" ? "is-active" : ""}`}
          aria-pressed={colorFilter === "none"}
          onClick={() => handleToggleColorFilter("none")}
        >
          <span className="todo-filter-pill__dot todo-filter-pill__dot--ring" aria-hidden="true" />
          <span>无色</span>
          <span className="todo-filter-pill__count">{activeColorCounts.none}</span>
        </button>
      ) : null}
    </div>
  ) : null;

  const revealTodo = (todoId: string) => {
    setHighlightId(todoId);
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-todo-id="${todoId}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    window.setTimeout(() => setHighlightId((cur) => (cur === todoId ? null : cur)), 2200);
  };

  const sortSwitch = (
    <div className="todo-view-switch todo-sort-switch" role="group" aria-label="待办排序方式">
      <button
        type="button"
        className={`todo-view-switch__btn ${todoSort === "smart" ? "is-active" : ""}`}
        aria-pressed={todoSort === "smart"}
        title="按四象限、置顶与截止时间自动排序"
        onClick={() => setTodoSort("smart")}
      >
        智能排序
      </button>
      <button
        type="button"
        className={`todo-view-switch__btn ${todoSort === "manual" ? "is-active" : ""}`}
        aria-pressed={todoSort === "manual"}
        title="按手动拖拽顺序排列，可拖动调整"
        onClick={() => setTodoSort("manual")}
      >
        手动排序
      </button>
    </div>
  );

  const renderTodoGroups = (
    groups: ReturnType<typeof groupTodosByQuadrant>,
    canDrag: boolean,
  ) => groups.filter((group) => group.items.length).map((group) => (
    <section
      key={group.id}
      className="todo-group"
      data-todo-group={group.id}
      aria-label={`${group.label} (${group.items.length})`}
    >
      <header className="todo-group__head">
        <span className="todo-group__dot" aria-hidden="true" />
        <span className="todo-group__title">{group.label}</span>
        <span className="todo-group__hint">{group.hint}</span>
        <span className="todo-group__count">{group.items.length}</span>
      </header>
      {group.items.map((todo) => renderRow(todo, canDrag))}
    </section>
  ));

  const summaryStrip = (
    <section className="todo-summary" aria-label="待办概览">
      <button
        type="button"
        data-todo-summary="overdue"
        className={`todo-summary__item ${activeSummary.overdue ? "is-hot" : ""}`}
        aria-label={`逾期 ${activeSummary.overdue} 项，查看逾期任务`}
        title="查看逾期任务"
        onClick={() => setTodoNav({ kind: "overdue" })}
      >
        <span className="todo-summary__value">{activeSummary.overdue}</span>
        <span className="todo-summary__label">逾期</span>
      </button>
      <button
        type="button"
        data-todo-summary="today"
        className={`todo-summary__item ${activeSummary.today ? "is-hot" : ""}`}
        aria-label={`今日 ${activeSummary.today} 项，查看今日任务`}
        title="查看今日任务"
        onClick={() => setTodoNav({ kind: "today" })}
      >
        <span className="todo-summary__value">{activeSummary.today}</span>
        <span className="todo-summary__label">今日</span>
      </button>
      <button
        type="button"
        data-todo-summary="q1"
        className={`todo-summary__item ${activeSummary.q1 ? "is-hot" : ""}`}
        aria-label={`重要且紧急 ${activeSummary.q1} 项，只看这一组`}
        aria-pressed={quadrantFocus === "q1"}
        title="只看重要且紧急的待办"
        onClick={() => {
          setViewMode("list");
          setQuadrantFocus((cur) => (cur === "q1" ? null : "q1"));
        }}
      >
        <span className="todo-summary__value">{activeSummary.q1}</span>
        <span className="todo-summary__label">重要且紧急</span>
      </button>
      <button
        type="button"
        data-todo-summary="all"
        className="todo-summary__item"
        aria-label={`全部未完成 ${activeSummary.total} 项，清除筛选`}
        title="查看全部未完成待办"
        onClick={() => {
          setViewMode("list");
          setQuadrantFocus(null);
          setColorFilter("all");
          setDraftColor(null);
        }}
      >
        <span className="todo-summary__value">{activeSummary.total}</span>
        <span className="todo-summary__label">全部未完成</span>
      </button>
    </section>
  );

  const nextTodoCard = nextTodo ? (
    <section className="todo-next" aria-label="下一步" data-next-todo-id={nextTodo.id}>
      <div className="todo-next__eyebrow">
        <ArrowRight size={13} aria-hidden="true" />
        <span>下一步</span>
      </div>
      <div className="todo-next__main">
        <div className="todo-next__body">
          <button
            type="button"
            className="todo-next__title"
            title="点击定位到这条待办"
            onClick={() => revealTodo(nextTodo.id)}
          >
            {nextTodo.title}
          </button>
          <div className="todo-next__meta">
            {nextTodo.quadrant ? (
              <span className={`todo-next__tag todo-quadrant-${nextTodo.quadrant}`}>
                {todoQuadrantLabel(nextTodo.quadrant)}
              </span>
            ) : (
              <span className="todo-next__tag">未分象限</span>
            )}
            {nextTodo.project ? (
              <span className="todo-next__tag">
                <FolderKanban size={11} aria-hidden="true" />
                <span>{nextTodo.project}</span>
              </span>
            ) : null}
            {nextTodo.dueAt ? (
              <span
                className={`todo-next__tag todo-next__tag--due ${isTodoDueOverdue(nextTodo.dueAt) ? "is-overdue" : ""}`}
              >
                <CalendarClock size={11} aria-hidden="true" />
                <span>{formatTodoDue(nextTodo.dueAt)}</span>
              </span>
            ) : null}
            {nextTodo.pinned ? (
              <span className="todo-next__tag">
                <Pin size={11} aria-hidden="true" />
                <span>已置顶</span>
              </span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className="todo-check todo-next__check"
          aria-label={`完成 ${nextTodo.title}`}
          title="完成这条待办"
          onClick={() => void handleToggleComplete(nextTodo)}
        />
      </div>
    </section>
  ) : null;

  return (
    <main ref={onSurfaceRef} className="todo-ws" aria-label="极简待办">
      <div className="todo-ws__scroll">
        <div className="todo-ws__col">
          {mobile ? (
            <div className="todo-mobile-head">
              <span className="todo-mobile-head__title">
                <ListTodo size={16} aria-hidden="true" />
                <span>{mobileHeading}</span>
              </span>
              <button
                type="button"
                className="todo-mobile-head__btn"
                aria-label="切换待办视图"
                onClick={() => setMobileNavOpen(true)}
              >
                <Calendar size={14} aria-hidden="true" />
                <span>视图</span>
              </button>
            </div>
          ) : null}

          {todoNav.kind === "active" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">待办</h1>
                  <span className="todo-header__sub">
                    {colorFilter !== "all"
                      ? `筛选 ${visibleActiveTodos.length} / ${activeTodos.length} 项`
                      : activeTodos.length
                        ? `${activeTodos.length} 项待完成`
                        : "当前无未完成事项"}
                  </span>
                </div>
                {!mobile ? filterPills : null}
              </header>
              {mobile && filterPills ? (
                <div className="todo-mobile-filters">{filterPills}</div>
              ) : null}

              {viewMode === "list" ? summaryStrip : null}
              {viewMode === "list" ? nextTodoCard : null}

              <div className="todo-view-bar">
                <button
                  type="button"
                  className="todo-projects-open"
                  title="提前设置和管理项目"
                  onClick={() => setProjectManagerOpen(true)}
                >
                  <FolderKanban size={13} aria-hidden="true" />
                  <span>管理项目</span>
                </button>
                <div className="todo-view-bar__controls">
                  {viewMode === "list" ? sortSwitch : null}
                  <div className="todo-view-switch" role="group" aria-label="待办视图">
                    <button
                      type="button"
                      className={`todo-view-switch__btn ${viewMode === "list" ? "is-active" : ""}`}
                      aria-pressed={viewMode === "list"}
                      onClick={() => setViewMode("list")}
                    >
                      <List size={13} aria-hidden="true" />
                      <span>列表</span>
                    </button>
                    <button
                      type="button"
                      className={`todo-view-switch__btn ${viewMode === "matrix" ? "is-active" : ""}`}
                      aria-pressed={viewMode === "matrix"}
                      title="按项目分档，每个项目按四象限划分"
                      onClick={() => setViewMode("matrix")}
                    >
                      <Grid2x2 size={13} aria-hidden="true" />
                      <span>项目四象限</span>
                    </button>
                  </div>
                </div>
              </div>

              <div
                data-todo-color={draftColor ?? undefined}
                className={`todo-composer ${draftColor ? "is-tinted" : ""} ${draftFileDropActive ? "is-file-drop" : ""}`}
                onDragOver={(event) => {
                  if (!hasDataTransferFiles(event.dataTransfer)) return;
                  event.preventDefault();
                  setDraftFileDropActive(true);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDraftFileDropActive(false);
                  }
                }}
                onDrop={(event) => {
                  if (!hasDataTransferFiles(event.dataTransfer)) return;
                  event.preventDefault();
                  setDraftFileDropActive(false);
                  const files = Array.from(event.dataTransfer.files ?? []);
                  if (files.length) void uploadFilesForDraft(files);
                }}
              >
                <div className="todo-composer__row">
                  <span className="todo-composer__plus" aria-hidden="true">
                    <Plus size={16} />
                  </span>
                  <div
                    className="todo-composer__field"
                    data-pop-group="todo-composer-mention"
                    onClick={() => {
                      const el = composerFieldRef.current;
                      if (el) syncComposerMention(draftTitleContentRef.current, caretOffset(el));
                    }}
                  >
                    <TitleField
                      elementRef={(el) => { composerFieldRef.current = el; }}
                      className="todo-composer__input"
                      label="新建待办"
                      placeholder="记一条待办，支持链接、粘贴图片/附件，输入 @ 关联页面，回车即存…"
                      content={draftTitleContent}
                      onChange={(next) => {
                        draftTitleContentRef.current = next;
                        setDraftTitleContent(next);
                        const el = composerFieldRef.current;
                        syncComposerMention(next, el ? caretOffset(el) : inlinePlainText(next).length);
                      }}
                      onPasteFirst={handleComposerPasteFirst}
                      onKeyDown={handleComposerKeyDown}
                      onOpenPage={(href) => openPeek(href.slice(1))}
                    />
                  </div>
                  <input
                    ref={composerFileInputRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => {
                      const picked = event.target.files ? Array.from(event.target.files) : [];
                      event.target.value = "";
                      if (picked.length) void uploadFilesForDraft(picked);
                    }}
                  />
                  {draftColor ? (
                    <span className="todo-composer__color-pill" data-todo-color={draftColor}>
                      <button
                        type="button"
                        className="todo-composer__color-pill-main"
                        data-pop-group="todo-color-draft"
                        aria-label="切换新待办颜色类型"
                        title="切换新待办颜色类型"
                        onClick={(event) => {
                          setComposerMention(null);
                          setPickerState(null);
                          setColorPickerAnchor(rectOf(event.currentTarget));
                          setColorPickerState((cur) => (cur?.mode === "draft" ? null : { mode: "draft" }));
                        }}
                      >
                        <span className="todo-composer__color-dot" aria-hidden="true" />
                        <span>{todoColorDisplayName(draftColor, colorLabels)}</span>
                      </button>
                      <button
                        type="button"
                        className="todo-composer__color-pill-clear"
                        aria-label="清除待办着色"
                        title="清除着色"
                        onClick={() => setDraftColor(null)}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`todo-composer__color-btn ${colorPickerState?.mode === "draft" ? "is-active" : ""}`}
                      data-pop-group="todo-color-draft"
                      aria-label="给新待办着色"
                      title="设置背景色类型"
                      onClick={(event) => {
                        setComposerMention(null);
                        setPickerState(null);
                        setColorPickerAnchor(rectOf(event.currentTarget));
                        setColorPickerState((cur) => (cur?.mode === "draft" ? null : { mode: "draft" }));
                      }}
                    >
                      <Palette size={14} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`todo-composer__attach-btn ${draftAttachments.length ? "has-files" : ""}`}
                    aria-label="添加图片或附件到新待办"
                    title="上传图片或附件（也可直接粘贴或拖入）"
                    disabled={uploadingDraftCount > 0}
                    onClick={() => composerFileInputRef.current?.click()}
                  >
                    <Paperclip size={14} aria-hidden="true" />
                    {draftAttachments.length ? <span>{draftAttachments.length}</span> : null}
                  </button>
                  <button
                    type="button"
                    className={`todo-composer__link-btn ${draftLinkedIds.length ? "has-links" : ""}`}
                    data-pop-group="todo-link-draft"
                    aria-label="关联页面到新待办"
                    onClick={(event) => {
                      setComposerMention(null);
                      setColorPickerState(null);
                      setPickerAnchor(rectOf(event.currentTarget));
                      setPickerState((cur) => (cur?.mode === "draft" ? null : { mode: "draft" }));
                    }}
                  >
                    <AtSign size={14} aria-hidden="true" />
                    <span>{draftLinkedIds.length ? `已关联 ${draftLinkedIds.length}` : "关联页面"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm todo-composer__submit"
                    disabled={(!draftTitle.trim() && !draftAttachments.length) || submittingDraft || uploadingDraftCount > 0}
                    onClick={() => void handleSubmitDraft()}
                  >
                    添加
                  </button>
                </div>

                {draftAttachments.length > 0 || uploadingDraftCount > 0 ? (
                  <div className="todo-composer__attachments" aria-label="草稿附件">
                    {draftAttachments.map((file) => {
                      const isImg = isImageType(file.type);
                      return isImg ? (
                        <span key={file.path} className="todo-draft-thumb">
                          <button
                            type="button"
                            className="todo-draft-thumb__open"
                            title={`预览 ${file.name}`}
                            onClick={() => setPreviewImage(file)}
                          >
                            <img src={todoFileUrl(file)} alt={file.name} />
                          </button>
                          <button
                            type="button"
                            className="todo-draft-thumb__remove"
                            aria-label={`移除草稿图片 ${file.name}`}
                            onClick={() => setDraftAttachments((cur) => cur.filter((item) => item.path !== file.path))}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ) : (
                        <span key={file.path} className="todo-draft-file">
                          <FileText size={12} aria-hidden="true" />
                          <span className="todo-draft-file__name" title={file.name}>{file.name}</span>
                          <button
                            type="button"
                            className="todo-draft-file__remove"
                            aria-label={`移除草稿附件 ${file.name}`}
                            onClick={() => setDraftAttachments((cur) => cur.filter((item) => item.path !== file.path))}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      );
                    })}
                    {uploadingDraftCount > 0 ? (
                      <span className="todo-draft-uploading" role="status">上传中…</span>
                    ) : null}
                  </div>
                ) : null}

                {draftLinkedPreviews.length > 0 ? (
                  <div className="todo-composer__chips">
                    {draftLinkedPreviews.map((ref) => (
                      <span key={ref.pageId} className="todo-chip">
                        <button
                          type="button"
                          className="todo-chip__open"
                          onClick={() => openPeek(ref.pageId)}
                        >
                          <span className="todo-chip__at">@</span>
                          <span className="todo-chip__label">{ref.title}</span>
                        </button>
                        <button
                          type="button"
                          className="todo-chip__remove"
                          aria-label={`移除草稿关联 ${ref.title}`}
                          onClick={() => setDraftLinkedIds((cur) => cur.filter((id) => id !== ref.pageId))}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              {loading && !todos.length ? (
                <div className="todo-empty">加载中…</div>
              ) : viewMode === "matrix" && projectQuadrants.length ? (
                <div className="todo-matrix" aria-label="按项目分档的四象限待办">
                  {projectQuadrants.map(({ name, matrix }) => {
                    const count = [...matrix.values()].reduce((sum, items) => sum + items.length, 0);
                    const unplaced = matrix.get("none") ?? [];
                    return (
                      <section key={name || "__none"} className="todo-project" aria-label={name || "未分项目"}>
                        <header className="todo-project__head">
                          <span className="todo-project__name">
                            <FolderKanban size={14} aria-hidden="true" />
                            <span>{name || "未分项目"}</span>
                          </span>
                          <span className="todo-project__count">{count} 项</span>
                        </header>
                        <div className="todo-quadrants">
                          {TODO_QUADRANT_OPTIONS.map((option) => {
                            const items = matrix.get(option.id) ?? [];
                            const zoneKey = `${name}::${option.id}`;
                            return (
                              <section
                                key={option.id}
                                className={`todo-quadrant-card todo-quadrant-card--${option.id} ${dropZone === zoneKey ? "is-drop-target" : ""}`}
                                aria-label={`${option.label} (${items.length})`}
                                onDragOver={(event) => {
                                  if (!draggingIdRef.current) return;
                                  event.preventDefault();
                                  event.dataTransfer.dropEffect = "move";
                                  if (dropZone !== zoneKey) setDropZone(zoneKey);
                                }}
                                onDragLeave={(event) => {
                                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                                    setDropZone((current) => (current === zoneKey ? null : current));
                                  }
                                }}
                                onDrop={(event) => {
                                  if (!draggingIdRef.current) return;
                                  event.preventDefault();
                                  dropIntoZone(name || null, option.id);
                                }}
                              >
                                <header className="todo-quadrant-card__head">
                                  <span className="todo-quadrant-card__title">{option.label}</span>
                                  <span className="todo-quadrant-card__hint">{option.hint}</span>
                                  <span className="todo-quadrant-card__count">{items.length}</span>
                                </header>
                                {items.length ? (
                                  <div className="todo-list todo-list--compact" role="list">
                                    {items.map((todo) => renderRow(todo, true))}
                                  </div>
                                ) : (
                                  <div className="todo-quadrant-card__empty">暂无待办</div>
                                )}
                              </section>
                            );
                          })}
                        </div>
                        {(() => {
                          const zoneKey = `${name}::unplaced`;
                          return (
                            <div
                              className={`todo-project__unplaced ${dropZone === zoneKey ? "is-drop-target" : ""}`}
                              onDragOver={(event) => {
                                if (!draggingIdRef.current) return;
                                event.preventDefault();
                                event.dataTransfer.dropEffect = "move";
                                if (dropZone !== zoneKey) setDropZone(zoneKey);
                              }}
                              onDragLeave={(event) => {
                                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                                  setDropZone((current) => (current === zoneKey ? null : current));
                                }
                              }}
                              onDrop={(event) => {
                                if (!draggingIdRef.current) return;
                                event.preventDefault();
                                dropIntoZone(name || null, null);
                              }}
                            >
                              <div className="todo-project__unplaced-head">
                                <span>未分象限</span>
                                <span>{unplaced.length}</span>
                              </div>
                              {unplaced.length ? (
                                <div className="todo-list todo-list--compact" role="list">
                                  {unplaced.map((todo) => renderRow(todo, true))}
                                </div>
                              ) : (
                                <div className="todo-project__unplaced-empty">拖到这里可移出四象限</div>
                              )}
                            </div>
                          );
                        })()}
                      </section>
                    );
                  })}
                </div>
              ) : focusFilteredActiveTodos.length ? (
                <div className="todo-list todo-list--grouped" role="list" aria-label="进行中待办">
                  {renderTodoGroups(activeGroups, todoSort === "manual")}
                </div>
              ) : (
                <div className="todo-empty">
                  <p>
                    {colorFilter !== "all"
                      ? "当前颜色分类下没有待办。"
                      : quadrantFocus
                        ? `「${TODO_QUADRANT_GROUPS.find((group) => group.id === quadrantFocus)?.label ?? ""}」下没有待办。`
                        : "手头事项已全部清零。"}
                  </p>
                  {quadrantFocus ? (
                    <button type="button" className="btn btn--sm" onClick={() => setQuadrantFocus(null)}>
                      查看全部未完成
                    </button>
                  ) : null}
                </div>
              )}

              {todayDoneTodos.length > 0 ? (
                <section className="todo-today-done" aria-label="今日已完成">
                  <button
                    type="button"
                    className="todo-today-done__toggle"
                    aria-expanded={todayDoneOpen}
                    onClick={() => setTodayDoneOpen((cur) => !cur)}
                  >
                    {todayDoneOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>今日已完成 ({todayDoneTodos.length})</span>
                  </button>
                  {todayDoneOpen ? (
                    <div className="todo-list todo-list--done" role="list">
                      {todayDoneTodos.map((todo) => renderRow(todo, false))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : dueViewKind ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy todo-header__copy--date">
                  <h1 className="todo-header__title">{dueViewTitle}</h1>
                  <span className="todo-header__sub">{dueViewSubtitle}</span>
                </div>
              </header>
              <div className="todo-view-bar todo-view-bar--end">{sortSwitch}</div>
              {dueViewKind === "tomorrow" ? <p className="todo-view-hint">{dueViewEmptyHint}</p> : null}
              {dateViewTodos.length ? (
                <div className="todo-list todo-list--grouped" role="list" aria-label={dueViewTitle}>
                  {renderTodoGroups(dateGroups, todoSort === "manual")}
                </div>
              ) : (
                <div className="todo-empty">
                  <p>{dueViewEmpty}</p>
                  {dueViewKind !== "tomorrow" ? <p>{dueViewEmptyHint}</p> : null}
                </div>
              )}
            </>
          ) : todoNav.kind === "day" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">{formatTodoDayFull(todoNav.date)}</h1>
                  <span className="todo-header__sub">完成 {todos.length} 项</span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm todo-header__action"
                  disabled={!todos.length}
                  onClick={() => void handleCopyDayMarkdown()}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>复制日报 Markdown</span>
                </button>
              </header>
              {todos.length ? (
                <div className="todo-list todo-list--done" role="list" aria-label="当日已完成待办">
                  {todos.map((todo) => renderRow(todo, false))}
                </div>
              ) : (
                <div className="todo-empty">这一天还没有完成记录。</div>
              )}
            </>
          ) : (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">全部已完成</h1>
                  <span className="todo-header__sub">共 {counts.completed} 项</span>
                </div>
              </header>
              {groupedDoneTodos.length ? (
                <div className="todo-all-done">
                  {groupedDoneTodos.map((group) => (
                    <section key={group.date} className="todo-day-group">
                      <div className="todo-day-group__head">
                        <button
                          type="button"
                          className="todo-day-group__title"
                          onClick={() => setTodoNav({ kind: "day", date: group.date })}
                        >
                          {group.label}
                        </button>
                        <span className="todo-day-group__count">{group.items.length}</span>
                      </div>
                      <div className="todo-list todo-list--done" role="list">
                        {group.items.map((todo) => renderRow(todo, false))}
                      </div>
                    </section>
                  ))}
                </div>
              ) : (
                <div className="todo-empty">还没有已完成的待办记录。</div>
              )}
            </>
          )}
        </div>
      </div>

      <PagePickerPopover
        open={pickerOpen}
        anchor={pickerAnchor}
        popGroup={pickerState?.mode === "row" ? `todo-link-${pickerState.todoId}` : "todo-link-draft"}
        pageOptions={pageOptions}
        activeSpaceId={activeSpaceId}
        selectedIds={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.linkedPageIds : draftLinkedIds}
        existingRefs={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.linkedPages : undefined}
        defaultNewTitle={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.title : draftTitle}
        onChange={(nextIds) => {
          if (pickerState?.mode === "draft") {
            setDraftLinkedIds(nextIds);
            return;
          }
          if (pickerState?.mode === "row" && pickerRowTodo) {
            void updateTodo(pickerRowTodo.id, { linkedPageIds: nextIds })
              .then((updated) => {
                setTodos((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
                bumpTodoRefresh();
              })
              .catch((err) => {
                toast(err instanceof Error ? err.message : "更新关联页面失败", "error");
              });
          }
        }}
        onCreateAndLink={async (title) => {
          if (pickerState?.mode === "draft") {
            const newId = await createDocumentAndSave(title);
            if (!newId) {
              toast("无法新建关联页面", "error");
              return;
            }
            setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
            return;
          }
          if (pickerState?.mode === "row" && pickerRowTodo) {
            await handleCreateLinkedPageForTodo(pickerRowTodo, title);
          }
        }}
        onClose={() => setPickerState(null)}
      />

      <TodoColorPopover
        open={colorPickerOpen}
        anchor={colorPickerAnchor}
        popGroup={colorPickerState?.mode === "row" ? `todo-color-${colorPickerState.todoId}` : "todo-color-draft"}
        selectedColor={colorPickerState?.mode === "row" && colorPickerRowTodo ? colorPickerRowTodo.color : draftColor}
        colorLabels={colorLabels}
        onSelectColor={(nextColor) => {
          if (colorPickerState?.mode === "draft") {
            setDraftColor(nextColor);
            return;
          }
          if (colorPickerState?.mode === "row" && colorPickerRowTodo) {
            void handleSetTodoColor(colorPickerRowTodo, nextColor);
          }
        }}
        onSaveLabel={handleSaveColorLabel}
        onClose={() => setColorPickerState(null)}
      />

      <InlineMentionPopover
        open={Boolean(composerMention && composerMentionAnchor && todoNav.kind === "active")}
        anchor={composerMentionAnchor}
        popGroup="todo-composer-mention"
        items={composerMentionItems}
        selectedIds={draftLinkedIds}
        activeSpaceId={activeSpaceId}
        activeIndex={composerMentionIndex}
        onHoverIndex={setComposerMentionIndex}
        onSelectEntry={(entry) => void selectComposerMentionEntry(entry)}
        onClose={() => {
          if (composerMention) setComposerMentionDismissedAt(composerMention.start);
          setComposerMention(null);
        }}
      />

      <TimeBackfillPopover
        todo={timeTarget?.todo ?? null}
        anchor={timeTarget?.anchor ?? null}
        popGroup={timeTarget ? `todo-time-${timeTarget.todo.id}` : "todo-time"}
        onSave={handleSaveBackfill}
        onUncomplete={handleUncompleteFromPopover}
        onClose={() => setTimeTarget(null)}
      />

      <BottomSheet
        open={mobile && mobileNavOpen}
        label="待办视图与完成日志"
        title="待办视图与完成日志"
        onClose={() => setMobileNavOpen(false)}
      >
        <div className="todo-mobile-sheet" role="navigation" aria-label="移动端待办视图">
          <button
            type="button"
            className={`todo-mobile-sheet__item ${todoNav.kind === "active" ? "is-selected" : ""}`}
            onClick={() => {
              setTodoNav({ kind: "active" });
              setMobileNavOpen(false);
            }}
          >
            <span>待办</span>
            <span>{counts.active}</span>
          </button>
          {(["today", "overdue", "tomorrow"] as const).map((view) => (
            <button
              key={view}
              type="button"
              data-todo-view={view}
              className={`todo-mobile-sheet__item ${todoNav.kind === view ? "is-selected" : ""}`}
              onClick={() => {
                setTodoNav({ kind: view });
                setMobileNavOpen(false);
              }}
            >
              <span>{DUE_VIEW_TITLES[view]}</span>
              <span>{dueCounts[view]}</span>
            </button>
          ))}
          <button
            type="button"
            className={`todo-mobile-sheet__item ${todoNav.kind === "all-done" ? "is-selected" : ""}`}
            onClick={() => {
              setTodoNav({ kind: "all-done" });
              setMobileNavOpen(false);
            }}
          >
            <span>全部已完成</span>
            <span>{counts.completed}</span>
          </button>
          {days.length ? <div className="todo-mobile-sheet__section">按完成日期查看</div> : null}
          {days.map((day) => (
            <button
              key={day.date}
              type="button"
              className={`todo-mobile-sheet__item ${todoNav.kind === "day" && todoNav.date === day.date ? "is-selected" : ""}`}
              onClick={() => {
                setTodoNav({ kind: "day", date: day.date });
                setMobileNavOpen(false);
              }}
            >
              <span>{formatTodoDayLabel(day.date)}</span>
              <span>{day.count}</span>
            </button>
          ))}
        </div>
      </BottomSheet>
      <Modal
        open={Boolean(previewImage)}
        label="图片预览"
        onClose={() => setPreviewImage(null)}
        className="todo-lightbox"
      >
        {previewImage ? <img src={todoFileUrl(previewImage)} alt={previewImage.name} /> : null}
      </Modal>
      <TodoProjectManager
        open={projectManagerOpen}
        projects={projectOptions}
        counts={projectCounts}
        busy={projectsBusy}
        onAdd={handleAddProject}
        onRename={handleRenameProject}
        onRemove={handleRemoveProject}
        onClose={() => setProjectManagerOpen(false)}
      />
    </main>
  );
}
