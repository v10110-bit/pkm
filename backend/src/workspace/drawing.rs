use std::{borrow::Cow, collections::BTreeMap};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;

use super::*;

const ASSET_KEY: &str = "pkmAsset";

pub(super) fn parse(bytes: &[u8]) -> Result<Value> {
    let scene: Value = serde_json::from_slice(bytes).map_err(|_| invalid_scene())?;
    if scene["type"] != "excalidraw"
        || scene["version"]
            .as_u64()
            .is_none_or(|v| !(1..=2).contains(&v))
        || !scene["elements"].is_array()
        || !scene["appState"].is_object()
        || scene.get("files").is_some_and(|files| !files.is_object())
    {
        return Err(invalid_scene());
    }
    Ok(scene)
}

fn invalid_scene() -> Error {
    error(StatusCode::UNPROCESSABLE_ENTITY, "Invalid Excalidraw scene")
}

fn invalid_image() -> Error {
    error(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid Excalidraw image data or asset reference",
    )
}

enum Image<'a> {
    Inline(Option<&'a str>),
    External { digest: &'a str, mime: &'a str },
}

fn image(file: &Value) -> Result<Image<'_>> {
    let mime = file["mimeType"].as_str().ok_or_else(invalid_image)?;
    let subtype = mime.strip_prefix("image/").ok_or_else(invalid_image)?;
    if subtype.is_empty()
        || !subtype
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+-._".contains(&byte))
    {
        return Err(invalid_image());
    }
    if let Some(asset) = file.get(ASSET_KEY) {
        let digest = asset.as_str().ok_or_else(invalid_image)?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            || file.get("dataURL").is_some()
        {
            return Err(invalid_image());
        }
        return Ok(Image::External { digest, mime });
    }
    let (header, payload) = file["dataURL"]
        .as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|data| data.split_once(','))
        .ok_or_else(invalid_image)?;
    let (media_type, parameters) = header.split_once(';').unwrap_or((header, ""));
    if media_type != mime || payload.is_empty() {
        return Err(invalid_image());
    }
    // Preserve local data URLs with other encodings or parameters byte-for-byte.
    Ok(Image::Inline((parameters == "base64").then_some(payload)))
}

fn asset_path(digest: &str) -> String {
    child_path(DRAWING_ASSETS_DIR, digest)
}

fn asset_entry(workspace: &Workspace, digest: &str) -> Result<Entry> {
    workspace.get(&asset_path(digest)).map_err(|err| {
        if err.0 == StatusCode::NOT_FOUND {
            error(StatusCode::CONFLICT, "Excalidraw image asset is missing")
        } else {
            err
        }
    })
}

fn check_digest(digest: &str, hash: Sha256, size: usize) -> Result<()> {
    if size == 0 || hex::encode(hash.finalize()) != digest {
        return Err(error(
            StatusCode::CONFLICT,
            "Excalidraw image asset is corrupt",
        ));
    }
    Ok(())
}

fn verify_asset(entry: &Entry, digest: &str, limit: usize, sync: bool) -> Result<usize> {
    let mut buffer = [0; 64 * 1024];
    let mut hash = Sha256::new();
    let mut size = 0;
    if entry.stat.st_size as u64 > limit as u64 {
        return Err(too_large());
    }
    let file = entry.file()?;
    let mut reader = (&file).take(limit as u64 + 1);
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        size += count;
        if size > limit {
            return Err(too_large());
        }
        hash.update(&buffer[..count]);
    }
    check_digest(digest, hash, size)?;
    if sync {
        file.sync_all()?;
    }
    Ok(size)
}

fn ensure_asset_dir(workspace: &Workspace) -> Result<File> {
    match fs::mkdirat(
        &workspace.root,
        DRAWING_ASSETS_DIR,
        Mode::from_bits_truncate(0o755),
    ) {
        Ok(()) | Err(Errno::EXIST) => workspace.directory(DRAWING_ASSETS_DIR),
        Err(err) => Err(disk_error(err)),
    }
}

fn save_asset(dir: &File, digest: &str, bytes: &[u8]) -> Result<()> {
    match Workspace::entry(dir, digest) {
        Ok(entry) => {
            verify_asset(&entry, digest, MAX_FILE_BYTES, true)?;
            Ok(())
        }
        Err(err) if err.0 == StatusCode::NOT_FOUND => write_atomic(dir, digest, bytes, None),
        Err(err) => Err(err),
    }
}

pub(super) fn externalize<'a>(workspace: &Workspace, bytes: &'a [u8]) -> Result<Cow<'a, [u8]>> {
    let mut scene = parse(bytes)?;
    let Some(files) = scene.get_mut("files").and_then(Value::as_object_mut) else {
        return Ok(Cow::Borrowed(bytes));
    };
    let mut assets = None;
    let mut saved = BTreeSet::new();
    for file in files.values_mut() {
        let Image::Inline(payload) = image(file)? else {
            return Err(invalid_image());
        };
        let Some(payload) = payload else {
            continue;
        };
        let decoded = STANDARD.decode(payload).map_err(|_| invalid_image())?;
        let digest = hex::encode(Sha256::digest(&decoded));
        if !saved.contains(&digest) {
            if assets.is_none() {
                assets = Some(ensure_asset_dir(workspace)?);
            }
            save_asset(assets.as_ref().unwrap(), &digest, &decoded)?;
            saved.insert(digest.clone());
        }
        let file = file.as_object_mut().unwrap();
        file.remove("dataURL");
        file.insert(ASSET_KEY.to_owned(), Value::String(digest));
    }
    let Some(dir) = assets else {
        return Ok(Cow::Borrowed(bytes));
    };
    dir.sync_all()?;
    workspace.root.sync_all()?;
    serialize(&scene, true).map(Cow::Owned)
}

// A data URL consumes four bytes per three raw bytes, plus "data:" and ";base64,".
fn byte_limit(remaining: usize, mime: &str) -> Result<usize> {
    remaining
        .checked_sub(mime.len() + 13)
        .map(|length| length / 4 * 3)
        .ok_or_else(too_large)
}

fn url_len(mime: &str, size: usize) -> usize {
    mime.len() + 13 + base64::encoded_len(size, true).unwrap()
}

pub(super) fn hydrate(workspace: &Workspace, bytes: Vec<u8>) -> Result<Vec<u8>> {
    let mut scene = parse(&bytes)?;
    let Some(files) = scene.get_mut("files").and_then(Value::as_object_mut) else {
        return Ok(bytes);
    };
    let mut original = Some(bytes);
    let mut remaining = MAX_FILE_BYTES;
    for file in files.values_mut() {
        let Image::External { digest, mime } = image(file)? else {
            continue;
        };
        // Once the scene changes, the original is no longer needed.
        original = None;
        let asset = asset_entry(workspace, digest)?.bounded_bytes(byte_limit(remaining, mime)?)?;
        let mut hash = Sha256::new();
        hash.update(&asset);
        check_digest(digest, hash, asset.len())?;
        let length = url_len(mime, asset.len());
        remaining -= length;
        let mut url = String::with_capacity(length);
        url.push_str("data:");
        url.push_str(mime);
        url.push_str(";base64,");
        STANDARD.encode_string(&asset, &mut url);
        let file = file.as_object_mut().unwrap();
        file.remove(ASSET_KEY);
        file.insert("dataURL".to_owned(), Value::String(url));
    }
    match original {
        Some(bytes) => Ok(bytes),
        None => serialize(&scene, false),
    }
}

pub(super) fn asset_paths(workspace: &Workspace, bytes: &[u8]) -> Result<BTreeSet<String>> {
    let scene = parse(bytes)?;
    let mut verified = BTreeMap::new();
    let mut remaining = MAX_FILE_BYTES;
    if let Some(files) = scene["files"].as_object() {
        for file in files.values() {
            let Image::External { digest, mime } = image(file)? else {
                continue;
            };
            let limit = byte_limit(remaining, mime)?;
            let size = match verified.get(digest) {
                Some(&size) if size <= limit => size,
                Some(_) => return Err(too_large()),
                None => {
                    let size =
                        verify_asset(&asset_entry(workspace, digest)?, digest, limit, false)?;
                    verified.insert(digest, size);
                    size
                }
            };
            remaining -= url_len(mime, size);
        }
    }
    Ok(verified.into_keys().map(asset_path).collect())
}

#[derive(Default)]
struct BoundedJson(Vec<u8>);

impl Write for BoundedJson {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_FILE_BYTES - self.0.len() {
            return Err(io::Error::from(io::ErrorKind::FileTooLarge));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn serialize(scene: &Value, pretty: bool) -> Result<Vec<u8>> {
    let mut output = BoundedJson::default();
    let result = if pretty {
        serde_json::to_writer_pretty(&mut output, scene)
    } else {
        serde_json::to_writer(&mut output, scene)
    };
    result.map_err(|err| {
        if err.io_error_kind() == Some(io::ErrorKind::FileTooLarge) {
            too_large()
        } else {
            invalid_scene()
        }
    })?;
    if pretty {
        output.write_all(b"\n").map_err(|_| too_large())?;
    }
    Ok(output.0)
}
