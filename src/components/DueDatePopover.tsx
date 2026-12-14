import { useEffect, useMemo, useState } from "react";
import type { AnchorRect } from "../hooks/useAnchoredPosition";
import { buildLocalIso, localDateKey, localTimeHHMM } from "../core/todos";
import { Popover } from "./Popover";
import "./DueDatePopover.css";

/** A local `YYYY-MM-DD` moved by whole days. */
function shiftDayKey(dateKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export interface DueDatePopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  /** Popover group, so nested popovers of the same surface stay open together. */
  group?: string;
  /** The due moment as it is kept (ISO 8601), or null when it has none. */
  value: string | null;
  title?: string;
  onSave(iso: string): void;
  /** Clears the due moment; offered only when it has one. */
  onClear?(): void;
  onClose(): void;
}

/** Date and time for a thing that is due — a page's to-do line and a todo
 *  both open this. The clock is the viewer's own. */
export function DueDatePopover({ open, anchor, group, value, title = "到期时间", onSave, onClear, onClose }: DueDatePopoverProps) {
  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);
  const [dateVal, setDateVal] = useState(todayKey);
  const [timeVal, setTimeVal] = useState("09:00");

  useEffect(() => {
    if (!open) return;
    setDateVal(value ? localDateKey(value, tzOffset) || todayKey : todayKey);
    setTimeVal(value ? localTimeHHMM(value, tzOffset) || "09:00" : "09:00");
  }, [open, value, todayKey, tzOffset]);

  const presets = useMemo(() => [
    { label: "今天", value: todayKey },
    { label: "明天", value: shiftDayKey(todayKey, 1) },
    { label: "一周后", value: shiftDayKey(todayKey, 7) },
  ], [todayKey]);

  const save = () => {
    if (!dateVal) return;
    try {
      onSave(buildLocalIso(dateVal, timeVal || "09:00", tzOffset));
    } catch {
      // Unreachable through native date/time inputs; keep the popover open.
    }
  };

  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom-start"
      label={title}
      role="dialog"
      group={group}
      mobileSheet={{ title }}
      onDismiss={onClose}
    >
      <div className="due-pop">
        <div className="due-pop__head">{title}</div>
        <div className="due-pop__presets" role="group" aria-label="快速选择日期">
          {presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={`due-pop__preset ${dateVal === preset.value ? "is-active" : ""}`}
              onClick={() => setDateVal(preset.value)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="due-pop__fields">
          <label className="due-pop__field">
            <span>日期</span>
            <input type="date" aria-label="到期日期" value={dateVal} onChange={(event) => setDateVal(event.target.value)} />
          </label>
          <label className="due-pop__field">
            <span>时间</span>
            <input type="time" aria-label="到期时间" value={timeVal} onChange={(event) => setTimeVal(event.target.value)} />
          </label>
        </div>
        <div className="due-pop__actions">
          {onClear && value ? (
            <button type="button" className="due-pop__clear" onClick={onClear}>
              移除日期
            </button>
          ) : <span />}
          <button type="button" className="btn btn--primary btn--sm" disabled={!dateVal} onClick={save}>
            保存
          </button>
        </div>
      </div>
    </Popover>
  );
}
