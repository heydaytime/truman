//! Exercise the full HTTP path with a recording upstream on a second loopback port.
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::IntoResponse,
    routing::post,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::net::TcpListener;
use truman_gateway::{Config, Issuer, router};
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
    let upstream = serve(
        Router::new()
            .route("/v1/run/{digest}", post(endpoint))
            .with_state(calls.clone()),
    )
    .await;
    let issuer = Issuer::generate().unwrap();
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let catalog = serde_json::json!({"tasks":{"first":a,"second":b}});
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("gateway-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("catalog.json"), catalog.to_string()).unwrap();
    let mut gateway = Gateway(
        Command::new(env!("CARGO_BIN_EXE_truman-gateway"))
            .arg(&dir)
            .arg("127.0.0.1:0")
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
        for digest in [a, b] {
            let token = issuer.issue("u", "test", &digest, 60).unwrap();
            let res = http
                .post(format!("{url}/v1/run/{digest}"))
                .header("authorization", format!("Bearer {token}"))
                .send("42")
                .unwrap();
            assert_eq!(res.status(), 200);
        }
    })
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
