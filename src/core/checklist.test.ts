import { describe, expect, it } from "vitest";
import { createBlock } from "./block-tree";
import { extractChecklist } from "./checklist";
import { newSimpleTable, tableGrid } from "./simple-table";
import type { BlockTree } from "./types";

function treeOf(...blocks: ReturnType<typeof createBlock>[]): BlockTree {
  return { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) };
}

describe("core/checklist", () => {
  it("gathers every non-empty to-do line in reading order, at any nesting", () => {
    const tree = treeOf(
      createBlock("t1", "text", { order: 1, content: [{ text: "前言" }] }),
      createBlock("a", "todo", {
        parent_id: "t1",
        order: 1,
        content: [{ text: "写周报" }],
        due_at: "2031-03-05T00:30:00.000Z",
        todo_id: "todo-a",
        checked: false,
      }),
      createBlock("b", "todo", {
        parent_id: "a",
        order: 1,
        content: [{ text: "收集数据" }],
        todo_unlinked: true,
      }),
      createBlock("c", "text", { parent_id: "a", order: 2, content: [{ text: "说明" }] }),
      createBlock("e", "todo", { parent_id: "c", order: 1, content: [{ text: "整理图表" }] }),
      createBlock("empty", "todo", { order: 2, content: [] }),
      createBlock("f", "todo", {
        order: 3,
        content: [{ text: "发给团队" }],
        due_at: "2031-03-06T01:00:00.000Z",
        todo_id: "todo-f",
        checked: true,
      }),
    );

    const items = extractChecklist(tree);
    expect(items.map((item) => item.text)).toEqual(["写周报", "收集数据", "整理图表", "发给团队"]);
    expect(items[0]).toMatchObject({
      id: "a",
      checked: false,
      dueAt: "2031-03-05T00:30:00.000Z",
      todoId: "todo-a",
      unlinked: false,
      depth: 0,
    });
    expect(items[1]).toMatchObject({ id: "b", todoId: null, unlinked: true, depth: 1, dueAt: null });
    expect(items[2]).toMatchObject({ id: "e", depth: 1, todoId: null, unlinked: false });
    expect(items[3]).toMatchObject({ id: "f", checked: true, todoId: "todo-f", depth: 0 });
  });

  it("is empty for a missing tree or a page with no to-do lines", () => {
    expect(extractChecklist(null)).toEqual([]);
    expect(extractChecklist(treeOf(createBlock("p", "text", { content: [{ text: "只有正文" }] })))).toEqual([]);
  });

  it("reads a table cell's to-do lines in row-and-column order", () => {
    let sequence = 0;
    const table = createBlock("table", "table", {
      table: newSimpleTable(2, 2, (kind) => `${kind}-${++sequence}`),
    });
    const grid = tableGrid(table.table!);
    const firstRow = grid.rows[0].id;
    const secondRow = grid.rows[1].id;
    const firstColumn = grid.columns[0].id;
    const secondColumn = grid.columns[1].id;
    const tree = treeOf(
      table,
      createBlock("z1", "todo", {
        parent_id: table.id,
        order: 1,
        content: [{ text: "右上" }],
        table_cell: `${firstRow}:${secondColumn}`,
      }),
      createBlock("z2", "todo", {
        parent_id: table.id,
        order: 2,
        content: [{ text: "右上二" }],
        table_cell: `${firstRow}:${secondColumn}`,
      }),
      createBlock("a1", "todo", {
        parent_id: table.id,
        order: 1,
        content: [{ text: "左下" }],
        table_cell: `${secondRow}:${firstColumn}`,
      }),
    );
    expect(extractChecklist(tree).map((item) => item.text)).toEqual(["右上", "右上二", "左下"]);
  });
});
