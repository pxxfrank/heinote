import { orderedBlocks } from "./block-tree";
import { inlinePlainText, inlineReadableText, MENTION_CHAR, type DescribeMention } from "./inline-content";
import { normalizeDueAt, normalizeTodoId } from "./todos";
import type { BlockTree } from "./types";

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
    for (const block of orderedBlocks(tree, parentId)) {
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
