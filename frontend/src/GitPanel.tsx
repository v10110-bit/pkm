import { useCallback, useEffect, useRef, useState } from "react";
import { GitBranch } from "lucide-react";
import { changed, problem } from "./documents";
import "./git.css";

type Change = {
  path: string | null;
  index: string;
  worktree: string;
  conflict: boolean;
};

type Status = {
  head: string | null;
  branch: string | null;
  upstream: { branch: string } | null;
  ahead: number | null;
  behind: number | null;
  operation: string | null;
  changes: Change[];
};

type Review = {
  head: string | null;
  revision: string | null;
  staged: string;
  unstaged: string;
  truncated: boolean;
};

type Action = "commit" | "fetch" | "pull" | "push";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/git/${path}`, { cache: "no-store", ...init });
  if (!response.ok) throw await problem(response);
  return response.json();
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "The Git request failed.";
}

function useGitStatus() {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    controller.current?.abort();
    const active = new AbortController();
    controller.current = active;
    try {
      const state = await request<Status>("status", { signal: active.signal });
      if (!active.signal.aborted) {
        setStatus(state);
        setError("");
      }
    } catch (error) {
      if (!active.signal.aborted) setError(message(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 120);
    };
    window.addEventListener("pkm:changed", schedule);
    return () => {
      controller.current?.abort();
      window.clearTimeout(timer);
      window.removeEventListener("pkm:changed", schedule);
    };
  }, [refresh]);

  return { status, error, refresh };
}

function staged(change: Change) {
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

export function GitIndicator({ onClick }: { onClick: () => void }) {
  const { status, error } = useGitStatus();
  const branch = status ? status.branch ?? "Detached HEAD" : "Git";
  const count = status?.changes.length;
  return (
    <button className="pkm-git-indicator" type="button" onClick={onClick} title={error || "Open Git review"}>
      <GitBranch size={15} aria-hidden="true" />
      <span>{branch}</span>
      {error ? <small role="alert">Status failed</small> :
        status?.changes.some(change=>change.conflict) ? <small>Conflict</small> :
        count !== undefined && <small>{count ? `${count} changed` : "Clean"}</small>}
      {status?.ahead != null && status.ahead > 0 && <small aria-label={`${status.ahead} ahead`}>↑{status.ahead}</small>}
      {status?.behind != null && status.behind > 0 && <small aria-label={`${status.behind} behind`}>↓{status.behind}</small>}
    </button>
  );
}

export function GitPanel({ beforeAction, onChange }: { beforeAction: () => Promise<void>; onChange: () => void }) {
  const { status, error: statusError, refresh } = useGitStatus();
  const [tokens, setTokens] = useState(new Map<string, { head: string | null; revision: string }>());
  const [selected, setSelected] = useState(new Set<string>());
  const [preview, setPreview] = useState<{ path: string; review: Review | null }>();
  const [commitMessage, setCommitMessage] = useState("");
  const [busy, setBusy] = useState<Action>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const diffRequest = useRef<AbortController | null>(null);
  const running = useRef(false);
  const stagedCount = status?.changes.filter(staged).length ?? 0;
  const hasConflicts = status?.changes.some(change => change.conflict);
  const branchesReady = !!status?.branch && !status.operation && !hasConflicts && !statusError;

  useEffect(() => () => diffRequest.current?.abort(), []);

  function clearReview() {
    diffRequest.current?.abort();
    setPreview(undefined);
    setTokens(new Map());
    setSelected(new Set());
  }

  function canSelect(change: Change) {
    return branchesReady && !change.conflict &&
      (stagedCount === 0 || (staged(change) && change.worktree === "."));
  }

  const selections = status?.changes.flatMap(change => {
    if (change.path === null || !selected.has(change.path) || !canSelect(change)) return [];
    const token = tokens.get(change.path);
    return token?.head === status.head ? [{ path: change.path, revision: token.revision }] : [];
  }) ?? [];
  const messageBytes = new TextEncoder().encode(commitMessage.trim()).length;
  const canCommit = selections.length > 0 && selections.length <= 64 &&
    (stagedCount === 0 || selections.length === stagedCount) && messageBytes > 0 && messageBytes <= 4096;

  async function showDiff(path: string) {
    diffRequest.current?.abort();
    const controller = new AbortController();
    diffRequest.current = controller;
    setPreview({ path, review: null });
    setError("");
    try {
      const review = await request<Review>(`diff?path=${encodeURIComponent(path)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setPreview({ path, review });
      setTokens(previous => {
        const next = new Map(previous);
        if (review.revision) next.set(path, { head: review.head, revision: review.revision });
        else next.delete(path);
        return next;
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      setPreview(undefined);
      setTokens(previous => {
        const next = new Map(previous);
        next.delete(path);
        return next;
      });
      setError(message(error));
    }
  }

  async function run(action: Action) {
    if (running.current || !status) return;
    running.current = true;
    setBusy(action);
    setError("");
    setNotice("");
    let sent = false;
    const changesCheckout = action === "pull" || action === "commit";
    try {
      if (changesCheckout) {
        try {
          await beforeAction();
        } catch (error) {
          throw new Error(`Pending edits could not be saved: ${message(error)}`);
        }
      }
      sent = true;
      const headers = { "X-PKM": "1", "Content-Type": "application/json" };
      const body = action === "commit" ? JSON.stringify({
        head: status.head,
        message: commitMessage,
        selections,
        retry_staged: stagedCount > 0,
      }) : undefined;
      await request<Status>(action, { method: "POST", headers, body });
      if (action === "commit") setCommitMessage("");
      setNotice({ commit: "Commit created.", fetch: "Upstream fetched.", pull: "Pull complete.", push: "Push complete." }[action]);
    } catch (error) {
      setError(message(error));
    } finally {
      if (sent && changesCheckout) {
        clearReview();
        onChange();
      } else if (sent) {
        changed();
      }
      await refresh();
      running.current = false;
      setBusy(undefined);
    }
  }

  return (
    <section className="pkm-git-panel" aria-label="Git review">
      <header className="pkm-git-heading">
        <GitBranch size={17} aria-hidden="true" />
        <strong>{status ? status.branch ?? "Detached HEAD" : "Git"}</strong>
        <button type="button" disabled={!!busy} onClick={() => { clearReview(); void refresh(); }}>Refresh</button>
      </header>
      {statusError && <p role="alert" className="pkm-git-error">{statusError}</p>}
      {status && <>
        <p className="pkm-git-note">
          {!status.upstream ? "No matching origin upstream configured." : status.ahead == null ?
            `origin/${status.upstream.branch} · Fetch to compare` :
            `Known upstream · ${status.ahead} ahead · ${status.behind} behind`}
        </p>
        {status.head === null && <p className="pkm-git-note">No commits yet. Review changes to create the first commit.</p>}
        <div className="pkm-git-actions">
          <button type="button" disabled={!!busy || !status.upstream || !!statusError} onClick={() => void run("fetch")}>Fetch</button>
          <button type="button" disabled={!!busy || !status.upstream || !branchesReady || status.head === null || status.changes.length !== 0}
            title={status.changes.length ? "Pull requires a clean working tree and index" : "Fetch and fast-forward"}
            onClick={() => void run("pull")}>Pull</button>
          <button type="button" disabled={!!busy || !status.upstream || !branchesReady || status.head === null}
            title="Push local commits to origin" onClick={() => void run("push")}>Push</button>
        </div>
        {status.operation && <p className="pkm-git-error">{status.operation} in progress. Resolve it in a maintenance session.</p>}
        {hasConflicts && <p className="pkm-git-error">Resolve Git conflicts in a maintenance session before continuing.</p>}
        {!status.changes.length ? <p className="pkm-git-note">Working tree clean.</p> : <>
          <p className="pkm-git-note">{stagedCount ?
            "The index already has staged changes. To commit it, review and select every staged path. Resolve any further edits to staged paths in a maintenance session." :
            "Open a diff before selecting its path. For a rename, select both the old and new paths."}</p>
          <ul className="pkm-git-paths">
            {status.changes.map((change, index) => {
              const path = change.path;
              if (path === null) {
                return <li key={`unsupported-${index}`}><span>Unsupported Git path</span><small>{changeLabel(change)}</small></li>;
              }
              const reviewed = tokens.get(path)?.head === status.head;
              return <li key={path}>
                <input type="checkbox" aria-label={`Include ${path}`} checked={reviewed && selected.has(path) && canSelect(change)}
                  disabled={!!busy || !reviewed || !canSelect(change)} onChange={event => {
                    const checked = event.currentTarget.checked;
                    setSelected(previous => {
                      const next = new Set(previous);
                      if (checked) next.add(path);
                      else next.delete(path);
                      return next;
                    });
                  }} />
                <button type="button" title={`Review ${path}`} aria-pressed={preview?.path === path}
                  disabled={!!busy} onClick={() => void showDiff(path)}>
                  <span>{path}</span><small>{changeLabel(change)}</small>
                </button>
              </li>;
            })}
          </ul>
        </>}
        {preview && <section className="pkm-git-diff" aria-label={`Diff for ${preview.path}`}>
          <div className="pkm-git-heading">
            <strong>{preview.path}</strong>
            <button type="button" onClick={() => { diffRequest.current?.abort(); setPreview(undefined); }}>Close</button>
          </div>
          {!preview.review ? <p role="status">Loading diff…</p> : preview.review.head !== status.head ?
            <p className="pkm-git-note">HEAD changed. Open this diff again.</p> : <>
              {preview.review.truncated && <p className="pkm-git-note">Diff exceeds the preview limit; only the beginning is shown.</p>}
              {!!preview.review.staged && <><h4>Staged</h4><pre>{preview.review.staged}</pre></>}
              {!!preview.review.unstaged && <><h4>Working tree</h4><pre>{preview.review.unstaged}</pre></>}
              {!preview.review.staged && !preview.review.unstaged && <p className="pkm-git-note">No textual diff available.</p>}
            </>}
        </section>}
        {!!status.changes.length && <form className="pkm-git-commit" onSubmit={event => {
          event.preventDefault();
          if (canCommit) void run("commit");
        }}>
          <label htmlFor="pkm-commit-message">Commit message</label>
          <textarea id="pkm-commit-message" rows={3} value={commitMessage} disabled={!!busy}
            onChange={event => setCommitMessage(event.target.value)} />
          {messageBytes > 4096 && <p className="pkm-git-error">Use a message of at most 4096 bytes.</p>}
          {selections.length > 64 && <p className="pkm-git-error">Select at most 64 paths per commit.</p>}
          <button type="submit" disabled={!!busy || !canCommit}>
            {stagedCount > 0 ? "Commit reviewed index" : `Commit selected (${selections.length})`}
          </button>
        </form>}
      </>}
      {busy && <p role="status">{({ commit: "Committing…", fetch: "Fetching…", pull: "Pulling…", push: "Pushing…" })[busy]}</p>}
      {error && <p role="alert" className="pkm-git-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
