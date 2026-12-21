use std::{collections::HashMap, process::Stdio, time::Duration};

use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::oneshot,
    time::{Instant, timeout_at},
};

use super::*;

const MAX_RESULTS: usize = 100;
const MAX_FILES: usize = 384;
const MAX_SCAN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SEARCH_FILE: u64 = 2 * 1024 * 1024;
const MAX_OUTPUT: u64 = 1024 * 1024;
const BATCH_SIZE: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum SearchMode {
    Name,
    Text,
}

#[derive(Deserialize)]
pub(super) struct SearchQuery {
    q: String,
    mode: SearchMode,
}

#[derive(Serialize)]
pub(super) struct Hit {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

pub(super) async fn search(
    State(app): State<App>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<Hit>>> {
    let query_text = query.q.trim().to_owned();
    if query_text.is_empty() {
        return Ok(Json(Vec::new()));
    }
    if query_text.len() > 256 || query_text.chars().any(char::is_control) {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid search query"));
    }
    let results = match query.mode {
        SearchMode::Name => {
            blocking(app, move |workspace| search_names(workspace, &query_text)).await?
        }
        SearchMode::Text => {
            let guard = guard(&app).await?;
            let (mut output, result) = oneshot::channel();
            // This job owns the lock until the last child is reaped, even if the request drops.
            tokio::spawn(async move {
                let result = search_text(app.root, guard, &query_text, &mut output).await;
                let _ = output.send(result);
            });
            result
                .await
                .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Search job failed"))??
        }
    };
    Ok(Json(results))
}

fn search_names(workspace: Workspace, query: &str) -> Result<Vec<Hit>> {
    let query = query.to_lowercase();
    let mut hits = Vec::new();
    let mut budget = MAX_WALK_ENTRIES;
    walk(
        &workspace.root,
        "",
        &mut budget,
        false,
        &mut |path, entry| {
            if !entry.dir && path.to_lowercase().contains(&query) {
                hits.push(Hit {
                    path,
                    line: None,
                    text: None,
                });
            }
            Ok(hits.len() == MAX_RESULTS)
        },
    )?;
    hits.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(hits)
}

fn collect_files(workspace: Workspace) -> Result<Vec<(String, File)>> {
    let mut files = Vec::new();
    let mut remaining = MAX_SCAN_BYTES;
    let mut budget = MAX_WALK_ENTRIES;
    walk(
        &workspace.root,
        "",
        &mut budget,
        false,
        &mut |path, entry| {
            let size = entry.stat.st_size as u64;
            if !entry.dir
                && size > 0
                && size <= MAX_SEARCH_FILE
                && size <= remaining
                && matches!(extension(&path).as_str(), "md" | "mermaid" | "mmd" | "txt")
            {
                match entry.file() {
                    Ok(file) => {
                        files.push((path, file));
                        remaining -= size;
                    }
                    Err(err) if err.0 == StatusCode::FORBIDDEN => (),
                    Err(err) => return Err(err),
                }
            }
            Ok(files.len() == MAX_FILES || remaining == 0)
        },
    )?;
    Ok(files)
}

async fn search_text(
    root: PathBuf,
    guard: OwnedMutexGuard<()>,
    query: &str,
    request: &mut oneshot::Sender<Result<Vec<Hit>>>,
) -> Result<Vec<Hit>> {
    let deadline = Instant::now() + Duration::from_secs(4);
    let (result, _guard) = tokio::task::spawn_blocking(move || {
        (Workspace::open(&root).and_then(collect_files), guard)
    })
    .await
    .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Search job failed"))?;
    let mut files = result?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hits = Vec::new();
    for batch in files.chunks(BATCH_SIZE) {
        let Some(output) = run_rg(batch, query, deadline, request).await? else {
            break;
        };
        append_hits(batch, &output, &mut hits);
        if hits.len() == MAX_RESULTS {
            break;
        }
    }
    Ok(hits)
}

fn rg_path(file: &File) -> String {
    // The parent retains these exact verified files until ripgrep has exited.
    format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd())
}

async fn run_rg(
    batch: &[(String, File)],
    query: &str,
    deadline: Instant,
    request: &mut oneshot::Sender<Result<Vec<Hit>>>,
) -> Result<Option<Vec<u8>>> {
    if request.is_closed() || Instant::now() >= deadline {
        return Ok(None);
    }
    let mut child = Command::new("rg")
        .env_clear()
        .args([
            "--no-config",
            "--fixed-strings",
            "--ignore-case",
            "--line-number",
            "--with-filename",
            "--no-heading",
            "--null",
            "--color",
            "never",
            "--max-columns",
            "800",
            "--max-count",
            "4",
            "--threads",
            "1",
            "-e",
            query,
            "--",
        ])
        .args(batch.iter().map(|(_, file)| rg_path(file)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| error(StatusCode::SERVICE_UNAVAILABLE, "Text search unavailable"))?;
    let mut stdout = child
        .stdout
        .take()
        .expect("ripgrep stdout was piped")
        .take(MAX_OUTPUT + 1);
    let mut output = Vec::new();
    let completed = tokio::select! {
        _ = request.closed() => false,
        result = timeout_at(deadline, stdout.read_to_end(&mut output)) => {
            matches!(result, Ok(Ok(_))) && output.len() as u64 <= MAX_OUTPUT
        }
    };
    if !completed {
        child.kill().await?;
        return Ok(None);
    }
    let status = match timeout_at(deadline, child.wait()).await {
        Ok(result) => result?,
        Err(_) => {
            child.kill().await?;
            return Ok(None);
        }
    };
    if !status.success() && status.code() != Some(1) {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "Text search failed"));
    }
    Ok(Some(output))
}

fn append_hits(batch: &[(String, File)], output: &[u8], hits: &mut Vec<Hit>) {
    let paths: HashMap<_, _> = batch
        .iter()
        .map(|(path, file)| (rg_path(file), path))
        .collect();
    for record in output.split(|byte| *byte == b'\n') {
        let Ok(record) = std::str::from_utf8(record) else {
            continue;
        };
        let Some((file, matched)) = record.split_once('\0') else {
            continue;
        };
        let Some(path) = paths.get(file) else {
            continue;
        };
        let Some((line, text)) = matched.split_once(':') else {
            continue;
        };
        let Ok(line) = line.parse() else { continue };
        hits.push(Hit {
            path: (*path).to_owned(),
            line: Some(line),
            text: Some(text.trim_end_matches('\r').to_owned()),
        });
        if hits.len() == MAX_RESULTS {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, os::unix::fs::symlink, sync::Arc};

    use super::*;

    #[tokio::test]
    async fn literal_search_only_reads_allowed_files() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("笔记.md"), "ordinary\nA.B\nAxB\n").unwrap();
        fs::write(root.path().join("private.html"), "a.b\n").unwrap();
        fs::create_dir(root.path().join("nested")).unwrap();
        fs::write(root.path().join("nested/.git"), "gitdir: elsewhere").unwrap();
        fs::write(root.path().join("nested/note.md"), "a.b\n").unwrap();
        symlink("笔记.md", root.path().join("alias.md")).unwrap();
        let (mut output, _receiver) = oneshot::channel();
        let guard = Arc::new(tokio::sync::Mutex::new(())).lock_owned().await;
        let hits = search_text(root.path().to_owned(), guard, "a.b", &mut output)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "笔记.md");
        assert_eq!(hits[0].line, Some(2));
        assert_eq!(hits[0].text.as_deref(), Some("A.B"));
    }
}
