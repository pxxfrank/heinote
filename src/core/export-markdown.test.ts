import { describe, expect, it } from "vitest";
import { createBlock } from "./block-tree";
import { blockTreeToMarkdown } from "./export-markdown";
import { newSimpleTable } from "./simple-table";

describe("blockTreeToMarkdown", () => {
  it("keeps a table cell's to-do lines inside the cell", () => {
    let sequence = 0;
    const id = (kind: "column" | "row") => `${kind}-${++sequence}`;
    const table = createBlock("table-1", "table", { table: newSimpleTable(1, 1, id) });
    const data = table.table!;
    const rowId = Object.keys(data.rows)[0];
    const columnId = data.columns[0].id;
    data.rows[rowId].cells[columnId] = [{ text: "单元格" }];
    const cell = `${rowId}:${columnId}`;
    const first = createBlock("todo-1", "todo", {
      parent_id: table.id,
      order: 1024,
      content: [{ text: "第一条" }],
      table_cell: cell,
    });
    const second = createBlock("todo-2", "todo", {
      parent_id: table.id,
      order: 2048,
      content: [{ text: "第二条" }],
      checked: true,
      table_cell: cell,
    });
    const markdown = blockTreeToMarkdown({ by_id: { [table.id]: table, [first.id]: first, [second.id]: second } }, () => "");
    expect(markdown).toContain("单元格<br>- [ ] 第一条<br>- [x] 第二条");
    // The lines are part of the table cell, not extra paragraphs below it.
    expect(markdown.trim().split("\n")).toHaveLength(3);
  });
});
