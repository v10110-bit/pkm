import { ChevronRight, Folder, FolderOpen, Trash2, Undo2 } from "lucide-react";
import { basename, displayName, FileIcon } from "./explorer/files";
import { worktreeActions, type WorktreeAction } from "./gitApi";

export type Change = {
  path: string | null;
  index: string;
  worktree: string;
  conflict: boolean;
};

type PathChange = Change & { path: string };

type TreeProps = {
  changes: readonly Change[];
  busy: boolean;
  getRowState: (change: PathChange) => {
    checked: boolean;
    selectionDisabled: boolean;
    action?: WorktreeAction;
    confirmDiscard: boolean;
    discardError?: string;
  };
  onSelect: (path: string, checked: boolean) => void;
  onReview: (path: string) => void;
  onDiscard: (path: string) => void;
  onConfirmDiscard: (path: string) => void;
  onCancelDiscard: () => void;
};

type Branch = {
  folders: Map<string, Branch>;
  files: PathChange[];
};

const sortName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function branch(): Branch {
  return { folders: new Map(), files: [] };
}

export function staged(change: Change) {
  return change.index !== "." && change.index !== "?";
}

function changeLabel(change: Change) {
  if (change.conflict) return "Conflict";
  if (change.index === "?") return "Untracked";
  const code = change.worktree === "." ? change.index : change.worktree;
  const kind = code === "D" ? "Deleted" : code === "A" ? "Added" : code === "T" ? "Type changed" : "Modified";
  if (staged(change) && change.worktree !== ".") return `${kind} · staged + worktree`;
  return staged(change) ? `${kind} · staged` : kind;
}

export function GitChangesTree({ changes, ...controls }: TreeProps) {
  const root = branch();
  const unsupported: Change[] = [];
  for (const change of changes) {
    const { path } = change;
    if (path === null) {
      unsupported.push(change);
      continue;
    }

    const folders = path.split("/");
    folders.pop();
    let parent = root;
    for (const name of folders) {
      let folder = parent.folders.get(name);
      if (!folder) {
        folder = branch();
        parent.folders.set(name, folder);
      }
      parent = folder;
    }
    parent.files.push({ ...change, path });
  }

  function rows({ folders, files }: Branch) {
    return <>
      {[...folders].sort(([a], [b]) => sortName.compare(a, b)).map(([name, folder]) => (
        <li key={`folder:${name}`}>
          <details open>
            <summary aria-label={`${name}, folder`}>
              <ChevronRight className="pkm-tree-chevron" size={13} aria-hidden />
              <Folder size={16} strokeWidth={1.75} className="pkm-folder-icon pkm-git-folder-closed" aria-hidden />
              <FolderOpen size={16} strokeWidth={1.75} className="pkm-folder-icon pkm-git-folder-open" aria-hidden />
              <span>{name}</span>
            </summary>
            <ul>{rows(folder)}</ul>
          </details>
        </li>
      ))}
      {files.sort((a, b) => sortName.compare(basename(a.path), basename(b.path))).map(change => {
        const { path } = change;
        const { checked, selectionDisabled, action, confirmDiscard, discardError } = controls.getRowState(change);
        const label = changeLabel(change);
        const controlsCopy = action ? worktreeActions[action] : undefined;
        const ActionIcon = action === "delete" ? Trash2 : Undo2;
        const confirmationId = `pkm-git-discard-${encodeURIComponent(path)}`;
        function focusFileAction(button: HTMLButtonElement) {
          button.closest("li")?.querySelector<HTMLButtonElement>(
            action ? ".pkm-git-discard" : ".pkm-git-review-file"
          )?.focus();
        }
        return (
          <li key={`file:${path}`}>
            <div className="pkm-git-file-row">
              <input type="checkbox" aria-label={`Include ${path}`} checked={checked}
                disabled={controls.busy || selectionDisabled}
                onChange={event => controls.onSelect(path, event.currentTarget.checked)} />
              <button type="button" className="pkm-git-review-file" title={path}
                aria-label={`Review ${path}, ${label}`}
                disabled={controls.busy} onClick={() => controls.onReview(path)}>
                <FileIcon path={path} />
                <span>{displayName(path)}<small>{label}</small></span>
              </button>
              {controlsCopy && <button type="button" className="pkm-git-discard" title={controlsCopy.label}
                aria-label={`${controlsCopy.label}${action === "discard" ? " to" : ""} ${path}`} aria-expanded={confirmDiscard}
                aria-controls={confirmDiscard ? confirmationId : undefined} aria-disabled={controls.busy}
                onClick={() => { if (!controls.busy) controls.onDiscard(path); }}>
                <ActionIcon size={16} aria-hidden />
              </button>}
            </div>
            {confirmDiscard && controlsCopy && <div id={confirmationId} className="pkm-git-discard-confirm">
              <p role="status">{controlsCopy.question}</p>
              <div className="pkm-git-discard-actions">
                <button type="button" aria-label={`Cancel ${controlsCopy.confirm.toLowerCase()} ${path}`}
                  onClick={event => {
                    focusFileAction(event.currentTarget);
                    controls.onCancelDiscard();
                  }}>Cancel</button>
                <button type="button" className="pkm-git-discard-confirm-action"
                  aria-label={`Confirm ${controlsCopy.confirm} ${path}`}
                  disabled={controls.busy}
                  onClick={event => {
                    focusFileAction(event.currentTarget);
                    controls.onConfirmDiscard(path);
                  }}>{controlsCopy.confirm}</button>
              </div>
            </div>}
            {discardError && <p role="alert" className="pkm-git-error">{path}: {discardError}</p>}
          </li>
        );
      })}
    </>;
  }

  return (
    <ul className="pkm-git-paths" aria-label="Changed files">
      {rows(root)}
      {unsupported.map((change, index) => (
        <li className="pkm-git-unsupported" key={`unsupported:${index}`}>
          Unsupported Git path<small>{changeLabel(change)}</small>
        </li>
      ))}
    </ul>
  );
}
