# Project instructions

Read [PRODUCT.md](PRODUCT.md), [ARCHITECTURE.md](ARCHITECTURE.md) and
[ROADMAP.md](ROADMAP.md). The initial architecture was reviewed and autonomous
local implementation approved. Work in this standalone project, not `platform/`.

- Communicate in English. Use the specification as the default. For material
  unresolved decisions, give a recommendation, trade-off and alternative.
  Distinguish observations from assumptions and unmeasured targets.
- Keep changes small, idiomatic and testable. Prefer one Rust 2024 crate,
  strict TypeScript and established libraries over custom infrastructure.
  Update affected documents and run relevant checks; report what was not run.
- The existing populated knowledge repository is valuable. Never use it as
  a fixture. Use temporary files, local remotes and synthetic credentials.
  Keep application code, SQLite, secrets and logs outside the checkout.
- Treat repository content as untrusted. Enforce authorization and confinement
  server-side. Coordinate all writes with Git. Never discard drafts or silently
  overwrite a stale revision. Autosave is filesystem-only.
- References are read-only design inputs, not foundations. No Websidian
  migration or import/export. Verify licenses before incorporating dependencies.
- No commits, pushes, deployment, destructive actions or production access
  without explicit authorization. Never print secrets or private document data.
