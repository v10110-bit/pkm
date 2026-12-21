#!/bin/sh
# Local-only preview; never opens an existing knowledge checkout.
set -eu
cd "$(dirname "$0")"
umask 077
base=$PWD/.local
export PKM_LISTEN=127.0.0.1:8080 PKM_ORIGIN=http://localhost:8080
export PKM_ROOT=$base/sample PKM_DATA=$base/metadata PKM_ASSETS=$PWD/frontend/dist
export PKM_AUTH_MODE=${PKM_AUTH_MODE-owner}
case "$PKM_AUTH_MODE" in
    owner|none) ;;
    *) echo "PKM_AUTH_MODE must be owner or none" >&2; exit 1 ;;
esac
if [ ! -e "$PKM_ROOT" ]; then
    git init -q -b main "$PKM_ROOT"
    git -C "$PKM_ROOT" config user.name "Preview"
    git -C "$PKM_ROOT" config user.email "preview@localhost"
    mkdir -p "$PKM_ROOT/IT/Network"
    cat > "$PKM_ROOT/Welcome.md" <<'NOTE'
# Welcome to PKM

This is a local sample checkout. Your knowledge repository is not connected.

Open **Files → New**, choose Markdown, then enter `IT/Network/HTTP`.
Use **Ctrl/Cmd + K** to find notes and **Ctrl/Cmd + S** to save now.

## Try it

- [ ] Follow [[Network basics]]
- [ ] Open a drawing in its own window
- [ ] Review changes in Git

```mermaid
flowchart LR
  Browser --> Server
  Server --> Files
```
NOTE
    printf '%s\n' '# Network basics' '' 'See also [[Welcome]].' > "$PKM_ROOT/IT/Network/Network basics.md"
fi
if [ "$PKM_AUTH_MODE" = owner ]; then
    export PKM_AUTH_KEY_FILE=$base/auth.key
    mkdir -p "$PKM_DATA"
    for secret in "$PKM_AUTH_KEY_FILE" "$base/setup-token"; do
        if [ ! -e "$secret" ]; then
            node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$secret"
        fi
    done
    PKM_SETUP_TOKEN=$(cat "$base/setup-token")
    export PKM_SETUP_TOKEN
    echo "Preview: $PKM_ORIGIN · first-run token file: $base/setup-token"
else
    echo "Preview: $PKM_ORIGIN · no sign-in"
fi
exec backend/target/release/pkm
