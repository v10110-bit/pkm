import { useEffect, useRef, useState } from "react";
import { FileIcon } from "./explorer/files";
import { gitError, gitPost, gitRequest, worktreeAction, worktreeActions, type Diff, type ReviewedAction, type Status } from "./gitApi";
import "./gitDiff.css";

function Patch({ title, text }: { title: string; text: string }) {
  if (!text) return <section><h3>{title}</h3><p className="pkm-git-note">No changes.</p></section>;
  let inHunk = false;
  return (
    <section>
      <h3>{title}</h3>
      {/^(?:Binary files .* differ|GIT binary patch)$/m.test(text) &&
        <p className="pkm-git-note">Binary change. A text diff is unavailable.</p>}
      <pre className="pkm-git-patch" tabIndex={0} aria-label={`${title} diff`}><code>
        {text.match(/[^\n]*\n|[^\n]+$/g)?.map((line, index) => {
          if (line.startsWith("diff --git ")) inHunk = false;
          if (line.startsWith("@@")) inHunk = true;
          const kind = inHunk && line.startsWith("+") ? "added"
            : inHunk && line.startsWith("-") ? "removed"
            : line.startsWith("@@") || !inHunk ? "header" : undefined;
          return <span key={index} data-kind={kind}>{line}</span>;
        })}
      </code></pre>
    </section>
  );
}

type Review = { diff: Diff; reviewedAction?: ReviewedAction } | { error: string } | { clean: true };

export function GitDiffReview({ path, hasUnsavedChanges, onChange }: {
  path: string;
  hasUnsavedChanges: (path: string) => boolean;
  onChange: (deletedPath?: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{version:number; review:Review}>();
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: string } | { notice: string }>();
  const view = useRef<HTMLElement>(null);

  useEffect(()=>view.current?.focus({preventScroll:true}),[]);

  useEffect(() => {
    const controller = new AbortController();
    const options = {signal:controller.signal};
    async function read():Promise<Review> {
      const state = await gitRequest<Status>("status",options);
      const change = state.changes.find(change=>change.path === path);
      if (!change) return {clean:true};
      const diff = await gitRequest<Diff>(`diff?${new URLSearchParams({path})}`,options);
      const action = state.branch && !state.operation && !state.changes.some(change=>change.conflict)
        ? worktreeAction(state.head,change) : undefined;
      const reviewedAction = action && diff.head === state.head && diff.revision
        ? {action,token:{path,head:state.head,revision:diff.revision}} : undefined;
      return {diff,reviewedAction};
    }
    void read().then(
      review => { if (!controller.signal.aborted) setResult({version,review}); },
      error => { if (!controller.signal.aborted) setResult({version,review:{error:gitError(error)}}); },
    );
    return () => controller.abort();
  }, [path, version]);

  useEffect(()=>{
    let timer:number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(()=>{
        setPending(false);
        setVersion(v=>v+1);
      },120);
    };
    window.addEventListener("pkm:changed",refresh);
    return ()=>{
      window.clearTimeout(timer);
      window.removeEventListener("pkm:changed",refresh);
    };
  },[]);

  const review = result?.version === version ? result.review : undefined;
  const patch = review && "diff" in review ? review : undefined;
  const action = patch?.reviewedAction && worktreeActions[patch.reviewedAction.action];
  function canDiscard() {
    if (!hasUnsavedChanges(path)) return true;
    setFeedback({error:"This file has unsaved edits. Save or discard them in the editor first."});
    return false;
  }
  async function apply({action,token}:ReviewedAction) {
    setPending(false);
    if (busy || !canDiscard()) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await gitPost<Status>(worktreeActions[action].endpoint,token);
      setFeedback({notice:worktreeActions[action].success});
      onChange(action === "delete" ? path : undefined);
    } catch (error) {
      setFeedback({error:gitError(error)});
    } finally {
      setBusy(false);
      setVersion(v=>v+1);
    }
  }

  return (
    <section ref={view} tabIndex={-1} className="pkm-diff-view" aria-label={`Diff for ${path}`}>
      <header className="vault-line">
        <FileIcon path={path}/><span title={path}>{path}</span>
        {action && !pending && <button type="button" disabled={busy}
          onClick={()=>{if (canDiscard()) {setFeedback(undefined);setPending(true);}}}>{action.label}</button>}
      </header>
      {pending && action && <div className="pkm-diff-confirm" role="group" aria-label="Confirm file change">
        <span>{action.question}</span>
        <button type="button" autoFocus onClick={()=>setPending(false)}>Cancel</button>
        <button type="button" onClick={()=>{if (patch?.reviewedAction) void apply(patch.reviewedAction);}}>
          {action.confirm}
        </button>
      </div>}
      <div className="pkm-diff-body">
        {busy && <p role="status">{patch?.reviewedAction?.action === "delete" ? "Deleting…" : "Restoring…"}</p>}
        {feedback && ("error" in feedback
          ? <p role="alert" className="pkm-git-error">{feedback.error}</p>
          : <p role="status">{feedback.notice}</p>)}
        {!review ? <p role="status">Loading diff…</p>
          : "error" in review ? <p role="alert" className="pkm-git-error">{review.error}{" "}
            <button type="button" onClick={()=>setVersion(v=>v+1)}>Retry</button></p>
          : "clean" in review ? <p role="status">No Git changes remain for this file.</p>
          : <>
            {review.diff.truncated && <p role="status" className="pkm-git-note">
              This diff was truncated. Some changes are not shown.
            </p>}
            <Patch title="Staged" text={review.diff.staged} />
            <Patch title="Unstaged" text={review.diff.unstaged} />
          </>}
      </div>
    </section>
  );
}
