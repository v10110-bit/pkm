use std::{
    collections::BTreeSet,
    fs::{File, Permissions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::fs::PermissionsExt,
    },
    path::{Path, PathBuf},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rustix::{
    fs::{self, AtFlags, Dir, FileType, Mode, OFlags, RenameFlags, ResolveFlags},
    io::Errno,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::OwnedMutexGuard;

use crate::{App, Error};

mod drawing;
mod media;
mod search;

type Result<T> = std::result::Result<T, Error>;

pub(crate) const MAX_FILE_BYTES: usize = 256 * 1024 * 1024;
pub(crate) const DRAWING_ASSETS_DIR: &str = ".pkm-assets";
const MAX_DEPTH: usize = 32;
const MAX_PATH: usize = 4095;
const MAX_TREE_ENTRIES: usize = 4096;
const MAX_WALK_ENTRIES: usize = 20_000;
const TEMP_PREFIX: &str = ".pkm-tmp-";
const SCENE: &[u8] = b"{\"type\":\"excalidraw\",\"version\":2,\"source\":\"https://excalidraw.com\",\"elements\":[],\"appState\":{},\"files\":{}}\n";
const CONFINED: ResolveFlags = ResolveFlags::BENEATH
    .union(ResolveFlags::NO_SYMLINKS)
    .union(ResolveFlags::NO_XDEV);

pub fn routes() -> Router<App> {
    Router::new()
        .route("/tree", get(tree))
        .route(
            "/file",
            get(get_file)
                .put(put_file)
                .layer(DefaultBodyLimit::max(MAX_FILE_BYTES)),
        )
        .route("/create", post(create))
        .route(
            "/upload",
            post(upload).layer(DefaultBodyLimit::max(MAX_FILE_BYTES)),
        )
        .route("/move", post(move_entry))
        .route("/delete", post(delete))
        .route("/search", get(search::search))
}

fn error(status: StatusCode, message: &'static str) -> Error {
    Error(status, message.into())
}

fn disk_error(errno: Errno) -> Error {
    match errno {
        Errno::NOENT => error(StatusCode::NOT_FOUND, "Path not found"),
        Errno::EXIST | Errno::NOTEMPTY | Errno::NOTDIR | Errno::ISDIR => error(
            StatusCode::CONFLICT,
            "Path already exists or has a different type",
        ),
        Errno::LOOP | Errno::XDEV | Errno::ACCESS | Errno::PERM => blocked(),
        Errno::INVAL => error(StatusCode::BAD_REQUEST, "Invalid filesystem operation"),
        _ => io::Error::from(errno).into(),
    }
}

fn blocked() -> Error {
    error(StatusCode::FORBIDDEN, "Path cannot be accessed")
}

fn too_large() -> Error {
    error(StatusCode::PAYLOAD_TOO_LARGE, "Workspace limit exceeded")
}

fn stale() -> Error {
    error(
        StatusCode::PRECONDITION_FAILED,
        "File changed or was removed",
    )
}

async fn guard(app: &App) -> Result<OwnedMutexGuard<()>> {
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        app.lock.clone().lock_owned(),
    )
    .await
    .map_err(|_| {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Workspace busy; retry shortly",
        )
    })
}

async fn blocking<T: Send + 'static>(
    app: App,
    work: impl FnOnce(Workspace) -> Result<T> + Send + 'static,
) -> Result<T> {
    let guard = guard(&app).await?;
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        work(Workspace::open(&app.root)?)
    })
    .await
    .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Workspace job failed"))?
}

fn valid_component(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.eq_ignore_ascii_case(".git")
        && !name.starts_with(TEMP_PREFIX)
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
}

fn validate(path: &str, root_ok: bool) -> Result<()> {
    if path.is_empty() && root_ok {
        return Ok(());
    }
    if path.len() > MAX_PATH
        || path.split('/').count() > MAX_DEPTH
        || !path.split('/').all(valid_component)
    {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid workspace path"));
    }
    if path
        .split('/')
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case(DRAWING_ASSETS_DIR))
    {
        return Err(blocked());
    }
    Ok(())
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

fn child_path(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn editable(ext: &str) -> bool {
    matches!(ext, "md" | "mmd" | "mermaid" | "excalidraw")
}

fn validate_edit_text(ext: &str, bytes: &[u8]) -> Result<()> {
    if !editable(ext) {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "File type is not editable",
        ));
    }
    if bytes.contains(&0) || std::str::from_utf8(bytes).is_err() {
        return Err(error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Expected UTF-8 document",
        ));
    }
    Ok(())
}

fn revision(bytes: &[u8]) -> String {
    format!("\"{}\"", hex::encode(Sha256::digest(bytes)))
}

fn require_revision(value: Option<&str>) -> Result<&str> {
    value.ok_or_else(|| error(StatusCode::PRECONDITION_REQUIRED, "File revision required"))
}

// The caller holds the workspace mutation guard and runs this off the async worker.
pub(crate) fn check_drawing_revision(root: &Path, path: &str, expected: &str) -> Result<()> {
    validate(path, false)?;
    require_drawing(path)?;
    let entry = Workspace::open(root)?.get(path).map_err(stale_if_missing)?;
    if entry.dir {
        return Err(stale());
    }
    let bytes = entry.bytes()?;
    if revision(&bytes) != expected {
        return Err(stale());
    }
    drawing::parse(&bytes)?;
    Ok(())
}

// Like check_drawing_revision, this runs off the async worker under the workspace guard.
pub(crate) fn drawing_asset_paths(root: &Path, path: &str) -> Result<BTreeSet<String>> {
    validate(path, false)?;
    require_drawing(path)?;
    let workspace = Workspace::open(root)?;
    drawing::asset_paths(&workspace, &workspace.get(path)?.bytes()?)
}

fn require_drawing(path: &str) -> Result<()> {
    if extension(path) != "excalidraw" {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected an Excalidraw drawing",
        ));
    }
    Ok(())
}

fn fd_path(fd: &impl AsRawFd) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", fd.as_raw_fd()))
}

struct Workspace {
    root: File,
}

struct Entry {
    fd: OwnedFd,
    stat: fs::Stat,
    dir: bool,
}

impl Entry {
    fn file(&self) -> Result<File> {
        if self.dir {
            return Err(error(StatusCode::CONFLICT, "Expected a file"));
        }
        // The pathname names our still-open descriptor, never a repository-provided link.
        Ok(File::open(fd_path(&self.fd))?)
    }

    fn bytes(&self) -> Result<Vec<u8>> {
        self.bounded_bytes(MAX_FILE_BYTES)
    }

    fn bounded_bytes(&self, limit: usize) -> Result<Vec<u8>> {
        if self.stat.st_size as u64 > limit as u64 {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        self.file()?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(too_large());
        }
        Ok(bytes)
    }

    fn directory(&self) -> Result<File> {
        if !self.dir {
            return Err(error(StatusCode::CONFLICT, "Expected a directory"));
        }
        let fd = fs::openat2(
            &self.fd,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            CONFINED,
        )
        .map_err(disk_error)?;
        Ok(File::from(fd))
    }
}

impl Workspace {
    fn open(root: &Path) -> Result<Self> {
        let fd = fs::open(
            root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(disk_error)?;
        Ok(Self {
            root: File::from(fd),
        })
    }

    fn entry(parent: &File, name: &str) -> Result<Entry> {
        let fd = fs::openat2(
            parent,
            name,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            CONFINED,
        )
        .map_err(disk_error)?;
        let stat = fs::fstat(&fd).map_err(disk_error)?;
        let dir = match FileType::from_raw_mode(stat.st_mode) {
            FileType::Directory => {
                if exists(&fd, ".git")?
                    || (exists(&fd, "HEAD")? && exists(&fd, "objects")? && exists(&fd, "refs")?)
                {
                    return Err(blocked());
                }
                true
            }
            FileType::RegularFile if stat.st_nlink == 1 => false,
            _ => return Err(blocked()),
        };
        Ok(Entry { fd, stat, dir })
    }

    fn directory(&self, path: &str) -> Result<File> {
        let mut dir = self.root.try_clone()?;
        if !path.is_empty() {
            for name in path.split('/') {
                dir = Self::entry(&dir, name)?.directory()?;
            }
        }
        Ok(dir)
    }

    fn get(&self, path: &str) -> Result<Entry> {
        let (parent, name) = split(path);
        Self::entry(&self.directory(parent)?, name)
    }

    fn put(&self, path: &str, expected: &str, bytes: &[u8]) -> Result<String> {
        let (parent, name) = split(path);
        let parent = self.directory(parent).map_err(stale_if_missing)?;
        let entry = Self::entry(&parent, name).map_err(stale_if_missing)?;
        if entry.dir || revision(&entry.bytes()?) != expected {
            return Err(stale());
        }
        let ext = extension(path);
        validate_edit_text(&ext, bytes)?;
        let stored = if ext == "excalidraw" {
            drawing::externalize(self, bytes)?
        } else {
            bytes.into()
        };
        write_atomic(&parent, name, &stored, Some(entry.stat.st_mode & 0o777))?;
        Ok(revision(&stored))
    }

    fn create(&self, path: &str, directory: bool, bytes: &[u8]) -> Result<()> {
        let (parent, name) = split(path);
        let components: Vec<_> = parent.split('/').filter(|part| !part.is_empty()).collect();
        create_parents(&self.root, &components, &|parent| {
            if directory {
                fs::mkdirat(parent, name, Mode::from_bits_truncate(0o755)).map_err(disk_error)?;
                parent.sync_all()?;
                Ok(())
            } else if extension(path) == "excalidraw" {
                match Self::entry(parent, name) {
                    Ok(_) => return Err(disk_error(Errno::EXIST)),
                    Err(err) if err.0 == StatusCode::NOT_FOUND => (),
                    Err(err) => return Err(err),
                }
                let stored = drawing::externalize(self, bytes)?;
                write_atomic(parent, name, &stored, None)
            } else {
                write_atomic(parent, name, bytes, None)
            }
        })
    }

    fn move_entry(&self, path: &str, to: &str) -> Result<()> {
        let (source, old_name) = split(path);
        let (target, new_name) = split(to);
        let source = self.directory(source)?;
        let entry = Self::entry(&source, old_name)?;
        let target = self.directory(target)?;
        if entry.dir {
            // Validate descendants before relocating them, including paths the tree omits.
            let mut budget = MAX_WALK_ENTRIES;
            walk(&entry.directory()?, to, &mut budget, true, &mut |_, _| {
                Ok(false)
            })?;
        }
        fs::renameat_with(&source, old_name, &target, new_name, RenameFlags::NOREPLACE)
            .map_err(disk_error)?;
        target.sync_all()?;
        source.sync_all()?;
        Ok(())
    }

    fn delete(&self, path: &str, expected: Option<&str>) -> Result<()> {
        let (parent, name) = split(path);
        let map_missing = |err| {
            if expected.is_some() {
                stale_if_missing(err)
            } else {
                err
            }
        };
        let parent = self.directory(parent).map_err(map_missing)?;
        let entry = Self::entry(&parent, name).map_err(map_missing)?;
        let flags = if entry.dir {
            if expected.is_some() {
                return Err(stale());
            }
            AtFlags::REMOVEDIR
        } else {
            let expected = require_revision(expected)?;
            if revision(&entry.bytes()?) != expected {
                return Err(stale());
            }
            AtFlags::empty()
        };
        fs::unlinkat(&parent, name, flags).map_err(disk_error)?;
        parent.sync_all()?;
        Ok(())
    }
}

fn exists(fd: &OwnedFd, name: &str) -> Result<bool> {
    match fs::statat(fd, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) => Ok(true),
        Err(Errno::NOENT) => Ok(false),
        Err(err) => Err(disk_error(err)),
    }
}

fn stale_if_missing(err: Error) -> Error {
    if matches!(err.0, StatusCode::NOT_FOUND | StatusCode::CONFLICT) {
        stale()
    } else {
        err
    }
}

fn create_parents(
    parent: &File,
    components: &[&str],
    create: &impl Fn(&File) -> Result<()>,
) -> Result<()> {
    let Some((&name, rest)) = components.split_first() else {
        return create(parent);
    };
    match Workspace::entry(parent, name) {
        Ok(entry) => create_parents(&entry.directory()?, rest, create),
        Err(err) if err.0 == StatusCode::NOT_FOUND => {
            fs::mkdirat(parent, name, Mode::from_bits_truncate(0o755)).map_err(disk_error)?;
            let result = Workspace::entry(parent, name)
                .and_then(|entry| entry.directory())
                .and_then(|dir| create_parents(&dir, rest, create));
            if result.is_err() {
                let _ = fs::unlinkat(parent, name, AtFlags::REMOVEDIR);
            }
            parent.sync_all()?;
            result
        }
        Err(err) => Err(err),
    }
}

fn write_atomic(parent: &File, name: &str, bytes: &[u8], mode: Option<u32>) -> Result<()> {
    let mut temp = tempfile::Builder::new()
        .prefix(TEMP_PREFIX)
        .tempfile_in(fd_path(parent))?;
    temp.as_file_mut().write_all(bytes)?;
    if let Some(mode) = mode {
        temp.as_file()
            .set_permissions(Permissions::from_mode(mode))?;
    }
    temp.as_file().sync_all()?;
    let temporary_name = temp
        .path()
        .file_name()
        .expect("temporary path has a basename");
    let flags = if mode.is_some() {
        RenameFlags::empty()
    } else {
        RenameFlags::NOREPLACE
    };
    fs::renameat_with(parent, temporary_name, parent, name, flags).map_err(disk_error)?;
    parent.sync_all()?;
    Ok(())
}

fn walk(
    dir: &File,
    parent: &str,
    budget: &mut usize,
    strict: bool,
    visit: &mut impl FnMut(String, &Entry) -> Result<bool>,
) -> Result<bool> {
    for item in Dir::read_from(dir).map_err(disk_error)? {
        let item = item.map_err(disk_error)?;
        let name = item.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        if *budget == 0 {
            return if strict { Err(too_large()) } else { Ok(true) };
        }
        *budget -= 1;
        let name = match name.to_str() {
            Ok(name) if valid_component(name) => name,
            _ if strict => return Err(blocked()),
            _ => continue,
        };
        let path = child_path(parent, name);
        if validate(&path, false).is_err() {
            if strict {
                return Err(too_large());
            }
            continue;
        }
        let entry = match Workspace::entry(dir, name) {
            Ok(entry) => entry,
            Err(err)
                if !strict && matches!(err.0, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND) =>
            {
                continue;
            }
            Err(err) => return Err(err),
        };
        if visit(path.clone(), &entry)? {
            return Ok(true);
        }
        if entry.dir {
            let child = match entry.directory() {
                Ok(child) => child,
                Err(err) if !strict && err.0 == StatusCode::FORBIDDEN => continue,
                Err(err) => return Err(err),
            };
            if walk(&child, &path, budget, strict, visit)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[derive(Deserialize)]
struct PathQuery {
    #[serde(default)]
    path: String,
}

#[derive(Serialize)]
struct TreeEntry {
    path: String,
    dir: bool,
}

async fn tree(
    State(app): State<App>,
    Query(query): Query<PathQuery>,
) -> Result<Json<Vec<TreeEntry>>> {
    validate(&query.path, true)?;
    blocking(app, move |workspace| {
        let dir = workspace.directory(&query.path)?;
        let mut entries = Vec::new();
        for (index, item) in Dir::read_from(&dir).map_err(disk_error)?.enumerate() {
            if index >= MAX_TREE_ENTRIES + 2 {
                return Err(too_large());
            }
            let item = item.map_err(disk_error)?;
            let Ok(name) = item.file_name().to_str() else {
                continue;
            };
            let path = child_path(&query.path, name);
            if validate(&path, false).is_err() {
                continue;
            }
            match Workspace::entry(&dir, name) {
                Ok(entry) => entries.push(TreeEntry {
                    path,
                    dir: entry.dir,
                }),
                Err(err) if matches!(err.0, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND) => (),
                Err(err) => return Err(err),
            }
        }
        entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.path.cmp(&b.path)));
        Ok(Json(entries))
    })
    .await
}

async fn get_file(
    State(app): State<App>,
    Query(query): Query<PathQuery>,
    request_headers: HeaderMap,
) -> Result<Response> {
    validate(&query.path, false)?;
    blocking(app, move |workspace| {
        let bytes = workspace.get(&query.path)?.bytes()?;
        let revision = revision(&bytes);
        let ext = extension(&query.path);
        let mime = if editable(&ext) {
            "text/plain; charset=utf-8"
        } else {
            media::mime(&ext, &bytes).unwrap_or("application/octet-stream")
        };
        let mut headers = HeaderMap::new();
        headers.insert(header::ETAG, revision.parse().expect("valid digest header"));
        headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
        headers.insert(header::CONTENT_TYPE, mime.parse().unwrap());
        headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox".parse().unwrap(),
        );
        if mime == "application/octet-stream" {
            headers.insert(header::CONTENT_DISPOSITION, "attachment".parse().unwrap());
        }
        let matches = request_headers
            .get_all(header::IF_NONE_MATCH)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(',').map(str::trim))
            .any(|value| value == "*" || value.strip_prefix("W/").unwrap_or(value) == revision);
        if matches {
            if ext == "excalidraw" {
                drawing::asset_paths(&workspace, &bytes)?;
            }
            Ok((StatusCode::NOT_MODIFIED, headers).into_response())
        } else {
            let bytes = if ext == "excalidraw" {
                drawing::hydrate(&workspace, bytes)?
            } else {
                bytes
            };
            Ok((headers, bytes).into_response())
        }
    })
    .await
}

#[derive(Serialize)]
struct Saved {
    revision: String,
}

async fn put_file(
    State(app): State<App>,
    Query(query): Query<PathQuery>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Saved>> {
    validate(&query.path, false)?;
    let expected = require_revision(
        headers
            .get(header::IF_MATCH)
            .and_then(|tag| tag.to_str().ok()),
    )?
    .to_owned();
    blocking(app, move |workspace| {
        let revision = workspace.put(&query.path, &expected, &bytes)?;
        Ok(Json(Saved { revision }))
    })
    .await
}

#[derive(Deserialize)]
struct Create {
    path: String,
    dir: bool,
}

async fn create(State(app): State<App>, Json(input): Json<Create>) -> Result<StatusCode> {
    validate(&input.path, false)?;
    let ext = extension(&input.path);
    if !input.dir && !editable(&ext) {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported document type",
        ));
    }
    let bytes = if ext == "excalidraw" { SCENE } else { b"" };
    blocking(app, move |workspace| {
        workspace.create(&input.path, input.dir, bytes)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

async fn upload(
    State(app): State<App>,
    Query(query): Query<PathQuery>,
    bytes: Bytes,
) -> Result<StatusCode> {
    validate(&query.path, false)?;
    blocking(app, move |workspace| {
        let ext = extension(&query.path);
        if editable(&ext) {
            validate_edit_text(&ext, &bytes)?;
        } else if media::mime(&ext, &bytes).is_none() {
            return Err(error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Unsupported attachment or invalid media",
            ));
        }
        workspace.create(&query.path, false, &bytes)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[derive(Deserialize)]
struct Move {
    path: String,
    to: String,
}

async fn move_entry(State(app): State<App>, Json(input): Json<Move>) -> Result<StatusCode> {
    validate(&input.path, false)?;
    validate(&input.to, false)?;
    blocking(app, move |workspace| {
        workspace.move_entry(&input.path, &input.to)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[derive(Deserialize)]
struct Delete {
    path: String,
    revision: Option<String>,
}

async fn delete(State(app): State<App>, Json(input): Json<Delete>) -> Result<StatusCode> {
    validate(&input.path, false)?;
    blocking(app, move |workspace| {
        workspace.delete(&input.path, input.revision.as_deref())?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[cfg(test)]
mod tests;
