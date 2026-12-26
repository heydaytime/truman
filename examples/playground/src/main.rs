//! Loopback-only example. All upstream credentials stay on the server.
use axum::{
    Json, Router,
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode, header::CONTENT_TYPE},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, fs, sync::Arc};
use truman_gateway::{Config, Issuer};

const ADDRESS: &str = "127.0.0.1:8790";
const HOME: &str = "127.0.0.1:8791";

fn loopback(app: Router, address: &'static str) -> Router {
    app.layer(middleware::from_fn(move |req:axum::extract::Request,next:Next| async move {
        if req.headers().get("host").is_none_or(|v|v!=address) {
            return StatusCode::FORBIDDEN.into_response();
        }
        let mut response:Response=next.run(req).await;
        let headers=response.headers_mut();
        headers.insert("cache-control","no-store".parse().unwrap());
        headers.insert("content-security-policy",concat!(
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; ",
            "connect-src 'self' http://127.0.0.1:8791; frame-ancestors 'none'"
        ).parse().unwrap());
        response
    }))
}

fn serve_asset(app: Router, route: &str, file: &str, bytes: Bytes) -> Router {
    let mime = match file.rsplit('.').next().unwrap() {
        "html" => "text/html; charset=utf-8",
        "json" => "application/json",
        "wasm" => "application/wasm",
        _ => "text/javascript",
    };
    app.route(route, get(async move || ([(CONTENT_TYPE, mime)], bytes)))
}

struct Session {
    issuer: Issuer,
    tasks: BTreeMap<String, String>,
    cloud: bool,
}

impl Session {
    // The single local user is trusted in this example. A production backend
    // must derive the subject and authorized task set from a signed-in session.
    fn access(
        &self,
        headers: HeaderMap,
        audience: &str,
        task: &str,
    ) -> Result<Json<Value>, StatusCode> {
        if headers
            .get("sec-fetch-site")
            .is_none_or(|v| v != "same-origin")
            || headers.get("x-truman-demo").is_none_or(|v| v != "1")
            || !(audience == "home" || (audience == "cloudflare" && self.cloud))
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let digest = self.tasks.get(task).ok_or(StatusCode::NOT_FOUND)?;
        let token = self
            .issuer
            .issue("playground-user", audience, digest, 120)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        Ok(Json(json!({"token":token})))
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let package = env::args().nth(1).unwrap_or_else(|| "dist".into());
    let catalog: Value = serde_json::from_slice(&fs::read(format!("{package}/catalog.json"))?)?;
    let tasks: BTreeMap<String, String> = serde_json::from_value(catalog["tasks"].clone())?;
    let cloud = env::var("TRUMAN_CLOUD_URL").ok();
    let session = Arc::new(Session {
        issuer: Issuer::generate()?,
        tasks,
        cloud: cloud.is_some(),
    });
    let mut app = Router::new();
    let mut home = Router::new();
    let mut files = BTreeMap::new();
    for name in ["invoices", "itinerary"] {
        let digest = session
            .tasks
            .get(name)
            .ok_or("build both demo tasks first")?;
        for file in ["manifest.json", "router.wasm", &format!("{name}.wasm")] {
            files.insert(
                format!("/dist/{name}/{file}"),
                format!("{package}/{name}/{file}"),
            );
        }
        let gateway = |audience: &str, upstream: String, token: String| {
            truman_gateway::router(Config {
                public_key: session.issuer.public_key(),
                audience: audience.into(),
                digest: digest.clone(),
                upstream,
                token,
                requests_per_minute: 1200,
            })
        };
        home = home.merge(gateway(
            "home",
            "http://127.0.0.1:8788".into(),
            env::var("LOCAL_SESSION")?,
        )?);
        if let Some(url) = &cloud {
            app = app.merge(gateway(
                "cloudflare",
                url.clone(),
                env::var("TRUMAN_TOKEN")?,
            )?);
        }
    }
    for file in ["web/abi.mjs", "web/index.mjs", "web/worker.mjs"] {
        files.insert(format!("/{file}"), file.to_owned());
    }
    files.insert("/".into(), "examples/playground/index.html".into());
    for file in ["demo.mjs", "tasks.mjs"] {
        files.insert(format!("/{file}"), format!("examples/playground/{file}"));
    }
    let offline = fs::read_to_string("examples/playground/offline.js")?;
    let paths = serde_json::to_string(&files.keys().collect::<Vec<_>>())?;
    let mut hash = Sha256::new().chain_update(&paths).chain_update(&offline);
    for (route, file) in files {
        let bytes = Bytes::from(fs::read(&file)?);
        hash.update(Sha256::digest(&bytes));
        app = serve_asset(app, &route, &file, bytes);
    }
    let cache = format!("truman-playground-{:x}", hash.finalize());
    let script = format!("const CACHE='{cache}', FILES={paths};\n{offline}");
    app = serve_asset(app, "/offline.js", "offline.js", Bytes::from(script));
    let settings = json!({"cloud":session.cloud});
    app = app
        .route("/settings", get(async move || Json(settings)))
        .route(
            "/access/{audience}/{task}",
            get(
                async move |headers: HeaderMap, Path((audience, task)): Path<(String, String)>| {
                    session.access(headers, &audience, &task)
                },
            ),
        );
    let listener = tokio::net::TcpListener::bind(ADDRESS).await?;
    let local = tokio::net::TcpListener::bind(HOME).await?;
    eprintln!("Truman playground on http://{ADDRESS}");
    tokio::try_join!(
        async { axum::serve(listener, loopback(app, ADDRESS)).await },
        async { axum::serve(local, loopback(home, HOME)).await },
    )?;
    Ok(())
}
