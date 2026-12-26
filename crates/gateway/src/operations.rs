//! Operational endpoints for the standalone gateway.
use axum::{
    Router,
    extract::Request,
    http::{Method, StatusCode, header::CONTENT_TYPE},
    middleware::{self, Next},
    response::Response,
    routing::get,
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, task::spawn_blocking};
use truman_gateway::SharedQuota;

const STATUSES: [u16; 8] = [200, 401, 408, 413, 429, 500, 502, 503];

#[derive(Default)]
struct Metrics {
    completed: [AtomicU64; STATUSES.len() + 1],
    elapsed_us: AtomicU64,
}

impl Metrics {
    async fn record(&self, request: Request, next: Next) -> Response {
        if request.method() != Method::POST {
            return next.run(request).await;
        }
        let start = Instant::now();
        let response = next.run(request).await;
        let index = STATUSES
            .iter()
            .position(|&s| s == response.status().as_u16())
            .unwrap_or(STATUSES.len());
        self.completed[index].fetch_add(1, Relaxed);
        self.elapsed_us
            .fetch_add(start.elapsed().as_micros() as u64, Relaxed);
        response
    }

    fn render(&self) -> String {
        let mut output = String::from("# TYPE truman_gateway_requests_total counter\n");
        for (index, counter) in self.completed.iter().enumerate() {
            let label = STATUSES
                .get(index)
                .map(u16::to_string)
                .unwrap_or_else(|| "other".into());
            output.push_str(&format!(
                "truman_gateway_requests_total{{status=\"{label}\"}} {}\n",
                counter.load(Relaxed)
            ));
        }
        output.push_str(&format!(
            "# TYPE truman_gateway_request_seconds_total counter\ntruman_gateway_request_seconds_total {:.6}\n",
            self.elapsed_us.load(Relaxed) as f64 / 1_000_000.0
        ));
        output
    }
}

struct Readiness {
    endpoint: String,
    expected: serde_json::Value,
    agent: ureq::Agent,
    slots: Arc<Semaphore>,
    shared: Option<SharedQuota>,
}

impl Readiness {
    async fn check(self: Arc<Self>) -> StatusCode {
        let Ok(slot) = self.slots.clone().try_acquire_owned() else {
            return StatusCode::SERVICE_UNAVAILABLE;
        };
        if let Some(shared) = &self.shared
            && !shared.ready().await
        {
            return StatusCode::SERVICE_UNAVAILABLE;
        }
        let healthy = spawn_blocking(move || {
            let _slot = slot;
            let Ok(mut reply) = self.agent.get(&self.endpoint).call() else {
                return false;
            };
            if reply.status() != 200 {
                return false;
            }
            let Ok(body) = reply.body_mut().with_config().limit(1 << 20).read_to_vec() else {
                return false;
            };
            serde_json::from_slice::<serde_json::Value>(&body)
                .is_ok_and(|reported| reported.get("tasks") == Some(&self.expected))
        })
        .await
        .unwrap_or(false);
        if healthy {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

pub fn mount(
    app: Router,
    upstream: &str,
    catalog: serde_json::Value,
    shared: Option<SharedQuota>,
) -> Router {
    let metrics = Arc::new(Metrics::default());
    let counters = metrics.clone();
    let probe = Arc::new(Readiness {
        endpoint: format!("{}/health", upstream.trim_end_matches('/')),
        expected: catalog["tasks"].clone(),
        agent: ureq::Agent::config_builder()
            .max_redirects(0)
            .proxy(None)
            .timeout_global(Some(Duration::from_secs(2)))
            .build()
            .into(),
        slots: Arc::new(Semaphore::new(2)),
        shared,
    });
    app.route_layer(middleware::from_fn(move |req: Request, next: Next| {
        let counters = counters.clone();
        async move { counters.record(req, next).await }
    }))
    .route(
        "/health",
        get(async move || ([(CONTENT_TYPE, "application/json")], catalog.to_string())),
    )
    .route("/ready", get(async move || probe.check().await))
    .route(
        "/metrics",
        get(async move || {
            (
                [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
                metrics.render(),
            )
        }),
    )
    .layer(tower_http::set_header::SetResponseHeaderLayer::overriding(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    ))
}
