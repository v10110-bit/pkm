import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import "./auth.css";

type Status = { configured: boolean; setupAvailable: boolean; username: string | null };
type SignedIn = { username: string; recoveryCodes?: string[] };
type Enrollment = { challenge: string; enrollment: { qr: string; secret: string } };
type Session = { id: string; created: number; expires: number; device: string; current: boolean };
type Flow =
  | { kind: "start" }
  | { kind: "verify"; challenge: string; recovery: boolean }
  | ({ kind: "setup" | "recover" } & Enrollment)
  | { kind: "codes"; result: SignedIn };

class AuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

async function request<T>(path: string, method = "GET", data?: object): Promise<T> {
  const headers: Record<string, string> = { "X-PKM": "1" };
  if (data) headers["Content-Type"] = "application/json";
  const response = await fetch(`/api/auth/${path}`, {
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new AuthError(error?.code ?? "", error?.message ?? "The request could not be completed.");
  }
  return response.status === 204 ? undefined as T : response.json();
}

const AuthContext = createContext<() => void>(() => {
  window.dispatchEvent(new Event("pkm:unauthenticated"));
});

function message(error: unknown): string {
  return error instanceof AuthError ? error.message : "The server could not be reached. Please retry.";
}

function fields(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  return (key: string) => String(data.get(key) ?? "");
}

function CodeInput({ recovery = false }: { recovery?: boolean }) {
  return (
    <label>
      {recovery ? "Recovery code" : "Authenticator code"}
      <input
        name="code"
        required
        inputMode={recovery ? "text" : "numeric"}
        autoComplete={recovery ? "off" : "one-time-code"}
        autoCapitalize="none"
        spellCheck={false}
        maxLength={recovery ? 64 : 6}
        pattern={recovery ? undefined : "[0-9]{6}"}
      />
    </label>
  );
}

function Enroll({ data }: { data: Enrollment }) {
  return (
    <div className="pkm-auth-enrollment">
      <p>Scan this QR code with your authenticator app, then enter its six-digit code.</p>
      <img src={data.enrollment.qr} alt="Authenticator enrollment QR code" />
      <details>
        <summary>Enter the setup key manually</summary>
        <code>{data.enrollment.secret}</code>
      </details>
    </div>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <>
      <p>Save these codes somewhere safe. Each works once and they are displayed only here.</p>
      <ul className="pkm-auth-codes">
        {codes.map(code => <li key={code}><code>{code}</code></li>)}
      </ul>
      <button className="pkm-auth-primary" onClick={onDone}>I saved the codes</button>
    </>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [flow, setFlow] = useState<Flow>({ kind: "start" });
  const [hasOpened, setHasOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef(0);
  const signedIn = useRef(false);

  async function check() {
    const id = ++requestId.current;
    try {
      const next = await request<Status>("status");
      if (requestId.current !== id) return;
      if (signedIn.current && !next.username) setFlow({ kind: "start" });
      signedIn.current = Boolean(next.username);
      setStatus(next);
      if (next.username) setHasOpened(true);
    } catch (failure) {
      if (requestId.current === id && !signedIn.current) setError(message(failure));
    }
  }

  useEffect(() => {
    void check();
    const foreground = () => {
      if (!document.hidden && signedIn.current) void check();
    };
    const expired = () => { void check(); };
    window.addEventListener("focus", foreground);
    window.addEventListener("pkm:unauthenticated", expired);
    document.addEventListener("visibilitychange", foreground);
    const timer = window.setInterval(foreground, 60_000);
    return () => {
      ++requestId.current;
      window.removeEventListener("focus", foreground);
      window.removeEventListener("pkm:unauthenticated", expired);
      document.removeEventListener("visibilitychange", foreground);
      window.clearInterval(timer);
    };
  }, []);

  function pass(result: SignedIn) {
    ++requestId.current;
    signedIn.current = true;
    setStatus({ configured: true, setupAvailable: false, username: result.username });
    setFlow({ kind: "start" });
    setHasOpened(true);
  }

  function signOut() {
    ++requestId.current;
    signedIn.current = false;
    setStatus({ configured: true, setupAvailable: false, username: null });
    setFlow({ kind: "start" });
    setError("");
  }

  function complete(result: SignedIn) {
    if (result.recoveryCodes?.length) {
      ++requestId.current;
      setFlow({ kind: "codes", result });
    } else {
      pass(result);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    const read = fields(event);
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (flow.kind === "start") {
        const credentials = { username: read("username"), password: read("password") };
        if (status?.configured) {
          const result = await request<{ challenge: string }>("login", "POST", credentials);
          setFlow({ kind: "verify", challenge: result.challenge, recovery: false });
        } else {
          const result = await request<Enrollment>("setup", "POST", { ...credentials, token: read("token") });
          setFlow({ kind: "setup", ...result });
        }
      } else if (flow.kind === "verify" && flow.recovery) {
        const result = await request<Enrollment>("recover", "POST", { challenge: flow.challenge, code: read("code") });
        setFlow({ kind: "recover", ...result });
      } else if (flow.kind !== "codes") {
        const step = flow.kind === "verify" ? "login" : flow.kind;
        complete(await request<SignedIn>(`${step}/confirm`, "POST", { challenge: flow.challenge, code: read("code") }));
      }
    } catch (failure) {
      setError(message(failure));
      if (failure instanceof AuthError && failure.code === "setup_unavailable") void check();
    } finally {
      setBusy(false);
    }
  }

  function restart() {
    setFlow({ kind: "start" });
    setError("");
  }

  const ready = Boolean(status?.username) && flow.kind !== "codes";
  const isEnrollment = flow.kind === "setup" || flow.kind === "recover";
  const recovery = flow.kind === "verify" && flow.recovery;
  const title = flow.kind === "codes" ? "Recovery codes"
    : isEnrollment ? "Enroll your authenticator"
    : flow.kind === "verify" ? (recovery ? "Recover access" : "Verify your sign-in")
    : status?.configured ? "Sign in"
    : status && !status.setupAvailable ? "Setup unavailable"
    : status ? "Set up owner access" : "Personal knowledge workspace";

  return (
    <AuthContext.Provider value={signOut}>
      {hasOpened && <div className="pkm-auth-workspace" hidden={!ready}>{children}</div>}
      {!ready && (
        <main className="pkm-auth-gate">
          <div className="pkm-auth-card">
            <div className="pkm-auth-brand">PKM</div>
            <h1>{title}</h1>
            {hasOpened && <p>Sign in again to continue. Open edits are kept in this tab.</p>}
            {error && <p className="pkm-auth-error" role="alert">{error}</p>}
            {flow.kind === "codes" && flow.result.recoveryCodes ? (
              <RecoveryCodes codes={flow.result.recoveryCodes} onDone={() => pass(flow.result)} />
            ) : !status ? (
              error ? <button onClick={() => { setError(""); void check(); }}>Retry</button> : <p role="status">Checking access…</p>
            ) : !status.configured && !status.setupAvailable && flow.kind === "start" ? (
              <>
                <p>Ask the operator to configure a setup token, then try again.</p>
                <button onClick={() => { setError(""); void check(); }}>Check again</button>
              </>
            ) : (
              <form key={`${flow.kind}:${recovery}`} onSubmit={submit}>
                <fieldset disabled={busy}>
                  {flow.kind === "start" ? (
                    <>
                      {!status.configured && <label>Setup token<input name="token" type="password" autoComplete="off" maxLength={1024} required /></label>}
                      <label>
                        Username
                        <input
                          name="username"
                          autoComplete="username"
                          autoCapitalize="none"
                          spellCheck={false}
                          maxLength={64}
                          pattern={status.configured ? undefined : "[a-zA-Z0-9._@\\-]+"}
                          required
                        />
                      </label>
                      <label>
                        Password
                        <input name="password" type="password" maxLength={1024} minLength={status.configured ? undefined : 12} autoComplete={status.configured ? "current-password" : "new-password"} required />
                      </label>
                      {!status.configured && <p>Use at least 12 characters for the password.</p>}
                    </>
                  ) : (
                    <>
                      {isEnrollment && <Enroll data={flow} />}
                      {recovery && <p>After entering a recovery code, you will enroll an authenticator again.</p>}
                      <CodeInput recovery={recovery} />
                    </>
                  )}
                  <div className="pkm-auth-actions">
                    <button className="pkm-auth-primary" type="submit">{busy ? "Working…" : "Continue"}</button>
                    {flow.kind !== "start" && <button type="button" onClick={restart}>Start over</button>}
                  </div>
                  {flow.kind === "verify" && (
                    <button className="pkm-auth-link" type="button" onClick={() => {
                      setError("");
                      setFlow({ ...flow, recovery: !flow.recovery });
                    }}>
                      {flow.recovery ? "Use authenticator instead" : "Use a recovery code"}
                    </button>
                  )}
                </fieldset>
              </form>
            )}
          </div>
        </main>
      )}
    </AuthContext.Provider>
  );
}

const actions = {
  password: "Change password",
  "recovery-codes": "Replace recovery codes",
  authenticator: "Replace authenticator",
} as const;
type Action = keyof typeof actions;

const formatDate = (seconds: number) => new Date(seconds * 1000).toLocaleString();

export function Account({ onClose }: { onClose: () => void }) {
  const signOut = useContext(AuthContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const alive = useRef(false);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const node = dialog.current;
    alive.current = true;
    node?.showModal();
    void loadSessions();
    return () => {
      alive.current = false;
      node?.close();
    };
  }, []);

  useEffect(() => {
    if (dialog.current && !dialog.current.closest("[hidden]")) return;
    // Close the dialog's top layer when an expired session hides the workspace.
    dialog.current?.close();
    onClose();
  });

  async function loadSessions() {
    const result = await request<Session[]>("sessions").catch(failure => {
      if (alive.current) report(failure);
      return null;
    });
    if (result && alive.current) setSessions(result);
  }

  function report(failure: unknown) {
    if (failure instanceof AuthError && failure.code === "unauthenticated") {
      signOut();
      onClose();
      return;
    }
    setError(message(failure));
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (!busy && !codes) onClose();
  }

  function cancel() {
    setAction(null);
    setEnrollment(null);
    setError("");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    const read = fields(event);
    if (!action) return;
    void run(async () => {
      if (enrollment) {
        const result = await request<SignedIn>("authenticator/confirm", "POST", { challenge: enrollment.challenge, code: read("code") });
        setCodes(result.recoveryCodes ?? null);
      } else {
        const data = { password: read("password"), code: read("code"), newPassword: read("newPassword") || undefined };
        if (action === "authenticator") {
          setEnrollment(await request<Enrollment>(action, "POST", data));
          return;
        }
        const result = await request<SignedIn>(action, "POST", data);
        if (result.recoveryCodes) setCodes(result.recoveryCodes);
      }
      setNotice(`${action === "password" ? "Password updated" : action === "authenticator" ? "Authenticator replaced" : "Recovery codes replaced"}. Other sessions were signed out.`);
      cancel();
      await loadSessions();
    });
  }

  return (
    <dialog
      className="pkm-auth-dialog"
      ref={dialog}
      aria-label="Account and security"
      onCancel={event => { event.preventDefault(); close(); }}
    >
      <header className="pkm-auth-dialog-header">
        <h2>{codes ? "Recovery codes" : action ? actions[action] : "Account and security"}</h2>
        <button type="button" onClick={close} disabled={busy || Boolean(codes)}>Close</button>
      </header>
      {error && <p className="pkm-auth-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {codes ? <RecoveryCodes codes={codes} onDone={() => setCodes(null)} /> : action ? (
        <form onSubmit={submit} key={enrollment ? "confirm" : action}>
          <fieldset disabled={busy}>
            {enrollment ? <Enroll data={enrollment} /> : (
              <>
                <p>Confirm your identity. Completing this change signs out other browsers.</p>
                <label>Current password<input name="password" type="password" autoComplete="current-password" required maxLength={1024} /></label>
                {action === "password" && (
                  <label>New password (at least 12 characters)<input name="newPassword" type="password" autoComplete="new-password" required minLength={12} maxLength={1024} /></label>
                )}
              </>
            )}
            <CodeInput />
            <div className="pkm-auth-actions">
              <button className="pkm-auth-primary" type="submit">{busy ? "Working…" : "Continue"}</button>
              <button type="button" onClick={cancel}>Cancel</button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <section aria-label="Credentials" className="pkm-auth-actions">
            {(Object.keys(actions) as Action[]).map(key => (
              <button key={key} type="button" disabled={busy} onClick={() => {
                setAction(key);
                setError("");
                setNotice("");
              }}>{actions[key]}</button>
            ))}
          </section>
          <section>
            <h3>Active sessions</h3>
            {!sessions ? (
              error ? <button type="button" onClick={() => void run(loadSessions)}>Retry</button> : <p role="status">Loading sessions…</p>
            ) : (
              <ul className="pkm-auth-sessions">
                {sessions.map(session => (
                  <li key={session.id}>
                    <div>
                      <strong>{session.current ? "This browser" : "Other browser"}</strong>
                      <span title={session.device}>{session.device}</span>
                      <small>Signed in {formatDate(session.created)} · Expires {formatDate(session.expires)}</small>
                    </div>
                    {!session.current && <button type="button" disabled={busy} onClick={() => void run(async () => {
                      await request(`sessions/${encodeURIComponent(session.id)}`, "DELETE");
                      await loadSessions();
                    })}>Revoke</button>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <div className="pkm-auth-actions">
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              await request("logout", "POST");
              signOut();
              onClose();
            })}>Sign out</button>
          </div>
        </>
      )}
    </dialog>
  );
}
