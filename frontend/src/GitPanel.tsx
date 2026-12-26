import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check } from "lucide-react";
import { changed } from "./documents";
import { Dialog } from "./explorer/Dialog";
import { GitChangesTree, staged, type Change } from "./GitChangesTree";
import { gitError, gitPost, gitRequest, worktreeAction, worktreeActions, type Direction, type ReviewedAction, type Snapshot, type Status, type SyncPreview } from "./gitApi";
import "./git.css";

type Action = "commit" | "commit-and-push" | Direction;
type PendingSync = { direction: Direction; preview: SyncPreview };
type Discard = { path: string; review?: ReviewedAction; error?: string };

const selectionLimit = 64;
const defaultMessage = "Update vault";
const unsavedDiscard = "This file has unsaved edits. Save or discard them in the editor first.";

function selectable(change: Change, stagedCount: number) {
  return change.path !== null && !change.conflict &&
    (stagedCount === 0 || (staged(change) && change.worktree === "."));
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
      const state = await gitRequest<Status>("status", { signal: active.signal });
      if (!active.signal.aborted) {
        setStatus(state);
        setError("");
      }
    } catch (error) {
      if (!active.signal.aborted) setError(gitError(error));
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

  return { status, error, refresh, setStatus };
}

export function GitPanel({ beforeAction, onChange, hasUnsavedChanges, onReview }: {
  beforeAction: () => Promise<void>;
  onChange: (deletedPath?: string) => void;
  hasUnsavedChanges: (path: string) => boolean;
  onReview: (path: string) => void;
}) {
  const { status, error: statusError, refresh, setStatus } = useGitStatus();
  const [selected, setSelected] = useState(new Map<string, Snapshot>());
  const [selecting, setSelecting] = useState(false);
  const [commitMessage, setCommitMessage] = useState(defaultMessage);
  const [busy, setBusy] = useState<Action | "prepare-discard" | "restore" | "delete">();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retryPush, setRetryPush] = useState(false);
  const [pendingSync, setPendingSync] = useState<PendingSync>();
  const [discard, setDiscard] = useState<Discard>();
  const selectionRequest = useRef<AbortController | null>(null);
  const running = useRef(false);
  const stagedCount = status?.changes.filter(staged).length ?? 0;
  const hasConflicts = status?.changes.some(change => change.conflict);
  const branchesReady = !!status?.branch && !status.operation && !hasConflicts && !statusError;
  const upstreamReady = branchesReady && !!status?.upstream;
  const canSync = upstreamReady && status.head !== null;
  const eligible = branchesReady
    ? status.changes.flatMap(change => change.path !== null && selectable(change, stagedCount) ? [change.path] : [])
    : [];
  const eligiblePaths = new Set(eligible);
  useEffect(() => () => selectionRequest.current?.abort(), []);

  useEffect(() => {
    if (!status) return;
    const paths = new Set(status.changes.filter(change => selectable(change, stagedCount)).map(change => change.path));
    setSelected(previous => {
      const current = new Map([...previous].filter(([path, snapshot]) => paths.has(path) && snapshot.head === status.head));
      return current.size === previous.size ? previous : current;
    });
  }, [status, stagedCount]);

  function clearSelection() {
    selectionRequest.current?.abort();
    selectionRequest.current = null;
    setSelecting(false);
    setSelected(new Map());
  }

  const chosenChanges = status?.changes.filter(change => change.path !== null && selected.has(change.path)) ?? [];
  const selections = chosenChanges.flatMap(change => {
    if (change.path === null || !eligiblePaths.has(change.path)) return [];
    const token = selected.get(change.path);
    return token?.revision && token.head === status?.head ? [{ path: change.path, revision: token.revision }] : [];
  });
  const effectiveMessage = commitMessage.trim() || defaultMessage;
  const messageBytes = new TextEncoder().encode(effectiveMessage).length;
  const canCommit = !selecting && selections.length > 0 && selections.length === selected.size &&
    (stagedCount === 0 || selections.length === stagedCount) && messageBytes > 0 && messageBytes <= 4096;

  async function selectPaths(paths: string[]) {
    if (!status || selectionRequest.current || running.current || !paths.length ||
      selected.size + paths.length > selectionLimit) return;
    const head = status.head;
    const controller = new AbortController();
    selectionRequest.current = controller;
    setSelecting(true);
    setError("");
    setSelected(previous => {
      const next = new Map(previous);
      for (const path of paths) next.set(path, { head, revision: null });
      return next;
    });
    const snapshots = new Map<string, Snapshot>();
    let pathInProgress = "";
    try {
      // The backend serializes Git requests. Keep the existing selection if any new token fails.
      for (const path of paths) {
        pathInProgress = path;
        const query = new URLSearchParams({ path, snapshot_only: "true" });
        const token = await gitRequest<Snapshot>(`diff?${query}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!token.revision || token.head !== head) throw new Error("The file changed. Select it again.");
        snapshots.set(path, token);
      }
      setSelected(previous => new Map([...previous].map(([path, token]) => [path, snapshots.get(path) ?? token])));
    } catch (error) {
      if (controller.signal.aborted) return;
      setSelected(previous => {
        const next = new Map(previous);
        for (const path of paths) next.delete(path);
        return next;
      });
      setError(`${pathInProgress}: ${gitError(error)}`);
    } finally {
      if (selectionRequest.current === controller) {
        selectionRequest.current = null;
        setSelecting(false);
      }
    }
  }

  function select(path: string, checked: boolean) {
    if (checked) {
      if (eligiblePaths.has(path) && !selected.has(path)) void selectPaths([path]);
    } else {
      setSelected(previous => {
        const next = new Map(previous);
        next.delete(path);
        return next;
      });
    }
  }

  async function run(action: Action, confirmation?: PendingSync) {
    if (running.current || !status || selecting) return;
    running.current = true;
    setPendingSync(undefined);
    setDiscard(undefined);
    setBusy(action);
    setError("");
    setNotice("");
    let pushAfterCommit = action === "push" && retryPush;
    let overlapReview: PendingSync | undefined;
    let committedHead: string | null | undefined;
    try {
      if (action === "commit" || action === "commit-and-push") {
        try {
          await beforeAction();
        } catch (error) {
          throw new Error(`Pending edits could not be saved: ${gitError(error)}`);
        }
        try {
          const committed = await gitPost<Status>("commit", {
            head: status.head,
            message: effectiveMessage,
            selections,
            retry_staged: stagedCount > 0,
          });
          committedHead = committed.head;
        } finally {
          clearSelection();
          onChange();
        }
        setCommitMessage(defaultMessage);
        if (action === "commit") {
          setNotice("Commit created.");
          return;
        }
        pushAfterCommit = true;
        setRetryPush(true);
        setBusy("push");
      }

      const direction = action === "pull" ? "pull" : "push";
      const preview = confirmation?.preview ?? await gitPost<SyncPreview>("sync-preview", { direction });
      if (action === "commit-and-push" && preview.head !== committedHead) {
        throw new Error("The local branch changed after the commit. Review it before retrying Push.");
      }
      if (!confirmation && preview.overlaps.length) {
        overlapReview = { direction, preview };
        return;
      }
      const query = new URLSearchParams({ head: preview.head, upstream: preview.upstream });
      try {
        await gitPost<Status>(`${direction}?${query}`);
      } finally {
        if (direction === "pull") {
          clearSelection();
          onChange();
        } else {
          changed();
        }
      }
      if (direction === "push") setRetryPush(false);
      setNotice(pushAfterCommit ? "Commit created and pushed." : direction === "pull" ? "Pull complete." : "Push complete.");
    } catch (error) {
      setError(pushAfterCommit ? `Commit created, but push failed: ${gitError(error)}` : gitError(error));
    } finally {
      await refresh();
      running.current = false;
      setBusy(undefined);
      setPendingSync(overlapReview);
    }
  }

  function cancelSync() {
    if (pendingSync?.direction === "push" && retryPush) setNotice("Commit created. Push canceled.");
    setPendingSync(undefined);
  }

  async function prepareDiscard(path: string) {
    if (!branchesReady || running.current || selectionRequest.current) return;
    const action = worktreeAction(status.head,status.changes.find(change => change.path === path));
    if (!action) return;
    const head = status.head;
    if (discard?.path === path && discard.review) {
      setDiscard(undefined);
      return;
    }
    if (hasUnsavedChanges(path)) {
      setDiscard({ path, error: unsavedDiscard });
      return;
    }
    running.current = true;
    setDiscard({ path });
    setBusy("prepare-discard");
    setError("");
    setNotice("");
    try {
      const query = new URLSearchParams({ path, snapshot_only: "true" });
      const snapshot = await gitRequest<Snapshot>(`diff?${query}`);
      if (snapshot.head !== head || !snapshot.revision) {
        throw new Error("The file or Git status changed. Review it and try again.");
      }
      setDiscard({ path, review:{action,token:{path,head,revision:snapshot.revision}} });
    } catch (error) {
      setDiscard(undefined);
      setError(`${path}: ${gitError(error)}`);
      await refresh();
    } finally {
      running.current = false;
      setBusy(undefined);
    }
  }

  async function applyWorktreeAction(path: string) {
    const review = discard?.review;
    if (review?.token.path !== path || running.current || selectionRequest.current) return;
    const {action,token} = review;
    if (hasUnsavedChanges(path)) {
      setDiscard({ path, error: unsavedDiscard });
      return;
    }
    if (!branchesReady || status.head !== token.head ||
      worktreeAction(status.head,status.changes.find(change=>change.path === path)) !== action) {
      setDiscard({ path, error: "Git status changed. Review the file and try again." });
      return;
    }
    running.current = true;
    setBusy(action === "delete" ? "delete" : "restore");
    setDiscard(undefined);
    setError("");
    setNotice("");
    try {
      setStatus(await gitPost<Status>(worktreeActions[action].endpoint,token));
      setSelected(previous => {
        const next = new Map(previous);
        next.delete(path);
        return next;
      });
      onChange(action === "delete" ? path : undefined);
      setNotice(`${worktreeActions[action].success} ${path}`);
    } catch (error) {
      setError(`${path}: ${gitError(error)}`);
    } finally {
      await refresh();
      running.current = false;
      setBusy(undefined);
    }
  }

  const actionDisabled = !!busy || selecting || !!pendingSync;
  const canSelectAll = eligible.length > 0 && eligible.length <= selectionLimit && selected.size < eligible.length;
  const syncLabel = pendingSync?.direction === "pull" ? "Confirm Pull" : "Confirm Push";
  const winner = pendingSync?.direction === "pull" ? "Upstream" : "Local";

  return (
    <section className="pkm-git-panel" aria-label="Git review">
      <div className="pkm-git-controls" role="group" aria-label="Git actions">
        <button type="button" disabled={actionDisabled || !canSync}
          title="Bring in GitHub changes. Upstream wins where both sides changed a file."
          onClick={() => void run("pull")}><ArrowDown size={16} aria-hidden="true" />Pull</button>
        <button type="button" disabled={actionDisabled || !canSync}
          title="Send committed changes. Local wins where both sides changed a file."
          onClick={() => void run("push")}><ArrowUp size={16} aria-hidden="true" />Push</button>
        <button type="submit" form="pkm-git-commit" disabled={actionDisabled || !canCommit}>
          <Check size={16} aria-hidden="true" />Commit
        </button>
        <button type="button" className="pkm-git-commit-action" disabled={actionDisabled || !canCommit || !upstreamReady}
          onClick={() => void run("commit-and-push")}><ArrowUp size={16} aria-hidden="true" />Commit &amp; Push</button>
      </div>
      {statusError && <p role="alert" className="pkm-git-error">{statusError}</p>}
      {status && <>
        {status.upstream && status.ahead != null && <p className="pkm-git-note">
          Known upstream · {status.ahead} ahead · {status.behind} behind
        </p>}
        <form id="pkm-git-commit" className="pkm-git-commit" onSubmit={event => {
          event.preventDefault();
          if (canCommit && !actionDisabled) void run("commit");
        }}>
          <label htmlFor="pkm-commit-message">Commit message</label>
          <textarea id="pkm-commit-message" rows={3} value={commitMessage} placeholder={defaultMessage} disabled={!!busy}
            onChange={event => setCommitMessage(event.target.value)} />
          {messageBytes > 4096 && <p className="pkm-git-error">Use a message of at most 4096 bytes.</p>}
        </form>
        {status.operation && <p className="pkm-git-error">{status.operation} in progress. Resolve it in a maintenance session.</p>}
        {hasConflicts && <p className="pkm-git-error">Resolve Git conflicts in a maintenance session before continuing.</p>}
        {!status.changes.length ? <p className="pkm-git-note">Working tree clean.</p> : <>
          {stagedCount > 0 && <p className="pkm-git-note">
            Select every staged file to commit the index. Resolve further edits to staged files in a maintenance session.
          </p>}
          <div className="pkm-git-selection" role="group" aria-label="File selection">
            <button type="button" disabled={actionDisabled || !canSelectAll}
              onClick={() => void selectPaths(eligible.filter(path => !selected.has(path)))}>Select All</button>
            <button type="button" disabled={!!busy || (!selected.size && !selecting)}
              onClick={clearSelection}>Clear selection</button>
          </div>
          {stagedCount > selectionLimit ? <p className="pkm-git-note">
            The staged index exceeds the {selectionLimit}-path commit limit. Split it in a maintenance session.
          </p> : eligible.length > selectionLimit && <p className="pkm-git-note">
            {eligible.length} eligible paths. Select up to {selectionLimit} individually; Select All is unavailable.
          </p>}
          {selecting && <p role="status">Preparing selection…</p>}
          {selected.size === selectionLimit && <p className="pkm-git-note">{selectionLimit}-path selection limit reached.</p>}
          <GitChangesTree changes={status.changes} busy={actionDisabled}
            getRowState={change => {
              const checked = selected.has(change.path);
              const action = branchesReady ? worktreeAction(status.head,change) : undefined;
              return {
                checked,
                selectionDisabled: !checked && (!eligiblePaths.has(change.path) || selected.size >= selectionLimit),
                action,
                confirmDiscard: discard?.path === change.path && !!discard.review && discard.review.action === action,
                discardError: discard?.path === change.path ? discard.error : undefined,
              };
            }}
            onSelect={select} onReview={onReview} onDiscard={prepareDiscard} onConfirmDiscard={applyWorktreeAction}
            onCancelDiscard={() => setDiscard(undefined)} />
        </>}
      </>}
      {busy && <p role="status">{({
        commit: "Committing…", "commit-and-push": "Committing…", pull: "Preparing pull…", push: "Preparing push…",
        "prepare-discard": "Checking file…", restore: "Restoring…", delete: "Deleting…",
      })[busy]}</p>}
      {error && <p role="alert" className="pkm-git-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {retryPush && !pendingSync && <button type="button" disabled={actionDisabled || !canSync}
        onClick={() => void run("push")}>Retry Push</button>}
      {pendingSync && <Dialog labelledBy="pkm-git-sync-title" className="pkm-git-confirm-dialog" onClose={cancelSync}>
        <header className="pkm-dialog-header"><h2 id="pkm-git-sync-title">{syncLabel}</h2></header>
        <div className="pkm-git-dialog-body">
          <p>Both sides changed these paths. {winner} wins on each path listed below.</p>
          <ul className="pkm-git-overlaps">
            {pendingSync.preview.overlaps.map(({ path, deleted }) => <li key={path}>
              <span>{path}</span> <strong>{deleted ? `· ${winner} deletes this file` : `· ${winner} version`}</strong>
            </li>)}
          </ul>
        </div>
        <footer className="pkm-dialog-actions pkm-git-dialog-footer">
          <button type="button" data-initial-focus onClick={cancelSync}>Cancel</button>
          <button type="button" className="pkm-primary-button"
            onClick={() => void run(pendingSync.direction, pendingSync)}>{syncLabel}</button>
        </footer>
      </Dialog>}
    </section>
  );
}
