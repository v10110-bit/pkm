import { useEffect, useRef, useState } from "react";
import { changed, problem, type DocumentBuffer } from "./documents";

type Action = "publish" | "pull";
type PublishResult = { outcome: "published" | "up_to_date" | "push_pending"; message?: string };

export function useDrawingSync(doc: DocumentBuffer) {
  const [busy, setBusy] = useState<Action>();
  const [feedback, setFeedback] = useState<{ text: string; warning?: boolean }>();
  const [pushPending, setPushPending] = useState(false);
  const running = useRef(false);

  useEffect(() => {
    if (!feedback || feedback.warning) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function run(action: Action) {
    if (running.current || !doc.revision) return;
    if (action === "pull" && doc.dirty) {
      setFeedback({ text: "Pull paused. Save and publish this drawing first; your edits were kept.", warning: true });
      return;
    }

    running.current = true;
    setBusy(action);
    setFeedback(undefined);
    try {
      if (action === "publish") await doc.flush();
      const response = await fetch(`/api/git/${action === "publish" ? "publish-drawing" : "pull"}`, {
        method: "POST",
        headers: { "X-PKM": "1", ...(action === "publish" ? { "Content-Type": "application/json" } : {}) },
        body: action === "publish" ? JSON.stringify({ path: doc.path, revision: doc.revision }) : undefined,
      });
      if (!response.ok) throw await problem(response);
      changed();

      if (action === "publish") {
        const result: PublishResult = await response.json();
        setPushPending(result.outcome === "push_pending");
        setFeedback(result.outcome === "push_pending"
          ? { text: `Committed locally; push not confirmed.${result.message ? ` ${result.message}` : ""}`, warning: true }
          : { text: result.outcome === "published" ? "Drawing published." : "Drawing is already published." });
      } else {
        const previous = doc.revision;
        await doc.refresh();
        setFeedback(doc.dirty || doc.error
          ? { text: "Pull finished, but the drawing could not reload. Any local edits were kept.", warning: true }
          : { text: doc.revision === previous ? "Pull complete. No new changes to this drawing." : "Drawing updated from the repository." });
      }
    } catch (reason) {
      setFeedback({ text: reason instanceof Error ? reason.message : String(reason), warning: true });
    } finally {
      running.current = false;
      setBusy(undefined);
    }
  }

  return { busy, feedback, pushPending, run, dismiss: () => setFeedback(undefined) };
}
