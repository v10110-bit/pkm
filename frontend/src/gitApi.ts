import { problem } from "./documents";
import type { Change } from "./GitChangesTree";

export type Status = {
  head: string | null;
  branch: string | null;
  upstream: { branch: string } | null;
  ahead: number | null;
  behind: number | null;
  operation: string | null;
  changes: Change[];
};

export type Snapshot = { head: string | null; revision: string | null };
export type Diff = Snapshot & { staged: string; unstaged: string; truncated: boolean };
export type Direction = "pull" | "push";
export type SyncPreview = {
  head: string;
  upstream: string;
  overlaps: { path: string; deleted: boolean }[];
};
export type FileReview = { path: string; head: string | null; revision: string };
export type WorktreeAction = keyof typeof worktreeActions;
export type ReviewedAction = { action: WorktreeAction; token: FileReview };

export const worktreeActions = {
  discard: {
    label: "Discard Changes", question: "Discard this file’s uncommitted changes?",
    confirm: "Discard", endpoint: "restore", success: "Last committed version restored.",
  },
  restore: {
    label: "Restore File", question: "Restore the last committed version?",
    confirm: "Restore", endpoint: "restore", success: "Last committed version restored.",
  },
  delete: {
    label: "Delete File", question: "Permanently delete this untracked file? Git cannot restore it.",
    confirm: "Delete", endpoint: "delete-untracked", success: "Untracked file deleted.",
  },
} as const;

export function worktreeAction(head: string | null, change?: Change): WorktreeAction | undefined {
  if (!change?.path || change.conflict) return;
  if (change.index === "?" && change.path.split("/",1)[0].toLowerCase() !== ".pkm-assets") return "delete";
  if (head && change.index === ".") {
    if (change.worktree === "M") return "discard";
    if (change.worktree === "D") return "restore";
  }
}

export async function gitRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/git/${path}`, { cache: "no-store", ...init });
  if (!response.ok) throw await problem(response);
  return response.json();
}

export function gitPost<T>(path: string, body?: unknown) {
  return gitRequest<T>(path, {
    method: "POST",
    headers: { "X-PKM": "1", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function gitError(error: unknown) {
  return error instanceof Error ? error.message : "The Git request failed.";
}
