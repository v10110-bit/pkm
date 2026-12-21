use std::{
    fs as stdfs,
    os::unix::fs::{PermissionsExt, symlink},
    process::Command,
};

use super::*;
use tempfile::TempDir;

struct Fixture {
    _directory: TempDir,
    local: PathBuf,
    other: PathBuf,
    bare: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let bare = root.join("remote.git");
        git(
            root,
            &["init", "--bare", "--initial-branch=main", "remote.git"],
        );
        git(root, &["clone", "remote.git", "local"]);
        let local = root.join("local");
        let other = root.join("other");
        identity(&local);
        stdfs::write(local.join("note.md"), "base\n").unwrap();
        stdfs::write(local.join("old.md"), "rename me\n").unwrap();
        stdfs::write(local.join(".gitignore"), "ignored.md\nscratch/\n").unwrap();
        git(&local, &["add", "--all"]);
        git(&local, &["commit", "-m", "fixture"]);
        git(&local, &["push", "origin", "main"]);
        git(root, &["clone", "remote.git", "other"]);
        identity(&other);
        Self {
            _directory: directory,
            local,
            other,
            bare,
        }
    }

    async fn repo(&self) -> Repo {
        Repo::open(self.local.clone()).await.unwrap()
    }
}

fn git(path: &Path, args: &[&str]) -> String {
    let output = git_process(path, args);
    assert!(
        output.status.success(),
        "fixture command failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn git_process(path: &Path, args: &[&str]) -> std::process::Output {
    Command::new("/usr/bin/git")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ALLOW_PROTOCOL", "file")
        .args(["-c", "core.hooksPath=/dev/null"])
        .current_dir(path)
        .args(args)
        .output()
        .unwrap()
}

fn identity(path: &Path) {
    git(path, &["config", "user.name", "Fixture"]);
    git(path, &["config", "user.email", "fixture@example.invalid"]);
}

async fn selection(repo: &Repo, paths: &[&str]) -> Commit {
    let mut selections = Vec::new();
    for path in paths {
        let diff = repo.diff(path, true).await.unwrap();
        assert!(diff.staged.is_empty() && diff.unstaged.is_empty());
        selections.push(Selection {
            path: (*path).to_owned(),
            revision: diff.revision.unwrap(),
        });
    }
    Commit {
        head: repo.head().await.unwrap(),
        message: "Selected changes".into(),
        selections,
        retry_staged: false,
    }
}

#[tokio::test]
async fn unborn_branch_reviews_and_commits_only_the_selection() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    git(root, &["init", "--initial-branch=main"]);
    identity(root);
    stdfs::write(root.join("Draft.md"), "selected\n").unwrap();
    stdfs::write(root.join("Other.md"), "leave untracked\n").unwrap();
    let repo = Repo::open(root.to_owned()).await.unwrap();
    let before = repo.status().await.unwrap();
    assert_eq!(before.branch.as_deref(), Some("main"));
    assert_eq!(before.head, None);
    assert_eq!(before.changes.len(), 2);
    assert!(
        repo.diff("Draft.md", false)
            .await
            .unwrap()
            .unstaged
            .contains("+selected")
    );
    repo.commit(selection(&repo, &["Draft.md"]).await)
        .await
        .unwrap();
    let after = repo.status().await.unwrap();
    assert!(after.head.is_some());
    assert_eq!(after.changes[0].path.as_deref(), Some("Other.md"));
    assert_eq!(git(root, &["ls-tree", "--name-only", "HEAD"]), "Draft.md\n");
}

#[tokio::test]
async fn selected_commit_move_and_odd_path_leave_other_drafts() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let odd = "--[日本] data.md";
    stdfs::write(fixture.local.join("note.md"), "draft\n").unwrap();
    stdfs::write(fixture.local.join(odd), "selected text\n").unwrap();
    stdfs::set_permissions(
        fixture.local.join(odd),
        stdfs::Permissions::from_mode(0o755),
    )
    .unwrap();
    stdfs::rename(fixture.local.join("old.md"), fixture.local.join("new.md")).unwrap();
    let initial_remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    let reviewed = repo.diff(odd, false).await.unwrap();
    assert!(reviewed.unstaged.contains("+selected text"));
    let reviewed = repo.diff("old.md", false).await.unwrap();
    assert!(reviewed.unstaged.contains("-rename me"));
    repo.commit(selection(&repo, &[odd, "old.md", "new.md"]).await)
        .await
        .unwrap();
    assert_eq!(git(&fixture.local, &["show", "HEAD:note.md"]), "base\n");
    assert_eq!(
        git(&fixture.local, &["show", &format!("HEAD:{odd}")]),
        "selected text\n"
    );
    assert!(git(&fixture.local, &["ls-tree", "HEAD", "--", odd]).starts_with("100755 blob "));
    assert_eq!(git(&fixture.local, &["show", "HEAD:new.md"]), "rename me\n");
    assert!(!git(&fixture.local, &["ls-tree", "--name-only", "HEAD"]).contains("old.md"));
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), initial_remote);
    let state = repo.status().await.unwrap();
    assert_eq!((state.ahead, state.behind), (Some(1), Some(0)));
    assert_eq!(state.changes.len(), 1);
    assert_eq!(state.changes[0].path.as_deref(), Some("note.md"));
    repo.push().await.unwrap();
    assert_ne!(git(&fixture.bare, &["rev-parse", "HEAD"]), initial_remote);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "draft\n"
    );
}

#[tokio::test]
async fn reviewed_bytes_and_head_are_rechecked_and_staged_retry_is_explicit() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    stdfs::write(fixture.local.join("note.md"), "first\n").unwrap();
    let older = selection(&repo, &["note.md"]).await;
    let original_head = repo.head().await.unwrap();
    stdfs::write(fixture.local.join("note.md"), "later\n").unwrap();
    assert_eq!(
        repo.commit(older).await.unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    assert!(repo.staged().await.unwrap().is_empty());
    let mut wrong_head = selection(&repo, &["note.md"]).await;
    wrong_head.head = Some("old HEAD".into());
    assert_eq!(
        repo.commit(wrong_head).await.unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    git(&fixture.local, &["add", "--", "note.md"]);
    stdfs::write(fixture.local.join("old.md"), "keep unstaged\n").unwrap();
    assert_eq!(
        repo.commit(selection(&repo, &["note.md"]).await)
            .await
            .unwrap_err()
            .0,
        StatusCode::CONFLICT,
    );
    assert_eq!(repo.head().await.unwrap(), original_head);
    let mut unrelated = selection(&repo, &["old.md"]).await;
    unrelated.retry_staged = true;
    assert_eq!(
        repo.commit(unrelated).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    let mut retry = selection(&repo, &["note.md"]).await;
    retry.retry_staged = true;
    assert!(
        repo.diff("note.md", false)
            .await
            .unwrap()
            .staged
            .contains("+later")
    );
    repo.commit(retry).await.unwrap();
    assert_eq!(git(&fixture.local, &["show", "HEAD:note.md"]), "later\n");
    assert_eq!(git(&fixture.local, &["show", "HEAD:old.md"]), "rename me\n");
}

#[tokio::test]
async fn fetch_only_updates_tracking_and_pull_preserves_local_work() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let head = repo.head().await.unwrap();
    stdfs::write(fixture.other.join("note.md"), "upstream\n").unwrap();
    stdfs::write(fixture.other.join("ignored.md"), "upstream ignored\n").unwrap();
    git(
        &fixture.other,
        &["add", "-f", "--", "note.md", "ignored.md"],
    );
    git(&fixture.other, &["commit", "-m", "remote edit"]);
    git(&fixture.other, &["push"]);
    let remote = repo.status().await.unwrap().upstream.unwrap();
    assert_eq!(repo.status().await.unwrap().behind, Some(0));
    repo.fetch(&remote).await.unwrap();
    assert_eq!(repo.status().await.unwrap().behind, Some(1));
    assert_eq!(repo.head().await.unwrap(), head);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "base\n"
    );

    stdfs::write(fixture.local.join("note.md"), "dirty\n").unwrap();
    assert!(
        repo.pull()
            .await
            .unwrap_err()
            .1
            .contains("clean working tree")
    );
    stdfs::write(fixture.local.join("note.md"), "base\n").unwrap();
    stdfs::write(fixture.local.join("ignored.md"), "private local\n").unwrap();
    assert_eq!(repo.pull().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("ignored.md")).unwrap(),
        "private local\n"
    );
    assert_eq!(repo.head().await.unwrap(), head);

    stdfs::remove_file(fixture.local.join("ignored.md")).unwrap();
    repo.pull().await.unwrap();
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "upstream\n"
    );
    assert_eq!(repo.status().await.unwrap().behind, Some(0));
}

#[tokio::test]
async fn divergent_history_and_non_fast_forward_push_are_refused() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    stdfs::write(fixture.local.join("note.md"), "local\n").unwrap();
    stdfs::write(fixture.other.join("note.md"), "remote\n").unwrap();
    repo.commit(selection(&repo, &["note.md"]).await)
        .await
        .unwrap();
    git(&fixture.other, &["commit", "-am", "remote"]);
    git(&fixture.other, &["push"]);
    let local_head = repo.head().await.unwrap();
    let remote_head = git(&fixture.bare, &["rev-parse", "HEAD"]);
    assert_eq!(repo.push().await.unwrap_err().0, StatusCode::CONFLICT);
    assert!(repo.pull().await.unwrap_err().1.contains("diverged"));
    assert_eq!(repo.head().await.unwrap(), local_head);
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote_head);

    let merge = git_process(&fixture.local, &["merge", "--no-edit", "origin/main"]);
    assert_eq!(merge.status.code(), Some(1));
    let status = repo.status().await.unwrap();
    assert_eq!(status.operation, Some("Merge"));
    assert!(status.changes.iter().any(|change| change.conflict));
    let review = repo.diff("note.md", false).await.unwrap();
    assert!(review.revision.is_none());
    assert!(review.unstaged.contains("<<<<<<<"));
    assert!(repo.pull().await.unwrap_err().1.contains("unfinished"));
}

#[tokio::test]
async fn pull_refuses_to_replace_directory_containing_ignored_files() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let head = repo.head().await.unwrap();
    stdfs::write(fixture.other.join("scratch"), "remote file\n").unwrap();
    git(&fixture.other, &["add", "--", "scratch"]);
    git(&fixture.other, &["commit", "-m", "remote scratch file"]);
    git(&fixture.other, &["push"]);
    stdfs::create_dir(fixture.local.join("scratch")).unwrap();
    stdfs::write(
        fixture.local.join("scratch/local.md"),
        "untracked ignored file\n",
    )
    .unwrap();
    assert!(repo.status().await.unwrap().changes.is_empty());
    assert_eq!(repo.pull().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(repo.head().await.unwrap(), head);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("scratch/local.md")).unwrap(),
        "untracked ignored file\n"
    );
}

#[tokio::test]
async fn diff_refuses_links_and_git_config_includes() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let outside = fixture.other.join("note.md");
    symlink(&outside, fixture.local.join("symlink.md")).unwrap();
    stdfs::hard_link(&outside, fixture.local.join("hardlink.md")).unwrap();
    assert!(matches!(
        repo.diff("symlink.md", false).await,
        Err(Error(StatusCode::CONFLICT, _))
    ));
    assert!(matches!(
        repo.diff("hardlink.md", false).await,
        Err(Error(StatusCode::CONFLICT, _))
    ));
    assert!(matches!(
        repo.diff("../other/note.md", false).await,
        Err(Error(StatusCode::BAD_REQUEST, _))
    ));
    git(
        &fixture.local,
        &["config", "--add", "include.path", outside.to_str().unwrap()],
    );
    assert!(matches!(
        Repo::open(fixture.local).await,
        Err(Error(StatusCode::CONFLICT, _))
    ));
}

#[tokio::test]
async fn child_timeout_and_output_limits() {
    let mut child = tokio::process::Command::new("/usr/bin/sleep");
    child.arg("20");
    let timeout = command::collect(child, 32, Duration::from_millis(20)).await;
    assert!(matches!(
        timeout,
        Err(Error(StatusCode::GATEWAY_TIMEOUT, _))
    ));
    let mut child = tokio::process::Command::new("/usr/bin/yes");
    child.arg("fixture");
    let output = command::collect(child, 64, Duration::from_secs(2))
        .await
        .unwrap();
    assert!(output.truncated);
    assert_eq!(output.bytes.len(), 64);
}

#[tokio::test]
async fn dropped_request_keeps_workspace_locked_until_job_finishes() {
    let fixture = Fixture::new();
    let lock = Arc::new(Mutex::new(()));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (finish_tx, finish_rx) = tokio::sync::oneshot::channel();
    let request = tokio::spawn(locked(
        fixture.local.clone(),
        lock.clone(),
        false,
        |_| async {
            started_tx.send(()).unwrap();
            finish_rx.await.unwrap();
            Ok(())
        },
    ));
    started_rx.await.unwrap();
    request.abort();
    assert!(lock.try_lock().is_err());
    finish_tx.send(()).unwrap();
    drop(
        tokio::time::timeout(Duration::from_secs(1), lock.lock())
            .await
            .unwrap(),
    );
}
