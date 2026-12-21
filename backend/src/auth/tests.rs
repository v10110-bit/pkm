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
            let (_, token, codes) =
                finish_enrollment(inner, tx, &input, "setup", None, "browser", 120)?;
            assert!(finish_enrollment(inner, tx, &input, "setup", None, "browser", 120).is_err());
            assert_eq!(codes.len(), 10);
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
