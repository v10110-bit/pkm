# Personal knowledge workspace

One person writes technical documentation and diagrams from several browsers.
Every device opens the same server-side files. The application is replaceable:
the knowledge must still be usable from a terminal, Obsidian, VS Code or GitHub
without the application, its database or a conversion step.

## Starting point

Connect an **existing populated private GitHub repository** by explicitly
cloning it or opening a dedicated checkout. Application source lives elsewhere.
Opening a repository must not rewrite, normalize, index into it, or add files.
Preserve unfamiliar content. Websidian is disposable; there is no migration,
import/export feature or dependency on its storage or credentials.

## Everyday behavior

- Default to one owner signing in with username, password and a required
  authenticator code. Remember this browser until expiry or revocation.
  Manage credentials and sessions; no recovery codes. The operator can
  explicitly disable sign-in for a local or independently protected instance.
- Start where the browser left off. Restore tabs, active path, expanded folders,
  sidebar width, theme, view mode, scroll and diagram camera **on this device**.
- Use a compact, keyboard-friendly workspace, not a dashboard. A collapsible
  tree sits beside tabs and a toolbar with search, view modes and save status.
  Keep Git visible but unobtrusive. Support light/dark themes and narrow screens.
  Drop a vault file from the tree at the chosen position in the tab strip
  without moving the file or duplicating its tab. Drag open tabs to reorder
  them. The tab context menu closes all tabs or only those
  to the left or right of the chosen tab. Tabs with unsaved edits that cannot
  be saved stay open.
- Choose type, then enter a path. Markdown + `IT/Network/HTTP` creates missing
  directories and `HTTP.md`, expands its parents and opens the file. Reuse
  directories, never overwrite a collision. Hide recognized extensions in the
  tree only; distinguish same-stem files by icon and accessible type name.
- Create, rename, move and delete files and folders; confirm destructive
  actions. Drag files or folders between directories on desktop, or open
  their item menu by right-click, keyboard or touch-and-hold.
  Add existing supported files by drop or file picker.
  Preview common raster images and PDFs.
- Write GitHub-flavored Markdown with syntax highlighting, formatting shortcuts,
  tables, fenced code, tasks, headings, outline, relative links, wiki links,
  backlinks, images and embedded diagrams. Offer Write, Split (synchronized
  scrolling) and Preview. Allow native keyboard suggestions in Markdown and
  use red for the caret, active line, and selection in both themes. Edit
  `.mmd` and `.mermaid` sources with preview and without prose typing assistance.
- Edit native `.excalidraw` scenes embedded, fullscreen with explicit exit, or
  in an independent bookmarkable window with just canvas, tools, identity and
  save state. The independent window can publish the current drawing and
  its required image assets, or pull from the tracked branch without leaving
  the canvas. Closing the main window must not affect that editor. Saved
  drawings reference shared image assets in the checkout; standalone
  downloads embed the images.
- Use Ctrl/Cmd+K for keyboard navigation by filename or text with context.
- Save automatically to disk after 1–2 seconds idle, or immediately with
  Ctrl/Cmd+S. Distinguish unsaved, saving, saved, failed, externally changed
  and conflicted. Never replace a dirty buffer on refresh or stale save.
- Browse changed/untracked/deleted files, open their diffs as workspace tabs,
  and see known ahead/behind state. Select files, use or edit the default
  message, and commit with or without pushing. Restore one reviewed,
  unstaged tracked file to its last committed version with inline confirmation.
  Delete one reviewed untracked file with inline confirmation.
  Preview paths with different changes
  on both branches before confirming a sync in the Git tab. Pull
  takes the upstream version of overlapping files; Push takes the local
  committed version. Both preserve one-sided changes and both histories,
  without merging file contents or forcing a push.
  Report failures with next steps.

**Saved means on the VPS, not on GitHub.** External agents work through GitHub
only. Remote edits appear locally after manual pull. No continuous sync.

## Scope limits

No collaboration, presence, comments, chat, accounts beyond the owner, sharing,
OAuth, built-in AI or MCP, encrypted vault format, remote storage adapters,
native clients, dedicated search service or distributed infrastructure.
No automatic commits, pushes or remote checks. Additional diagram formats and
read-only sharing are not MVP requirements.

## Acceptance walkthrough

1. On a private test host, start the image with persistent storage, configure
   an existing populated test remote, enroll the owner and TOTP, then sign in.
   Verify an existing note and attachment open and the checkout is unchanged.
2. Create `IT/Network/HTTP` in a fixture missing those parents, write Markdown,
   wait for Saved and inspect ordinary bytes on disk. Verify no commit occurred.
3. Create `IT/Network/TCP` as Excalidraw, draw in a separate window, close the
   main window, save and reload. Verify scene, embedded images and camera.
4. Open both on another device; verify independent workspace state. Race two
   saves and retain both versions. Simulate a network failure and recover.
5. Review and commit only selected changes. Push to the test remote. Change a
   note from another checkout, manually pull and verify one-sided changes
   survive, the remote version wins on overlapping paths, and drafts survive.
6. Replace the container. Verify credentials, revocation, uncommitted changes
   and Git history persist. Restore a backup separately before production use.

See [architecture](ARCHITECTURE.md) and [delivery gates](ROADMAP.md).
