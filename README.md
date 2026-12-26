# PKM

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

Visit **http://localhost:8080** (use `localhost`, not an IP). In the
default `owner` mode, copy the contents of `.local/setup-token` into the
first-run form, choose a username and password, and enroll an authenticator.
A used authenticator code cannot be reused. You can revoke other browsers
under Account. There are no recovery codes.

For a local preview with no sign-in, stop the owner preview and run
`PKM_AUTH_MODE=none ./preview.sh`. Anyone who can reach an instance in
`none` mode can access the checkout and perform workspace and Git operations.
Do not expose it publicly. This mode does not need `PKM_DATA`,
`PKM_AUTH_KEY_FILE`, or `PKM_SETUP_TOKEN`. The supplied public deployment
configuration uses `owner` mode.

The preview creates `.local/sample/` with sample files, no remote and no
commits. Keep `.local/` private.

Select **+** in the sidebar header. Choose a type and enter a path such as
`IT/Network/HTTP`, or drop an existing file onto the area below the types.
Click or tap that drop area to open the file picker. Choosing a type
clears the picked file, and choosing a file clears the type.
On desktop, you can also drop files from your OS directly onto a folder in
**Files**, or onto empty tree space for the vault root. Supported documents
open in their native editors, and existing files are never overwritten.
On desktop, drag a file or folder onto a destination folder. Pause over a
closed folder to open it, drag near a tree edge to scroll, or drop in blank
tree space to move an item to the root.
Right-click an item, or press and hold on touch, for **Rename** and
**Delete**. To move via **Rename**, change the folder in the destination
path.
Use the sidebar search icon or Ctrl/Cmd+K to search, Ctrl/Cmd+S to save now, and the window icon on a
drawing to open its independent URL. In Git, click a changed file to open its
diff in a workspace tab. Use the checkboxes or **Select All** to choose what
goes into the commit. The commit message defaults to **Update vault** and can
be edited. **Commit & Push** commits the
selection and then pushes the branch's committed changes, including any earlier
local commits. If the commit succeeds but pushing does not, retry Push without
creating another commit. Use **Commit** on its own to keep the result local.
To discard uncommitted changes to one tracked file, use **Discard Changes**
from its diff toolbar or Git row. For a deleted file, use **Restore File**.
Both confirm inline and restore the last committed version without undoing
a commit or changing staged files. **Delete File** permanently removes one
reviewed untracked file from disk, with the same inline confirmation. Git
cannot recover it. This action does not remove ignored files or managed
drawing assets.

**Pull** and **Push** sync the vault by file. The Git tab shows which paths
changed on both branches and which version will win before applying overlaps.
Changes made on only one branch survive. If both branches changed the same path, Pull takes
GitHub’s entire version and Push takes the VPS’s entire committed version,
including deletions. PKM does not merge lines within files or force-push.
If the branches have diverged, the result records both branch tips as parents.
Pull keeps unrelated drafts and stops if incoming changes would overwrite
uncommitted local work. Push does not commit drafts or update the VPS checkout;
Pull afterward to see the combined result. Do not edit the live checkout in
another process.

In a dedicated drawing window, **Publish** saves and commits that drawing
with its required image assets, then pushes without forcing. It stops before
sending unrelated local commits; handle those in the Git tab. **Pull** uses
the same vault-wide sync as the Git tab and reloads a clean open drawing.
An external agent should edit and push from its own checkout.

On save, PKM stores a drawing’s embedded images under `.pkm-assets/` at the
root of the vault. Each filename is the SHA-256 digest of the image bytes;
identical images share the same file. The scene keeps the original file ID,
metadata and a `pkmAsset` digest instead of a `dataURL`. Keep the referenced
assets with the scene when editing or moving it between repositories. Keep
`.pkm-assets/` tracked and do not edit an asset in place. Use
**Download standalone drawing** to get a regular `.excalidraw` file with
the images embedded. There is no bulk migration or automatic asset deletion.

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
- Files are capped at 256 MiB. Upload previews support PNG, JPEG, GIF, WebP
  and PDF. Browser PDF support varies. PKM does not include files over
  100 MiB in a commit, because GitHub rejects them without Git LFS.
  Empty folders are local only.
- Search is bounded (100 hits, 384 text files, 2 MiB per searched file,
  64 MiB total); backlinks are best-effort. Git previews and selections
  are bounded too. Remote status reflects the last fetch, not live GitHub.
- The runtime uses a fixed SSH command with the mounted deploy key, not
  an SSH agent or arbitrary browser-provided credentials.
