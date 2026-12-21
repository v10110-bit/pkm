import { ChevronRight, Folder, FolderOpen } from "lucide-react";
import { basename, displayName, FileIcon, fileLabel } from "./explorer/files";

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
  getRowState: (change: PathChange) => { checked: boolean; selectionDisabled: boolean; active: boolean };
  onSelect: (path: string, checked: boolean) => void;
  onReview: (path: string) => void;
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
        const { checked, selectionDisabled, active } = controls.getRowState(change);
        const label = changeLabel(change);
        return (
          <li key={`file:${path}`} className="pkm-git-file-row">
            <input type="checkbox" aria-label={`Include ${path}`} checked={checked}
              disabled={controls.busy || selectionDisabled}
              onChange={event => controls.onSelect(path, event.currentTarget.checked)} />
            <button type="button" title={`Review ${path}`} aria-label={`${fileLabel(path)}, ${label}`}
              aria-pressed={active} disabled={controls.busy} onClick={() => controls.onReview(path)}>
              <FileIcon path={path} />
              <span>{displayName(path)}<small>{label}</small></span>
            </button>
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
