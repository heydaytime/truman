//! Exercise the full HTTP path with a recording upstream on a second loopback port.
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::IntoResponse,
    routing::{get, post},
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::net::TcpListener;
use truman_gateway::{Config, Issuer, SharedQuota, router, router_with_quota};
use truman_guest::MAX_BYTES;

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    origin
}

fn config(issuer: &Issuer, digest: &str, upstream: &str, rpm: u32) -> Config {
    Config {
        public_key: issuer.public_key(),
        digest: digest.into(),
        upstream: upstream.into(),
        audience: "app.prod".into(),
        token: "upstream-test".into(),
        requests_per_minute: rpm,
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(std::time::Duration::from_secs(8)))
        .build()
        .into()
}

async fn endpoint(
    State(calls): State<Arc<AtomicUsize>>,
    uri: Uri,
    headers: HeaderMap,
    input: Bytes,
) -> impl IntoResponse {
    calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(headers["authorization"], "Bearer upstream-test");
    assert!(!headers.contains_key("cookie"));
    assert!(!headers.contains_key("x-forwarded-for"));
    assert_eq!(uri.query(), None);
    match input.as_ref() {
        b"bad" => "invalid upstream envelope".into_response(),
        b"large" => "a".repeat(MAX_BYTES + 1).into_response(),
        b"redirect" => (
            StatusCode::TEMPORARY_REDIRECT,
            [("location", "/other")],
            "internal details",
        )
            .into_response(),
        b"unavailable" => (StatusCode::SERVICE_UNAVAILABLE, "internal details").into_response(),
        b"rejected" => r#"{"error":"invalid input"}"#.into_response(),
        _ => (
            [("x-private", "upstream-header")],
            format!(r#"{{"ok":{}}}"#, std::str::from_utf8(&input).unwrap()),
        )
            .into_response(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authorization_before_relay_and_per_subject_quota() {
    let calls = Arc::new(AtomicUsize::new(0));
    let upstream = serve(
        Router::new()
            .route("/v1/run/{digest}", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let issuer = Issuer::generate().unwrap();
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let app = router(config(&issuer, &a, &upstream, 1))
        .unwrap()
        .merge(router(config(&issuer, &b, &upstream, 1)).unwrap());
    let gateway = serve(app).await;
    tokio::task::spawn_blocking(move || {
        let http = agent();
        let url = format!("{gateway}/v1/run/{a}");
        let other = format!("{gateway}/v1/run/{b}");
        let preflight = http
            .options(&url)
            .header("Origin", "https://app.example")
            .header("Access-Control-Request-Method", "POST")
            .header(
                "Access-Control-Request-Headers",
                "authorization,content-type",
            )
            .call()
            .unwrap();
        assert!(preflight.status().is_success());
        assert_eq!(preflight.headers()["access-control-allow-origin"], "*");
        let post = |url: &str, token: &str| {
            http.post(url)
                .header("authorization", format!("Bearer {token}"))
                .header("Cookie", "unrelated")
                .header("x-forwarded-for", "spoofed")
                .send(br#"{"n": 2}"#.as_slice())
                .unwrap()
        };
        let alice = issuer.issue("alice", "app.prod", &a, 100).unwrap();
        let wrong_task = issuer.issue("alice", "app.prod", &b, 120).unwrap();
        let wrong_key = Issuer::generate()
            .unwrap()
            .issue("alice", "app.prod", &a, 30)
            .unwrap();
        let wrong_audience = issuer.issue("alice", "app.dev", &a, 120).unwrap();
        for invalid in [
            &wrong_task,
            &wrong_key,
            &wrong_audience,
            &format!("{alice}."),
            "upstream-test",
        ] {
            assert_eq!(post(&url, invalid).status(), 401);
        }
        assert_eq!(http.post(&url).send_empty().unwrap().status(), 401);
        assert_eq!(
            post(&format!("{gateway}/v1/run/other"), &alice).status(),
            404
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let mut ok = post(&format!("{url}?client=foo"), &alice);
        assert_eq!(ok.status(), 200);
        assert_eq!(ok.headers()["cache-control"], "no-store");
        assert_eq!(ok.headers()["access-control-allow-origin"], "*");
        assert!(!ok.headers().contains_key("x-private"));
        assert_eq!(
            ok.body_mut().read_to_string().unwrap(),
            r#"{"ok":{"n": 2}}"#
        );
        let new_token = issuer.issue("alice", "app.prod", &a, 150).unwrap();
        assert_eq!(post(&url, &new_token).status(), 429);
        assert_eq!(
            post(&url, &issuer.issue("bob", "app.prod", &a, 30).unwrap()).status(),
            200
        );
        assert_eq!(post(&other, &wrong_task).status(), 200);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relay_bounds_failures_and_redirects() {
    let calls = Arc::new(AtomicUsize::new(0));
    let upstream = serve(
        Router::new()
            .route("/v1/run/{digest}", post(endpoint))
            .route("/other", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let issuer = Issuer::generate().unwrap();
    let digest = "c".repeat(64);
    let gateway = serve(router(config(&issuer, &digest, &upstream, 20)).unwrap()).await;
    tokio::task::spawn_blocking(move || {
        let url = format!("{gateway}/v1/run/{digest}");
        let http = agent();
        let token = issuer.issue("alice", "app.prod", &digest, 120).unwrap();
        let post = |body: &str| {
            http.post(&url)
                .header("authorization", format!("Bearer {token}"))
                .send(body)
                .unwrap()
        };
        assert_eq!(post(&"x".repeat(MAX_BYTES + 1)).status(), 413);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        for (body, status) in [
            ("bad", 502),
            ("large", 502),
            ("redirect", 502),
            ("unavailable", 503),
        ] {
            let mut response = post(body);
            assert_eq!(response.status(), status);
            assert_eq!(response.body_mut().read_to_string().unwrap(), "");
        }
        let mut response = post("rejected");
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.body_mut().read_to_string().unwrap(),
            r#"{"error":"invalid input"}"#
        );
        assert_eq!(calls.load(Ordering::SeqCst), 5);
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standalone_binary_serves_the_catalog() {
    use std::{
        io::{BufRead, BufReader},
        process::{Command, Stdio},
    };
    struct Gateway(std::process::Child);
    impl Drop for Gateway {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let issuer = Issuer::generate().unwrap();
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let catalog = serde_json::json!({"tasks":{"first":a,"second":b}});
    let healthy = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let current = healthy.clone();
    let reported = catalog.to_string();
    let upstream = serve(
        Router::new()
            .route(
                "/health",
                get(async move || {
                    if current.load(Ordering::SeqCst) {
                        reported
                    } else {
                        r#"{"tasks":{"wrong":"stale"}}"#.to_owned()
                    }
                }),
            )
            .route("/v1/run/{digest}", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("gateway-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("catalog.json"), catalog.to_string()).unwrap();
    let mut gateway = Gateway(
        Command::new(env!("CARGO_BIN_EXE_truman-gateway"))
            .arg(&dir)
            .arg("127.0.0.1:0")
            .env_remove("TRUMAN_RELEASE_PUBLIC_KEY")
            .env_remove("TRUMAN_REDIS_URL")
            .env("TRUMAN_PUBLIC_KEY", issuer.public_key())
            .env("TRUMAN_AUDIENCE", "test")
            .env("TRUMAN_UPSTREAM", upstream)
            .env("TRUMAN_TOKEN", "upstream-test")
            .env("TRUMAN_RPM", "30")
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let line = BufReader::new(gateway.0.stderr.take().unwrap())
        .lines()
        .next()
        .unwrap()
        .unwrap();
    let url = line
        .strip_prefix("Truman gateway listening on ")
        .expect(&line)
        .to_owned();
    std::fs::remove_dir_all(dir).unwrap();
    tokio::task::spawn_blocking(move || {
        let http = agent();
        let body = http
            .get(format!("{url}/health"))
            .call()
            .unwrap()
            .body_mut()
            .read_to_string()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body).unwrap(),
            catalog
        );
        assert_eq!(
            http.get(format!("{url}/ready")).call().unwrap().status(),
            200
        );
        healthy.store(false, Ordering::SeqCst);
        assert_eq!(
            http.get(format!("{url}/ready")).call().unwrap().status(),
            503
        );
        assert_eq!(
            http.post(format!("{url}/v1/run/{a}"))
                .send_empty()
                .unwrap()
                .status(),
            401
        );
        for digest in [&a, &b] {
            let token = issuer.issue("private-user", "test", digest, 60).unwrap();
            let res = http
                .post(format!("{url}/v1/run/{digest}"))
                .header("authorization", format!("Bearer {token}"))
                .send("42")
                .unwrap();
            assert_eq!(res.status(), 200);
        }
        let metrics = http
            .get(format!("{url}/metrics"))
            .call()
            .unwrap()
            .body_mut()
            .read_to_string()
            .unwrap();
        assert!(metrics.contains(r#"truman_gateway_requests_total{status="200"} 2"#));
        assert!(metrics.contains(r#"truman_gateway_requests_total{status="401"} 1"#));
        assert!(metrics.contains("truman_gateway_request_seconds_total "));
        for value in ["private-user", "upstream-test", a.as_str(), b.as_str()] {
            assert!(!metrics.contains(value));
        }
    })
    .await
    .unwrap();
    #[cfg(unix)]
    {
        assert!(
            Command::new("kill")
                .arg("-TERM")
                .arg(gateway.0.id().to_string())
                .status()
                .unwrap()
                .success()
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        loop {
            if let Some(code) = gateway.0.try_wait().unwrap() {
                assert!(code.success());
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "gateway did not drain"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stalled_redis_denies_requests_without_forwarding() {
    for url in ["", "redis://example.com", "rediss://example.com/#insecure"] {
        assert!(SharedQuota::new(url).is_err());
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let shared = SharedQuota::new(&format!("redis://{}", listener.local_addr().unwrap())).unwrap();
    let issuer = Issuer::generate().unwrap();
    let digest = "a".repeat(64);
    let calls = Arc::new(AtomicUsize::new(0));
    let upstream = serve(
        Router::new()
            .route("/v1/run/{digest}", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let app = router_with_quota(config(&issuer, &digest, &upstream, 3), Some(shared)).unwrap();
    let server = serve(app).await;
    let token = issuer.issue("u", "app.prod", &digest, 60).unwrap();
    let call = tokio::task::spawn_blocking(move || {
        agent()
            .post(format!("{server}/v1/run/{digest}"))
            .header("Authorization", format!("Bearer {token}"))
            .send("1")
            .unwrap()
            .status()
    });
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(3), call)
            .await
            .unwrap()
            .unwrap(),
        503
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "starts a throwaway redis-server on loopback with an append-only log"]
async fn redis_replication_and_restart() {
    use std::{
        env, fs,
        process::{Child, Command, Stdio},
        time::{Duration, Instant},
    };
    struct Redis(Child);
    impl Drop for Redis {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let db_path = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("redis-{}", std::process::id()));
    fs::create_dir(&db_path).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let db = format!("redis://127.0.0.1:{port}");
    let start = async || {
        let mut server = Redis(
            Command::new(
                env::var_os("TRUMAN_REDIS_SERVER").unwrap_or_else(|| "redis-server".into()),
            )
            .args(["--bind", "127.0.0.1", "--port", &port.to_string(), "--dir"])
            .arg(&db_path)
            .args([
                "--save",
                "",
                "--appendonly",
                "yes",
                "--appendfsync",
                "always",
            ])
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while !SharedQuota::new(&db).unwrap().ready().await {
            assert!(
                Instant::now() < deadline && server.0.try_wait().unwrap().is_none(),
                "redis-server startup failed"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        server
    };
    let server = start().await;
    let calls = Arc::new(AtomicUsize::new(0));
    let upstream = serve(
        Router::new()
            .route("/v1/run/{digest}", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let issuer = Issuer::generate().unwrap();
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let replica = async |audience: &str| {
        let backend = SharedQuota::new(&db).unwrap();
        let mut app = Router::new();
        for digest in [&a, &b] {
            let mut cfg = config(&issuer, digest, &upstream, 5);
            cfg.audience = audience.to_owned();
            app = app.merge(router_with_quota(cfg, Some(backend.clone())).unwrap());
        }
        serve(app).await
    };
    let post = |origin: &str, digest: &str, subject: &str, audience: &str| {
        let token = issuer.issue(subject, audience, digest, 120).unwrap();
        let url = format!("{origin}/v1/run/{digest}");
        tokio::task::spawn_blocking(move || {
            agent()
                .post(url)
                .header("Authorization", format!("Bearer {token}"))
                .send("1")
                .unwrap()
                .status()
                .as_u16()
        })
    };
    let replicas = [replica("app.prod").await, replica("app.prod").await];
    let mut attempts = Vec::new();
    for i in 0..20 {
        attempts.push(post(&replicas[i % 2], &a, "alice", "app.prod"));
    }
    let mut admitted = 0;
    for attempt in attempts {
        match attempt.await.unwrap() {
            200 => admitted += 1,
            429 => (),
            status => panic!("unexpected status {status}"),
        }
    }
    assert_eq!(admitted, 5);
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    assert_eq!(
        post(&replicas[0], &b, "alice", "app.prod").await.unwrap(),
        200
    );
    assert_eq!(
        post(&replicas[1], &a, "bob", "app.prod").await.unwrap(),
        200
    );
    assert_eq!(
        post(&replica("app.dev").await, &a, "alice", "app.dev")
            .await
            .unwrap(),
        200
    );
    assert_eq!(
        post(&replica("app.prod").await, &a, "alice", "app.prod")
            .await
            .unwrap(),
        429
    );

    drop(server);
    assert_eq!(
        post(&replicas[0], &a, "carol", "app.prod").await.unwrap(),
        503
    );
    assert_eq!(calls.load(Ordering::SeqCst), 8);
    let restarted = start().await;
    assert_eq!(
        post(&replica("app.prod").await, &a, "alice", "app.prod")
            .await
            .unwrap(),
        429
    );
    assert_eq!(
        post(&replica("app.prod").await, &a, "carol", "app.prod")
            .await
            .unwrap(),
        200
    );
    drop(restarted);
    fs::remove_dir_all(db_path).unwrap();
}

#[test]
fn pinned_gateway_requires_complete_signed_artifacts_before_binding() {
    use sha2::{Digest, Sha256};
    use std::{fs, process::Command};
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("pinned-{}", std::process::id()));
    let digest = format!("{:x}", Sha256::digest(b"task"));
    let router = format!("{:x}", Sha256::digest(b"router"));
    let tasks = std::collections::BTreeMap::from([("one".to_owned(), digest.clone())]);
    let catalog = serde_json::json!({"tasks":tasks});
    let manifest = serde_json::json!({"name":"one","digest":digest,"routerDigest":router});
    fs::create_dir_all(dir.join("one")).unwrap();
    fs::write(dir.join("catalog.json"), catalog.to_string()).unwrap();
    fs::write(dir.join("registry.mjs"), truman_release::registry(&tasks)).unwrap();
    fs::write(dir.join("one/manifest.json"), manifest.to_string()).unwrap();
    fs::write(dir.join("one/one.wasm"), b"task").unwrap();
    fs::write(dir.join("one/router.wasm"), b"router").unwrap();
    let run = |key: Option<&str>| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_truman-gateway"));
        cmd.arg(&dir)
            .env_remove("TRUMAN_PUBLIC_KEY")
            .env_remove("TRUMAN_REDIS_URL")
            .env_remove("TRUMAN_RELEASE_PUBLIC_KEY");
        if let Some(key) = key {
            cmd.env("TRUMAN_RELEASE_PUBLIC_KEY", key);
        }
        let result = cmd.output().unwrap();
        assert!(!result.status.success());
        String::from_utf8(result.stderr).unwrap()
    };
    let key = Issuer::generate().unwrap().public_key();
    assert!(run(Some(&key)).contains("missing release signature"));
    fs::write(dir.join("release.sig"), [0; 64]).unwrap();
    assert!(run(Some(&key)).contains("invalid release signature"));
    assert!(run(None).contains("TRUMAN_RELEASE_PUBLIC_KEY"));
    fs::write(dir.join("one/one.wasm"), b"modified").unwrap();
    assert!(run(Some(&key)).contains("task digest mismatch"));
    fs::remove_dir_all(dir).unwrap();
}
