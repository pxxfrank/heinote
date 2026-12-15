import { orderedBlocks } from "./block-tree";
import { inlinePlainText, inlineReadableText, MENTION_CHAR, type DescribeMention } from "./inline-content";
import { tableGrid } from "./simple-table";
import { normalizeDueAt, normalizeTodoId } from "./todos";
import type { Block, BlockTree } from "./types";

/** One to-do line as the document's gathered checklist shows it. */
export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  dueAt: string | null;
  todoId: string | null;
  /** Its link to the todo list was taken off by hand. */
  unlinked: boolean;
  /** How many to-do lines it sits under, for nesting in the checklist. */
  depth: number;
}

/** Every non-empty to-do line in a document's tree, in reading order. Unlike
 *  the outline it looks at all nesting, so lines under toggles, bullets and
 *  other to-do lines are gathered too. */
export function extractChecklist(
  tree: BlockTree | null | undefined,
  describe?: DescribeMention,
): ChecklistItem[] {
  if (!tree) return [];
  const items: ChecklistItem[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, depth: number) => {
    const blocks = orderedBlocks(tree, parentId);
    const parent = parentId ? tree.by_id[parentId] : undefined;
    const ordered = parent?.kind === "table" && parent.table
      ? (() => {
          const grid = tableGrid(parent.table);
          const rank = new Map<string, number>();
          grid.rows.forEach((row, rowIndex) => {
            grid.columns.forEach((column, columnIndex) => {
              rank.set(`${row.id}:${column.id}`, rowIndex * grid.columns.length + columnIndex);
            });
          });
          return [...blocks].sort((left: Block, right: Block) => {
            const leftRank = left.table_cell ? rank.get(left.table_cell) : undefined;
            const rightRank = right.table_cell ? rank.get(right.table_cell) : undefined;
            if (leftRank !== undefined && rightRank !== undefined) {
              return leftRank - rightRank || left.order - right.order || left.id.localeCompare(right.id);
            }
            if (leftRank !== undefined) return -1;
            if (rightRank !== undefined) return 1;
            return 0;
          });
        })()
      : blocks;
    for (const block of ordered) {
      if (visited.has(block.id)) continue;
      visited.add(block.id);
      let childDepth = depth;
      if (block.kind === "todo") {
        const raw = describe
          ? inlineReadableText(block.content, describe)
          : inlinePlainText(block.content).replaceAll(MENTION_CHAR, "");
        const text = raw.replace(/\s+/g, " ").trim();
        if (text) {
          items.push({
            id: block.id,
            text,
            checked: block.checked === true,
            dueAt: normalizeDueAt(block.due_at) ?? null,
            todoId: normalizeTodoId(block.todo_id) ?? null,
            unlinked: block.todo_unlinked === true,
            depth,
          });
        }
        childDepth = depth + 1;
      }
      walk(block.id, childDepth);
    }
  };

  walk(null, 0);
  return items;
}
