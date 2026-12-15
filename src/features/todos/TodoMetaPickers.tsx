import { Check, FolderKanban, Grid2x2, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { Popover } from "../../components/Popover";
import { TODO_PROJECT_MAX_LENGTH, TODO_QUADRANT_OPTIONS, type TodoQuadrant } from "../../core/todos";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";

/** The projects a todo is filed under. The list is set up in the project
 *  panel; a row only picks one of them, never types a new one. */
export function TodoProjectPicker({
  open,
  anchor,
  group,
  value,
  projects,
  onSave,
  onManage,
  onClose,
}: {
  open: boolean;
  anchor: AnchorRect | null;
  group: string;
  value: string | null;
  projects: readonly string[];
  onSave(project: string | null): void;
  onManage(): void;
  onClose(): void;
}) {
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
        {projects.length ? (
          <div className="todo-meta-pop__options todo-meta-pop__options--list" role="group" aria-label="项目">
            {projects.map((project) => (
              <button
                key={project}
                type="button"
                className={`todo-meta-pop__option ${project === value ? "is-selected" : ""}`}
                aria-pressed={project === value}
                onClick={() => onSave(project)}
              >
                <FolderKanban size={12} aria-hidden="true" />
                <span>{project}</span>
                {project === value ? <Check size={12} aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        ) : (
          <p className="todo-meta-pop__hint">还没有项目，先在「管理项目」里添加。</p>
        )}
        <div className="todo-meta-pop__actions">
          {value ? (
            <button type="button" className="todo-meta-pop__clear" onClick={() => onSave(null)}>
              移出项目
            </button>
          ) : <span />}
          <button
            type="button"
            className="todo-meta-pop__manage"
            onClick={() => {
              onClose();
              onManage();
            }}
          >
            管理项目…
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

/** The person's project list: add a project ahead of time, rename one (its
 *  todos follow), or remove one (its todos become unfiled). */
export function TodoProjectManager({
  open,
  projects,
  counts,
  busy,
  onAdd,
  onRename,
  onRemove,
  onClose,
}: {
  open: boolean;
  projects: readonly string[];
  counts: Readonly<Record<string, number>>;
  busy: boolean;
  onAdd(name: string): Promise<boolean>;
  onRename(from: string, to: string): Promise<boolean>;
  onRemove(name: string): Promise<boolean>;
  onClose(): void;
}) {
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) return;
    setDraft("");
    setEditing(null);
    setEditDraft("");
    setError("");
  }, [open]);

  const submitAdd = async () => {
    const name = draft.trim().slice(0, TODO_PROJECT_MAX_LENGTH);
    if (!name) return;
    if (projects.includes(name)) {
      setError("项目已存在。");
      return;
    }
    setError("");
    if (await onAdd(name)) setDraft("");
  };

  const submitRename = async () => {
    if (!editing) return;
    const next = editDraft.trim().slice(0, TODO_PROJECT_MAX_LENGTH);
    if (!next || next === editing) {
      setEditing(null);
      return;
    }
    if (projects.includes(next)) {
      setError("已存在同名项目。");
      return;
    }
    if (await onRename(editing, next)) {
      setEditing(null);
      setEditDraft("");
      setError("");
    }
  };

  return (
    <Modal open={open} label="管理项目" className="todo-projects-modal" onClose={onClose}>
      <div className="todo-projects-manager">
        <header className="todo-projects-manager__head">
          <h2 className="todo-projects-manager__title">管理项目</h2>
          <button type="button" className="icon-btn icon-btn--sm" aria-label="关闭管理项目" onClick={onClose}>
            <X size={14} />
          </button>
        </header>
        <p className="todo-projects-manager__hint">先在这里把项目建好；待办行里只需选择项目，再拖入四象限。</p>
        {projects.length ? (
          <ul className="todo-projects-manager__list">
            {projects.map((project) => (
              <li key={project} className="todo-projects-manager__row">
                {editing === project ? (
                  <>
                    <input
                      className="todo-meta-pop__input todo-projects-manager__input"
                      aria-label={`重命名项目 ${project}`}
                      value={editDraft}
                      maxLength={TODO_PROJECT_MAX_LENGTH}
                      autoFocus
                      disabled={busy}
                      onChange={(event) => {
                        setEditDraft(event.target.value);
                        setError("");
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void submitRename();
                        } else if (event.key === "Escape") {
                          setEditing(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label={`保存项目名 ${project}`}
                      disabled={busy}
                      onClick={() => void submitRename()}
                    >
                      <Check size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label={`取消重命名 ${project}`}
                      disabled={busy}
                      onClick={() => setEditing(null)}
                    >
                      <X size={13} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="todo-projects-manager__name">
                      <FolderKanban size={13} aria-hidden="true" />
                      <span>{project}</span>
                    </span>
                    <span className="todo-projects-manager__count" title="进行中的待办数">{counts[project] ?? 0}</span>
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label={`重命名项目 ${project}`}
                      title="重命名项目，已归档的待办一起改名"
                      disabled={busy}
                      onClick={() => {
                        setEditing(project);
                        setEditDraft(project);
                        setError("");
                      }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label={`删除项目 ${project}`}
                      title="删除项目，其待办转为未分项目"
                      disabled={busy}
                      onClick={() => void onRemove(project)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="todo-projects-manager__empty">还没有项目，添加第一个项目吧。</p>
        )}
        {error ? <p className="todo-projects-manager__error" role="alert">{error}</p> : null}
        <form
          className="todo-projects-manager__add"
          onSubmit={(event) => {
            event.preventDefault();
            void submitAdd();
          }}
        >
          <input
            className="todo-meta-pop__input todo-projects-manager__input"
            aria-label="新项目名称"
            placeholder="新增项目，例如「产品发布」"
            value={draft}
            maxLength={TODO_PROJECT_MAX_LENGTH}
            disabled={busy}
            onChange={(event) => {
              setDraft(event.target.value);
              setError("");
            }}
          />
          <button type="submit" className="btn btn--primary btn--sm" disabled={busy || !draft.trim()}>
            <Plus size={13} aria-hidden="true" />
            <span>添加</span>
          </button>
        </form>
      </div>
    </Modal>
  );
}
