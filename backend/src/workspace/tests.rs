use std::{fs, os::unix::fs::symlink};

use serde_json::json;

use super::*;

#[test]
fn path_policy_checks_every_component() {
    for path in [
        "",
        "/",
        "/a.md",
        "a/",
        "a//b",
        "a/../b",
        "a/./b",
        "a/.Git/config",
        "a\\b",
        "a/\nb",
        "a/.pkm-tmp-test",
    ] {
        assert_eq!(
            validate(path, false).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
    }
    assert!(validate("", true).is_ok());
    assert!(validate("über/笔记.md", false).is_ok());
    assert!(validate("hidden/.private.md", false).is_ok());
    assert!(validate(&format!("{}b", "a/".repeat(MAX_DEPTH)), false).is_err());
    for managed in [
        ".pkm-assets",
        ".PKM-Assets/image",
        ".pkm-assets/nested/a.md",
    ] {
        assert_eq!(
            validate(managed, false).unwrap_err().0,
            StatusCode::FORBIDDEN
        );
    }
}

#[test]
fn create_save_and_delete_require_safe_preconditions() {
    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let path = "IT/Network/笔记.md";
    workspace.create(path, false, b"old bytes").unwrap();
    assert_eq!(
        workspace.create(path, false, b"collision").unwrap_err().0,
        StatusCode::CONFLICT
    );
    fs::set_permissions(root.path().join(path), Permissions::from_mode(0o640)).unwrap();
    let expected = revision(&workspace.get(path).unwrap().bytes().unwrap());
    let actual = workspace.put(path, &expected, b"new bytes").unwrap();
    assert_eq!(actual, revision(b"new bytes"));
    assert_eq!(
        workspace.put(path, &expected, b"lost draft").unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(fs::read(root.path().join(path)).unwrap(), b"new bytes");
    assert_eq!(
        fs::metadata(root.path().join(path))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o640
    );
    assert_eq!(
        fs::read_dir(root.path().join("IT/Network"))
            .unwrap()
            .count(),
        1
    );
    assert_eq!(
        workspace.delete(path, None).unwrap_err().0,
        StatusCode::PRECONDITION_REQUIRED
    );
    assert_eq!(
        workspace.delete(path, Some(&expected)).unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    workspace.delete(path, Some(&actual)).unwrap();
    assert_eq!(
        workspace.put(path, &actual, b"recreate").unwrap_err().0,
        StatusCode::PRECONDITION_FAILED
    );
    assert!(!root.path().join(path).exists());
}

#[test]
fn unsupported_content_survives_collision_and_folder_delete() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("folder")).unwrap();
    fs::write(root.path().join("folder/.unknown"), [0xff, 0, 0xaa]).unwrap();
    fs::write(root.path().join("known.md"), b"keep").unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    assert_eq!(
        workspace.delete("folder", None).unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        workspace
            .move_entry("known.md", "folder/.unknown")
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    let original = workspace.get("folder/.unknown").unwrap().bytes().unwrap();
    assert_eq!(
        workspace
            .put("folder/.unknown", &revision(&original), b"replace")
            .unwrap_err()
            .0,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    workspace.move_entry("folder", "renamed").unwrap();
    assert_eq!(
        fs::read(root.path().join("renamed/.unknown")).unwrap(),
        original
    );
    assert_eq!(fs::read(root.path().join("known.md")).unwrap(), b"keep");
}

#[test]
fn links_and_nested_repositories_are_excluded() {
    let root = tempfile::tempdir().unwrap();
    let unrelated = tempfile::tempdir().unwrap();
    let original = unrelated.path().join("original.md");
    fs::write(&original, b"unchanged").unwrap();
    symlink(unrelated.path(), root.path().join("symlink")).unwrap();
    fs::hard_link(&original, root.path().join("hard.md")).unwrap();
    fs::create_dir_all(root.path().join("outer/nested")).unwrap();
    fs::write(root.path().join("outer/nested/.git"), b"gitdir: elsewhere").unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    assert!(
        matches!(workspace.get("symlink/original.md"), Err(err) if err.0 == StatusCode::FORBIDDEN)
    );
    assert!(matches!(workspace.get("hard.md"), Err(err) if err.0 == StatusCode::FORBIDDEN));
    assert_eq!(
        workspace
            .create("outer/nested/new.md", false, b"hello")
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        workspace.move_entry("outer", "relocated").unwrap_err().0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        workspace
            .create("symlink/new.md", false, b"hello")
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    assert!(!unrelated.path().join("new.md").exists());
    assert_eq!(fs::read(original).unwrap(), b"unchanged");
}

#[test]
fn file_read_rejects_more_than_256_mib() {
    let root = tempfile::tempdir().unwrap();
    let file = std::fs::File::create(root.path().join("Large.excalidraw")).unwrap();
    file.set_len(256 * 1024 * 1024 + 1).unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let entry = workspace.get("Large.excalidraw").unwrap();
    assert_eq!(entry.bytes().unwrap_err().0, StatusCode::PAYLOAD_TOO_LARGE);
}

#[test]
fn media_checks_type_and_dimensions_and_empty_scene_is_valid() {
    let png: [u8; 67] = [
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    assert_eq!(media::mime("png", &png), Some("image/png"));
    assert_eq!(media::mime("gif", &png), None);
    assert_eq!(media::mime("svg", b"<svg></svg>"), None);
    let mut huge = png;
    huge[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
    assert_eq!(media::mime("png", &huge), None);
    assert!(drawing::parse(SCENE).is_ok());
    assert_eq!(
        drawing::parse(b"{}").unwrap_err().0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
}

const PNG_URL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDdC0AAAAAElFTkSuQmCC";

fn scene_with_file(file: serde_json::Value) -> Vec<u8> {
    let mut scene = drawing::parse(SCENE).unwrap();
    scene["files"]["image-1"] = file;
    serde_json::to_vec(&scene).unwrap()
}

fn native_scene() -> Vec<u8> {
    scene_with_file(json!({
        "id": "image-1", "mimeType": "image/png", "dataURL": PNG_URL,
        "created": 1234, "custom": {"retained": true},
    }))
}

#[test]
fn drawings_share_blobs_and_hydrate_all_metadata() {
    use std::os::unix::fs::MetadataExt;

    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let native = native_scene();
    workspace.create("First.excalidraw", false, SCENE).unwrap();
    let stored_revision = workspace
        .put("First.excalidraw", &revision(SCENE), &native)
        .unwrap();
    let paths = drawing_asset_paths(root.path(), "First.excalidraw").unwrap();
    assert_eq!(paths.len(), 1);
    let asset_path = paths.first().unwrap();
    let asset = root.path().join(asset_path);
    let inode = asset.metadata().unwrap().ino();

    workspace
        .create("nested/Second.excalidraw", false, &native)
        .unwrap();
    assert_eq!(
        paths,
        drawing_asset_paths(root.path(), "nested/Second.excalidraw").unwrap()
    );
    assert_eq!(
        fs::read_dir(root.path().join(DRAWING_ASSETS_DIR))
            .unwrap()
            .count(),
        1,
    );
    assert_eq!(asset.metadata().unwrap().ino(), inode);

    let stored = fs::read(root.path().join("First.excalidraw")).unwrap();
    assert_eq!(stored_revision, revision(&stored));
    assert_ne!(stored_revision, revision(&native));
    assert!(stored.contains(&b'\n'));
    let stored_file = &drawing::parse(&stored).unwrap()["files"]["image-1"];
    assert_eq!(stored_file["mimeType"], "image/png");
    assert_eq!(stored_file["created"], 1234);
    assert!(stored_file.get("dataURL").is_none());
    assert_eq!(
        asset_path,
        &format!(
            "{DRAWING_ASSETS_DIR}/{}",
            stored_file["pkmAsset"].as_str().unwrap()
        )
    );
    check_drawing_revision(root.path(), "First.excalidraw", &stored_revision).unwrap();
    let hydrated = drawing::hydrate(&workspace, stored).unwrap();
    assert_eq!(
        drawing::parse(&hydrated).unwrap(),
        drawing::parse(&native).unwrap()
    );

    workspace
        .create("Exported.excalidraw", false, &hydrated)
        .unwrap();
    assert_eq!(
        paths,
        drawing_asset_paths(root.path(), "Exported.excalidraw").unwrap()
    );
}

#[test]
fn stale_writes_and_upload_collisions_do_not_create_assets() {
    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let path = "Existing.excalidraw";
    workspace.create(path, false, SCENE).unwrap();
    let native = native_scene();
    assert_eq!(
        workspace
            .put(path, &revision(b"old"), &native)
            .unwrap_err()
            .0,
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(
        workspace.create(path, false, &native).unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert!(!root.path().join(DRAWING_ASSETS_DIR).exists());
    assert_eq!(fs::read(root.path().join(path)).unwrap(), SCENE);
}

#[test]
fn dangling_corrupt_and_linked_assets_fail_reads_and_publication() {
    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let path = "Drawing.excalidraw";
    workspace.create(path, false, &native_scene()).unwrap();
    let asset = root.path().join(
        drawing_asset_paths(root.path(), path)
            .unwrap()
            .first()
            .unwrap(),
    );
    let stored = fs::read(root.path().join(path)).unwrap();
    let assert_failure = |status| {
        assert_eq!(
            drawing_asset_paths(root.path(), path).unwrap_err().0,
            status
        );
        assert_eq!(
            drawing::hydrate(&workspace, stored.clone()).unwrap_err().0,
            status
        );
    };

    fs::write(&asset, b"wrong bytes").unwrap();
    assert_failure(StatusCode::CONFLICT);
    assert_eq!(
        workspace
            .put(path, &revision(&stored), &native_scene())
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(fs::read(root.path().join(path)).unwrap(), stored);
    assert_eq!(fs::read(&asset).unwrap(), b"wrong bytes");
    fs::remove_file(&asset).unwrap();
    assert_failure(StatusCode::CONFLICT);
    symlink(root.path().join(path), &asset).unwrap();
    assert_failure(StatusCode::FORBIDDEN);

    fs::rename(
        root.path().join(DRAWING_ASSETS_DIR),
        root.path().join("other"),
    )
    .unwrap();
    symlink("other", root.path().join(DRAWING_ASSETS_DIR)).unwrap();
    assert_failure(StatusCode::FORBIDDEN);
}

#[test]
fn external_drawing_paths_are_strict_and_opaque_references_are_rejected() {
    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let path = "Drawing.excalidraw";
    for file in [
        json!({"mimeType": "image/png", "pkmAsset": "../secret.png"}),
        json!({"mimeType": "image/png", "pkmAsset": "A".repeat(64)}),
        json!({"mimeType": "image/png", "dataURL": "https://example.com/image.png"}),
        json!({"mimeType": "image/png", "oldAssetPath": ".assets/old.png"}),
    ] {
        let bytes = scene_with_file(file);
        fs::write(root.path().join(path), &bytes).unwrap();
        assert_eq!(
            drawing_asset_paths(root.path(), path).unwrap_err().0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            drawing::hydrate(&workspace, bytes.clone()).unwrap_err().0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            workspace
                .put(path, &revision(&bytes), &bytes)
                .unwrap_err()
                .0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    assert!(!root.path().join(DRAWING_ASSETS_DIR).exists());
}

#[test]
fn plain_and_non_base64_drawing_payloads_remain_unchanged() {
    let root = tempfile::tempdir().unwrap();
    let workspace = Workspace::open(root.path()).unwrap();
    let svg = scene_with_file(json!({
        "mimeType": "image/svg+xml",
        "dataURL": "data:image/svg+xml,%3Csvg%2F%3E",
    }));
    for (path, bytes) in [("Plain.excalidraw", SCENE), ("Inline.excalidraw", &svg)] {
        workspace.create(path, false, bytes).unwrap();
        let stored = fs::read(root.path().join(path)).unwrap();
        assert_eq!(stored, bytes);
        assert_eq!(drawing::hydrate(&workspace, stored).unwrap(), bytes);
        assert!(drawing_asset_paths(root.path(), path).unwrap().is_empty());
    }
    assert!(!root.path().join(DRAWING_ASSETS_DIR).exists());
}
