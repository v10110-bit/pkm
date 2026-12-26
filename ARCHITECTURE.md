# PKM architecture

One Rust process, one dedicated working tree, and in owner mode one
metadata database. No background synchronization. The initial proposal
was approved for local implementation. See the [roadmap](ROADMAP.md)
for verification scope.

## Implementation notes

- `backend/src/main.rs` currently owns configuration, HTTP composition,
  response headers and errors. The versioned schema and SQLite connection
  live in `auth.rs`. An OS lock on the checkout directory also guards
  against a second server instance. External tools do not honor this lock.
- Frontend feature entries are `src/{Auth,Explorer,Markdown,Drawing,GitPanel}.tsx`;
  `main.tsx` composes them and `documents.ts` owns each window's save state.
  `markdown-it` and DOMPurify render previews. `frontend/tests/` exercises
  built assets against the release binary.
- Browser mutations require exact Origin plus a non-simple `X-PKM: 1`
  header with no cross-origin preflight grants, not a separate CSRF secret.
  The rate limiter counts direct socket peers, so clients behind Caddy
  share the single owner's quota. Sessions expire after 30 days.
- Clone is an operator action (`deploy/clone.sh`), not an HTTP endpoint.
  The untrusted working tree never supplies deployment secrets or remote URLs
  to a browser. Use one origin per checkout. Pending edits stay in RAM;
  recovery actions include retry, download draft and save a separate copy.
  No persistent cache of sensitive drafts is enabled.

The following is the design baseline; the implementation notes above take
precedence over proposed file splits and future hardening work.

```mermaid
flowchart LR
  B[Browsers and independent diagram windows] -->|HTTPS| C[Caddy or existing proxy]
  C --> A[Axum: assets and same-origin API]
  A --> S[(SQLite outside checkout)]
  A --> W[Workspace coordinator]
  W --> F[Dedicated working tree]
  W --> R[Bounded ripgrep search]
  R --> F
  W --> G[Git CLI]
  G --> F
  G <-->|Explicit actions only| H[Private GitHub repository]
  X[External tools and agents] <--> H
```

## Ownership and code layout

| Location | Responsibility |
|---|---|
| `backend/src/main.rs`, `config.rs` | Rust 2024 stable binary, validated paths/origin/limits, tracing, startup and drain |
| `backend/src/http.rs`, `error.rs` | Axum routes, Tower request guards, Serde DTOs, thiserror mapping, static assets |
| `backend/src/auth/`, `db.rs`, `backend/migrations/` | Owner, credentials, sessions, versioned SQLite schema via rusqlite |
| `backend/src/workspace/` | Relative path policy, file kinds, revisions, safe I/O and coordination |
| `backend/src/git.rs`, `search.rs` | Fixed operations over subprocesses, not generic command endpoints |
| `frontend/src/app/`, `api/` | React shell, routes, strict TypeScript HTTP client, session gate, Vite build |
| `frontend/src/workspace/`, `editor/` | Explorer, tabs, preferences, dirty buffers, saves and conflicts |
| `frontend/src/markdown/`, `diagrams/` | CodeMirror 6, preview, links, lazy Mermaid and official Excalidraw React component |
| `frontend/src/auth/`, `git/`, `search/` | Account screens, review panel, quick switcher |
| `deploy/`, `tests/` | Compose, optional Caddy, operational notes and end-to-end fixtures |

Start with modules in one crate and one frontend package. No plugin system,
generic storage layer, shared daemon or global state framework. Add files as
needed. Use local React state and one shared save lifecycle per editable path
per window. Render in the browser. Evaluate markdown-it with raw HTML disabled,
GFM extensions and source-line mapping against fixtures before locking it in.

**Disk** owns bytes, directory structure and local Git history. A document is
a repository-relative path, type and content revision, not a database row.
Renaming changes identity; update local tab prefixes on known moves, report
missing paths elsewhere. No implicit link rewriting. Empty directories are
local only. GitHub owns pushed history, not pending work.

**SQLite** owns a singleton owner, Argon2id password hash, TOTP enrollment and
last accepted time step, hashed session tokens with creation/expiry/revocation
metadata, and schema version. No document contents, authoritative tree,
UI preferences or search index. Use short
transactions; never hold one while hashing passwords or accessing the network.

**Browser** owns live edits and device-local preferences. Version and namespace
localStorage by repository identity and path. Persist layout and camera, not
credentials. Keep large drafts out of localStorage. Scope the dedicated route
`/diagram?path=…` to its own session checks and document fetch; no opener
dependency. Restore camera after scene load. Camera, selection and tool changes
must neither dirty nor rewrite the scene. Retain scene elements, shared
settings and embedded files; reject incompatible saves instead of silently
dropping data. Test round trips with external files.

## HTTP boundary

Same origin, `/api` JSON except bounded binary transfers. Paths travel as data,
not arbitrary server URLs. In owner mode all knowledge routes, including
previews and search, require a full session. Never serve the checkout as a
static directory.

| Boundary | Proposed operations |
|---|---|
| Health | Public minimal liveness; private diagnostics, no paths or secrets |
| Setup/auth | GET status; in owner mode, POST begin/confirm setup, login/challenge, logout, credential changes; list and revoke sessions |
| Workspace | GET directory children, file bytes + strong revision, conditional refresh; POST typed create, upload, move, delete; PUT existing bytes with `If-Match` |
| Discovery | GET bounded file matches, plain-text context and backlink candidates; resolve links relative to source inside root |
| Git | GET local status and bounded diff; POST commit selection, restore one reviewed file, delete one reviewed untracked file, fetch, preview sync, pull, push, or publish the current drawing |

Use stable error codes and safe messages with request IDs. Distinguish
unauthenticated, missing, collision/busy (409), stale (412), too large (413),
missing precondition (428) and throttled (429). No raw subprocess errors,
tokens or document bodies in logs. Authenticated content uses private,
revalidated or no-store responses; do not cache it in a service worker.

## Authentication

`PKM_AUTH_MODE=owner` is the default. Explicit `none` mode skips auth storage
and exposes only the auth status endpoint, with no sign-in or account
management. Same-origin mutation checks and workspace protections remain.
Use `none` only where access is already restricted; anyone who can reach the
app can read and modify the checkout.

In owner mode:

1. Require an operator-provided high-entropy bootstrap secret outside the
   checkout. Fail closed if absent on a fresh instance. No anonymous first
   visitor claim. Expiring setup challenge binds username, password hash and
   pending TOTP secret. Generate the enrollment QR locally.
2. Verify an authenticator code, create the only owner atomically and disable
   setup. No registration and no recovery codes.
   Protect the retrievable TOTP seed with a separately mounted encryption key
   and an established authenticated-encryption library. Back up the key separately.
3. Rate-limit password and second-factor attempts by source and account;
   trust forwarding headers only from the configured proxy. Bound Argon2id
   concurrency and benchmark parameters. Password success grants only a
   short-lived, single-use challenge. Consume a valid TOTP step
   transactionally and reject replay.
4. Issue a fresh random opaque session cookie (`__Host-`, Secure, HttpOnly,
   SameSite=Lax, Path=/, persistent expiry). Check server-side expiry and
   revocation on every protected request. Require exact configured Origin
   and anti-CSRF token for authenticated mutations; protect login/setup
   against cross-origin requests too. No permissive CORS.
5. Logout revokes the session and expires the cookie. List and revoke other
   devices; reauthenticate for credential changes and revoke old sessions.
   Expiry during editing suspends saves, not the buffer.

## Files and saves

Use one application instance as the **only writer** to this checkout. Other
tools use separate clones. A process-local lock cannot exclude a shell editor
between revision check and rename. Stop the app before direct maintenance.

- Validate UTF-8 relative components once. Reject absolute paths, traversal,
  control characters, `.git` at any depth, symlinks, special files and nested
  repositories. Use Linux directory-handle-relative operations with enforced
  beneath-root/no-symlink resolution, including creation and rename. Do not
  rely on string prefixes or canonicalize-then-open. Reject hard-linked files.
  Apply the same exclusions to search, previews, diffs and mutations.
- Read directories on demand. Preserve unsupported and hidden content;
  never recursively delete unseen descendants. Start with empty-folder
  deletion and explicit file deletion with revision confirmation. No
  overwrite on moves or creates. Append a matching suffix once; create
  missing parents safely. Do not normalize existing file bytes on open.
- Bound requests, decoded scene sizes, image dimensions, search results and
  diff output. Check upload extension and actual type; serve with explicit
  MIME and nosniff. No executable uploads or inline repository HTML/SVG.
  Isolate PDF and diagram previews, sanitize generated markup, restrict URLs,
  block arbitrary remote loads and scripts, and test a restrictive CSP.

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Workspace
  participant F as Filesystem
  B->>A: Read path
  A->>F: Read bounded bytes
  A-->>B: Bytes and content hash R
  B->>B: Edit, debounce, snapshot generation N
  B->>A: PUT snapshot, If-Match R
  A->>A: Acquire exclusive workspace guard
  A->>F: Recheck current bytes under guard
  alt Same revision
    A->>F: Write sibling temp, sync, rename, sync parent
    A-->>B: New revision
    B->>B: Mark saved only if N still current
  else Changed or deleted
    A-->>B: Precondition failed
    B->>B: Retain draft and pause autosave
  end
```

Use a strong content digest, not timestamps. Preserve file permissions and
clean up failed temporary writes. Serialize saves per path in the browser;
queue the newest edit behind an in-flight save. Debounce 1.5 s with a 10 s
maximum wait during continuous editing. Flush on manual save and tab switch;
warn before closing dirty work. Do not rely on unload requests for durability.
Keep failed edits in memory and provide retry. Before release, test bounded
browser draft recovery for crashes, quota errors and sensitive local data.

Drawing saves persist immutable image bytes in the checkout’s `.pkm-assets/`
directory before replacing the scene. The scene stores a `pkmAsset` SHA-256
digest in place of each extracted image’s `dataURL`. Reads verify and hydrate
those references without modifying the checkout. The editor and standalone
downloads use embedded image data; the ETag identifies the stored scene.
Managed assets are retained rather than garbage-collected when one scene no
longer references them, since another scene or branch may still need them.

On open, focus/visibility return, explicit refresh or pull, revalidate active
content and invalidate inactive tabs. Ignore stale responses. Reload clean
buffers; compare dirty ones without replacing them. On ambiguous timeout,
re-read and compare to the submitted bytes before retrying. Offer compare,
save as a new path or explicitly discard and reload. For diagrams prefer
both copies; no JSON merge. Never turn a failed update into implicit creation.

## Git and search

```mermaid
flowchart LR
  A[Manual action] --> B[Check session and request]
  B --> C[Exclusive workspace guard]
  C --> D{Preconditions still true?}
  D -->|No| E[Explain and refresh]
  D -->|Yes| F[Bounded Git command]
  F --> G[Re-read status and release]
  G --> H[Refresh tree and revalidate buffers]
```

- Operator fixes the GitHub remote, branch and host keys. Use a dedicated
  repository-scoped SSH key outside the tree. Open only a trusted dedicated
  Git directory; validate root, origin and ownership. Clone on explicit request
  into a new empty destination, never over existing files. Treat tracked
  contents as untrusted even when the checkout metadata is trusted.
- Run fixed argument vectors without a shell, literal paths, controlled
  environment, no prompts, hooks, external diff drivers, arbitrary transports
  or submodule recursion. Reject unexpected config and unsupported checkout
  states. Bound runtime/output, reap children before unlocking, and reconcile
  status after failures. Never expose a general command runner.
- Serialize Git operations with writes. Use short protected reads and reject
  saves as retryable when busy rather than accumulate unbounded request bodies.
  A slow remote may delay saving; start simple and measure. In the initiating
  browser flush pending saves before committing and stop if unsuccessful.
- Show branch, tracked/untracked/deleted files, conflicts and ahead/behind
  against **last fetched** upstream. No auto-fetch. Use machine-readable,
  NUL-delimited paths. Bound binary previews. Selection stays in the browser
  until commit. Recheck HEAD, selected file revisions and deletions under
  lock. Require a clean index initially; stage only selected literal files,
   verify the exact staged set and the snapshot taken at selection, then commit. Include
  both sides of renames. On failure expose staged state and allow explicit
  review/retry; never reset unrelated work.
- Restore a single tracked file only from a reviewed HEAD and unchanged
  worktree revision. Do not remove untracked files or change the index. The
  Git panel does not discard unsaved editor buffers.
- Delete one reviewed untracked regular file only if HEAD and its review
  revision still match. Leave the index, ignored files and managed drawing
  assets alone.
- Fetch updates remote knowledge only. Pull and Push use the common ancestor
  to identify changes by exact path. Preserve receiver-only changes and take
  the sender's complete file (or deletion) when both sides changed it. Use a
  fast-forward when possible; otherwise build a two-parent commit without
  changing the live index. Pull fast-forwards to the result, refusing to
  overwrite drafts or files in the way. Push sends the result without force
  or changes to the local checkout. Neither runs during an unfinished Git
  operation. Unsaved browser drafts are retained independently.
- The Git tab previews overlaps using freshly fetched branch tips and presents
  the sender's outcome for each affected path. A reviewed sync rechecks both
  tips before applying; if either moved, ask for a new preview.
- Dedicated drawing publish uses the saved drawing revision and holds the
  same workspace lock across fetch, selective commit and push. It must not
  send unrelated local commits or force-push. Pull uses the regular
  vault-wide sync and revalidates the open drawing on success.
- Search filenames from bounded traversal and text via cancellable ripgrep
  over allowed text types, literal query by default. No symlink following,
  `.git`, unbounded output or shell interpolation. Validate backlink
  candidates with the same link rules as preview; surface ambiguous targets.

## Runtime and operations

One non-root application image with compiled assets, Rust binary, Git, SSH,
CA roots and ripgrep. Compose mounts `/data/knowledge`, `/data/application`
and separate read-only secrets. Reuse an existing HTTPS proxy or run Caddy
with persistent certificate state. Expose only the proxy publicly. Health
checks, graceful request drain and bounded child shutdown are release gates.

Keep synchronous SQLite, hashing and filesystem work off Tokio workers via
bounded blocking jobs. Keep guards alive through actual job completion even
on request cancellation. Use asynchronous subprocess supervision. Start with
one serialized metadata connection, no pool or resident document cache.
Lazy-load diagrams, keep inactive editors unmounted when safe and measure
browser memory separately. Target 1 vCPU, 512 MB–1 GB, idle app RSS under
50 MB and typical under 100 MB. Measure release builds, cold/warm opens,
search, large diagrams, password verification and Git peaks including child
processes and container memory. These are targets, not verified results.

**Backup and restore:** quiesce writes and stop the app, snapshot the complete
checkout including `.git`, untracked/ignored files and the entire metadata
directory. Encrypt backups off-host, retain the matching key and configuration
separately. Restore to fresh volumes with correct ownership and matching image,
isolate from the remote, verify file manifests, Git status, database integrity
and login, then revoke restored sessions before exposure. Rehearse before
upgrading. A push is not a backup of local work.

## Research evidence and limits

Read-only source inspection, not live UI testing or a production inventory:

- [Websidian 9df7b62](https://github.com/v10110-bit/websidian/tree/9df7b62f8dcd55a31e71f2849909633b4ccc2aa4):
  `src/auth/auth.controller.ts` and `auth.service.ts` separate a ten-minute
  pending token from a persistent authenticated cookie. `public/js/app.js`
  uses a base version, 2 s idle/10 s cap and pauses on conflicts. Those three
  files matched local `b1fa4f6`. Keep the interaction, replace token handling
  with revocable sessions and remove vault encryption. The minimal Compose
  file shows single-volume deployment. PolyForm Noncommercial 1.0.0:
  behavioral reference only, no source or assets copied.
- [CollabMD 983a675](https://github.com/v10110-bit/collabmd/tree/983a675b3480b1033a910c9649791173e0c57b0a):
  under `src/client`, `app/index.html` and `styles/foundation/` show compact
  13–14 px system UI, monospace code, 4 px spacing steps, neutral layered
  light/dark surfaces and segmented modes. `presentation/create-menu-presenter.js`
  and `file-action-controller.js` separate type choice, path, extension,
  ancestor expansion and opening; mobile uses a sheet. `quick-switcher-controller.js`
  supports arrows/Enter; `scroll-sync-controller.js` maps source blocks.
  `git-panel-controller.js` exposes include/remove staging and error toasts;
  `src/server/infrastructure/git/git-service.js` handles touched paths.
  Keep review UX but avoid changing the index on each click. Replace embedded
  iframe/room coordination with independent editors using the same HTTP API.
  MIT; build original UI, no fork.
- CollabMD's lockfile reports MIT for React, CodeMirror Markdown, markdown-it,
  Mermaid and Excalidraw at its resolved versions. This does **not** clear our
  future dependency graph. Check exact direct/transitive licenses, fonts,
  bundled assets and runtime redistributions when versions are selected.

## Review decisions

| Question | Recommended default | When to reconsider |
|---|---|---|
| Can other processes write the live checkout? | No. Dedicated clone, external edits through GitHub. | Direct VPS writers require coordination beyond an in-process lock. |
| What if Git histories diverge? | Preserve both histories and one-sided changes; the sender wins on overlapping paths. | Use a separate clone for a custom merge. |
| May browsers retain unsaved content after closing? | Short-lived local recovery on trusted devices only, opt-in; clear on logout. | Shared devices favor memory-only drafts with a known crash-loss window. |

Before connecting real data, check repository size, file types, path edge
cases, ignored files, submodules, LFS, symlinks and existing Git conventions
with permission. Unsupported layouts must be reported, not silently converted.
