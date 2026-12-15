import { FolderKanban, Grid2x2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Popover } from "../../components/Popover";
import { TODO_PROJECT_MAX_LENGTH, TODO_QUADRANT_OPTIONS, type TodoQuadrant } from "../../core/todos";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";

/** The project a todo is filed under: free text, with the projects already in
 *  use offered underneath so a name is not typed two slightly different ways. */
export function TodoProjectPicker({
  open,
  anchor,
  group,
  value,
  projects,
  onSave,
  onClose,
}: {
  open: boolean;
  anchor: AnchorRect | null;
  group: string;
  value: string | null;
  projects: readonly string[];
  onSave(project: string | null): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (open) setDraft(value ?? "");
  }, [open, value]);

  const save = () => {
    const trimmed = draft.trim().slice(0, TODO_PROJECT_MAX_LENGTH);
    onSave(trimmed || null);
  };

  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom-end"
      label="设置项目"
      role="dialog"
      group={group}
      mobileSheet={{ title: "设置项目" }}
      onDismiss={onClose}
    >
      <div className="todo-meta-pop">
        <div className="todo-meta-pop__head">所属项目</div>
        <div className="todo-meta-pop__input-row">
          <FolderKanban size={14} aria-hidden="true" />
          <input
            className="todo-meta-pop__input"
            value={draft}
            maxLength={TODO_PROJECT_MAX_LENGTH}
            placeholder="输入项目名，例如「产品发布」"
            aria-label="项目名称"
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                save();
              }
            }}
          />
        </div>
        {projects.length ? (
          <div className="todo-meta-pop__options" role="group" aria-label="已有项目">
            {projects.map((project) => (
              <button
                key={project}
                type="button"
                className={`todo-meta-pop__option ${project === draft.trim() ? "is-selected" : ""}`}
                onClick={() => setDraft(project)}
              >
                <FolderKanban size={12} aria-hidden="true" />
                <span>{project}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="todo-meta-pop__actions">
          {value ? (
            <button type="button" className="todo-meta-pop__clear" onClick={() => onSave(null)}>
              移出项目
            </button>
          ) : <span />}
          <button type="button" className="btn btn--primary btn--sm" onClick={save}>
            保存
          </button>
        </div>
      </div>
    </Popover>
  );
}

/** Which quadrant of importance and urgency a todo is put in. */
export function TodoQuadrantPicker({
  open,
  anchor,
  group,
  value,
  onSave,
  onClose,
}: {
  open: boolean;
  anchor: AnchorRect | null;
  group: string;
  value: TodoQuadrant | null;
  onSave(quadrant: TodoQuadrant | null): void;
  onClose(): void;
}) {
  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom-end"
      label="设置四象限"
      role="dialog"
      group={group}
      mobileSheet={{ title: "设置四象限" }}
      onDismiss={onClose}
    >
      <div className="todo-meta-pop todo-quadrant-pop">
        <div className="todo-meta-pop__head">
          <Grid2x2 size={13} aria-hidden="true" />
          <span>把待办放进四象限</span>
        </div>
        <div className="todo-quadrant-pop__grid" role="group" aria-label="四象限">
          {TODO_QUADRANT_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              data-todo-quadrant={option.id}
              className={`todo-quadrant-pop__cell ${value === option.id ? "is-selected" : ""}`}
              aria-pressed={value === option.id}
              onClick={() => onSave(option.id)}
            >
              <span className="todo-quadrant-pop__label">{option.label}</span>
              <span className="todo-quadrant-pop__hint">{option.hint}</span>
            </button>
          ))}
        </div>
        {value ? (
          <div className="todo-meta-pop__actions">
            <button type="button" className="todo-meta-pop__clear" onClick={() => onSave(null)}>
              移出象限
            </button>
          </div>
        ) : null}
      </div>
    </Popover>
  );
}
