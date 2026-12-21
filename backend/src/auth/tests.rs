use super::*;

#[test]
fn replayed_and_expired_codes_are_rejected() {
    let totp = authenticator("test", vec![7; 20]).unwrap();
    let code = totp.generate(3000);
    assert_eq!(verify_totp(&totp, &code, 3002, -1).unwrap(), 100);
    assert!(verify_totp(&totp, &code, 3002, 100).is_err());
    assert!(verify_totp(&totp, &code, 3060, -1).is_err());
}

#[test]
fn enrollment_is_one_use_and_sessions_persist_until_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let key = [1; 32];
    let auth = Auth::open(dir.path(), &key, Some("fixture")).unwrap();
    let inner = &auth.0;
    let seed = vec![2; 20];
    let challenge = Challenge {
        generation: 0,
        session_id: None,
        username: Some("owner".into()),
        password: Some(inner.dummy_password.clone()),
        seed: Some(inner.encrypt_seed(&seed).unwrap()),
    };
    let token = inner
        .write(|tx| {
            let input = Confirm {
                challenge: challenge.issue(tx, "setup", 100)?,
                code: authenticator("owner", seed)?.generate(120),
            };
            let (_, token) = finish_enrollment(inner, tx, &input, "setup", None, "browser", 120)?;
            assert!(finish_enrollment(inner, tx, &input, "setup", None, "browser", 120).is_err());
            assert!(require_session(tx, Some(&token), 120 + SESSION_TTL).is_err());
            Ok(token)
        })
        .unwrap();
    drop(auth);
    assert!(Auth::open(dir.path(), &[3; 32], None).is_err());
    let reopened = Auth::open(dir.path(), &key, None).unwrap();
    reopened
        .0
        .write(|tx| {
            require_session(tx, Some(&token), 150)?;
            revoke_all(tx, 151)?;
            assert!(require_session(tx, Some(&token), 152).is_err());
            Ok(())
        })
        .unwrap();
}

#[test]
fn v1_upgrade_preserves_owner_and_sessions_and_removes_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let key = [1; 32];
    let seed = vec![2; 20];
    let mut db = Connection::open(dir.path().join("auth.sqlite3")).unwrap();
    let tx = db.transaction().unwrap();
    tx.execute_batch(SCHEMA).unwrap();
    tx.execute_batch(
        "CREATE TABLE recovery_codes (digest BLOB PRIMARY KEY NOT NULL);
         CREATE TABLE challenges (
             digest BLOB PRIMARY KEY NOT NULL,
             kind TEXT NOT NULL CHECK (kind IN ('setup', 'login', 'recover', 'rotate')),
             expires INTEGER NOT NULL,
             generation INTEGER NOT NULL,
             session_id TEXT,
             username TEXT,
             password TEXT,
             seed BLOB
         );
         PRAGMA user_version = 1;",
    )
    .unwrap();
    let nonce = [3; 24];
    let cipher = XChaCha20Poly1305::new((&key).into());
    let mut encrypted_seed = nonce.to_vec();
    encrypted_seed.extend(
        cipher
            .encrypt(XNonce::from_slice(&nonce), seed.as_slice())
            .unwrap(),
    );
    let password = hash_password("fixture-owner-password").unwrap();
    tx.execute(
        "INSERT INTO owner (singleton, username, password, seed, last_step, generation)
         VALUES (1, 'owner', ?, ?, 4, 3)",
        params![password, encrypted_seed],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO recovery_codes (digest) VALUES (?)",
        [digest("fixture-recovery-code")],
    )
    .unwrap();
    let revoked = issue_session(&tx, "old browser", 100).unwrap();
    revoke_all(&tx, 110).unwrap();
    let session = issue_session(&tx, "browser", 120).unwrap();
    let challenge = Challenge {
        generation: 3,
        session_id: None,
        username: None,
        password: None,
        seed: None,
    };
    let recovery = challenge.issue(&tx, "recover", 120).unwrap();
    let login = challenge.issue(&tx, "login", 120).unwrap();
    tx.commit().unwrap();
    drop(db);

    let auth = Auth::open(dir.path(), &key, None).unwrap();
    auth.0
        .write(|tx| {
            assert_eq!(
                tx.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?,
                2
            );
            assert!(!tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'recovery_codes')",
                [],
                |row| row.get::<_, bool>(0),
            )?);
            assert!(matches!(
                Challenge::load(tx, &recovery, "recover", 150),
                Err(Error::InvalidChallenge)
            ));
            assert!(challenge.issue(tx, "recover", 150).is_err());
            require_session(tx, Some(&session), 150)?;
            assert_eq!(
                require_session(tx, Some(&revoked), 150),
                Err(Error::Unauthenticated)
            );
            let saved = owner(tx)?.unwrap();
            assert_eq!(saved.username, "owner");
            assert_eq!(saved.password, password);
            assert_eq!(saved.last_step, 4);
            let input = Confirm {
                challenge: login,
                code: authenticator("owner", seed)?.generate(150),
            };
            finish_login(&auth.0, tx, &input, "new browser", 150)?;
            Ok(())
        })
        .unwrap();
}
