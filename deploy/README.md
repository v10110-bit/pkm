# Deployment

This is the operator runbook, not permission to deploy. Review the release
and rehearse backup and recovery before connecting production data.

## Host prerequisites

- Docker Engine with the Compose plugin.
- A DNS name in `PKM_HOST` pointing to this host, with inbound TCP 80/443
  (and optionally UDP 443) available for Caddy.
- A dedicated, trusted Git checkout at `PKM_ROOT`, prepared by the operator
  using Git before starting the service. Do not mount the repository containing
  application source as the knowledge checkout.
- A separate, persistent, private metadata directory at `PKM_DATA`.
- A separate SSH directory at `PKM_GIT_SSH_DIR` containing `id_ed25519` and
  `known_hosts`. Configure the key and pinned host keys for the checkout's
  remote. Keep this directory outside the checkout.
- A separate auth-key file at `PKM_AUTH_KEY_FILE`, containing exactly 64
  hexadecimal characters (32 random bytes), readable by container UID 10001.
- A one-time `PKM_SETUP_TOKEN` of at least 32 characters, supplied only for
  first owner enrollment. Do not put credentials in the checkout or commit
  deployment environment files.

The app runs as UID/GID 10001 and needs write access to the checkout and
metadata directory. Prepare ownership/permissions on those exact dedicated
paths. It has no published host port; Caddy is the only public service. The
proxy supplies HTTPS and forwards same-origin traffic. Set `PKM_HOST` to the
exact public host so `PKM_ORIGIN` matches it.

This public-facing stack uses the default `owner` mode. It requires a password
and authenticator at sign-in and supports revoking sessions. There are no
recovery codes. Keep your authenticator backed up; losing access to it locks
you out of new sign-ins. Do not use `PKM_AUTH_MODE=none` on a public listener
or proxy: it leaves both read and write operations unauthenticated.

To clone **once**, run `sh deploy/clone.sh` as the dedicated checkout owner
with exported `PKM_REPOSITORY=owner/repository`, `PKM_ROOT` (a nonexistent
destination) and `PKM_GIT_SSH_DIR`. The script requires pinned GitHub host
keys and a repository deploy key; give it write access only for manual pushes.
Alternatively mount an existing dedicated checkout owned by UID 10001.
Use a regular `.git` directory, standard SSH origin, matching upstream branch,
no custom filters, worktrees, submodules or LFS. Never mount an untrusted
`.git` directory. The server does not accept a repository URL from a browser.

To ignore a root Obsidian settings folder **only in this checkout**, add
`/.obsidian/` to the checkout’s `.git/info/exclude` in a maintenance session.
This keeps untracked settings out of Git without changing the shared
`.gitignore`. Files already tracked in the vault are unaffected.

Provide the following in a protected environment file or the deployment
environment (never commit it):

```dotenv
PKM_HOST=notes.example.org
PKM_ROOT=/srv/pkm/knowledge
PKM_DATA=/srv/pkm/application
PKM_GIT_SSH_DIR=/srv/pkm/ssh
PKM_AUTH_KEY_FILE=/srv/pkm/secrets/auth-key
PKM_SETUP_TOKEN=replace-with-at-least-32-random-characters
GIT_AUTHOR_NAME=Knowledge Owner
GIT_AUTHOR_EMAIL=owner@example.org
GIT_COMMITTER_NAME=Knowledge Owner
GIT_COMMITTER_EMAIL=owner@example.org
```

The setup token is passed as an environment variable because that is the
application contract; it can be visible to privileged host/container
administrators. Remove it from the launch environment after setup. Never rotate
or replace the auth key without a planned credential migration: encrypted
authentication data in `PKM_DATA` depends on the matching key.

## Start and verify

From the project directory, start the stack with `docker compose up -d`.
Inspect `docker compose ps` and `docker compose logs app caddy`. Confirm
`https://$PKM_HOST/health` responds, complete first-owner enrollment, and
verify that opening the existing checkout has not modified it. This command
sequence is provided for operator use; it has not been run as part of this
change.

## Backup and restore

Before any upgrade or maintenance, stop the app to quiesce writes:

```sh
docker compose stop app
```

Back up the complete checkout (including `.git`, untracked and ignored files),
the entire `PKM_DATA` directory, the matching auth key, SSH configuration, and
the protected deployment configuration. Encrypt backups off-host and retain
the auth key separately. A remote Git push does not back up local uncommitted
work. Restart with `docker compose start app` after backup.

Restore into fresh paths with correct ownership and matching key/configuration.
Keep the restored app isolated from the remote, verify file manifests, Git
status and SQLite integrity, and test login before exposure. Revoke restored
sessions before making it available.

## Upgrade

The recovery-code removal migrates the owner database on startup. It keeps
the owner's password, authenticator and sessions, but old recovery codes
no longer work. Confirm the authenticator is available before upgrading.

1. Rehearse a complete backup and restore, and review the release.
2. Stop the app and take a fresh backup as above.
3. Build the new image from the reviewed source and start it with
   `docker compose up -d --build`.
4. Check health, login, metadata integrity, checkout contents and Git status.
   Keep the backup until these checks pass. Roll back by stopping the new app
   and restoring the matching checkout, metadata, auth key and image/config;
   do not pair old metadata with a different key.

Do not run schema-changing releases against the only copy of application data
without a verified restore path. Git operations initiated by the app should
remain deliberate; do not perform direct edits in its live checkout while it
is running.
