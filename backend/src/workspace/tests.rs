use std::{fs, os::unix::fs::symlink};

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
    assert!(validate_edit("excalidraw", SCENE).is_ok());
    assert_eq!(
        validate_edit("excalidraw", b"{}").unwrap_err().0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
}
