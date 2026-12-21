#!/bin/sh
# Operator-only bootstrap for a fresh checkout. Never invoked by the server.
set -eu
umask 077
: "${PKM_ROOT:?Set the absolute path for a new checkout}"
: "${PKM_GIT_SSH_DIR:?Set the absolute path to the SSH key directory}"
: "${PKM_REPOSITORY:?Set the GitHub owner/repository, without .git}"
case "$PKM_ROOT" in /*) ;; *) echo "Expected absolute checkout path" >&2; exit 1 ;; esac
case "$PKM_GIT_SSH_DIR" in /*) ;; *) echo "Expected absolute SSH directory" >&2; exit 1 ;; esac
case "$PKM_REPOSITORY" in
    *[!A-Za-z0-9._/-]*|*/*/*|/*|*/|*.git|.|..|./*|../*|*/.|*/..) exit 1 ;;
    */*) ;;
    *) exit 1 ;;
esac
if [ -e "$PKM_ROOT" ] || [ -L "$PKM_ROOT" ]; then
    echo "Refusing to clone over an existing destination" >&2
    exit 1
fi
export PKM_GIT_SSH_DIR
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND='ssh -F /dev/null -i "$PKM_GIT_SSH_DIR/id_ed25519" -o "UserKnownHostsFile=$PKM_GIT_SSH_DIR/known_hosts" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o BatchMode=yes'
exec git -c core.hooksPath=/dev/null clone --no-recurse-submodules -- \
    "git@github.com:$PKM_REPOSITORY.git" "$PKM_ROOT"
