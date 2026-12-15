import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Link2Off,
  ListChecks,
  ListTodo,
} from "lucide-react";
import { useEffect, useId, useState, type CSSProperties } from "react";
import type { ChecklistItem } from "../core/checklist";
import { formatTodoDue, isTodoDueOverdue } from "../core/todos";
import { rectOf, type AnchorRect } from "../hooks/useAnchoredPosition";
import { DueDatePopover } from "./DueDatePopover";
import "./page-checklist.css";

/** A to-do line with the page whose blocks hold it. A document shown with
 *  child pages in place gathers lines from all of them. */
export type ChecklistEntry = ChecklistItem & { pageId: string };

const COLLAPSED_KEY_PREFIX = "heinote.checklist.collapsed.";
const FLASH_DURATION_MS = 1400;

function readCollapsed(storageKey: string): boolean {
  try {
    return window.localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(storageKey: string, collapsed: boolean): void {
  try {
    if (collapsed) window.localStorage.setItem(storageKey, "1");
    else window.localStorage.removeItem(storageKey);
  } catch {
    // Storage may be unavailable in private browsing or restricted iframes.
  }
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function findBlockElement(root: HTMLElement | null, blockId: string): HTMLElement | null {
  if (!root) return null;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(blockId)
    : blockId.replace(/["\\]/g, "\\$&");
  return root.querySelector<HTMLElement>(`[data-block-id="${escaped}"]`);
}

function flashTarget(element: HTMLElement): void {
  if (prefersReducedMotion()) return;
  element.classList.remove("doc-checklist-flash");
  void element.offsetWidth;
  element.classList.add("doc-checklist-flash");
  window.setTimeout(() => element.classList.remove("doc-checklist-flash"), FLASH_DURATION_MS);
}

/** The document's gathered checklist: every to-do line in the page (and the
 *  child pages shown in place), gathered above the body so they can be read,
 *  ticked, dated and linked to the todo list in one place. */
export function PageTodoChecklist({
  pageId,
  items,
  readOnly,
  canSync,
  contentRoot,
  onEnsureBlock,
  onToggle,
  onSetDue,
  onSetSync,
}: {
  pageId: string;
  items: readonly ChecklistEntry[];
  readOnly: boolean;
  /** Whether a line here may have a personal todo (personal space). */
  canSync: boolean;
  contentRoot: HTMLElement | null;
  onEnsureBlock?: () => void;
  onToggle(item: ChecklistEntry, checked: boolean): void;
  onSetDue(item: ChecklistEntry, dueAt: string | null): void;
  onSetSync(item: ChecklistEntry, synced: boolean): void;
}) {
  const listId = useId();
  const storageKey = `${COLLAPSED_KEY_PREFIX}${pageId}`;
  const [collapsed, setCollapsed] = useState(() => readCollapsed(storageKey));
  const [dueAnchor, setDueAnchor] = useState<{ item: ChecklistEntry; anchor: AnchorRect } | null>(null);

  useEffect(() => {
    setCollapsed(readCollapsed(`${COLLAPSED_KEY_PREFIX}${pageId}`));
  }, [pageId]);

  if (!items.length) return null;

  const doneCount = items.filter((item) => item.checked).length;
  const openCount = items.length - doneCount;

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      writeCollapsed(storageKey, next);
      return next;
    });
  };

  const jumpTo = (item: ChecklistEntry) => {
    if (!contentRoot) return;
    let ensured = false;
    const perform = (attempt: number) => {
      const target = findBlockElement(contentRoot, item.id);
      if (!target) {
        if (!ensured) {
          ensured = true;
          onEnsureBlock?.();
        }
        if (attempt < 60) window.requestAnimationFrame(() => perform(attempt + 1));
        return;
      }
      const scroller = contentRoot.closest<HTMLElement>(".page-surface, .public-reader__surface, .public-reader")
        ?? contentRoot.parentElement;
      if (scroller) {
        const containerRect = scroller.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const destination = Math.max(0, scroller.scrollTop + (targetRect.top - containerRect.top) - 16);
        scroller.scrollTo({
          top: destination,
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      } else {
        target.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
      flashTarget(target);
    };
    perform(0);
  };

  return (
    <section className="doc-checklist" aria-label="本文档待办清单">
      <button
        type="button"
        className="doc-checklist__toggle"
        aria-expanded={!collapsed}
        aria-controls={listId}
        title={collapsed ? "展开待办清单" : "收起待办清单"}
        onClick={toggleCollapsed}
      >
        {collapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        <ListChecks size={15} aria-hidden="true" />
        <span className="doc-checklist__heading">待办清单</span>
        <span className="doc-checklist__count">{openCount} 项未完成 · 共 {items.length} 项</span>
      </button>

      {!collapsed ? (
        <ul className="doc-checklist__list" id={listId}>
          {items.map((item) => {
            const overdue = Boolean(item.dueAt) && !item.checked && isTodoDueOverdue(item.dueAt);
            return (
              <li
                key={item.id}
                className={`doc-checklist__item ${item.checked ? "is-done" : ""}`}
                data-checklist-item={item.id}
                style={{ "--check-indent": Math.min(item.depth, 4) } as CSSProperties}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={item.checked}
                  aria-label={item.checked ? `取消完成 ${item.text}` : `完成 ${item.text}`}
                  className={`doc-checklist__check ${item.checked ? "is-checked" : ""}`}
                  disabled={readOnly}
                  onClick={() => onToggle(item, !item.checked)}
                >
                  {item.checked ? <Check size={12} aria-hidden="true" /> : null}
                </button>
                <button
                  type="button"
                  className="doc-checklist__title"
                  title="跳转到正文中的这一行"
                  onClick={() => jumpTo(item)}
                >
                  <span>{item.text}</span>
                </button>
                <span className="doc-checklist__meta">
                  <button
                    type="button"
                    className={`doc-checklist__due ${item.dueAt ? "has-due" : ""} ${overdue ? "is-overdue" : ""}`}
                    aria-label={item.dueAt
                      ? `${item.text} 的截止时间 ${formatTodoDue(item.dueAt)}`
                      : `为「${item.text}」设置截止时间`}
                    title={item.dueAt ? "截止时间" : "设置截止时间"}
                    disabled={readOnly}
                    onClick={(event) => setDueAnchor({ item, anchor: rectOf(event.currentTarget) })}
                  >
                    <CalendarClock size={12} aria-hidden="true" />
                    {item.dueAt ? <span>{formatTodoDue(item.dueAt)}</span> : null}
                  </button>
                  {canSync ? (
                    <button
                      type="button"
                      className={`doc-checklist__sync ${item.todoId ? "is-synced" : ""}`}
                      aria-pressed={Boolean(item.todoId)}
                      aria-label={item.todoId
                        ? `取消同步「${item.text}」并移入回收站`
                        : `同步「${item.text}」到待办`}
                      title={item.todoId ? "已同步到待办，点击改为仅本文档（待办移入回收站）" : "不同步到待办，点击同步"}
                      disabled={readOnly}
                      onClick={() => onSetSync(item, !item.todoId)}
                    >
                      {item.todoId ? <ListTodo size={12} aria-hidden="true" /> : <Link2Off size={12} aria-hidden="true" />}
                      <span>{item.todoId ? "已同步" : "仅本文档"}</span>
                    </button>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}

      <DueDatePopover
        open={Boolean(dueAnchor)}
        anchor={dueAnchor?.anchor ?? null}
        group={`checklist-due-${pageId}`}
        value={dueAnchor?.item.dueAt ?? null}
        title="设置截止时间"
        onSave={(iso) => {
          if (dueAnchor) onSetDue(dueAnchor.item, iso);
          setDueAnchor(null);
        }}
        onClear={() => {
          if (dueAnchor) onSetDue(dueAnchor.item, null);
          setDueAnchor(null);
        }}
        onClose={() => setDueAnchor(null)}
      />
    </section>
  );
}
