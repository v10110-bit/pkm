mod auth;
mod git;
mod workspace;

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{env, fs, net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::{net::TcpListener, signal, sync::Mutex};
use tower_http::{
    limit::RequestBodyLimitLayer,
    services::{ServeDir, ServeFile},
};

#[derive(Clone)]
pub struct App {
    pub root: PathBuf,
    pub lock: Arc<Mutex<()>>,
    pub auth: Option<auth::Auth>,
}

#[derive(Debug, thiserror::Error)]
#[error("{1}")]
pub struct Error(pub StatusCode, pub String);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({"error": self.1}))).into_response()
    }
}

impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        let (status, message) = match err.kind() {
            NotFound => (StatusCode::NOT_FOUND, "Path not found"),
            AlreadyExists | DirectoryNotEmpty => {
                (StatusCode::CONFLICT, "Path exists or folder is not empty")
            }
            PermissionDenied => (StatusCode::FORBIDDEN, "Permission denied"),
            _ => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Filesystem operation failed",
            ),
        };
        tracing::warn!(kind=?err.kind(), "I/O error");
        Self(status, message.into())
    }
}

async fn protect(State(origin): State<HeaderValue>, req: Request, next: Next) -> Response {
    let read = matches!(*req.method(), Method::GET | Method::HEAD);
    if !read
        && (req.headers().get(header::ORIGIN) != Some(&origin)
            || !req.headers().get("x-pkm").is_some_and(|v| v == "1"))
    {
        return Error(StatusCode::FORBIDDEN, "Invalid request origin".into()).into_response();
    }
    let mut res = next.run(req).await;
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    res
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(
        "default-src 'self'; base-uri 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; frame-src 'self' blob:; frame-ancestors 'self'; form-action 'self'"
    ));
    res
}

fn routes(app: App, origin: HeaderValue, assets: PathBuf) -> Router {
    let api = workspace::routes().merge(git::routes());
    let api = if app.auth.is_some() {
        api.route_layer(middleware::from_fn_with_state(app.clone(), auth::guard))
            .merge(auth::routes())
    } else {
        api.route("/auth/status", get(auth::status))
    };
    let api = api
        .layer(middleware::from_fn_with_state(origin, protect))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(RequestBodyLimitLayer::new(workspace::MAX_FILE_BYTES))
        .with_state(app);
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .nest("/api", api)
        .route_service("/diagram", ServeFile::new(assets.join("index.html")))
        .fallback_service(ServeDir::new(assets))
        .layer(middleware::from_fn(security_headers))
}

fn path(name: &str) -> Result<PathBuf> {
    PathBuf::from(env::var(name).with_context(|| format!("{name} must be set"))?)
        .canonicalize()
        .with_context(|| format!("Cannot resolve {name}"))
}

fn configure() -> Result<(Router, fs::File)> {
    let owner_auth = match env::var("PKM_AUTH_MODE") {
        Err(env::VarError::NotPresent) => true,
        Ok(mode) if mode == "owner" => true,
        Ok(mode) if mode == "none" => {
            tracing::warn!("Sign-in disabled; anyone who can reach PKM has workspace access");
            false
        }
        _ => anyhow::bail!("PKM_AUTH_MODE must be owner or none"),
    };
    let root = path("PKM_ROOT")?;
    let assets = path("PKM_ASSETS")?;
    ensure!(
        assets.join("index.html").is_file(),
        "Build the frontend first"
    );
    ensure!(
        root.join(".git").symlink_metadata()?.is_dir(),
        "Expected dedicated checkout"
    );
    separate(&assets, &root)?;
    let auth_paths = if owner_auth {
        let data = path("PKM_DATA")?;
        let key = path("PKM_AUTH_KEY_FILE")?;
        for (a, b) in [
            (&root, &data),
            (&root, &key),
            (&assets, &data),
            (&assets, &key),
        ] {
            separate(a, b)?;
        }
        Some(data)
    } else {
        None
    };
    let origin = env::var("PKM_ORIGIN")?;
    let uri: axum::http::Uri = origin.parse()?;
    ensure!(
        uri.authority().is_some()
            && origin
                == format!(
                    "{}://{}",
                    uri.scheme_str().unwrap_or(""),
                    uri.authority().unwrap()
                )
            && (uri.scheme_str() == Some("https")
                || (uri.scheme_str() == Some("http") && uri.host() == Some("localhost"))),
        "PKM_ORIGIN must be an HTTPS origin or http://localhost:port without trailing slash"
    );
    let lock = fs::File::open(&root)?;
    lock.try_lock().context("Checkout already in use")?;
    let app = App {
        root,
        lock: Arc::default(),
        auth: auth_paths.as_deref().map(auth::Auth::new).transpose()?,
    };
    Ok((routes(app, origin.parse()?, assets), lock))
}

fn separate(a: &std::path::Path, b: &std::path::Path) -> Result<()> {
    ensure!(
        !a.starts_with(b) && !b.starts_with(a),
        "Storage, assets and secrets must be separate"
    );
    Ok(())
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().init();
    let addr: SocketAddr = env::var("PKM_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()?;
    let (router, _checkout_lock) = tokio::task::spawn_blocking(configure).await??;
    let listener = TcpListener::bind(addr).await?;
    tracing::info!(%addr, "Workspace listening");
    let mut term = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        tokio::select! { _ = signal::ctrl_c() => (), _ = term.recv() => () }
    })
    .await?;
    Ok(())
}
