import { describe, expect, it } from "vitest";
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
  isTodoColor,
  isTodoDueOverdue,
  localDateKey,
  localTimeHHMM,
  normalizeDueAt,
  normalizeLinkedPageIds,
  normalizeTodoColor,
  normalizeTodoColorLabels,
  normalizeTodoId,
  stripInlineMentionFromContent,
  stripInlineMentionToken,
  TODO_COLORS,
  todoColorDisplayName,
  todoDueViewOf,
} from "./todos";

const TZ_UTC8 = -480;
const REF_NOW = new Date("2026-12-02T09:00:00.000Z"); // 2026-12-02 17:00 UTC+8

describe("core/todos", () => {
  it("normalizes and deduplicates linked page IDs cleanly", () => {
    expect(normalizeLinkedPageIds(["p1", " p2 ", "p1", "", 123, null])).toEqual(["p1", "p2"]);
    expect(normalizeLinkedPageIds(null)).toEqual([]);
    expect(normalizeLinkedPageIds("p1")).toEqual([]);
  });

  it("extracts local dateKey and HH:mm respecting timezone offset across midnight", () => {
    // 2026-12-01T18:30:00Z is 2026-12-02 02:30 in UTC+8
    const iso = "2026-12-01T18:30:00.000Z";
    expect(localDateKey(iso, TZ_UTC8)).toBe("2026-12-02");
    expect(localTimeHHMM(iso, TZ_UTC8)).toBe("02:30");
    expect(localDateKey(iso, 0)).toBe("2026-12-01");
    expect(localTimeHHMM("not-a-date", TZ_UTC8)).toBe("");
    expect(localDateKey("", TZ_UTC8)).toBe("");
  });

  it("formats due moments like the rest of the day's chips", () => {
    expect(formatTodoDue("2026-12-02T01:15:00.000Z", REF_NOW, TZ_UTC8)).toBe("今天 09:15");
    expect(formatTodoDue("2026-12-03T01:15:00.000Z", REF_NOW, TZ_UTC8)).toBe("明天 09:15");
    expect(formatTodoDue("2026-12-01T01:15:00.000Z", REF_NOW, TZ_UTC8)).toBe("昨天 09:15");
    expect(formatTodoDue("2026-12-20T01:30:00.000Z", REF_NOW, TZ_UTC8)).toBe("12月20日 09:30");
    expect(formatTodoDue("2027-01-05T01:30:00.000Z", REF_NOW, TZ_UTC8)).toBe("2027年1月5日 09:30");
    expect(formatTodoDue("not-a-date", REF_NOW, TZ_UTC8)).toBe("not-a-date");

    expect(normalizeDueAt("2026-12-20T09:30:00+08:00")).toBe("2026-12-20T01:30:00.000Z");
    expect(normalizeDueAt("2026-12-20T01:30:00.000Z")).toBe("2026-12-20T01:30:00.000Z");
    expect(normalizeDueAt("nope")).toBeUndefined();
    expect(normalizeDueAt("")).toBeUndefined();
    expect(normalizeDueAt(null)).toBeUndefined();
    expect(normalizeTodoId(" todo_1 ")).toBe("todo_1");
    expect(normalizeTodoId("")).toBeUndefined();
    expect(normalizeTodoId(42)).toBeUndefined();
  });

  it("tells whether a due moment has passed", () => {
    expect(isTodoDueOverdue("2026-12-02T08:59:00.000Z", REF_NOW)).toBe(true);
    expect(isTodoDueOverdue("2026-12-02T09:00:00.000Z", REF_NOW)).toBe(false);
    expect(isTodoDueOverdue("2026-12-02T09:01:00.000Z", REF_NOW)).toBe(false);
    expect(isTodoDueOverdue(null, REF_NOW)).toBe(false);
    expect(isTodoDueOverdue("not-a-date", REF_NOW)).toBe(false);
  });

  it("places a to-do in today's, overdue or tomorrow's date view", () => {
    const today = "2026-12-02";
    expect(todoDueViewOf("2026-12-02T01:15:00.000Z", false, today, TZ_UTC8)).toBe("today");
    // 2026-12-01 18:00 UTC is 2026-12-02 02:00 in UTC+8.
    expect(todoDueViewOf("2026-12-01T18:00:00.000Z", false, today, TZ_UTC8)).toBe("today");
    expect(todoDueViewOf("2026-12-02T15:30:00.000Z", false, today, TZ_UTC8)).toBe("today");
    expect(todoDueViewOf("2026-12-01T01:15:00.000Z", false, today, TZ_UTC8)).toBe("overdue");
    expect(todoDueViewOf("2026-12-03T01:15:00.000Z", false, today, TZ_UTC8)).toBe("tomorrow");
    expect(todoDueViewOf("2026-12-04T01:15:00.000Z", false, today, TZ_UTC8)).toBeNull();
    expect(todoDueViewOf("2026-12-02T01:15:00.000Z", true, today, TZ_UTC8)).toBeNull();
    expect(todoDueViewOf(null, false, today, TZ_UTC8)).toBeNull();
    expect(todoDueViewOf("not-a-date", false, today, TZ_UTC8)).toBeNull();
  });

  it("formats created timestamps with exact HH:mm for today, yesterday, same year, and prior year", () => {
    expect(formatTodoCreated("2026-12-02T01:15:00.000Z", REF_NOW, TZ_UTC8)).toBe("今天 09:15");
    expect(formatTodoCreated("2026-12-01T08:40:00.000Z", REF_NOW, TZ_UTC8)).toBe("昨天 16:40");
    expect(formatTodoCreated("2026-11-30T02:05:00.000Z", REF_NOW, TZ_UTC8)).toBe("11-30 10:05");
    expect(formatTodoCreated("2025-12-30T02:05:00.000Z", REF_NOW, TZ_UTC8)).toBe("2025-12-30 10:05");
  });

  it("formats completed spans and exact minute durations", () => {
    const sameDayStart = "2026-12-02T01:05:00.000Z"; // 09:05
    const sameDayEnd = "2026-12-02T01:32:00.000Z";   // 09:32
    expect(formatTodoCompletedSpan(sameDayStart, sameDayEnd, REF_NOW, TZ_UTC8)).toBe("09:05 → 09:32");
    expect(formatTodoDuration(sameDayStart, sameDayEnd)).toBe("耗时 27分钟");

    const crossDayStart = "2026-11-30T06:20:00.000Z"; // 11-30 14:20
    const crossDayEnd = "2026-12-02T06:25:00.000Z";   // 12-02 14:25
    expect(formatTodoCompletedSpan(crossDayStart, crossDayEnd, REF_NOW, TZ_UTC8)).toBe("11-30 14:20 → 14:25");
    expect(formatTodoDuration(crossDayStart, crossDayEnd)).toBe("耗时 2天5分钟");
    expect(formatTodoDuration(crossDayEnd, crossDayEnd)).toBe("耗时 <1分钟");
  });

  it("formats day labels and builds exact UTC ISOs from local date and HH:mm", () => {
    expect(formatTodoDayLabel("2026-12-02", REF_NOW, TZ_UTC8)).toBe("今天");
    expect(formatTodoDayLabel("2026-12-01", REF_NOW, TZ_UTC8)).toBe("昨天");
    expect(formatTodoDayLabel("2026-11-30", REF_NOW, TZ_UTC8)).toBe("11月30日");
    expect(formatTodoDayLabel("2025-12-30", REF_NOW, TZ_UTC8)).toBe("2025年12月30日");
    expect(formatTodoDayFull("2026-12-02", REF_NOW, TZ_UTC8)).toBe("今天 · 12月2日 周三");

    const iso = buildLocalIso("2026-12-01", "21:45", TZ_UTC8);
    expect(iso).toBe("2026-12-01T13:45:00.000Z");
    expect(localDateKey(iso, TZ_UTC8)).toBe("2026-12-01");
    expect(localTimeHHMM(iso, TZ_UTC8)).toBe("21:45");

    expect(() => buildLocalIso("2026-02-30", "12:00", TZ_UTC8)).toThrow();
    expect(() => buildLocalIso("2026-12-01", "25:00", TZ_UTC8)).toThrow();
    expect(() => buildLocalIso("bad", "12:00", TZ_UTC8)).toThrow();
  });

  it("formats daily Markdown summary with exact HH:mm spans and multi-page mentions", () => {
    const md = formatTodosDayMarkdown(
      "2026-12-02",
      [
        {
          title: "核对发票",
          createdAt: "2026-12-01T08:40:00.000Z",
          completedAt: "2026-12-02T01:32:00.000Z",
          linkedPages: [
            { pageId: "p1", title: "报销规范" },
            { pageId: "p2", title: "云盘账单" },
          ],
          note: "已归档 PDF",
        },
      ],
      REF_NOW,
      TZ_UTC8,
    );
    expect(md).toContain("## 今天 · 12月2日 周三 已完成 (1)");
    expect(md).toContain("- [x] 核对发票 @报销规范 @云盘账单（昨天 16:40 → 09:32）");
    expect(md).toContain("  > 已归档 PDF");
  });

  it("extracts inline @ mention triggers and strips chosen tokens cleanly", () => {
    expect(extractInlineMentionTrigger("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(extractInlineMentionTrigger("联调 @方案", 6)).toEqual({ start: 3, end: 6, query: "方案" });
    expect(extractInlineMentionTrigger("整理需求@会议", 7)).toEqual({ start: 4, end: 7, query: "会议" });
    expect(extractInlineMentionTrigger("发给 alice@example.com", 20)).toBeNull();
    expect(extractInlineMentionTrigger("联系 @张三 确认", 9)).toBeNull();
    expect(extractInlineMentionTrigger("hello world", 5)).toBeNull();

    expect(stripInlineMentionToken("检查接口 @方案", 5, 8)).toEqual({ value: "检查接口 ", caret: 5 });
    expect(stripInlineMentionToken("整理 @方案 和文档", 3, 6)).toEqual({ value: "整理 和文档", caret: 3 });
    expect(stripInlineMentionToken("@方案 顺手测下", 0, 3)).toEqual({ value: "顺手测下", caret: 0 });
    expect(stripInlineMentionToken("整理@会议", 2, 5)).toEqual({ value: "整理", caret: 2 });
  });

  it("strips @ mention from rich titleContent while preserving existing links", () => {
    const rich = [
      { text: "查看 " },
      { text: "接口文档", marks: { link: "https://example.com/api" } },
      { text: " @方案 确认" },
    ];
    // "查看 接口文档 @方案 确认" -> "@方案" is at [8, 11)
    const res = stripInlineMentionFromContent(rich, 8, 11);
    expect(res.caret).toBe(8);
    expect(res.content).toEqual([
      { text: "查看 " },
      { text: "接口文档", marks: { link: "https://example.com/api" } },
      { text: " 确认" },
    ]);
  });

  it("preserves rich title links and noteMarkdown in daily Markdown summary", () => {
    const md = formatTodosDayMarkdown(
      "2026-12-02",
      [
        {
          title: "查看 官网 和 https://example.com",
          titleContent: [
            { text: "查看 " },
            { text: "官网", marks: { link: "https://hei.example.com" } },
            { text: " 和 " },
            { text: "https://example.com", marks: { link: "https://example.com" } },
          ],
          createdAt: "2026-12-02T01:05:00.000Z",
          completedAt: "2026-12-02T01:32:00.000Z",
          note: "fallback plain",
          noteMarkdown: "- [x] 核对 [规格书](/api/v1/files/personal?path=files%2Fa%2Fspec.pdf)",
        },
      ],
      REF_NOW,
      TZ_UTC8,
    );
    expect(md).toContain("- [x] 查看 [官网](https://hei.example.com) 和 <https://example.com>（09:05 → 09:32）");
    expect(md).toContain("  > - [x] 核对 [规格书](/api/v1/files/personal?path=files%2Fa%2Fspec.pdf)");
  });

  it("validates all 9 todo colors and normalizes custom color type labels", () => {
    expect(TODO_COLORS).toEqual(["blue", "green", "yellow", "orange", "red", "purple", "pink", "brown", "gray"]);
    for (const c of TODO_COLORS) {
      expect(isTodoColor(c)).toBe(true);
      expect(normalizeTodoColor(c)).toBe(c);
    }
    expect(isTodoColor("neon")).toBe(false);
    expect(isTodoColor("blue_background")).toBe(false);
    expect(normalizeTodoColor("")).toBeNull();
    expect(normalizeTodoColor(null)).toBeNull();

    const normalized = normalizeTodoColorLabels({
      blue: "  核心研发  ",
      red: "   ",
      pink: "x".repeat(40),
      invalid: "忽略",
      green: 123,
    });
    expect(normalized).toEqual({
      blue: "核心研发",
      pink: "x".repeat(24),
    });
    expect(todoColorDisplayName("blue", normalized)).toBe("核心研发");
    expect(todoColorDisplayName("green", normalized)).toBe("绿色");
  });
});
