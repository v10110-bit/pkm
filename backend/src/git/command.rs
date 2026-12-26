use std::{env, ffi::OsStr, path::Path, process::Stdio, time::Duration};

use axum::http::StatusCode;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

use crate::Error;

pub(super) const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
pub(super) const DIFF_LIMIT: usize = 256 * 1024;

pub(super) struct Output {
    pub code: Option<i32>,
    pub bytes: Vec<u8>,
    pub truncated: bool,
}

struct ProcessGroup(Option<libc::pid_t>);

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(group) = self.0 {
            // SAFETY: this PID was created as a separate process group for this command.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }
}

pub(super) fn command(root: Option<&Path>) -> Command {
    let mut command = Command::new("/usr/bin/git");
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env(
            "GIT_ALLOW_PROTOCOL",
            if cfg!(test) { "ssh:file" } else { "ssh" },
        )
        .env(
            "GIT_SSH_COMMAND",
            "/usr/bin/ssh -F /dev/null -i /run/secrets/git/id_ed25519 \
             -o UserKnownHostsFile=/run/secrets/git/known_hosts -o GlobalKnownHostsFile=/dev/null \
             -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes \
             -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none \
             -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2",
        )
        .env("GIT_SSH_VARIANT", "ssh")
        .arg("--no-pager")
        .arg("--literal-pathspecs")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.attributesFile=/dev/null",
            "-c",
            "core.excludesFile=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "core.protectHFS=true",
            "-c",
            "core.protectNTFS=true",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
            "-c",
            "submodule.recurse=false",
            "-c",
            "fetch.recurseSubmodules=false",
            "-c",
            "fetch.fsckObjects=true",
            "-c",
            "push.followTags=false",
        ]);
    if let Some(root) = root {
        for key in [
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .current_dir(root)
            .arg("--git-dir")
            .arg(root.join(".git"))
            .arg("--work-tree")
            .arg(root);
    } else {
        command.current_dir("/").env("GIT_CEILING_DIRECTORIES", "/");
    }
    command
}

pub(super) async fn run(
    root: Option<&Path>,
    args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    limit: usize,
    duration: Duration,
) -> Result<Output, Error> {
    let mut command = command(root);
    command.args(args);
    collect(command, limit, duration).await
}

pub(super) async fn collect(
    command: Command,
    limit: usize,
    duration: Duration,
) -> Result<Output, Error> {
    collect_with_input(command, Stdio::null(), limit, duration).await
}

pub(super) async fn collect_with_input(
    mut command: Command,
    input: Stdio,
    limit: usize,
    duration: Duration,
) -> Result<Output, Error> {
    let mut child = command
        .stdin(input)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| {
            Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not start Git.".into(),
            )
        })?;
    let mut group = ProcessGroup(Some(child.id().expect("new child has a PID") as libc::pid_t));
    let mut stdout = child
        .stdout
        .take()
        .expect("Git stdout is piped")
        .take(limit as u64 + 1);
    let mut bytes = Vec::new();
    let result = timeout(duration, async {
        stdout.read_to_end(&mut bytes).await?;
        if bytes.len() > limit {
            return Ok(None);
        }
        child.wait().await.map(Some)
    })
    .await;

    match result {
        Ok(Ok(Some(status))) => {
            group.0 = None;
            Ok(Output {
                code: status.code(),
                bytes,
                truncated: false,
            })
        }
        result => {
            // Reap the leader before releasing the workspace.
            drop(group);
            let _ = child.wait().await;
            match result {
                Err(_) => Err(timeout_error()),
                Ok(Err(_)) => Err(Error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not read Git output.".into(),
                )),
                Ok(Ok(_)) => {
                    bytes.truncate(limit);
                    Ok(Output {
                        code: None,
                        bytes,
                        truncated: true,
                    })
                }
            }
        }
    }
}

pub(super) fn timeout_error() -> Error {
    Error(
        StatusCode::GATEWAY_TIMEOUT,
        "Git timed out. Refresh status before retrying; the action may have completed.".into(),
    )
}
