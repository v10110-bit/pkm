use crate::App;
use argon2::{
    Argon2,
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit},
};
use rand::{RngCore, rngs::OsRng};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::Path as FsPath,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use totp_rs::{Algorithm, TOTP};

const COOKIE: &str = "__Host-pkm-session";
const SESSION_TTL: i64 = 30 * 24 * 60 * 60;
const CHALLENGE_TTL: i64 = 10 * 60;
const STEP: i64 = 30;
const WINDOW: Duration = Duration::from_secs(60);

#[cfg(test)]
mod tests;

#[derive(Clone)]
pub struct Auth(Arc<Inner>);

struct Inner {
    db: Mutex<Connection>,
    cipher: XChaCha20Poly1305,
    setup_digest: Option<[u8; 32]>,
    dummy_password: String,
    passwords: Arc<Semaphore>,
    jobs: Arc<Semaphore>,
    rates: Mutex<Rates>,
}

#[derive(Default)]
struct Rates {
    primary: Rate,
    secondary: Rate,
}

struct Rate {
    start: Instant,
    total: u16,
    sources: HashMap<Option<IpAddr>, u16>,
}

impl Default for Rate {
    fn default() -> Self {
        Self {
            start: Instant::now(),
            total: 0,
            sources: HashMap::new(),
        }
    }
}

impl Rate {
    fn attempt(
        &mut self,
        source: Option<IpAddr>,
        source_limit: u16,
        total_limit: u16,
    ) -> Result<()> {
        if self.start.elapsed() >= WINDOW {
            *self = Self::default();
        }
        if self.total >= total_limit {
            return Err(Error::Throttled);
        }
        let count = self.sources.entry(source).or_default();
        if *count >= source_limit {
            return Err(Error::Throttled);
        }
        *count += 1;
        self.total += 1;
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Error {
    InvalidInput,
    InvalidCredentials,
    InvalidChallenge,
    InvalidCode,
    Unauthenticated,
    SetupUnavailable,
    NotFound,
    Throttled,
    Busy,
    Internal,
}

type Result<T> = std::result::Result<T, Error>;

impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Internal
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let (status, code, message) = match self {
            Self::InvalidInput => (
                StatusCode::BAD_REQUEST,
                "invalid_input",
                "Check the submitted fields.",
            ),
            Self::InvalidCredentials => (
                StatusCode::UNAUTHORIZED,
                "invalid_credentials",
                "The credentials are incorrect.",
            ),
            Self::InvalidChallenge => (
                StatusCode::UNAUTHORIZED,
                "invalid_challenge",
                "This request expired or was already used. Start again.",
            ),
            Self::InvalidCode => (
                StatusCode::UNAUTHORIZED,
                "invalid_code",
                "This code is incorrect or has already been used.",
            ),
            Self::Unauthenticated => (
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "Sign in to continue.",
            ),
            Self::SetupUnavailable => (
                StatusCode::CONFLICT,
                "setup_unavailable",
                "Owner setup is unavailable.",
            ),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                "not_found",
                "This session is no longer active.",
            ),
            Self::Throttled => (
                StatusCode::TOO_MANY_REQUESTS,
                "throttled",
                "Too many attempts. Try again in a minute.",
            ),
            Self::Busy => (
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "Authentication is busy. Please retry.",
            ),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Authentication could not complete the request.",
            ),
        };
        let mut response =
            (status, Json(json!({ "code": code, "message": message }))).into_response();
        if status == StatusCode::TOO_MANY_REQUESTS {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
        }
        no_store(response)
    }
}

const SCHEMA: &str = "
CREATE TABLE owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    seed BLOB NOT NULL,
    last_step INTEGER NOT NULL,
    generation INTEGER NOT NULL
);
CREATE TABLE recovery_codes (digest BLOB PRIMARY KEY NOT NULL);
CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    digest BLOB UNIQUE NOT NULL,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    revoked INTEGER,
    device TEXT NOT NULL
);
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
PRAGMA user_version = 1;";

impl Auth {
    pub fn new(data: &FsPath) -> anyhow::Result<Self> {
        let path = std::env::var_os("PKM_AUTH_KEY_FILE")
            .ok_or_else(|| anyhow::anyhow!("PKM_AUTH_KEY_FILE is required"))?;
        let secret = std::fs::read_to_string(path)
            .map_err(|_| anyhow::anyhow!("Cannot read PKM_AUTH_KEY_FILE"))?;
        let mut key = [0; 32];
        hex::decode_to_slice(secret.trim(), &mut key).map_err(|_| {
            anyhow::anyhow!("PKM_AUTH_KEY_FILE must contain a 32-byte hexadecimal key")
        })?;
        let setup_token = std::env::var("PKM_SETUP_TOKEN")
            .ok()
            .filter(|s| !s.is_empty());
        if setup_token
            .as_ref()
            .is_some_and(|token| !(32..=1024).contains(&token.len()))
        {
            anyhow::bail!("PKM_SETUP_TOKEN must be between 32 and 1024 bytes");
        }
        Self::open(data, &key, setup_token.as_deref())
    }

    fn open(data: &FsPath, key: &[u8; 32], setup_token: Option<&str>) -> anyhow::Result<Self> {
        let mut db = Connection::open(data.join("auth.sqlite3"))?;
        db.busy_timeout(Duration::from_secs(2))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            0 => tx.execute_batch(SCHEMA)?,
            1 => (),
            _ => anyhow::bail!("Unsupported auth database schema version"),
        }
        tx.commit()?;
        let auth = Self(Arc::new(Inner {
            db: Mutex::new(db),
            cipher: XChaCha20Poly1305::new(key.into()),
            setup_digest: setup_token.map(digest),
            dummy_password: hash_password(&random_hex::<32>())
                .map_err(|_| anyhow::anyhow!("Cannot initialize Argon2id"))?,
            passwords: Arc::new(Semaphore::new(1)),
            jobs: Arc::new(Semaphore::new(32)),
            rates: Mutex::default(),
        }));
        {
            let db = auth
                .0
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("Cannot open auth database"))?;
            if let Some(owner) =
                owner(&db).map_err(|_| anyhow::anyhow!("Cannot read auth database"))?
            {
                auth.0.decrypt_seed(&owner.seed).map_err(|_| {
                    anyhow::anyhow!("PKM_AUTH_KEY_FILE does not match the auth database")
                })?;
            }
        }
        Ok(auth)
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Inner) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let job = self
            .0
            .jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)?;
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let _job = job;
            work(&inner)
        })
        .await
        .map_err(|_| Error::Internal)?
    }
}

impl Inner {
    fn read<T>(&self, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let db = self.db.lock().map_err(|_| Error::Internal)?;
        work(&db)
    }

    fn write<T>(&self, work: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut db = self.db.lock().map_err(|_| Error::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = work(&tx)?;
        tx.commit()?;
        Ok(value)
    }

    fn primary(&self, source: Option<IpAddr>) -> Result<tokio::sync::OwnedSemaphorePermit> {
        let permit = self
            .passwords
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)?;
        self.rates
            .lock()
            .map_err(|_| Error::Internal)?
            .primary
            .attempt(source, 8, 24)?;
        Ok(permit)
    }

    fn secondary(&self, source: Option<IpAddr>) -> Result<()> {
        self.rates
            .lock()
            .map_err(|_| Error::Internal)?
            .secondary
            .attempt(source, 12, 36)
    }

    fn encrypt_seed(&self, seed: &[u8]) -> Result<Vec<u8>> {
        let mut nonce = [0; 24];
        OsRng.fill_bytes(&mut nonce);
        let encrypted = self
            .cipher
            .encrypt(XNonce::from_slice(&nonce), seed)
            .map_err(|_| Error::Internal)?;
        let mut stored = nonce.to_vec();
        stored.extend(encrypted);
        Ok(stored)
    }

    fn decrypt_seed(&self, stored: &[u8]) -> Result<Vec<u8>> {
        let (nonce, encrypted) = stored.split_at_checked(24).ok_or(Error::Internal)?;
        self.cipher
            .decrypt(XNonce::from_slice(nonce), encrypted)
            .map_err(|_| Error::Internal)
    }

    fn enrollment(&self, username: &str) -> Result<(Vec<u8>, Enrollment)> {
        let mut seed = vec![0; 20];
        OsRng.fill_bytes(&mut seed);
        let encrypted = self.encrypt_seed(&seed)?;
        let totp = authenticator(username, seed)?;
        let qr = totp.get_qr_base64().map_err(|_| Error::Internal)?;
        Ok((
            encrypted,
            Enrollment {
                qr: format!("data:image/png;base64,{qr}"),
                secret: totp.get_secret_base32(),
            },
        ))
    }
}

fn random_hex<const N: usize>() -> String {
    let mut random = [0; N];
    OsRng.fill_bytes(&mut random);
    hex::encode(random)
}

fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn now() -> Result<i64> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Internal)?
        .as_secs();
    seconds.try_into().map_err(|_| Error::Internal)
}

fn hash_password(password: &str) -> Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| Error::Internal)
}

fn verify_password(encoded: &str, password: &str) -> Result<bool> {
    let hash = PasswordHash::new(encoded).map_err(|_| Error::Internal)?;
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &hash)
        .is_ok())
}

fn valid_new_password(password: &str) -> bool {
    password.len() <= 1024 && password.chars().count() >= 12
}

fn valid_username(username: &str) -> bool {
    (1..=64).contains(&username.len())
        && username
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'@'))
}

fn authenticator(username: &str, seed: Vec<u8>) -> Result<TOTP> {
    TOTP::new(
        Algorithm::SHA1,
        6,
        1,
        STEP as u64,
        seed,
        Some("PKM".into()),
        username.into(),
    )
    .map_err(|_| Error::Internal)
}

fn verify_totp(totp: &TOTP, code: &str, timestamp: i64, last_step: i64) -> Result<i64> {
    if code.len() != 6 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Error::InvalidCode);
    }
    let current = timestamp / STEP;
    for step in [current, current - 1, current + 1] {
        if step >= 0
            && step > last_step
            && bool::from(
                code.as_bytes()
                    .ct_eq(totp.generate((step * STEP) as u64).as_bytes()),
            )
        {
            return Ok(step);
        }
    }
    Err(Error::InvalidCode)
}

struct Owner {
    username: String,
    password: String,
    seed: Vec<u8>,
    last_step: i64,
    generation: i64,
}

fn owner(db: &Connection) -> Result<Option<Owner>> {
    Ok(db
        .query_row(
            "SELECT username, password, seed, last_step, generation FROM owner WHERE singleton = 1",
            [],
            |row| {
                Ok(Owner {
                    username: row.get(0)?,
                    password: row.get(1)?,
                    seed: row.get(2)?,
                    last_step: row.get(3)?,
                    generation: row.get(4)?,
                })
            },
        )
        .optional()?)
}

#[derive(Serialize)]
struct Enrollment {
    qr: String,
    secret: String,
}

struct Challenge {
    generation: i64,
    session_id: Option<String>,
    username: Option<String>,
    password: Option<String>,
    seed: Option<Vec<u8>>,
}

impl Challenge {
    fn issue(&self, db: &Connection, kind: &str, timestamp: i64) -> Result<String> {
        let token = random_hex::<32>();
        db.execute("DELETE FROM challenges WHERE expires <= ?", [timestamp])?;
        db.execute(
            "INSERT INTO challenges (digest, kind, expires, generation, session_id, username, password, seed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![digest(&token), kind, timestamp + CHALLENGE_TTL, self.generation,
                self.session_id, self.username, self.password, self.seed],
        )?;
        Ok(token)
    }

    fn load(db: &Connection, token: &str, kind: &str, timestamp: i64) -> Result<Self> {
        if token.len() != 64 {
            return Err(Error::InvalidChallenge);
        }
        db.query_row(
            "SELECT generation, session_id, username, password, seed
             FROM challenges WHERE digest = ? AND kind = ? AND expires > ?",
            params![digest(token), kind, timestamp],
            |row| {
                Ok(Self {
                    generation: row.get(0)?,
                    session_id: row.get(1)?,
                    username: row.get(2)?,
                    password: row.get(3)?,
                    seed: row.get(4)?,
                })
            },
        )
        .optional()?
        .ok_or(Error::InvalidChallenge)
    }
}

fn fresh_codes(db: &Connection) -> Result<Vec<String>> {
    db.execute("DELETE FROM recovery_codes", [])?;
    let mut codes = Vec::new();
    for _ in 0..10 {
        let plain = random_hex::<16>();
        db.execute(
            "INSERT INTO recovery_codes (digest) VALUES (?)",
            [digest(&plain)],
        )?;
        codes.push(
            plain
                .as_bytes()
                .chunks(8)
                .map(|part| std::str::from_utf8(part).expect("ASCII hex"))
                .collect::<Vec<_>>()
                .join("-"),
        );
    }
    Ok(codes)
}

fn recovery_digest(code: &str) -> Result<[u8; 32]> {
    if code.len() > 64 {
        return Err(Error::InvalidCode);
    }
    let normalized = code.trim().replace('-', "").to_ascii_lowercase();
    if normalized.len() != 32 || !normalized.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::InvalidCode);
    }
    Ok(digest(&normalized))
}

#[derive(Serialize)]
struct Session {
    id: String,
    created: i64,
    expires: i64,
    device: String,
    current: bool,
}

fn session_id(db: &Connection, token: Option<&str>, timestamp: i64) -> Result<Option<String>> {
    let Some(token) = token else { return Ok(None) };
    Ok(db
        .query_row(
            "SELECT id FROM sessions WHERE digest = ? AND revoked IS NULL AND expires > ?",
            params![digest(token), timestamp],
            |row| row.get(0),
        )
        .optional()?)
}

fn require_session(db: &Connection, token: Option<&str>, timestamp: i64) -> Result<String> {
    session_id(db, token, timestamp)?.ok_or(Error::Unauthenticated)
}

fn issue_session(db: &Connection, device: &str, timestamp: i64) -> Result<String> {
    let token = random_hex::<32>();
    db.execute("DELETE FROM sessions WHERE expires <= ?", [timestamp])?;
    db.execute(
        "INSERT INTO sessions (id, digest, created, expires, device) VALUES (?, ?, ?, ?, ?)",
        params![
            random_hex::<16>(),
            digest(&token),
            timestamp,
            timestamp + SESSION_TTL,
            device
        ],
    )?;
    Ok(token)
}

fn revoke_all(db: &Connection, timestamp: i64) -> Result<()> {
    db.execute(
        "UPDATE sessions SET revoked = ? WHERE revoked IS NULL",
        [timestamp],
    )?;
    db.execute("DELETE FROM challenges", [])?;
    Ok(())
}

fn token(headers: &HeaderMap) -> Option<String> {
    let mut found = None;
    for header in headers.get_all(header::COOKIE) {
        for pair in header.to_str().ok()?.split(';') {
            if let Some((COOKIE, value)) = pair.trim().split_once('=') {
                if found.is_some()
                    || value.len() != 64
                    || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
                {
                    return None;
                }
                found = Some(value.to_owned());
            }
        }
    }
    found
}

fn cookie(response: impl IntoResponse, token: Option<&str>) -> Response {
    let (value, age) = token.map_or(("", 0), |value| (value, SESSION_TTL));
    let value = format!("{COOKIE}={value}; Path=/; Max-Age={age}; Secure; HttpOnly; SameSite=Lax");
    let mut response = response.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&value).expect("ASCII cookie"),
    );
    response
}

fn device(headers: &HeaderMap) -> String {
    headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .take(200)
                .collect()
        })
        .unwrap_or_else(|| "Unknown browser".into())
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn auth_boundary(req: Request, next: Next) -> Response {
    no_store(next.run(req).await)
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/auth/status", get(status))
        .route("/auth/setup", post(setup))
        .route("/auth/setup/confirm", post(setup_confirm))
        .route("/auth/login", post(login))
        .route("/auth/login/confirm", post(login_confirm))
        .route("/auth/recover", post(recover))
        .route("/auth/recover/confirm", post(recover_confirm))
        .route("/auth/logout", post(logout))
        .route("/auth/sessions", get(sessions))
        .route("/auth/sessions/{id}", delete(revoke))
        .route("/auth/password", post(change_password))
        .route("/auth/recovery-codes", post(regenerate_codes))
        .route("/auth/authenticator", post(rotate_authenticator))
        .route("/auth/authenticator/confirm", post(rotate_confirm))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn(auth_boundary))
}

pub async fn guard(State(app): State<App>, req: Request, next: Next) -> Response {
    let token = token(req.headers());
    let result = app
        .auth
        .run(move |inner| inner.read(|db| require_session(db, token.as_deref(), now()?)))
        .await;
    match result {
        Ok(_) => no_store(next.run(req).await),
        Err(error) => error.into_response(),
    }
}

async fn status(State(app): State<App>, headers: HeaderMap) -> Result<impl IntoResponse> {
    let token = token(&headers);
    app.auth
        .run(move |inner| {
            inner.read(|db| {
                let owner = owner(db)?;
                let current = session_id(db, token.as_deref(), now()?)?;
                let username = current.and(owner.as_ref().map(|owner| owner.username.as_str()));
                Ok(Json(json!({
                    "configured": owner.is_some(),
                    "setupAvailable": owner.is_none() && inner.setup_digest.is_some(),
                    "username": username
                })))
            })
        })
        .await
}

#[derive(Deserialize)]
struct Setup {
    username: String,
    password: String,
    token: String,
}

async fn setup(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    Json(input): Json<Setup>,
) -> Result<impl IntoResponse> {
    app.auth
        .run(move |inner| {
            let _permit = inner.primary(source(peer))?;
            if !valid_username(&input.username) || !valid_new_password(&input.password) {
                return Err(Error::InvalidInput);
            }
            let expected = inner.setup_digest.ok_or(Error::SetupUnavailable)?;
            if !bool::from(expected.ct_eq(&digest(&input.token))) {
                return Err(Error::InvalidCredentials);
            }
            if inner.read(owner)?.is_some() {
                return Err(Error::SetupUnavailable);
            }
            let password = hash_password(&input.password)?;
            let (seed, enrollment) = inner.enrollment(&input.username)?;
            inner.write(|db| {
                if owner(db)?.is_some() {
                    return Err(Error::SetupUnavailable);
                }
                let challenge = Challenge {
                    generation: 0,
                    session_id: None,
                    username: Some(input.username),
                    password: Some(password),
                    seed: Some(seed),
                }
                .issue(db, "setup", now()?)?;
                Ok(enrollment_response(challenge, enrollment))
            })
        })
        .await
}

fn source(peer: ConnectInfo<SocketAddr>) -> Option<IpAddr> {
    Some(peer.0.ip())
}

fn enrollment_response(challenge: String, enrollment: Enrollment) -> Json<serde_json::Value> {
    Json(json!({ "challenge": challenge, "enrollment": enrollment }))
}

#[derive(Deserialize)]
struct Confirm {
    challenge: String,
    code: String,
}

async fn setup_confirm(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Confirm>,
) -> Result<Response> {
    complete_enrollment(app, source(peer), headers, input, "setup").await
}

async fn recover_confirm(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Confirm>,
) -> Result<Response> {
    complete_enrollment(app, source(peer), headers, input, "recover").await
}

async fn rotate_confirm(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Confirm>,
) -> Result<Response> {
    complete_enrollment(app, source(peer), headers, input, "rotate").await
}

async fn complete_enrollment(
    app: App,
    source: Option<IpAddr>,
    headers: HeaderMap,
    input: Confirm,
    kind: &'static str,
) -> Result<Response> {
    let outcome = app
        .auth
        .run(move |inner| {
            inner.secondary(source)?;
            let browser = device(&headers);
            inner.write(|db| {
                finish_enrollment(
                    inner,
                    db,
                    &input,
                    kind,
                    token(&headers).as_deref(),
                    &browser,
                    now()?,
                )
            })
        })
        .await?;
    let (username, token, codes) = outcome;
    Ok(cookie(
        Json(json!({ "username": username, "recoveryCodes": codes })),
        Some(&token),
    ))
}

fn finish_enrollment(
    inner: &Inner,
    db: &Connection,
    input: &Confirm,
    kind: &str,
    token: Option<&str>,
    browser: &str,
    timestamp: i64,
) -> Result<(String, String, Vec<String>)> {
    let challenge = Challenge::load(db, &input.challenge, kind, timestamp)?;
    let prior = owner(db)?;
    let username = if kind == "setup" {
        if prior.is_some() || inner.setup_digest.is_none() {
            return Err(Error::SetupUnavailable);
        }
        challenge.username.ok_or(Error::Internal)?
    } else {
        let prior = prior.ok_or(Error::InvalidChallenge)?;
        if prior.generation != challenge.generation {
            return Err(Error::InvalidChallenge);
        }
        if kind == "rotate"
            && challenge.session_id.as_deref() != Some(&require_session(db, token, timestamp)?)
        {
            return Err(Error::InvalidChallenge);
        }
        prior.username
    };
    let seed = challenge.seed.ok_or(Error::Internal)?;
    let totp = authenticator(&username, inner.decrypt_seed(&seed)?)?;
    let step = verify_totp(&totp, input.code.trim(), timestamp, -1)?;
    if kind == "setup" {
        db.execute(
            "INSERT INTO owner (singleton, username, password, seed, last_step, generation)
             VALUES (1, ?, ?, ?, ?, 1)",
            params![
                username,
                challenge.password.ok_or(Error::Internal)?,
                seed,
                step
            ],
        )?;
    } else {
        db.execute(
            "UPDATE owner SET seed = ?, last_step = ?, generation = generation + 1 WHERE singleton = 1",
            params![seed, step],
        )?;
    }
    let codes = fresh_codes(db)?;
    revoke_all(db, timestamp)?;
    let token = issue_session(db, browser, timestamp)?;
    Ok((username, token, codes))
}

#[derive(Deserialize)]
struct Login {
    username: String,
    password: String,
}

async fn login(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    Json(input): Json<Login>,
) -> Result<impl IntoResponse> {
    app.auth
        .run(move |inner| {
            let _permit = inner.primary(source(peer))?;
            if input.username.len() > 64 || input.password.len() > 1024 {
                return Err(Error::InvalidCredentials);
            }
            let prior = inner.read(owner)?;
            let encoded = prior
                .as_ref()
                .map_or(inner.dummy_password.as_str(), |owner| {
                    owner.password.as_str()
                });
            if !verify_password(encoded, &input.password)? {
                return Err(Error::InvalidCredentials);
            }
            let prior = prior
                .filter(|owner| owner.username == input.username)
                .ok_or(Error::InvalidCredentials)?;
            inner.write(|db| {
                owner(db)?
                    .filter(|owner| owner.generation == prior.generation)
                    .ok_or(Error::InvalidCredentials)?;
                let challenge = Challenge {
                    generation: prior.generation,
                    session_id: None,
                    username: None,
                    password: None,
                    seed: None,
                }
                .issue(db, "login", now()?)?;
                Ok(Json(json!({ "challenge": challenge })))
            })
        })
        .await
}

async fn login_confirm(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Confirm>,
) -> Result<Response> {
    let (username, token) = app
        .auth
        .run(move |inner| {
            inner.secondary(source(peer))?;
            inner.write(|db| finish_login(inner, db, &input, &device(&headers), now()?))
        })
        .await?;
    Ok(cookie(Json(json!({ "username": username })), Some(&token)))
}

fn finish_login(
    inner: &Inner,
    db: &Connection,
    input: &Confirm,
    browser: &str,
    timestamp: i64,
) -> Result<(String, String)> {
    let challenge = Challenge::load(db, &input.challenge, "login", timestamp)?;
    let owner = owner(db)?
        .filter(|owner| owner.generation == challenge.generation)
        .ok_or(Error::InvalidChallenge)?;
    let totp = authenticator(&owner.username, inner.decrypt_seed(&owner.seed)?)?;
    let step = verify_totp(&totp, input.code.trim(), timestamp, owner.last_step)?;
    db.execute("UPDATE owner SET last_step = ? WHERE singleton = 1", [step])?;
    db.execute(
        "DELETE FROM challenges WHERE digest = ?",
        [digest(&input.challenge)],
    )?;
    let token = issue_session(db, browser, timestamp)?;
    Ok((owner.username, token))
}

async fn recover(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    Json(input): Json<Confirm>,
) -> Result<impl IntoResponse> {
    app.auth
        .run(move |inner| {
            inner.secondary(source(peer))?;
            let hash = recovery_digest(&input.code)?;
            // Generate the QR before the transaction: no recovery code is consumed on encoding failure.
            let prior = inner.read(|db| {
                let challenge = Challenge::load(db, &input.challenge, "login", now()?)?;
                owner(db)?
                    .filter(|owner| owner.generation == challenge.generation)
                    .ok_or(Error::InvalidChallenge)
            })?;
            let (seed, enrollment) = inner.enrollment(&prior.username)?;
            inner.write(|db| {
                let timestamp = now()?;
                let challenge = Challenge::load(db, &input.challenge, "login", timestamp)?;
                owner(db)?
                    .filter(|owner| owner.generation == challenge.generation)
                    .ok_or(Error::InvalidChallenge)?;
                if db.execute("DELETE FROM recovery_codes WHERE digest = ?", [hash])? != 1 {
                    return Err(Error::InvalidCode);
                }
                db.execute(
                    "DELETE FROM challenges WHERE digest = ?",
                    [digest(&input.challenge)],
                )?;
                let challenge = Challenge {
                    generation: challenge.generation,
                    session_id: None,
                    username: None,
                    password: None,
                    seed: Some(seed),
                }
                .issue(db, "recover", timestamp)?;
                Ok(enrollment_response(challenge, enrollment))
            })
        })
        .await
}

async fn logout(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    app.auth
        .run(move |inner| {
            inner.write(|db| {
                if let Some(token) = token(&headers) {
                    let timestamp = now()?;
                    db.execute(
                        "UPDATE sessions SET revoked = ? WHERE digest = ? AND revoked IS NULL",
                        params![timestamp, digest(&token)],
                    )?;
                }
                Ok(())
            })
        })
        .await?;
    Ok(cookie(StatusCode::NO_CONTENT, None))
}

async fn sessions(State(app): State<App>, headers: HeaderMap) -> Result<impl IntoResponse> {
    app.auth
        .run(move |inner| {
            inner.read(|db| {
                let timestamp = now()?;
                let current = require_session(db, token(&headers).as_deref(), timestamp)?;
                let mut query = db.prepare(
                    "SELECT id, created, expires, device FROM sessions
             WHERE revoked IS NULL AND expires > ? ORDER BY id = ? DESC, created DESC, id",
                )?;
                let sessions = query
                    .query_map(params![timestamp, current], |row| {
                        let id: String = row.get(0)?;
                        Ok(Session {
                            current: id == current,
                            id,
                            created: row.get(1)?,
                            expires: row.get(2)?,
                            device: row.get(3)?,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(Json(sessions))
            })
        })
        .await
}

async fn revoke(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    app.auth
        .run(move |inner| {
            inner.write(|db| {
                let timestamp = now()?;
                let current = require_session(db, token(&headers).as_deref(), timestamp)?;
                if id == current {
                    return Err(Error::InvalidInput);
                }
                if db.execute(
            "UPDATE sessions SET revoked = ? WHERE id = ? AND revoked IS NULL AND expires > ?",
            params![timestamp, id, timestamp],
        )? != 1 {
            return Err(Error::NotFound);
        }
                Ok(StatusCode::NO_CONTENT)
            })
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reauthenticate {
    password: String,
    code: String,
    new_password: Option<String>,
}

#[derive(Clone, Copy)]
enum AccountAction {
    Password,
    RecoveryCodes,
    Authenticator,
}

async fn change_password(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Reauthenticate>,
) -> Result<Response> {
    account_change(app, source(peer), headers, input, AccountAction::Password).await
}

async fn regenerate_codes(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Reauthenticate>,
) -> Result<Response> {
    account_change(
        app,
        source(peer),
        headers,
        input,
        AccountAction::RecoveryCodes,
    )
    .await
}

async fn rotate_authenticator(
    State(app): State<App>,
    peer: ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Reauthenticate>,
) -> Result<Response> {
    account_change(
        app,
        source(peer),
        headers,
        input,
        AccountAction::Authenticator,
    )
    .await
}

async fn account_change(
    app: App,
    source: Option<IpAddr>,
    headers: HeaderMap,
    input: Reauthenticate,
    action: AccountAction,
) -> Result<Response> {
    app.auth
        .run(move |inner| {
            let token = token(&headers);
            let prior = inner.read(|db| {
                require_session(db, token.as_deref(), now()?)?;
                owner(db)?.ok_or(Error::Internal)
            })?;
            let _permit = inner.primary(source)?;
            inner.secondary(source)?;
            if input.password.len() > 1024 || !verify_password(&prior.password, &input.password)? {
                return Err(Error::InvalidCredentials);
            }
            let new_password = if matches!(action, AccountAction::Password) {
                let password = input
                    .new_password
                    .as_deref()
                    .filter(|password| valid_new_password(password))
                    .ok_or(Error::InvalidInput)?;
                Some(hash_password(password)?)
            } else {
                None
            };
            let enrollment = if matches!(action, AccountAction::Authenticator) {
                Some(inner.enrollment(&prior.username)?)
            } else {
                None
            };
            inner.write(|db| {
                let timestamp = now()?;
                let current = require_session(db, token.as_deref(), timestamp)?;
                let owner = owner(db)?
                    .filter(|owner| owner.generation == prior.generation)
                    .ok_or(Error::Unauthenticated)?;
                let totp = authenticator(&owner.username, inner.decrypt_seed(&owner.seed)?)?;
                let step = verify_totp(&totp, input.code.trim(), timestamp, owner.last_step)?;
                db.execute("UPDATE owner SET last_step = ? WHERE singleton = 1", [step])?;
                if let Some((seed, enrollment)) = enrollment {
                    db.execute(
                        "DELETE FROM challenges WHERE kind = 'rotate' AND session_id = ?",
                        [&current],
                    )?;
                    let challenge = Challenge {
                        generation: owner.generation,
                        session_id: Some(current),
                        username: None,
                        password: None,
                        seed: Some(seed),
                    }
                    .issue(db, "rotate", timestamp)?;
                    return Ok(enrollment_response(challenge, enrollment).into_response());
                }
                let codes = if matches!(action, AccountAction::RecoveryCodes) {
                    Some(fresh_codes(db)?)
                } else {
                    None
                };
                db.execute(
                "UPDATE owner SET password = ?, generation = generation + 1 WHERE singleton = 1",
                [new_password.unwrap_or(owner.password)],
            )?;
                revoke_all(db, timestamp)?;
                let token = issue_session(db, &device(&headers), timestamp)?;
                Ok(cookie(
                    Json(json!({ "username": owner.username, "recoveryCodes": codes })),
                    Some(&token),
                ))
            })
        })
        .await
}
