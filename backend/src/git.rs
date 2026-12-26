mod command;

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    future::Future,
    io::ErrorKind,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::StatusCode,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{fs, io::AsyncReadExt, sync::Mutex, time::Instant};

use crate::{
    App, Error,
    workspace::{DRAWING_ASSETS_DIR, check_drawing_revision, drawing_asset_paths},
};
use command::{DIFF_LIMIT, OUTPUT_LIMIT, Output};

const LOCAL_TIMEOUT: Duration = Duration::from_secs(8);
const ACTION_TIMEOUT: Duration = Duration::from_secs(55);
// GitHub rejects individual files above 100 MiB without LFS.
const MAX_FILE: u64 = 100 * 1024 * 1024;
const MAX_SELECTION: usize = 64;
const MAX_SYNC_OVERLAPS: usize = 512;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/git/status", get(status))
        .route("/git/diff", get(diff))
        .route(
            "/git/commit",
            post(commit).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/git/restore",
            post(restore).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/git/delete-untracked",
            post(delete_untracked).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/git/publish-drawing",
            post(publish_drawing).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route("/git/fetch", post(fetch))
        .route(
            "/git/sync-preview",
            post(sync_preview).layer(DefaultBodyLimit::max(1024)),
        )
        .route("/git/pull", post(pull))
        .route("/git/push", post(push))
}

async fn locked<T, F>(
    root: PathBuf,
    lock: Arc<Mutex<()>>,
    read: bool,
    action: impl FnOnce(Repo) -> F + Send + 'static,
) -> Result<Json<T>, Error>
where
    T: Send + 'static,
    F: Future<Output = Result<T, Error>> + Send + 'static,
{
    let wait = if read { 750 } else { 350 };
    let guard = tokio::time::timeout(Duration::from_millis(wait), lock.lock_owned())
        .await
        .map_err(|_| {
            conflict("The workspace is busy. Retry when the current save or Git action finishes.")
        })?;
    // Dropping the HTTP request must not release the guard while Git can still write.
    tokio::spawn(async move {
        let _guard = guard;
        action(Repo::open(root).await?).await
    })
    .await
    .map_err(|_| {
        Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Git action interrupted.".into(),
        )
    })?
    .map(Json)
}

async fn status(State(app): State<App>) -> Result<Json<Status>, Error> {
    locked(app.root, app.lock, true, |repo| async move {
        repo.status().await
    })
    .await
}

#[derive(Deserialize)]
struct DiffQuery {
    path: String,
    #[serde(default)]
    snapshot_only: bool,
}

async fn diff(State(app): State<App>, Query(query): Query<DiffQuery>) -> Result<Json<Diff>, Error> {
    locked(app.root, app.lock, true, move |repo| async move {
        repo.diff(&query.path, query.snapshot_only).await
    })
    .await
}

async fn commit(State(app): State<App>, Json(input): Json<Commit>) -> Result<Json<Status>, Error> {
    locked(app.root, app.lock, false, |repo| async move {
        repo.commit(input).await?;
        repo.status().await
    })
    .await
}

async fn restore(
    State(app): State<App>,
    Json(input): Json<Restore>,
) -> Result<Json<Status>, Error> {
    locked(app.root, app.lock, false, |repo| async move {
        repo.restore(input).await?;
        repo.status().await
    })
    .await
}

async fn delete_untracked(
    State(app): State<App>,
    Json(input): Json<DeleteUntracked>,
) -> Result<Json<Status>, Error> {
    locked(app.root, app.lock, false, |repo| async move {
        repo.delete_untracked(input).await?;
        repo.status().await
    })
    .await
}

async fn publish_drawing(
    State(app): State<App>,
    Json(input): Json<DrawingRevision>,
) -> Result<Json<PublishDrawing>, Error> {
    locked(app.root, app.lock, false, |repo| async move {
        repo.publish_drawing(input).await
    })
    .await
}

async fn fetch(State(app): State<App>) -> Result<Json<Status>, Error> {
    locked(app.root, app.lock, false, |repo| async move {
        let upstream = repo.status().await?.require_upstream()?;
        repo.fetch(&upstream).await?;
        repo.status().await
    })
    .await
}

async fn sync_preview(
    State(app): State<App>,
    Json(input): Json<SyncPreviewInput>,
) -> Result<Json<SyncPreview>, Error> {
    locked(app.root, app.lock, false, move |repo| async move {
        repo.sync_preview(input.direction).await
    })
    .await
}

async fn pull(
    State(app): State<App>,
    Query(query): Query<SyncQuery>,
) -> Result<Json<Status>, Error> {
    let guard = query.into_guard()?;
    locked(app.root, app.lock, false, |repo| async move {
        repo.pull(guard.as_ref()).await?;
        repo.status().await
    })
    .await
}

async fn push(
    State(app): State<App>,
    Query(query): Query<SyncQuery>,
) -> Result<Json<Status>, Error> {
    let guard = query.into_guard()?;
    locked(app.root, app.lock, false, |repo| async move {
        repo.push(guard.as_ref()).await?;
        repo.status().await
    })
    .await
}

#[derive(Serialize)]
struct Status {
    head: Option<String>,
    branch: Option<String>,
    upstream: Option<Upstream>,
    ahead: Option<u64>,
    behind: Option<u64>,
    operation: Option<&'static str>,
    changes: Vec<Change>,
}

impl Status {
    fn ready(&self) -> Result<(), Error> {
        if self.operation.is_some() || self.changes.iter().any(|change| change.conflict) {
            return Err(conflict(
                "An unfinished Git operation needs attention in a maintenance session.",
            ));
        }
        if self.branch.is_none() {
            return Err(conflict(
                "Check out the configured branch in a maintenance session.",
            ));
        }
        Ok(())
    }

    fn require_upstream(&self) -> Result<Upstream, Error> {
        self.upstream.clone().ok_or_else(|| {
            conflict("Configure origin and its matching upstream branch in a maintenance session.")
        })
    }
}

#[derive(Clone, Serialize)]
struct Upstream {
    branch: String,
}

impl Upstream {
    fn remote_ref(&self) -> String {
        format!("refs/heads/{}", self.branch)
    }

    fn local_ref(&self) -> String {
        format!("refs/remotes/origin/{}", self.branch)
    }
}

#[derive(Serialize)]
struct Change {
    path: Option<String>,
    index: char,
    worktree: char,
    conflict: bool,
    #[serde(skip)]
    index_oid: String,
    #[serde(skip)]
    index_executable: bool,
    #[serde(skip)]
    regular: bool,
}

#[derive(Serialize)]
struct Diff {
    head: Option<String>,
    revision: Option<String>,
    staged: String,
    unstaged: String,
    truncated: bool,
}

#[derive(Deserialize)]
struct Commit {
    head: Option<String>,
    message: String,
    selections: Vec<Selection>,
    #[serde(default)]
    retry_staged: bool,
}

#[derive(Deserialize)]
struct Selection {
    path: String,
    revision: String,
}

#[derive(Deserialize)]
struct Restore {
    path: String,
    head: String,
    revision: String,
}

#[derive(Deserialize)]
struct DeleteUntracked {
    path: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    head: Option<String>,
    revision: String,
}

#[derive(Deserialize)]
struct SyncPreviewInput {
    direction: SyncDirection,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum SyncDirection {
    Pull,
    Push,
}

impl SyncDirection {
    fn missing_history(self) -> &'static str {
        match self {
            Self::Pull => {
                "Pull requires existing history. Clone the configured remote to start from its history."
            }
            Self::Push => "Create an initial commit before pushing.",
        }
    }
}

#[derive(Deserialize)]
struct SyncQuery {
    head: Option<String>,
    upstream: Option<String>,
}

impl SyncQuery {
    fn into_guard(self) -> Result<Option<SyncTips>, Error> {
        match (self.head, self.upstream) {
            (None, None) => Ok(None),
            (Some(head), Some(upstream)) if valid_oid(&head) && valid_oid(&upstream) => {
                Ok(Some(SyncTips { head, upstream }))
            }
            _ => Err(bad_request(
                "Supply both HEAD and upstream as full Git object IDs.",
            )),
        }
    }
}

#[derive(PartialEq, Eq, Serialize)]
struct SyncTips {
    head: String,
    upstream: String,
}

#[derive(Serialize)]
struct SyncPreview {
    #[serde(flatten)]
    tips: SyncTips,
    overlaps: Vec<SyncOverlap>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct SyncOverlap {
    path: String,
    deleted: bool,
}

enum SyncPlan {
    Existing(String),
    Merge {
        files: BTreeMap<String, String>,
        overlaps: Vec<SyncOverlap>,
    },
}

#[derive(Deserialize)]
struct DrawingRevision {
    path: String,
    revision: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
enum PublishDrawing {
    Published,
    UpToDate,
    PushPending { message: String },
}

struct Review {
    revision: String,
    file: Option<StagedFile>,
}

#[derive(Clone, PartialEq, Eq)]
struct StagedFile {
    oid: String,
    executable: bool,
}

struct Repo {
    root: PathBuf,
    config: BTreeMap<String, String>,
    deadline: Instant,
}

impl Repo {
    async fn open(root: PathBuf) -> Result<Self, Error> {
        let deadline = Instant::now() + ACTION_TIMEOUT;
        let metadata = fs::symlink_metadata(&root)
            .await
            .map_err(|_| checkout_error())?;
        let git_dir = root.join(".git");
        let git_meta = fs::symlink_metadata(&git_dir)
            .await
            .map_err(|_| checkout_error())?;
        // SAFETY: geteuid has no preconditions or arguments.
        let owner = unsafe { libc::geteuid() };
        if !root.is_absolute()
            || !metadata.is_dir()
            || metadata.uid() != owner
            || !git_meta.is_dir()
            || git_meta.uid() != owner
        {
            return Err(checkout_error());
        }
        for marker in [
            "commondir",
            "config.worktree",
            "objects/info/alternates",
            "objects/info/http-alternates",
        ] {
            if exists(&git_dir.join(marker)).await? {
                return Err(checkout_error());
            }
        }
        let config_path = git_dir.join("config");
        let metadata = fs::symlink_metadata(&config_path)
            .await
            .map_err(|_| checkout_error())?;
        if !metadata.is_file() || metadata.uid() != owner || metadata.nlink() != 1 {
            return Err(checkout_error());
        }
        let output = command::run(
            None,
            [
                OsStr::new("config"),
                OsStr::new("--no-includes"),
                OsStr::new("--file"),
                config_path.as_os_str(),
                OsStr::new("--null"),
                OsStr::new("--list"),
            ],
            32 * 1024,
            LOCAL_TIMEOUT,
        )
        .await?;
        let mut config = BTreeMap::new();
        for record in nul_records(checked(
            output,
            "Could not read the dedicated Git configuration.",
        )?)? {
            let (key, value) = record.split_once('\n').ok_or_else(config_error)?;
            if !allowed_config(key, value)
                || config.insert(key.to_owned(), value.to_owned()).is_some()
            {
                return Err(config_error());
            }
        }
        Ok(Self {
            root,
            config,
            deadline,
        })
    }

    async fn run(
        &self,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
        limit: usize,
        duration: Duration,
    ) -> Result<Output, Error> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(command::timeout_error());
        }
        command::run(Some(&self.root), args, limit, duration.min(remaining)).await
    }

    async fn local(
        &self,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
        failure: &'static str,
    ) -> Result<Vec<u8>, Error> {
        checked(self.run(args, OUTPUT_LIMIT, LOCAL_TIMEOUT).await?, failure)
    }

    async fn head(&self) -> Result<Option<String>, Error> {
        self.commit_at("HEAD^{commit}").await
    }

    async fn commit_at(&self, revision: &str) -> Result<Option<String>, Error> {
        let output = self
            .run(
                ["rev-parse", "--verify", "--quiet", revision],
                256,
                LOCAL_TIMEOUT,
            )
            .await?;
        if output.code == Some(1) && output.bytes.is_empty() {
            return Ok(None);
        }
        object_id(checked(output, "Could not read the Git revision.")?).map(Some)
    }

    async fn operation(&self) -> Result<Option<&'static str>, Error> {
        for (marker, operation) in [
            ("MERGE_HEAD", "Merge"),
            ("MERGE_AUTOSTASH", "Merge autostash"),
            ("CHERRY_PICK_HEAD", "Cherry-pick"),
            ("REVERT_HEAD", "Revert"),
            ("rebase-merge", "Rebase"),
            ("rebase-apply", "Rebase or apply"),
            ("sequencer", "Sequencer"),
            ("BISECT_START", "Bisect"),
            ("index.lock", "Index lock"),
            ("HEAD.lock", "HEAD lock"),
        ] {
            if exists(&self.root.join(".git").join(marker)).await? {
                return Ok(Some(operation));
            }
        }
        Ok(None)
    }

    async fn changes(&self) -> Result<Vec<Change>, Error> {
        let bytes = self
            .local(
                [
                    "status",
                    "--porcelain=v2",
                    "-z",
                    "--no-renames",
                    "--untracked-files=all",
                    "--ignore-submodules=dirty",
                ],
                "Could not read Git status.",
            )
            .await?;
        nul_bytes(&bytes)?.map(parse_change).collect()
    }

    async fn status(&self) -> Result<Status, Error> {
        let head = self.head().await?;
        let output = self
            .run(["symbolic-ref", "--quiet", "HEAD"], 4096, LOCAL_TIMEOUT)
            .await?;
        let branch = if output.code == Some(1) {
            None
        } else {
            let full = String::from_utf8(checked(output, "Could not read the current branch.")?)
                .map_err(|_| output_error())?;
            Some(
                full.strip_prefix("refs/heads/")
                    .and_then(|branch| branch.strip_suffix('\n'))
                    .filter(|branch| !branch.chars().any(char::is_control))
                    .ok_or_else(config_error)?
                    .to_owned(),
            )
        };
        let upstream = branch.as_ref().and_then(|branch| {
            let remote = self.config.get(&format!("branch.{branch}.remote"))?;
            let merge = self.config.get(&format!("branch.{branch}.merge"))?;
            let upstream = Upstream {
                branch: branch.clone(),
            };
            (remote == "origin"
                && *merge == upstream.remote_ref()
                && self.config.contains_key("remote.origin.url"))
            .then_some(upstream)
        });
        let mut ahead = None;
        let mut behind = None;
        if let (Some(head), Some(upstream)) = (&head, &upstream)
            && let Some(target) = self.upstream_head(upstream).await?
        {
            let range = format!("{head}...{target}");
            let counts = self
                .local(
                    ["rev-list", "--left-right", "--count", &range],
                    "Could not compare the known upstream and local branch.",
                )
                .await?;
            let mut counts = std::str::from_utf8(&counts)
                .map_err(|_| output_error())?
                .split_whitespace();
            ahead = Some(
                counts
                    .next()
                    .and_then(|value| value.parse().ok())
                    .ok_or_else(output_error)?,
            );
            behind = Some(
                counts
                    .next()
                    .and_then(|value| value.parse().ok())
                    .ok_or_else(output_error)?,
            );
        }
        Ok(Status {
            head,
            branch,
            upstream,
            ahead,
            behind,
            operation: self.operation().await?,
            changes: self.changes().await?,
        })
    }

    async fn upstream_head(&self, upstream: &Upstream) -> Result<Option<String>, Error> {
        let revision = format!("{}^{{commit}}", upstream.local_ref());
        self.commit_at(&revision).await
    }

    async fn verify_index_flags(&self) -> Result<(), Error> {
        let flags = self
            .local(["ls-files", "-v", "-z"], "Could not inspect index flags.")
            .await?;
        if nul_bytes(&flags)?.any(|entry| entry.first() != Some(&b'H')) {
            return Err(conflict(
                "The index contains hidden or unresolved entries. Inspect it in a maintenance session.",
            ));
        }
        Ok(())
    }

    async fn diff(&self, path: &str, snapshot_only: bool) -> Result<Diff, Error> {
        check_path(path)?;
        let head = self.head().await?;
        let changes = self.changes().await?;
        let change = changes
            .iter()
            .find(|change| change.path.as_deref() == Some(path))
            .ok_or_else(|| stale("That path is no longer changed. Refresh Git status."))?;
        if !change.regular {
            return Err(unsupported_path());
        }
        let metadata = self.file_metadata(path).await?;
        let revision = if change.conflict {
            None
        } else {
            Some(self.review(path, change, metadata.as_ref()).await?.revision)
        };
        let mut staged = String::new();
        let mut unstaged = String::new();
        let mut truncated = false;
        if !snapshot_only && change.index != '.' && change.index != '?' && !change.conflict {
            let output = self.patch(["--cached", "--", path], 0).await?;
            staged = String::from_utf8_lossy(&output.bytes).into_owned();
            truncated = output.truncated;
        }
        if !snapshot_only && change.worktree != '.' {
            let output = if change.index == '?' {
                self.patch(["--no-index", "--", "/dev/null", &format!("./{path}")], 1)
                    .await?
            } else {
                self.patch(["--", path], 0).await?
            };
            unstaged = String::from_utf8_lossy(&output.bytes).into_owned();
            truncated |= output.truncated;
        }
        Ok(Diff {
            head,
            revision,
            staged,
            unstaged,
            truncated,
        })
    }

    async fn patch<const N: usize>(&self, args: [&str; N], success: i32) -> Result<Output, Error> {
        let prefix = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
        ];
        let output = self
            .run(prefix.into_iter().chain(args), DIFF_LIMIT, LOCAL_TIMEOUT)
            .await?;
        if !output.truncated && output.code != Some(success) {
            return Err(conflict(
                "Could not display this diff. Refresh status or inspect it in a maintenance session.",
            ));
        }
        Ok(output)
    }

    // The operator owns the dedicated checkout; mutations are serialized with the
    // workspace lock, and no shell/editor is permitted to write it while running.
    async fn file_metadata(&self, path: &str) -> Result<Option<std::fs::Metadata>, Error> {
        Ok(self.inspect_path(path).await?.1)
    }

    // Returns the first absent component so a deleted path can be recreated
    // without replacing anything else, even when its parent is missing.
    async fn inspect_path(
        &self,
        path: &str,
    ) -> Result<(PathBuf, Option<std::fs::Metadata>), Error> {
        let mut current = self.root.clone();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            current.push(part);
            let metadata = match fs::symlink_metadata(&current).await {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok((current, None)),
                Err(_) => return Err(unsupported_path()),
            };
            if parts.peek().is_none() {
                if metadata.is_file() && metadata.nlink() == 1 {
                    return Ok((current, Some(metadata)));
                }
                return Err(unsupported_path());
            }
            if !metadata.is_dir()
                || exists(&current.join(".git")).await?
                || (exists(&current.join("HEAD")).await?
                    && exists(&current.join("objects")).await?
                    && exists(&current.join("refs")).await?)
            {
                return Err(unsupported_path());
            }
        }
        Err(unsupported_path())
    }

    async fn review(
        &self,
        path: &str,
        change: &Change,
        metadata: Option<&std::fs::Metadata>,
    ) -> Result<Review, Error> {
        let mut digest = Sha256::new();
        digest.update([
            change.index as u8,
            change.worktree as u8,
            change.index_executable.into(),
        ]);
        digest.update(change.index_oid.as_bytes());
        // Identical untracked files must still have distinct review tokens.
        if change.index == '?' {
            digest.update(path.as_bytes());
            digest.update([0]);
        }
        let file = if let Some(metadata) = metadata {
            check_file_size(metadata.len())?;
            digest.update(metadata.mode().to_le_bytes());
            let mut reader = fs::File::open(self.root.join(path))
                .await?
                .take(MAX_FILE + 1);
            let mut bytes = vec![0; 64 * 1024];
            let mut total = 0;
            let mut asset_hash = asset_digest(path).map(|digest| (digest, Sha256::new()));
            loop {
                let count = reader.read(&mut bytes).await?;
                if count == 0 {
                    break;
                }
                total += count as u64;
                if total > MAX_FILE {
                    return Err(stale(
                        "A selected file grew during review. Refresh and retry.",
                    ));
                }
                digest.update(&bytes[..count]);
                if let Some((_, hash)) = &mut asset_hash {
                    hash.update(&bytes[..count]);
                }
            }
            if let Some((name, hash)) = asset_hash
                && name != format!("{:x}", hash.finalize())
            {
                return Err(conflict(
                    "A drawing asset does not match its stored digest.",
                ));
            }
            let normalized = self.hash_file(path).await?;
            digest.update(normalized.as_bytes());
            let executable = if self
                .config
                .get("core.filemode")
                .is_some_and(|value| value == "false")
            {
                change.index_executable
            } else {
                metadata.mode() & 0o100 != 0
            };
            Some(StagedFile {
                oid: normalized,
                executable,
            })
        } else {
            digest.update(b"deleted");
            None
        };
        Ok(Review {
            revision: format!("{:x}", digest.finalize()),
            file,
        })
    }

    async fn hash_file(&self, path: &str) -> Result<String, Error> {
        self.hash_worktree_file(path, Path::new(&format!("./{path}")))
            .await
    }

    async fn hash_worktree_file(&self, path: &str, file: &Path) -> Result<String, Error> {
        object_id(
            self.local(
                [
                    OsStr::new("hash-object"),
                    OsStr::new(&format!("--path={path}")),
                    OsStr::new("--"),
                    file.as_os_str(),
                ],
                "Could not read the Git-formatted file contents.",
            )
            .await?,
        )
    }

    async fn restore(&self, input: Restore) -> Result<(), Error> {
        let Restore {
            path,
            head,
            revision,
        } = input;
        check_path(&path)?;
        let state = self.status().await?;
        state.ready()?;
        self.verify_index_flags().await?;
        if state.head.as_deref() != Some(&head) {
            return Err(stale(
                "HEAD changed since review. Refresh and review the path again.",
            ));
        }
        let change = state
            .changes
            .iter()
            .find(|change| change.path.as_deref() == Some(path.as_str()))
            .ok_or_else(|| stale("That path is no longer changed. Refresh Git status."))?;
        if !change.regular || change.index != '.' || !matches!(change.worktree, 'M' | 'D') {
            return Err(conflict(
                "Only unstaged changes to regular tracked files can be restored.",
            ));
        }
        let (destination, metadata) = self.inspect_path(&path).await?;
        if metadata.is_some() != (change.worktree == 'M')
            || self
                .review(&path, change, metadata.as_ref())
                .await?
                .revision
                != revision
        {
            return Err(stale(
                "The file changed since review. Refresh and review it again.",
            ));
        }
        let entry = self
            .committed_file(&path, &head)
            .await?
            .ok_or_else(|| conflict("Git is not tracking this file in HEAD."))?;
        if entry.oid != change.index_oid || entry.executable != change.index_executable {
            return Err(conflict("The index differs from HEAD for this path."));
        }
        self.restore_attributes(&path).await?;
        let size = self
            .local(
                ["cat-file", "-s", &entry.oid],
                "Could not read the committed file size.",
            )
            .await?;
        check_file_size(
            std::str::from_utf8(&size)
                .ok()
                .and_then(|size| size.trim_end().parse().ok())
                .ok_or_else(output_error)?,
        )?;

        // Check out the exact index entry, already verified against HEAD, into
        // scratch space. Without --index Git does not refresh the live index.
        // Do not replace the live file until the new bytes are ready.
        let scratch = tempfile::Builder::new()
            .prefix(".pkm-tmp-")
            .tempdir_in(destination.parent().ok_or_else(unsupported_path)?)?;
        let mut prefix = OsStr::new("--prefix=").to_os_string();
        prefix.push(scratch.path());
        prefix.push("/");
        self.local(
            [
                OsStr::new("checkout-index"),
                &prefix,
                OsStr::new("--"),
                OsStr::new(&path),
            ],
            "Git could not prepare the restored file.",
        )
        .await?;
        let prepared = scratch.path().join(&path);
        check_file_size(fs::metadata(&prepared).await?.len())?;
        if self.hash_worktree_file(&path, &prepared).await? != entry.oid {
            return Err(conflict(
                "Git checkout conversion does not preserve the committed contents of this file.",
            ));
        }
        if let Some(digest) = asset_digest(&path)
            && digest != format!("{:x}", Sha256::digest(fs::read(&prepared).await?))
        {
            return Err(conflict(
                "The committed drawing asset does not match its stored digest.",
            ));
        }
        let entry = destination
            .strip_prefix(&self.root)
            .map_err(|_| unsupported_path())?;
        fs::rename(scratch.path().join(entry), &destination).await?;
        Ok(())
    }

    async fn restore_attributes(&self, path: &str) -> Result<(), Error> {
        // Checkout prefers indexed attributes; check both views, including
        // worktree attributes Git can fall back to when an index entry is absent.
        for options in [&[][..], &["--cached"][..]] {
            let attributes = self
                .local(
                    ["check-attr", "-z"]
                        .into_iter()
                        .chain(options.iter().copied())
                        .chain(["filter", "working-tree-encoding", "--", path]),
                    "Could not check the file's Git attributes.",
                )
                .await?;
            let mut attributes = nul_bytes(&attributes)?;
            for name in [b"filter".as_slice(), b"working-tree-encoding"] {
                if attributes.next() != Some(path.as_bytes()) || attributes.next() != Some(name) {
                    return Err(output_error());
                }
                if !matches!(attributes.next(), Some(b"unspecified" | b"unset")) {
                    return Err(conflict(
                        "A Git filter or encoding applies to this file. Restore it in a maintenance session.",
                    ));
                }
            }
        }
        Ok(())
    }

    async fn delete_untracked(&self, input: DeleteUntracked) -> Result<(), Error> {
        let DeleteUntracked {
            path,
            head,
            revision,
        } = input;
        check_path(&path)?;
        if path
            .split('/')
            .next()
            .is_some_and(|name| name.eq_ignore_ascii_case(DRAWING_ASSETS_DIR))
        {
            return Err(conflict("Managed drawing assets cannot be deleted here."));
        }
        let state = self.status().await?;
        state.ready()?;
        if state.head != head {
            return Err(stale(
                "HEAD changed since review. Refresh and review the path again.",
            ));
        }
        let mut matching = state
            .changes
            .iter()
            .filter(|change| change.path.as_deref() == Some(path.as_str()));
        let change = matching
            .next()
            .ok_or_else(|| stale("That path is no longer untracked. Refresh Git status."))?;
        // A staged deletion and its untracked replacement can share a path.
        if !change.regular || change.index != '?' || matching.next().is_some() {
            return Err(conflict(
                "Only untracked regular files can be deleted here.",
            ));
        }
        let (file, metadata) = self.inspect_path(&path).await?;
        let metadata = metadata
            .as_ref()
            .ok_or_else(|| stale("That path is no longer untracked. Refresh Git status."))?;
        if self.review(&path, change, Some(metadata)).await?.revision != revision {
            return Err(stale(
                "The file changed since review. Refresh and review it again.",
            ));
        }
        fs::remove_file(file).await?;
        Ok(())
    }

    async fn drawing_assets(
        &self,
        path: &str,
        revision: Option<String>,
    ) -> Result<BTreeSet<String>, Error> {
        let root = self.root.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            if let Some(revision) = revision {
                check_drawing_revision(&root, &path, &revision)?;
            }
            drawing_asset_paths(&root, &path)
        })
        .await
        .map_err(|_| {
            Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Drawing asset check failed.".into(),
            )
        })?
    }

    // Compare the parent's blobs to the raw, validated assets. An existing
    // digest path is immutable, even when its committed bytes are wrong.
    async fn asset_additions(
        &self,
        paths: &BTreeSet<String>,
        parent: Option<&str>,
    ) -> Result<BTreeMap<String, StagedFile>, Error> {
        if paths.is_empty() {
            return Ok(BTreeMap::new());
        }
        for path in paths {
            let file = self
                .file_metadata(path)
                .await?
                .ok_or_else(unsupported_path)?;
            check_file_size(file.len())?;
            if file.len() == 0 {
                return Err(conflict("Drawing assets cannot be empty."));
            }
            if file.mode() & 0o111 != 0 {
                return Err(conflict(
                    "Drawing assets must be regular, non-executable files.",
                ));
            }
        }
        let hashes = self
            .local(
                ["hash-object", "--no-filters", "--"]
                    .into_iter()
                    .chain(paths.iter().map(String::as_str)),
                "Could not read the raw drawing assets.",
            )
            .await?;
        let hashes = std::str::from_utf8(&hashes).map_err(|_| output_error())?;
        if hashes.lines().count() != paths.len() || !hashes.lines().all(valid_oid) {
            return Err(output_error());
        }
        let mut additions: BTreeMap<_, _> = paths
            .iter()
            .cloned()
            .zip(hashes.lines().map(|oid| StagedFile {
                oid: oid.to_owned(),
                executable: false,
            }))
            .collect();
        if let Some(parent) = parent {
            let entries = self
                .local(
                    ["ls-tree", "-z", parent, "--"]
                        .into_iter()
                        .chain(paths.iter().map(String::as_str)),
                    "Could not inspect the committed drawing assets.",
                )
                .await?;
            for entry in nul_records(entries)? {
                let (metadata, path) = entry.split_once('\t').ok_or_else(output_error)?;
                let asset = additions.remove(path).ok_or_else(output_error)?;
                if metadata.strip_prefix("100644 blob ") != Some(asset.oid.as_str()) {
                    return Err(conflict(
                        "A committed drawing asset differs from its stored bytes. Inspect it in a maintenance session.",
                    ));
                }
            }
        }
        Ok(additions)
    }

    async fn review_asset_additions(
        &self,
        additions: &BTreeMap<String, StagedFile>,
        changes: &[Change],
    ) -> Result<(), Error> {
        if additions.is_empty() {
            return Ok(());
        }
        let untracked: BTreeSet<_> = changes
            .iter()
            .filter(|change| change.index == '?')
            .filter_map(|change| change.path.as_deref())
            .collect();
        if !additions
            .keys()
            .all(|path| untracked.contains(path.as_str()))
        {
            return Err(conflict(
                "A required drawing asset is not tracked and cannot be staged. Check whether it is ignored.",
            ));
        }

        let attributes = self
            .local(
                [
                    "check-attr",
                    "-z",
                    "eol",
                    "ident",
                    "working-tree-encoding",
                    "--",
                ]
                .into_iter()
                .chain(additions.keys().map(String::as_str)),
                "Could not check Git attributes for the drawing assets.",
            )
            .await?;
        let conversion = || {
            conflict(
                "Git attributes may change a drawing asset's bytes. Exclude drawing assets from Git conversion.",
            )
        };
        let mut attributes = nul_bytes(&attributes)?;
        while let Some(_path) = attributes.next() {
            let name = attributes.next().ok_or_else(output_error)?;
            let value = attributes.next().ok_or_else(output_error)?;
            if matches!((name, value), (b"eol", b"crlf") | (b"ident", b"set"))
                || (name == b"working-tree-encoding" && !matches!(value, b"unspecified" | b"unset"))
            {
                return Err(conversion());
            }
        }
        let filtered = self
            .local(
                ["hash-object", "--"]
                    .into_iter()
                    .chain(additions.keys().map(String::as_str)),
                "Could not check the Git-formatted drawing assets.",
            )
            .await?;
        if !std::str::from_utf8(&filtered)
            .map_err(|_| output_error())?
            .lines()
            .eq(additions.values().map(|asset| asset.oid.as_str()))
        {
            return Err(conversion());
        }
        Ok(())
    }

    async fn commit(&self, input: Commit) -> Result<(), Error> {
        let message = input.message.trim();
        if message.is_empty() || message.len() > 4096 || message.contains('\0') {
            return Err(bad_request("Enter a commit message of 1–4096 bytes."));
        }
        if input.selections.is_empty() || input.selections.len() > MAX_SELECTION {
            return Err(bad_request("Select between 1 and 64 paths."));
        }
        let mut paths = BTreeSet::new();
        for selection in &input.selections {
            check_path(&selection.path)?;
            if !paths.insert(selection.path.as_str()) {
                return Err(bad_request("Select each path only once."));
            }
        }

        let state = self.status().await?;
        state.ready()?;
        self.verify_index_flags().await?;
        if state.head != input.head {
            return Err(stale(
                "HEAD changed since review. Refresh and review the selection again.",
            ));
        }
        let staged = self.staged().await?;
        if !input.retry_staged && !staged.is_empty() {
            return Err(conflict(
                "The index already has staged changes. Review the existing index before committing.",
            ));
        }
        let mut expected = BTreeMap::new();
        let mut assets = BTreeSet::new();
        for selection in &input.selections {
            let path = &selection.path;
            let change = state
                .changes
                .iter()
                .find(|change| change.path.as_ref() == Some(path))
                .ok_or_else(|| {
                    stale("A selected path is no longer changed. Select the files again.")
                })?;
            if !change.regular || (input.retry_staged && change.worktree != '.') {
                return Err(conflict(
                    "This selection includes an unsupported path or staged content with further edits.",
                ));
            }
            let metadata = self.file_metadata(path).await?;
            let review = self.review(path, change, metadata.as_ref()).await?;
            if review.revision != selection.revision {
                return Err(stale(
                    "A file changed after it was selected. Select the files again.",
                ));
            }
            let file = if input.retry_staged {
                staged
                    .get(path)
                    .cloned()
                    .ok_or_else(|| conflict("To commit the existing index, select staged paths."))?
            } else {
                review.file
            };
            if asset_digest(path).is_some() {
                if file.is_none() {
                    return Err(conflict("Committed drawing assets cannot be deleted here."));
                }
                assets.insert(path.clone());
            } else if file.is_some()
                && Path::new(path)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("excalidraw"))
            {
                assets.extend(self.drawing_assets(path, None).await?);
            }
            expected.insert(path.to_owned(), file);
        }
        let additions = self.asset_additions(&assets, state.head.as_deref()).await?;
        if !input.retry_staged {
            self.review_asset_additions(&additions, &state.changes)
                .await?;
        }
        for path in expected.keys().filter(|path| asset_digest(path).is_some()) {
            if !additions.contains_key(path) {
                return Err(conflict("Committed drawing assets cannot be changed here."));
            }
        }
        expected.extend(additions.into_iter().map(|(path, file)| (path, Some(file))));
        if input.retry_staged && expected != staged {
            return Err(conflict(
                "To commit the existing index, review and select every staged path and verify the drawing assets.",
            ));
        }
        self.commit_reviewed(&expected, state.head, input.retry_staged, message)
            .await
    }

    async fn commit_reviewed(
        &self,
        expected: &BTreeMap<String, Option<StagedFile>>,
        head: Option<String>,
        retry_staged: bool,
        message: &str,
    ) -> Result<(), Error> {
        if !retry_staged {
            self.local(
                ["add", "-A", "--"]
                    .into_iter()
                    .chain(expected.keys().map(String::as_str)),
                "Git could not stage the selection. Refresh status and review the index.",
            )
            .await?;
        }
        if &self.staged().await? != expected || self.head().await? != head {
            return Err(conflict(
                "The staged content differs from the review. No commit was made; inspect the index.",
            ));
        }
        self.local(
            ["commit", "--no-verify", "--no-gpg-sign", "--cleanup=verbatim", "-m", message],
            "Git did not confirm the commit. Refresh status and check the commit identity and staged files before retrying.",
        ).await?;
        Ok(())
    }

    async fn publish_drawing(&self, input: DrawingRevision) -> Result<PublishDrawing, Error> {
        let DrawingRevision { path, revision } = input;
        let assets = self.drawing_assets(&path, Some(revision)).await?;

        let state = self.status().await?;
        state.ready()?;
        self.verify_index_flags().await?;
        if !self.staged().await?.is_empty() {
            return Err(conflict(
                "The index already has staged changes. Review the existing index before publishing.",
            ));
        }
        let head = state
            .head
            .as_deref()
            .ok_or_else(|| conflict("Drawing publish requires existing upstream history."))?;
        let upstream = state.require_upstream()?;
        self.fetch(&upstream).await?;
        let target = self
            .upstream_head(&upstream)
            .await?
            .ok_or_else(|| conflict("The configured upstream branch is unavailable."))?;
        let change = state
            .changes
            .iter()
            .find(|change| change.path.as_deref() == Some(path.as_str()));
        let additions = self.asset_additions(&assets, Some(&target)).await?;

        let publish_head = if head != target {
            self.verify_drawing_commit(&path, head, &target, &additions)
                .await?;
            if change.is_some() {
                return Err(conflict(
                    "The pending drawing commit has newer local edits. Handle the pending commit in the Git tab before publishing again.",
                ));
            }
            self.verify_unchanged_drawing(&path, head).await?;
            head.to_owned()
        } else if let Some(change) = change {
            if !change.regular {
                return Err(unsupported_path());
            }
            let metadata = self
                .file_metadata(&path)
                .await?
                .ok_or_else(|| stale("The drawing was removed. Reload it before publishing."))?;
            let review = self.review(&path, change, Some(&metadata)).await?;
            self.review_asset_additions(&additions, &state.changes)
                .await?;
            let mut expected = BTreeMap::from([(path.clone(), review.file)]);
            expected.extend(
                additions
                    .iter()
                    .map(|(path, file)| (path.clone(), Some(file.clone()))),
            );
            self.commit_reviewed(&expected, Some(target.clone()), false, "Publish drawing")
                .await?;
            let committed = self.head().await?.ok_or_else(output_error)?;
            self.verify_drawing_commit(&path, &committed, &target, &additions)
                .await?;
            committed
        } else {
            self.verify_unchanged_drawing(&path, head).await?;
            if !additions.is_empty() {
                return Err(conflict(
                    "The committed drawing is missing required assets.",
                ));
            }
            return Ok(PublishDrawing::UpToDate);
        };

        Ok(match self.push_ref(&publish_head, &upstream).await {
            Ok(()) => PublishDrawing::Published,
            Err(error) => PublishDrawing::PushPending { message: error.1 },
        })
    }

    async fn verify_drawing_commit(
        &self,
        path: &str,
        head: &str,
        parent: &str,
        additions: &BTreeMap<String, StagedFile>,
    ) -> Result<(), Error> {
        let history_conflict = || {
            conflict(
                "Local and upstream history differ. Pull upstream changes or handle pending commits in the Git tab before publishing.",
            )
        };
        // Inspect the object's real parents, without revision walking or path filtering.
        let commit = self
            .local(
                ["cat-file", "commit", head],
                "Could not inspect the drawing commit.",
            )
            .await?;
        let parents = commit
            .split(|byte| *byte == b'\n')
            .skip(1)
            .take_while(|line| line.starts_with(b"parent "))
            .filter_map(|line| line.strip_prefix(b"parent "));
        if !parents.eq([parent.as_bytes()]) {
            return Err(history_conflict());
        }
        let changes = self
            .local(
                [
                    "diff-tree",
                    "--no-commit-id",
                    "--raw",
                    "--no-abbrev",
                    "--no-renames",
                    "--ignore-submodules=none",
                    "-r",
                    "-t",
                    "-z",
                    parent,
                    head,
                ],
                "Could not inspect the committed paths.",
            )
            .await?;
        let mut records = nul_bytes(&changes)?;
        let mut drawing_changed = false;
        let mut required: BTreeSet<_> = additions.keys().map(|path| path.as_bytes()).collect();
        // Check for unrelated empty trees too. Only ancestors of the allowed
        // paths and the exact new asset blobs may differ.
        while let Some(header) = records.next() {
            let changed = records.next().ok_or_else(output_error)?;
            let fields: Vec<_> = header.split(|byte| *byte == b' ').collect();
            let [old_mode, new_mode, _, new_oid, status] = fields.as_slice() else {
                return Err(output_error());
            };
            if changed == path.as_bytes()
                && matches!(*new_mode, b"100644" | b"100755")
                && !drawing_changed
            {
                drawing_changed = true;
            } else if *old_mode == b":000000"
                && *new_mode == b"100644"
                && *status == b"A"
                && std::str::from_utf8(changed)
                    .ok()
                    .and_then(|path| additions.get(path))
                    .is_some_and(|asset| asset.oid.as_bytes() == *new_oid)
                && required.remove(changed)
            {
                continue;
            } else if !(matches!(*old_mode, b":000000" | b":040000")
                && *new_mode == b"040000"
                && (path
                    .as_bytes()
                    .strip_prefix(changed)
                    .is_some_and(|suffix| suffix.starts_with(b"/"))
                    || (!additions.is_empty() && changed == DRAWING_ASSETS_DIR.as_bytes())))
            {
                return Err(history_conflict());
            }
        }
        if !drawing_changed || !required.is_empty() {
            return Err(history_conflict());
        }
        Ok(())
    }

    async fn verify_unchanged_drawing(&self, path: &str, head: &str) -> Result<(), Error> {
        let entry = self.committed_file(path, head).await?.ok_or_else(|| {
            conflict("Git is not tracking this drawing. Check whether it is ignored.")
        })?;
        if self.hash_file(path).await? != entry.oid {
            return Err(conflict(
                "The drawing differs from its committed contents. Review it in the Git panel before publishing.",
            ));
        }
        Ok(())
    }

    async fn committed_file(&self, path: &str, head: &str) -> Result<Option<StagedFile>, Error> {
        let entries = self
            .local(
                ["ls-tree", "-z", head, "--", path],
                "Could not inspect the committed file.",
            )
            .await?;
        let records = nul_records(entries)?;
        let entry = match records.as_slice() {
            [] => return Ok(None),
            [entry] => entry,
            _ => return Err(unsupported_path()),
        };
        let (metadata, filename) = entry.split_once('\t').ok_or_else(output_error)?;
        let Some(oid) = metadata
            .strip_prefix("100644 blob ")
            .or_else(|| metadata.strip_prefix("100755 blob "))
            .filter(|oid| valid_oid(oid) && filename == path)
        else {
            return Err(unsupported_path());
        };
        Ok(Some(StagedFile {
            oid: oid.to_owned(),
            executable: metadata.starts_with("100755 "),
        }))
    }

    async fn staged(&self) -> Result<BTreeMap<String, Option<StagedFile>>, Error> {
        let entries = self
            .local(
                [
                    "diff",
                    "--cached",
                    "--raw",
                    "--no-abbrev",
                    "--no-renames",
                    "--ignore-submodules=none",
                    "-z",
                    "--no-ext-diff",
                ],
                "Could not inspect the index.",
            )
            .await?;
        let mut records = nul_bytes(&entries)?;
        let mut staged = BTreeMap::new();
        while let Some(header) = records.next() {
            let header = std::str::from_utf8(header).map_err(|_| output_error())?;
            let fields: Vec<_> = header.split_whitespace().collect();
            let path = records
                .next()
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .filter(|path| valid_path(path))
                .ok_or_else(unsupported_path)?;
            let blob = match fields.as_slice() {
                [_, "000000", _, _, "D"] => None,
                [_, mode @ ("100644" | "100755"), _, id, "A" | "M"] if valid_oid(id) => {
                    Some(StagedFile {
                        oid: (*id).to_owned(),
                        executable: *mode == "100755",
                    })
                }
                _ => {
                    return Err(conflict(
                        "The index contains unsupported staged changes. Inspect it in a maintenance session.",
                    ));
                }
            };
            staged.insert(path.to_owned(), blob);
        }
        Ok(staged)
    }

    async fn fetch(&self, upstream: &Upstream) -> Result<(), Error> {
        let refspec = format!("+{}:{}", upstream.remote_ref(), upstream.local_ref());
        checked(
            self.run(
                [
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--no-write-fetch-head",
                    "--refmap=",
                    "origin",
                    &refspec,
                ],
                OUTPUT_LIMIT,
                Duration::from_secs(40),
            )
            .await?,
            "Fetch failed. Check the origin branch, SSH key and host key in a maintenance session.",
        )?;
        Ok(())
    }

    async fn sync_tips(
        &self,
        direction: SyncDirection,
        guard: Option<&SyncTips>,
    ) -> Result<(SyncTips, Upstream), Error> {
        let state = self.status().await?;
        state.ready()?;
        let head = state
            .head
            .clone()
            .ok_or_else(|| conflict(direction.missing_history()))?;
        if matches!(direction, SyncDirection::Pull) {
            self.verify_index_flags().await?;
        }
        let upstream = state.require_upstream()?;
        self.fetch(&upstream).await?;
        let target = self
            .upstream_head(&upstream)
            .await?
            .ok_or_else(|| conflict("The configured upstream branch is unavailable."))?;
        let tips = SyncTips {
            head,
            upstream: target,
        };
        if let Some(guard) = guard
            && (self.head().await?.as_ref() != Some(&guard.head) || &tips != guard)
        {
            return Err(stale(
                "Local or upstream history changed since preview. Preview the sync again.",
            ));
        }
        Ok((tips, upstream))
    }

    async fn sync_preview(&self, direction: SyncDirection) -> Result<SyncPreview, Error> {
        let (tips, _) = self.sync_tips(direction, None).await?;
        let (receiver, sender) = match direction {
            SyncDirection::Pull => (&tips.head, &tips.upstream),
            SyncDirection::Push => (&tips.upstream, &tips.head),
        };
        let overlaps = match self.sync_plan(receiver, sender).await? {
            SyncPlan::Existing(next) => {
                if matches!(direction, SyncDirection::Pull) && next != tips.head {
                    self.tree(&tips.head).await?;
                    self.tree(&next).await?;
                }
                Vec::new()
            }
            SyncPlan::Merge { overlaps, .. } => overlaps,
        };
        if overlaps.len() > MAX_SYNC_OVERLAPS {
            return Err(Error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Too many paths overlap to preview this sync. Inspect the branches in a maintenance session."
                    .into(),
            ));
        }
        Ok(SyncPreview { tips, overlaps })
    }

    async fn pull(&self, guard: Option<&SyncTips>) -> Result<(), Error> {
        let (tips, _) = self.sync_tips(SyncDirection::Pull, guard).await?;
        let next = self
            .combine(&tips.head, &tips.upstream, "Pull vault changes")
            .await?;
        if next == tips.head {
            return Ok(());
        }
        self.tree(&tips.head).await?;
        self.tree(&next).await?;
        self.local(
            ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", &next],
            "Pull could not update the checkout. Commit or move any local files blocking incoming changes, then retry.",
        ).await?;
        Ok(())
    }

    async fn tree(&self, tree: &str) -> Result<BTreeMap<String, String>, Error> {
        let entries = self
            .local(
                ["ls-tree", "-r", "-z", tree],
                "Could not inspect the checkout tree.",
            )
            .await?;
        let mut files = BTreeMap::new();
        for entry in nul_records(entries)? {
            let (metadata, path) = entry.split_once('\t').ok_or_else(output_error)?;
            if !(metadata.starts_with("100644 blob ") || metadata.starts_with("100755 blob "))
                || !valid_path(path)
            {
                return Err(conflict(
                    "The Git tree contains unsupported paths, symlinks, or submodules. Inspect it in a maintenance session.",
                ));
            }
            files.insert(path.to_owned(), metadata.to_owned());
        }
        Ok(files)
    }

    // Compare whole entries to the shared snapshot; never let a text merge
    // combine two versions of a drawing.
    async fn sync_plan(&self, receiver: &str, sender: &str) -> Result<SyncPlan, Error> {
        if receiver == sender {
            return Ok(SyncPlan::Existing(receiver.to_owned()));
        }
        let bases = self
            .local(
                ["merge-base", "--all", receiver, sender],
                "The branches have no common history. Inspect them in a maintenance session.",
            )
            .await?;
        let bases = std::str::from_utf8(&bases).map_err(|_| output_error())?;
        let base = bases.trim_end();
        if base.contains('\n') {
            return Err(conflict(
                "The branches have multiple common bases. Inspect them in a maintenance session.",
            ));
        }
        if !valid_oid(base) {
            return Err(output_error());
        }
        if base == receiver || base == sender {
            let next = if base == receiver { sender } else { receiver };
            return Ok(SyncPlan::Existing(next.to_owned()));
        }

        let base = self.tree(base).await?;
        let incoming = self.tree(sender).await?;
        let mut merged = self.tree(receiver).await?;
        let mut overlaps = Vec::new();
        for (path, entry) in &base {
            if incoming.contains_key(path) {
                continue;
            }
            if let Some(previous) = merged.remove(path)
                && &previous != entry
            {
                overlaps.push(SyncOverlap {
                    path: path.clone(),
                    deleted: true,
                });
            }
        }
        for (path, entry) in incoming {
            let original = base.get(&path);
            if original != Some(&entry) {
                let previous = merged.get(&path);
                if previous != original && previous != Some(&entry) {
                    overlaps.push(SyncOverlap {
                        path: path.clone(),
                        deleted: false,
                    });
                }
                merged.insert(path, entry);
            }
        }
        for path in merged.keys() {
            if path
                .match_indices('/')
                .any(|(i, _)| merged.contains_key(&path[..i]))
            {
                return Err(conflict(
                    "One branch uses a path as a file and the other as a folder. Rename one before syncing.",
                ));
            }
        }
        overlaps.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        Ok(SyncPlan::Merge {
            files: merged,
            overlaps,
        })
    }

    async fn combine(
        &self,
        receiver: &str,
        sender: &str,
        message: &'static str,
    ) -> Result<String, Error> {
        let files = match self.sync_plan(receiver, sender).await? {
            SyncPlan::Existing(next) => return Ok(next),
            SyncPlan::Merge { files, .. } => files,
        };
        let mut entries = Vec::new();
        for (path, entry) in files {
            entries.extend_from_slice(format!("{entry}\t{path}\0").as_bytes());
        }

        // Both branch tips become parents. Build the merged snapshot without
        // touching the live index or files.
        let scratch = tempfile::tempdir()?;
        let input = scratch.path().join("entries");
        fs::write(&input, entries).await?;
        let input = fs::File::open(input).await?.into_std().await;
        let index = scratch.path().join("index");
        self.sync_index(&index, ["update-index", "-z", "--index-info"], input.into())
            .await?;
        let tree = object_id(
            self.sync_index(&index, ["write-tree"], std::process::Stdio::null())
                .await?,
        )?;
        object_id(
            self.local(
                [
                    "commit-tree",
                    &tree,
                    "-p",
                    receiver,
                    "-p",
                    sender,
                    "-m",
                    message,
                ],
                "Could not create the sync commit. Check the Git commit identity.",
            )
            .await?,
        )
    }

    async fn sync_index(
        &self,
        index: &Path,
        args: impl IntoIterator<Item = &'static str>,
        input: std::process::Stdio,
    ) -> Result<Vec<u8>, Error> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(command::timeout_error());
        }
        let mut cmd = command::command(Some(&self.root));
        cmd.env("GIT_INDEX_FILE", index).args(args);
        checked(
            command::collect_with_input(cmd, input, 256, remaining.min(LOCAL_TIMEOUT)).await?,
            "Could not build the combined Git snapshot.",
        )
    }

    async fn push(&self, guard: Option<&SyncTips>) -> Result<(), Error> {
        let (tips, upstream) = self.sync_tips(SyncDirection::Push, guard).await?;
        let next = self
            .combine(&tips.upstream, &tips.head, "Push vault changes")
            .await?;
        self.push_ref(&next, &upstream).await
    }

    async fn push_ref(&self, source: &str, upstream: &Upstream) -> Result<(), Error> {
        let refspec = format!("{source}:{}", upstream.remote_ref());
        checked(
            self.run(
                [
                    "push",
                    "--no-verify",
                    "--no-recurse-submodules",
                    "--no-follow-tags",
                    "origin",
                    &refspec,
                ],
                OUTPUT_LIMIT,
                Duration::from_secs(40),
            )
            .await?,
            "Push was not confirmed. The remote may have changed, or GitHub may have denied it. Check branch rules and SSH write access.",
        )?;
        Ok(())
    }
}

fn parse_change(record: &[u8]) -> Result<Change, Error> {
    if let Some(path) = record.strip_prefix(b"? ") {
        return Ok(Change {
            path: std::str::from_utf8(path)
                .ok()
                .filter(|path| valid_path(path))
                .map(str::to_owned),
            index: '?',
            worktree: '?',
            conflict: false,
            index_oid: String::new(),
            index_executable: false,
            regular: true,
        });
    }
    let conflict = record.starts_with(b"u ");
    let fields: Vec<_> = record
        .splitn(if conflict { 11 } else { 9 }, |byte| *byte == b' ')
        .collect();
    let (xy, modes, oid, index_executable, path) = match fields.as_slice() {
        [b"1", xy, b"N...", head, index, worktree, _, oid, path] => (
            *xy,
            vec![*head, *index, *worktree],
            *oid,
            *index == b"100755",
            *path,
        ),
        [b"1", xy, _, _, _, _, _, oid, path] => (*xy, vec![], *oid, false, *path),
        [
            b"u",
            xy,
            b"N...",
            base,
            ours,
            theirs,
            worktree,
            _,
            _,
            _,
            path,
        ] => (
            *xy,
            vec![*base, *ours, *theirs, *worktree],
            &b""[..],
            false,
            *path,
        ),
        [b"u", xy, _, _, _, _, _, _, _, _, path] => (*xy, vec![], &b""[..], false, *path),
        _ => return Err(output_error()),
    };
    let [index, worktree] = xy else {
        return Err(output_error());
    };
    Ok(Change {
        path: std::str::from_utf8(path)
            .ok()
            .filter(|path| valid_path(path))
            .map(str::to_owned),
        index: *index as char,
        worktree: *worktree as char,
        conflict,
        index_oid: std::str::from_utf8(oid)
            .map_err(|_| output_error())?
            .to_owned(),
        index_executable,
        regular: !modes.is_empty()
            && modes
                .iter()
                .all(|mode| matches!(*mode, b"000000" | b"100644" | b"100755")),
    })
}

fn nul_bytes(bytes: &[u8]) -> Result<impl Iterator<Item = &[u8]>, Error> {
    if !bytes.is_empty() && !bytes.ends_with(b"\0") {
        return Err(output_error());
    }
    Ok(bytes
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty()))
}

fn nul_records(bytes: Vec<u8>) -> Result<Vec<String>, Error> {
    if !bytes.is_empty() && !bytes.ends_with(b"\0") {
        return Err(output_error());
    }
    Ok(String::from_utf8(bytes)
        .map_err(|_| output_error())?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect())
}

fn valid_oid(id: &str) -> bool {
    matches!(id.len(), 40 | 64)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn asset_digest(path: &str) -> Option<&str> {
    let (dir, digest) = path.split_once('/')?;
    (dir == DRAWING_ASSETS_DIR && digest.len() == 64 && valid_oid(digest)).then_some(digest)
}

fn object_id(bytes: Vec<u8>) -> Result<String, Error> {
    let mut id = String::from_utf8(bytes).map_err(|_| output_error())?;
    if id.ends_with('\n') {
        id.pop();
    }
    if !valid_oid(&id) {
        return Err(output_error());
    }
    Ok(id)
}

fn valid_path(path: &str) -> bool {
    // Keep these exclusions aligned with workspace path validation.
    path.len() <= 4095
        && !path.contains('\\')
        && path.split('/').count() <= 32
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && !part.eq_ignore_ascii_case(".git")
                && !part.starts_with(".pkm-tmp-")
        })
}

fn check_path(path: &str) -> Result<(), Error> {
    if !valid_path(path) {
        return Err(bad_request("That Git path is invalid or unsupported."));
    }
    Ok(())
}

fn check_file_size(size: u64) -> Result<(), Error> {
    if size > MAX_FILE {
        return Err(Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "PKM can save this file, but GitHub does not accept files over 100 MiB in regular Git."
                .into(),
        ));
    }
    Ok(())
}

fn allowed_config(key: &str, value: &str) -> bool {
    if value.contains(['\0', '\n', '\r']) {
        return false;
    }
    match key {
        "core.repositoryformatversion" => matches!(value, "0" | "1"),
        "extensions.objectformat" => matches!(value, "sha1" | "sha256"),
        "core.filemode" | "core.logallrefupdates" => matches!(value, "true" | "false"),
        "core.bare" => value == "false",
        "user.name" | "user.email" => !value.trim().is_empty(),
        "remote.origin.url" => allowed_origin(value),
        "remote.origin.fetch" => {
            if value == "+refs/heads/*:refs/remotes/origin/*" {
                return true;
            }
            let Some((source, dest)) = value
                .strip_prefix("+refs/heads/")
                .and_then(|refs| refs.split_once(':'))
            else {
                return false;
            };
            !source.contains('*') && dest.strip_prefix("refs/remotes/origin/") == Some(source)
        }
        _ if key.starts_with("branch.") && key.ends_with(".remote") => value == "origin",
        _ if key.starts_with("branch.") && key.ends_with(".merge") => {
            value.starts_with("refs/heads/")
        }
        _ => false,
    }
}

fn allowed_origin(url: &str) -> bool {
    if cfg!(test) && Path::new(url).is_absolute() && !url.contains("://") {
        return true;
    }
    let Some(repo) = url
        .strip_prefix("git@github.com:")
        .or_else(|| url.strip_prefix("ssh://git@github.com/"))
    else {
        return false;
    };
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    [owner, name].into_iter().all(|part| {
        !matches!(part, "" | "." | "..")
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    })
}

async fn exists(path: &Path) -> Result<bool, Error> {
    match fs::symlink_metadata(path).await {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(checkout_error()),
    }
}

fn checked(output: Output, failure: &'static str) -> Result<Vec<u8>, Error> {
    if output.truncated {
        return Err(Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Git output exceeded the workspace limit.".into(),
        ));
    }
    if output.code != Some(0) {
        return Err(conflict(failure));
    }
    Ok(output.bytes)
}

fn conflict(message: &'static str) -> Error {
    Error(StatusCode::CONFLICT, message.into())
}
fn bad_request(message: &'static str) -> Error {
    Error(StatusCode::BAD_REQUEST, message.into())
}
fn stale(message: &'static str) -> Error {
    Error(StatusCode::PRECONDITION_FAILED, message.into())
}
fn checkout_error() -> Error {
    conflict("Git needs an existing dedicated checkout owned by the application user.")
}
fn config_error() -> Error {
    conflict("The dedicated Git configuration is unsupported. Inspect it in a maintenance session.")
}
fn output_error() -> Error {
    conflict("Git returned entries that this workspace cannot review.")
}
fn unsupported_path() -> Error {
    conflict(
        "Git review is unavailable for symlinks, linked files, nested repositories, or special paths.",
    )
}

#[cfg(test)]
mod tests;
