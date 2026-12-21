# Vault

Single-owner Markdown, Mermaid and Excalidraw workspace. Rust serves a React
editor and a private filesystem API. Autosave writes local files only. The
application and the knowledge repo are separate.

## Local sample

Requirements: Linux with `openat2`, Git, ripgrep, Node 24/npm, stable Rust
2024 and a C compiler. From this directory:

```sh
(cd backend && cargo build --release --locked)
(cd frontend && npm ci && npm run build)
./preview.sh
```

Visit **http://localhost:8080** (use `localhost`, not an IP). Copy the
contents of `.local/setup-token` into the first-run form, choose a username
and password, scan the QR code and store the recovery codes privately. A
used authenticator code cannot be reused until the next 30-second step.
The preview creates `.local/sample/` with sample files, no remote and no
commits. Restart it with the same command. Keep `.local/` private.

Select **New**, choose a type, then type a path such as `IT/Network/HTTP`.
Use Ctrl/Cmd+K to search, Ctrl/Cmd+S to save now, and the window icon on a
drawing to open its independent URL. Git → click a changed path to review
it → include the reviewed files → enter a message → commit. Push, fetch
and fast-forward pull are always separate manual actions. Resolve divergent
history outside the running checkout. Do not edit the live checkout in
another process.

## Development and verification

```sh
(cd backend && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)
(cd frontend && npm run typecheck && npm audit && npx playwright install chromium && npm test)
docker build -t pkm:local .
```

Build both release outputs before browser tests. Tests spawn the release
binary on loopback port 18964 and use a temporary Git repository, not your
knowledge. On a minimal Linux host install the browser runtime libraries
and system fonts as well. For Vite development use `npm run dev` with the
API on loopback 8080 and `PKM_ORIGIN=http://localhost:5173`.

## Deployment and limits

See [deployment, clone and backup](deploy/README.md), [product](PRODUCT.md),
[architecture](ARCHITECTURE.md) and [roadmap](ROADMAP.md). Use a new origin
for a different vault so existing browser preferences do not overlap.
Server files are plaintext. Secure the VPS, private repository and backups.
SQLite contains authentication metadata, never document contents.

- Edits awaiting save live in memory. A failed save keeps the tab dirty.
  Keep the tab open, retry or save a copy; a browser crash can lose unsaved
  work. Closing prompts are not a durable backup.
- Files are capped at 16 MiB. Upload previews support PNG, JPEG, GIF, WebP
  and PDF. Browser PDF support varies. Empty folders are local only.
- Search is bounded (100 hits, 384 text files, 2 MiB per searched file,
  64 MiB total); backlinks are best-effort. Git previews and selections
  are bounded too. Remote status reflects the last fetch, not live GitHub.
- The runtime uses a fixed SSH command with the mounted deploy key, not
  an SSH agent or arbitrary browser-provided credentials.
