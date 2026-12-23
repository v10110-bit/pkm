# Delivery plan

Phases 0–7 implemented locally. Phase 8 is **partially verified**, not a
production sign-off. See [the product walkthrough](PRODUCT.md), the
[architecture](ARCHITECTURE.md) and [local instructions](README.md).

## Local verification

- Stable Rust 1.100.1, release build, formatting, Clippy and 17 Rust tests.
  Includes one-use enrollment, replay rejection, persistence, filesystem
  confinement, safe updates, search and disposable Git remotes.
- Strict TypeScript and production Vite build. Chromium walkthrough with
  synthetic data: QR/TOTP setup, nested creation, Markdown autosave, failed
  request and retry, split view and Mermaid, stale revision and copy,
  selective Git commit, independent canvas after closing the original,
  viewport and authentication restoration across a backend restart.
- The Docker image built locally. A network-isolated smoke run with one CPU,
  512 MiB memory and a read-only container filesystem returned healthy after
  two starts. Process RSS after startup was about 7.2 MiB. A separate native
  release sample after enrollment and small-file access was about 27 MiB.
  Neither is a peak-memory or representative vault benchmark.
- `npm audit` reported zero advisories with locked overrides. Reviewed Rust
  and npm license metadata; `khroma` and `fuzzy` include MIT terms in their
  packages. Before redistribution, review notices including fonts, bundled
  assets and operating system packages. No code copied from the references.

**Remaining before public exposure:** review authentication and repository
boundaries independently, rehearse off-host restore, test the actual proxy
and SSH setup on a disposable private remote, check target-device PDF and
mobile behavior, and measure realistic search, Git and large-scene peaks.
No live deployment or operations against the real knowledge repo are part
of these tests.

## 0 · Research and review — initial environment

Development host observed: Debian 13 x86-64, 15 GiB RAM, about 917 GiB free,
Node 24.22.2, pnpm 12.18.0, Git 2.47.3, ripgrep 14.1.1, Docker client and
daemon 29.9.3, Compose 5.7.0. Rust, Cargo, rustup, sqlite3 CLI and Caddy
were not on PATH. This is not a VPS benchmark. Plan a stable Rust toolchain
before Phase 1; no host SQLite CLI or Caddy installation assumed.

Reference snapshots and license findings are in the architecture proposal.
The requested `v10110-bit/vault` was cloned over SSH into sibling `../vault`
on `main` at `034425f`. Initial check: 143 tracked entries, no tracked changes,
symlinks or submodules. No document review or production inspection. This
local checkout is not a test fixture or the future VPS working tree.

## 1 · Foundation

Create separate source project, Rust 2024 binary and strict React/TypeScript
frontend. Validate config, database migrations, logging, same-origin API,
health, shutdown and multi-stage image. Start with a populated disposable
fixture, not the real checkout. Check formatting, lint, types, unit tests,
production build, clean startup and restart on the same metadata volume.

## 2 · Owner access

Implement bootstrap, Argon2id, QR enrollment, TOTP, revocable sessions and
account controls. Exercise competing setup, invalid/expired challenges,
replay, throttling, cross-origin rejection, revocation and restart persistence.
No unauthenticated route may return repository data.

## 3 · Safe workspace

Open an existing fixture without mutations. Implement confinement, tree,
typed nested creation, uploads, rename/move/delete, tabs and local layout.
Test collisions, unsupported content, symlinks, traversal, missing parents,
Unicode names, permission errors, large files and same-stem accessibility.
Compare manifests before and after read-only browsing.

## 4 · Markdown and persistence

Deliver Write/Split/Preview, formatting, GFM, relative links, synchronized
scroll and the shared save lifecycle. Test stale writes, deleted paths, edits
during save, lost replies, disk-full errors and competing browser contexts.
Verify every acknowledged write survives restart and opening never rewrites.

## 5 · Diagrams

Add native Excalidraw, fullscreen, dedicated route, autosave and viewport
restore. Round-trip external scenes with attachments. Verify camera-only
changes leave bytes untouched, closing opener is harmless and two conflicting
windows can keep both versions.

## 6 · Manual Git

Use a local bare remote plus two disposable clones. Add explicit clone,
status, diffs, selective commits, fetch, leased push and replacement pull. Verify exclusion
of unselected changes, odd filenames, renamed/deleted files, dirty index,
divergence, remote rejection, timeouts, ignored-file collisions and races
with saves. Confirm editing alone performs no remote operation or commit.

## 7 · Knowledge navigation

Add Ctrl/Cmd+K, filename/text search, context, outline, wiki links, backlinks,
Mermaid, diagram embeds, image and PDF preview. Test ambiguous links, search
cancellation, malicious markup, blocked external loads and keyboard/mobile use.

## 8 · Release qualification and replacement

Run browser tests across desktop/mobile layouts, visual review against
CollabMD, security and dependency/license review, constrained memory tests,
backup restoration and the complete acceptance walkthrough. Record results
and remaining risks. Produce deployment, upgrade and recovery instructions.

Only with approval, inspect the existing knowledge repository read-only and
validate a dedicated checkout against its actual layout. Verify no unexpected
diff or missing content. Do not test writes against production data. Review
the release before separately authorizing VPS deployment and traffic switch.
Websidian requires no migration. Removing it is a separate operator action.
