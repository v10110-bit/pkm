export function readPref<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem("vault:" + name) ?? "null") ?? fallback;
  } catch { return fallback; }
}

export function remember(name: string, value: unknown) {
  try { localStorage.setItem("vault:" + name, JSON.stringify(value)); }
  catch { /* Saving to disk is independent of browser preferences. */ }
}

export const isDrawing = (path: string) => /\.excalidraw$/i.test(path);
export const editable = (path: string) => /\.(md|mmd|mermaid|excalidraw)$/i.test(path);
export const fileUrl = (path: string) => `/api/file?path=${encodeURIComponent(path)}`;
export const changed = () => window.dispatchEvent(new Event("pkm:changed"));

export async function problem(response: Response) {
  if (response.status === 401) window.dispatchEvent(new Event("pkm:unauthenticated"));
  const body = await response.json().catch(() => null);
  return new Error(body?.error || (response.status === 413
    ? "The file or request exceeds PKM’s size limit."
    : `Request failed (${response.status})`));
}

// Each window has its own buffers. Acknowledgements advance only the submitted
// generation, even when a user continues typing while the PUT is in flight.
export class DocumentBuffer {
  value = "";
  revision = "";
  loadId = 0;
  status = "Loading";
  error = "";
  dirty = false;
  conflict = false;
  private generation = 0;
  private read = 0;
  private idle?: number;
  private limit?: number;
  private pending?: Promise<void>;
  private version = 0;
  private listeners = new Set<() => void>();
  constructor(readonly path: string) {}

  snapshot = () => this.version;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private notify() {
    this.version++;
    this.listeners.forEach(fn => fn());
  }
  private stop() {
    clearTimeout(this.idle);
    clearTimeout(this.limit);
    this.limit = undefined;
  }
  private fail(message: string, conflict = false) {
    this.stop();
    this.error = message;
    this.conflict = conflict;
    this.status = conflict ? "Conflict" : this.dirty ? "Save failed" : "Read failed";
    this.notify();
  }
  refresh = async (discard = false) => {
    if (this.pending) return;
    const read = ++this.read;
    const generation = this.generation;
    try {
      const headers = this.revision && !discard ? {"If-None-Match":this.revision} : undefined;
      const response = await fetch(fileUrl(this.path), {cache: "no-store",headers});
      if (read !== this.read || this.pending) return;
      if (response.status === 304) {
        if (!this.dirty && this.error) {
          this.error = "";
          this.status = "Saved";
          this.notify();
        }
        return;
      }
      if (this.dirty && response.status === 404) {
        this.fail("The document has been moved or deleted. Save your changes to a new path.",true);
        return;
      }
      if (!response.ok) throw await problem(response);
      const revision = response.headers.get("etag");
      if (!revision) throw new Error("Missing file revision");
      const value = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(await response.arrayBuffer());
      if (read !== this.read || this.pending) return;
      if (discard && generation !== this.generation) return;
      if (this.dirty && !discard && value !== this.value) {
        if (revision !== this.revision) this.fail("External changes detected. Save a copy before reloading.", true);
        return;
      }
      const external = this.revision && revision !== this.revision && !discard && !this.dirty;
      if (value !== this.value) this.loadId++;
      this.value = value;
      this.revision = revision;
      this.dirty = this.conflict = false;
      this.error = "";
      this.status = external ? "External changes loaded" : "Saved";
      this.notify();
    } catch (e) {
      if (read === this.read && !this.pending && !this.dirty) this.fail(String(e));
    }
  };
  edit = (value: string) => {
    if (this.value === value || !this.revision) return;
    this.value = value;
    this.generation++;
    this.dirty = true;
    if (!this.conflict) {
      this.status = "Unsaved changes";
      clearTimeout(this.idle);
      this.idle = window.setTimeout(this.autosave, 1500);
      this.limit ??= window.setTimeout(this.autosave, 10000);
    }
    this.notify();
  };
  autosave = () => { void this.flush().catch(() => {}); };
  flush = async (): Promise<void> => {
    this.stop();
    while (this.pending) await this.pending;
    if (!this.dirty) return;
    if (this.conflict) throw new Error(`Resolve conflict: ${this.path}`);
    this.pending = this.write().finally(() => { this.pending = undefined; });
    await this.pending;
    if (this.dirty) await this.flush();
  };
  private async write() {
    this.read++;
    const generation = this.generation;
    this.status = "Saving";
    this.error = "";
    this.notify();
    try {
      // Large drawings need more time to upload over a slow connection.
      const uploadTimeout = 30_000 + 2500 * Math.ceil(this.value.length / (1024 * 1024));
      const response = await fetch(fileUrl(this.path), {
        method:"PUT", headers:{"If-Match":this.revision,"X-PKM":"1"},
        body:this.value, signal: AbortSignal.timeout(uploadTimeout),
      });
      if (!response.ok) {
        if ([404,409,412].includes(response.status)) this.conflict = true;
        throw await problem(response);
      }
      const {revision} = await response.json();
      if (!revision) throw new Error("Missing save confirmation");
      this.revision = revision;
      this.dirty = generation !== this.generation;
      this.status = this.dirty ? "Unsaved changes" : "Saved";
      this.notify();
      changed();
    } catch (e) {
      this.fail(String(e), this.conflict);
      throw e;
    }
  }
}
