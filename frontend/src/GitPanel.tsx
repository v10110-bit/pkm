import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check } from "lucide-react";
import { changed, problem } from "./documents";
import { GitChangesTree, staged, type Change } from "./GitChangesTree";
import "./git.css";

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

type Action = "commit" | "pull" | "push";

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
      setNotice({ commit: "Commit created.", pull: "Pull complete.", push: "Push complete." }[action]);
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
      <div className="pkm-git-controls" role="group" aria-label="Git actions">
        <button type="button" disabled={!!busy || !status?.upstream || !branchesReady || status.head === null || status.changes.length !== 0}
          title={status?.changes.length ? "Pull requires a clean working tree and index" : "Fetch and fast-forward"}
          onClick={() => void run("pull")}><ArrowDown size={16} aria-hidden="true" />Pull</button>
        <button type="button" disabled={!!busy || !status?.upstream || !branchesReady || status.head === null}
          title="Push local commits to origin" onClick={() => void run("push")}><ArrowUp size={16} aria-hidden="true" />Push</button>
        <button type="submit" form="pkm-git-commit" className="pkm-git-commit-action" disabled={!!busy || !canCommit}>
          <Check size={16} aria-hidden="true" />Commit
        </button>
      </div>
      {statusError && <p role="alert" className="pkm-git-error">{statusError}</p>}
      {status && <>
        {status.upstream && status.ahead != null && <p className="pkm-git-note">
          Known upstream · {status.ahead} ahead · {status.behind} behind
        </p>}
        {!!status.changes.length && <form id="pkm-git-commit" className="pkm-git-commit" onSubmit={event => {
          event.preventDefault();
          if (canCommit) void run("commit");
        }}>
          <label htmlFor="pkm-commit-message">Commit message</label>
          <textarea id="pkm-commit-message" rows={3} value={commitMessage} disabled={!!busy}
            onChange={event => setCommitMessage(event.target.value)} />
          {messageBytes > 4096 && <p className="pkm-git-error">Use a message of at most 4096 bytes.</p>}
          {selections.length > 64 && <p className="pkm-git-error">Select at most 64 paths per commit.</p>}
        </form>}
        {status.operation && <p className="pkm-git-error">{status.operation} in progress. Resolve it in a maintenance session.</p>}
        {hasConflicts && <p className="pkm-git-error">Resolve Git conflicts in a maintenance session before continuing.</p>}
        {!status.changes.length ? <p className="pkm-git-note">Working tree clean.</p> : <>
          {stagedCount > 0 && <p className="pkm-git-note">
            The index already has staged changes. To commit it, review and select every staged path. Resolve any further edits to staged paths in a maintenance session.
          </p>}
          <GitChangesTree changes={status.changes} busy={!!busy} onReview={showDiff}
            getRowState={change => {
              const eligible = tokens.get(change.path)?.head === status.head && canSelect(change);
              return {
                checked: eligible && selected.has(change.path),
                selectionDisabled: !eligible,
                active: preview?.path === change.path,
              };
            }}
            onSelect={(path, checked) => setSelected(previous => {
              const next = new Set(previous);
              if (checked) next.add(path);
              else next.delete(path);
              return next;
            })} />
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
      </>}
      {busy && <p role="status">{({ commit: "Committing…", pull: "Pulling…", push: "Pushing…" })[busy]}</p>}
      {error && <p role="alert" className="pkm-git-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
