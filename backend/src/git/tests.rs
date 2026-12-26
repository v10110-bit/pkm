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
async fn pull_protects_local_drafts_and_keeps_unrelated_edits() {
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
    assert_eq!(repo.pull().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(repo.head().await.unwrap(), head);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "dirty\n"
    );
    git(&fixture.local, &["restore", "--", "note.md"]);
    stdfs::write(fixture.local.join("ignored.md"), "private local\n").unwrap();
    assert_eq!(repo.pull().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("ignored.md")).unwrap(),
        "private local\n"
    );
    stdfs::remove_file(fixture.local.join("ignored.md")).unwrap();
    stdfs::write(fixture.local.join("old.md"), "staged local\n").unwrap();
    git(&fixture.local, &["add", "--", "old.md"]);
    stdfs::write(fixture.local.join("old.md"), "unstaged local\n").unwrap();
    stdfs::write(fixture.local.join("untracked.md"), "keep local\n").unwrap();
    repo.pull().await.unwrap();
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("ignored.md")).unwrap(),
        "upstream ignored\n"
    );
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "upstream\n"
    );
    assert_eq!(git(&fixture.local, &["show", ":old.md"]), "staged local\n");
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("old.md")).unwrap(),
        "unstaged local\n"
    );
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("untracked.md")).unwrap(),
        "keep local\n"
    );
    assert_eq!(repo.status().await.unwrap().behind, Some(0));
}

const DRAWING: &str = "diagrams/[test].excalidraw";

fn save_drawing(fixture: &Fixture, title: &str) -> DrawingRevision {
    save_drawing_with_asset(fixture, title, None)
}

fn save_asset(fixture: &Fixture, bytes: &str) -> String {
    stdfs::create_dir_all(fixture.local.join(DRAWING_ASSETS_DIR)).unwrap();
    let path = format!(
        "{DRAWING_ASSETS_DIR}/{:x}",
        Sha256::digest(bytes.as_bytes())
    );
    stdfs::write(fixture.local.join(&path), bytes).unwrap();
    path
}

fn save_drawing_with_asset(fixture: &Fixture, title: &str, asset: Option<&str>) -> DrawingRevision {
    let path = fixture.local.join(DRAWING);
    stdfs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut scene = serde_json::json!({
        "type": "excalidraw",
        "version": 2,
        "elements": [],
        "appState": { "name": title },
        "files": {},
    });
    if let Some(asset) = asset {
        scene["files"]["image"] = serde_json::json!({
            "id": "image",
            "created": 1,
            "mimeType": "image/svg+xml",
            "pkmAsset": asset_digest(asset).unwrap(),
        });
    }
    let bytes = serde_json::to_vec(&scene).unwrap();
    stdfs::write(path, &bytes).unwrap();
    DrawingRevision {
        path: DRAWING.to_owned(),
        revision: format!("\"{:x}\"", Sha256::digest(&bytes)),
    }
}

#[tokio::test]
async fn publish_adds_only_referenced_assets_and_reuses_committed_blobs() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let svg = "<svg>\r\n</svg>\r\n";
    let asset = save_asset(&fixture, svg);
    let orphan = save_asset(&fixture, "<svg>orphan</svg>");
    stdfs::write(fixture.local.join("note.md"), "unrelated draft\n").unwrap();

    assert_eq!(
        repo.publish_drawing(save_drawing_with_asset(&fixture, "First", Some(&asset)))
            .await
            .unwrap(),
        PublishDrawing::Published
    );
    assert_eq!(
        git(&fixture.bare, &["diff", "--name-only", "HEAD^", "HEAD"]),
        format!("{asset}\n{DRAWING}\n")
    );
    assert_eq!(git(&fixture.bare, &["show", &format!("HEAD:{asset}")]), svg);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join(&orphan)).unwrap(),
        "<svg>orphan</svg>"
    );
    assert_eq!(
        repo.publish_drawing(save_drawing_with_asset(&fixture, "Second", Some(&asset)))
            .await
            .unwrap(),
        PublishDrawing::Published
    );
    assert_eq!(
        git(&fixture.bare, &["diff", "--name-only", "HEAD^", "HEAD"]),
        format!("{DRAWING}\n")
    );
    git(&fixture.other, &["pull", "--ff-only"]);
    assert_eq!(
        drawing_asset_paths(&fixture.other, DRAWING).unwrap(),
        BTreeSet::from([asset])
    );
}

#[tokio::test]
async fn selected_drawing_commit_stages_its_assets_and_can_retry_the_exact_index() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let asset = save_asset(&fixture, "<svg/>");
    let orphan = save_asset(&fixture, "<svg>orphan</svg>");
    save_drawing_with_asset(&fixture, "Selected", Some(&asset));

    // Simulate the index left after a failed selective commit.
    git(&fixture.local, &["add", "--", DRAWING, &asset, &orphan]);
    let mut retry = selection(&repo, &[DRAWING]).await;
    retry.retry_staged = true;
    assert_eq!(
        repo.commit(retry).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    git(&fixture.local, &["restore", "--staged", "--", &orphan]);
    let mut retry = selection(&repo, &[DRAWING]).await;
    retry.retry_staged = true;
    repo.commit(retry).await.unwrap();
    assert_eq!(
        git(&fixture.local, &["diff", "--name-only", "HEAD^", "HEAD"]),
        format!("{asset}\n{DRAWING}\n")
    );

    // A fresh commit adds the next drawing revision's new dependency.
    save_drawing_with_asset(&fixture, "Next", Some(&orphan));
    repo.commit(selection(&repo, &[DRAWING]).await)
        .await
        .unwrap();
    assert_eq!(
        git(&fixture.local, &["diff", "--name-only", "HEAD^", "HEAD"]),
        format!("{orphan}\n{DRAWING}\n")
    );
}

#[tokio::test]
async fn publish_refuses_ignored_assets_and_git_conversions_before_staging() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let remote = repo.head().await.unwrap();
    let asset = save_asset(&fixture, "<svg>\r\n</svg>\r\n");
    let ignored = fixture.local.join(".git/info/exclude");
    stdfs::write(&ignored, format!("/{DRAWING_ASSETS_DIR}/\n")).unwrap();
    let input = save_drawing_with_asset(&fixture, "Ignored", Some(&asset));
    assert!(
        repo.publish_drawing(input)
            .await
            .unwrap_err()
            .1
            .contains("ignored")
    );
    stdfs::write(ignored, "").unwrap();
    stdfs::write(
        fixture.local.join(".gitattributes"),
        format!("{DRAWING_ASSETS_DIR}/* text eol=lf\n"),
    )
    .unwrap();
    let input = save_drawing_with_asset(&fixture, "Normalized", Some(&asset));
    assert!(
        repo.publish_drawing(input)
            .await
            .unwrap_err()
            .1
            .contains("Git attributes")
    );
    assert!(repo.staged().await.unwrap().is_empty());
    assert_eq!(repo.head().await.unwrap(), remote);
}

#[tokio::test]
async fn publish_only_commits_the_exact_saved_drawing() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let original_remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    stdfs::write(fixture.local.join("note.md"), "unrelated draft\n").unwrap();
    let old = save_drawing(&fixture, "Old");
    let edited = save_drawing(&fixture, "Edited");
    assert_eq!(
        repo.publish_drawing(old).await.unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(git(&fixture.local, &["rev-parse", "HEAD"]), original_remote);
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), original_remote);
    assert!(repo.staged().await.unwrap().is_empty());

    git(&fixture.local, &["add", "--", "note.md"]);
    assert!(
        repo.publish_drawing(edited)
            .await
            .unwrap_err()
            .1
            .contains("staged changes")
    );
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), original_remote);
    assert_eq!(
        repo.staged().await.unwrap().keys().collect::<Vec<_>>(),
        ["note.md"]
    );
    git(&fixture.local, &["restore", "--staged", "--", "note.md"]);

    assert_eq!(
        repo.publish_drawing(save_drawing(&fixture, "Edited"))
            .await
            .unwrap(),
        PublishDrawing::Published
    );
    let pushed = git(&fixture.bare, &["rev-parse", "HEAD"]);
    assert_eq!(pushed, git(&fixture.local, &["rev-parse", "HEAD"]));
    assert_eq!(
        git(&fixture.bare, &["diff", "--name-only", "HEAD^", "HEAD"]),
        format!("{DRAWING}\n")
    );
    assert_eq!(
        git(&fixture.bare, &["show", &format!("HEAD:{DRAWING}")]),
        stdfs::read_to_string(fixture.local.join(DRAWING)).unwrap()
    );
    assert_eq!(git(&fixture.bare, &["show", "HEAD:note.md"]), "base\n");
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "unrelated draft\n"
    );
    assert_eq!(
        repo.publish_drawing(save_drawing(&fixture, "Edited"))
            .await
            .unwrap(),
        PublishDrawing::UpToDate
    );
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), pushed);
}

#[tokio::test]
async fn publish_refuses_pending_unrelated_commits() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    // A one-commit lead touching this drawing and another path is not a retry.
    let input = save_drawing(&fixture, "Pending");
    stdfs::write(fixture.local.join("note.md"), "unrelated change\n").unwrap();
    repo.commit(selection(&repo, &[DRAWING, "note.md"]).await)
        .await
        .unwrap();
    let local = repo.head().await.unwrap();
    let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    assert_eq!(
        repo.publish_drawing(input).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert_eq!(repo.head().await.unwrap(), local);
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
}

#[tokio::test]
async fn publish_fetches_and_refuses_remote_ahead_before_committing() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let local = repo.head().await.unwrap();
    stdfs::write(fixture.other.join("note.md"), "remote edit\n").unwrap();
    git(&fixture.other, &["commit", "-am", "Remote edit"]);
    git(&fixture.other, &["push"]);
    assert_eq!(repo.status().await.unwrap().behind, Some(0));
    assert_eq!(
        repo.publish_drawing(save_drawing(&fixture, "Draft"))
            .await
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(repo.status().await.unwrap().behind, Some(1));
    assert_eq!(repo.head().await.unwrap(), local);
    assert!(repo.staged().await.unwrap().is_empty());
}

#[tokio::test]
async fn publish_retries_a_rejected_drawing_commit_without_a_duplicate() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    let asset = save_asset(&fixture, "<svg/>");
    git(
        &fixture.bare,
        &["config", "receive.hideRefs", "refs/heads/main"],
    );
    assert!(matches!(
        repo.publish_drawing(save_drawing_with_asset(&fixture, "Pending", Some(&asset)))
            .await
            .unwrap(),
        PublishDrawing::PushPending { message } if message.contains("Push was not confirmed")
    ));
    let pending = git(&fixture.local, &["rev-parse", "HEAD"]);
    assert_ne!(pending, remote);
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
    git(&fixture.bare, &["config", "--unset", "receive.hideRefs"]);

    assert_eq!(
        repo.publish_drawing(save_drawing_with_asset(&fixture, "Newer", Some(&asset)))
            .await
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
    assert_eq!(
        repo.publish_drawing(save_drawing_with_asset(&fixture, "Pending", Some(&asset)))
            .await
            .unwrap(),
        PublishDrawing::Published
    );
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), pending);
    assert_eq!(git(&fixture.local, &["rev-parse", "HEAD"]), pending);
}

#[tokio::test]
async fn publish_refuses_pending_commits_with_unrelated_or_wrong_asset_blobs() {
    for wrong_blob in [false, true] {
        let fixture = Fixture::new();
        let repo = fixture.repo().await;
        let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
        let asset = save_asset(&fixture, "<svg/>");
        let input = save_drawing_with_asset(&fixture, "Pending", Some(&asset));
        if wrong_blob {
            stdfs::write(fixture.local.join(&asset), "<svg>wrong</svg>").unwrap();
            git(&fixture.local, &["add", "--", DRAWING, &asset]);
            stdfs::write(fixture.local.join(&asset), "<svg/>").unwrap();
        } else {
            let orphan = save_asset(&fixture, "<svg>orphan</svg>");
            git(&fixture.local, &["add", "--", DRAWING, &asset, &orphan]);
        }
        git(&fixture.local, &["commit", "-m", "Unpublishable"]);
        assert_eq!(
            repo.publish_drawing(input).await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
        assert!(repo.staged().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn publish_refuses_non_drawings_and_linked_drawings() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let mut input = save_drawing(&fixture, "Draft");
    input.path = "note.md".to_string();
    assert_eq!(
        repo.publish_drawing(input).await.unwrap_err().0,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );

    let mut input = save_drawing(&fixture, "Draft");
    input.path = "linked.excalidraw".to_string();
    symlink(fixture.local.join(DRAWING), fixture.local.join(&input.path)).unwrap();
    assert_eq!(
        repo.publish_drawing(input).await.unwrap_err().0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn divergent_sync_keeps_both_histories_and_uses_whole_files_from_sender() {
    for pull in [true, false] {
        let fixture = Fixture::new();
        let repo = fixture.repo().await;
        // Even separate line edits to the same file must not be combined.
        stdfs::write(fixture.local.join("note.md"), "first\nmiddle\nlast\n").unwrap();
        git(&fixture.local, &["commit", "-am", "common note"]);
        git(&fixture.local, &["push"]);
        git(&fixture.other, &["pull", "--ff-only"]);
        stdfs::write(fixture.local.join("note.md"), "local\nmiddle\nlast\n").unwrap();
        stdfs::write(fixture.local.join("Local.md"), "local only\n").unwrap();
        stdfs::remove_file(fixture.local.join("old.md")).unwrap();
        git(&fixture.local, &["add", "--all"]);
        git(&fixture.local, &["commit", "-m", "local"]);
        stdfs::write(fixture.other.join("note.md"), "first\nmiddle\nremote\n").unwrap();
        stdfs::write(fixture.other.join("Remote.md"), "remote only\n").unwrap();
        stdfs::write(
            fixture.other.join("old.md"),
            "remote edit of locally deleted file\n",
        )
        .unwrap();
        git(&fixture.other, &["add", "--all"]);
        git(&fixture.other, &["commit", "-m", "remote"]);
        git(&fixture.other, &["push"]);
        let local = git(&fixture.local, &["rev-parse", "HEAD"]);
        let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
        let (result, expected_note, parents) = if pull {
            repo.pull().await.unwrap();
            assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
            (&fixture.local, "first\nmiddle\nremote\n", [&local, &remote])
        } else {
            stdfs::write(fixture.local.join("note.md"), "not committed\n").unwrap();
            repo.push().await.unwrap();
            assert_eq!(git(&fixture.local, &["rev-parse", "HEAD"]), local);
            assert_eq!(
                stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
                "not committed\n"
            );
            (&fixture.bare, "local\nmiddle\nlast\n", [&remote, &local])
        };
        assert_eq!(
            git(result, &["rev-parse", "HEAD^1", "HEAD^2"]),
            format!("{}{}", parents[0], parents[1])
        );
        assert_eq!(git(result, &["show", "HEAD:note.md"]), expected_note);
        assert_eq!(git(result, &["show", "HEAD:Local.md"]), "local only\n");
        assert_eq!(git(result, &["show", "HEAD:Remote.md"]), "remote only\n");
        if pull {
            assert_eq!(
                git(result, &["show", "HEAD:old.md"]),
                "remote edit of locally deleted file\n"
            );
        } else {
            assert_eq!(git(result, &["ls-tree", "HEAD", "--", "old.md"]), "");
        }
    }
}

#[tokio::test]
async fn push_when_only_remote_is_ahead_keeps_remote_tip() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    stdfs::write(fixture.other.join("note.md"), "remote\n").unwrap();
    git(&fixture.other, &["commit", "-am", "remote"]);
    git(&fixture.other, &["push"]);
    let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    repo.push().await.unwrap();
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
    repo.pull().await.unwrap();
    assert_eq!(git(&fixture.local, &["rev-parse", "HEAD"]), remote);
}

#[tokio::test]
async fn normal_push_rejects_remote_change_after_fetch() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let state = repo.status().await.unwrap();
    let upstream = state.require_upstream().unwrap();
    repo.fetch(&upstream).await.unwrap();
    stdfs::write(fixture.local.join("note.md"), "local\n").unwrap();
    git(&fixture.local, &["commit", "-am", "local"]);
    let local = repo.head().await.unwrap().unwrap();
    stdfs::write(fixture.other.join("note.md"), "remote\n").unwrap();
    git(&fixture.other, &["commit", "-am", "remote"]);
    git(&fixture.other, &["push"]);
    let remote = git(&fixture.bare, &["rev-parse", "HEAD"]);
    assert_eq!(
        repo.push_ref(&local, &upstream).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert_eq!(git(&fixture.bare, &["rev-parse", "HEAD"]), remote);
}

#[tokio::test]
async fn unfinished_merge_still_blocks_pull_and_push() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    stdfs::write(fixture.local.join("note.md"), "local\n").unwrap();
    stdfs::write(fixture.other.join("note.md"), "remote\n").unwrap();
    repo.commit(selection(&repo, &["note.md"]).await)
        .await
        .unwrap();
    git(&fixture.other, &["commit", "-am", "remote"]);
    git(&fixture.other, &["push"]);
    let upstream = repo.status().await.unwrap().require_upstream().unwrap();
    repo.fetch(&upstream).await.unwrap();
    let merge = git_process(&fixture.local, &["merge", "--no-edit", "origin/main"]);
    assert_eq!(merge.status.code(), Some(1));
    let status = repo.status().await.unwrap();
    assert_eq!(status.operation, Some("Merge"));
    assert!(status.changes.iter().any(|change| change.conflict));
    let review = repo.diff("note.md", false).await.unwrap();
    assert!(review.revision.is_none());
    assert!(review.unstaged.contains("<<<<<<<"));
    assert!(repo.pull().await.unwrap_err().1.contains("unfinished"));
    assert!(repo.push().await.unwrap_err().1.contains("unfinished"));
}

#[tokio::test]
async fn pull_does_not_touch_the_checkout_if_fetch_fails() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    let head = repo.head().await.unwrap();
    git(&fixture.bare, &["update-ref", "-d", "refs/heads/main"]);
    stdfs::write(fixture.local.join("note.md"), "keep this edit\n").unwrap();
    assert_eq!(repo.pull().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(repo.push().await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(repo.head().await.unwrap(), head);
    assert_eq!(
        stdfs::read_to_string(fixture.local.join("note.md")).unwrap(),
        "keep this edit\n"
    );
}

#[tokio::test]
async fn checkout_local_obsidian_exclude_hides_untracked_settings() {
    let fixture = Fixture::new();
    let repo = fixture.repo().await;
    stdfs::write(fixture.local.join(".git/info/exclude"), "/.obsidian/\n").unwrap();
    stdfs::create_dir(fixture.local.join(".obsidian")).unwrap();
    stdfs::write(fixture.local.join(".obsidian/workspace.json"), "{}").unwrap();
    assert!(repo.status().await.unwrap().changes.is_empty());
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
async fn selection_rejects_files_above_the_github_limit_before_staging() {
    let fixture = Fixture::new();
    let file = stdfs::File::create(fixture.local.join("TooLarge.excalidraw")).unwrap();
    file.set_len(100 * 1024 * 1024 + 1).unwrap();
    let repo = fixture.repo().await;
    assert!(matches!(
        repo.diff("TooLarge.excalidraw", true).await,
        Err(Error(StatusCode::PAYLOAD_TOO_LARGE, _))
    ));
    assert!(repo.staged().await.unwrap().is_empty());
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
