//! Blocking native SDK. Bind each function to its own configuration and artifact.
pub mod compact;
pub mod dispatch;
pub use truman_router::planner;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use truman_guest::{MAX_BYTES, Reply};
use truman_router::plan_with_history;
pub use truman_router::{
    Adaptive, DEVICE, Decision, History, Observation, Policy, Profile, Request, Target, plan,
};

#[derive(Deserialize)]
pub struct Manifest {
    pub name: String,
    pub digest: String,
}

#[derive(Deserialize)]
pub struct Remote {
    pub name: String,
    pub url: String,
    pub token: String,
    #[serde(flatten)]
    pub profile: Profile,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub adaptive: Adaptive,
    pub policy: Policy,
    pub device: Profile,
    pub remotes: Vec<Remote>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Run<T> {
    pub decision: Decision,
    pub value: T,
}

#[derive(Default)]
struct Session {
    generation: u64,
    history: History,
}

pub struct Client {
    epoch: Instant,
    session: Mutex<Session>,
    manifest: Manifest,
    config: Config,
    local: fn(&[u8]) -> Vec<u8>,
    http: ureq::Agent,
}

fn parse<T: DeserializeOwned>(input: &[u8]) -> Result<T, String> {
    serde_json::from_slice(input).map_err(|e| e.to_string())
}

fn origin(raw: &str) -> Result<String, String> {
    let url: ureq::http::Uri = raw.parse().map_err(|_| "invalid remote URL")?;
    let authority = url.authority().ok_or("expected remote authority")?;
    if authority.as_str().contains('@') || url.path() != "/" || url.query().is_some() {
        return Err("expected origin without credentials, path, query or fragment".into());
    }
    match (url.scheme_str(), url.host()) {
        (Some("https"), Some(_)) | (Some("http"), Some("localhost" | "127.0.0.1" | "[::1]")) => {
            Ok(format!("{}://{authority}", url.scheme_str().unwrap()))
        }
        _ => Err("remote execution requires HTTPS outside loopback".into()),
    }
}

impl Client {
    pub fn new(
        manifest: &str,
        config: Config,
        local: fn(&[u8]) -> Vec<u8>,
    ) -> Result<Self, String> {
        let manifest: Manifest = parse(manifest.as_bytes())?;
        if manifest.digest.len() != 64
            || !manifest
                .digest
                .bytes()
                .all(|b| matches!(b, b'a'..=b'f'|b'0'..=b'9'))
        {
            return Err("invalid module digest".into());
        }
        for remote in &config.remotes {
            origin(&remote.url)?;
        }
        let http = ureq::Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(15)))
            .build()
            .into();
        Ok(Self {
            epoch: Instant::now(),
            session: Mutex::default(),
            manifest,
            config,
            local,
            http,
        })
    }

    pub fn targets(&self) -> Vec<Target> {
        std::iter::once(Target {
            name: DEVICE.into(),
            profile: self.config.device.clone(),
        })
        .chain(self.config.remotes.iter().map(|r| Target {
            name: r.name.clone(),
            profile: r.profile.clone(),
        }))
        .collect()
    }

    pub fn decide(&self, bytes: usize, placement: &str) -> Result<Decision, String> {
        self.decide_with_work(bytes, placement, None)
    }

    pub fn decide_with_work(
        &self,
        bytes: usize,
        placement: &str,
        work_units: impl Into<Option<u32>>,
    ) -> Result<Decision, String> {
        Ok(self.choose(bytes, placement, work_units.into())?.0)
    }

    /// A snapshot of this client's bounded observations. Times use a monotonic
    /// clock relative to client creation. No task data or credentials are stored.
    pub fn diagnostics(&self) -> History {
        self.session.lock().unwrap().history.clone()
    }

    /// Outstanding calls from the old session cannot repopulate the history.
    pub fn reset_history(&self) {
        let mut session = self.session.lock().unwrap();
        session.generation += 1;
        session.history = History::default();
    }

    fn now_ms(&self) -> u64 {
        self.epoch.elapsed().as_millis() as u64
    }

    fn observe(
        &self,
        generation: u64,
        decision: &Decision,
        bytes: usize,
        work_units: Option<u32>,
        elapsed_ms: Option<f64>,
    ) {
        if !self.config.adaptive.enabled {
            return;
        }
        let mut session = self.session.lock().unwrap();
        if session.generation == generation {
            session.history.record(Observation {
                target: decision.target.clone(),
                bytes,
                work_units,
                finished_ms: self.now_ms(),
                elapsed_ms,
            })
        }
    }

    fn choose(
        &self,
        bytes: usize,
        placement: &str,
        work_units: Option<u32>,
    ) -> Result<(Decision, u64), String> {
        let request = Request {
            bytes,
            placement: placement.into(),
            policy: self.config.policy.clone(),
            targets: self.targets(),
        };
        let session = self.session.lock().unwrap();
        let decision = plan_with_history(
            request,
            self.config.adaptive,
            &session.history,
            self.now_ms(),
            0,
            work_units,
        )?;
        Ok((decision, session.generation))
    }

    pub fn run<I: Serialize, O: DeserializeOwned>(
        &self,
        input: &I,
        placement: &str,
    ) -> Result<Run<O>, String> {
        self.run_with_work(input, placement, None)
    }

    /// Supply an app-defined work estimate without changing how input bytes
    /// are counted for privacy policy or transfer cost.
    pub fn run_with_work<I: Serialize, O: DeserializeOwned>(
        &self,
        input: &I,
        placement: &str,
        work_units: impl Into<Option<u32>>,
    ) -> Result<Run<O>, String> {
        let bytes = serde_json::to_vec(input).map_err(|e| e.to_string())?;
        self.run_bytes_with_work(&bytes, placement, work_units)
    }

    /// The requested placement is always checked against this client's policy.
    pub fn run_bytes<O: DeserializeOwned>(
        &self,
        input: &[u8],
        placement: &str,
    ) -> Result<Run<O>, String> {
        self.run_bytes_with_work(input, placement, None)
    }

    pub fn run_bytes_with_work<O: DeserializeOwned>(
        &self,
        input: &[u8],
        placement: &str,
        work_units: impl Into<Option<u32>>,
    ) -> Result<Run<O>, String> {
        let work_units = work_units.into();
        let (decision, generation) = self.choose(input.len(), placement, work_units)?;
        let start = Instant::now();
        let output = if decision.target == DEVICE {
            (self.local)(input)
        } else {
            let remote = self
                .config
                .remotes
                .iter()
                .find(|r| r.name == decision.target)
                .ok_or("unknown remote")?;
            if remote.token.is_empty() || !remote.token.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("expected nonempty bearer token".into());
            }
            let url = format!("{}/v1/run/{}", origin(&remote.url)?, self.manifest.digest);
            let transport_error = |e: ureq::Error| {
                if matches!(
                    e,
                    ureq::Error::Io(_)
                        | ureq::Error::Timeout(_)
                        | ureq::Error::HostNotFound
                        | ureq::Error::ConnectionFailed
                        | ureq::Error::StatusCode(408 | 429 | 500..=599)
                ) {
                    self.observe(generation, &decision, input.len(), work_units, None);
                }
                format!("{} execution failed: {e}", remote.name)
            };
            let mut res = self
                .http
                .post(url)
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", remote.token))
                .send(input)
                .map_err(transport_error)?;
            if res.status() != 200 {
                return Err(format!("unexpected HTTP status {}", res.status()));
            }
            res.body_mut()
                .with_config()
                .limit(MAX_BYTES as u64)
                .read_to_vec()
                .map_err(transport_error)?
        };
        if output.len() > MAX_BYTES {
            return Err("output exceeds 1 MiB".into());
        }
        match parse(&output)? {
            Reply::Ok(value) => {
                self.observe(
                    generation,
                    &decision,
                    input.len(),
                    work_units,
                    Some(start.elapsed().as_secs_f64() * 1000.0),
                );
                Ok(Run { decision, value })
            }
            Reply::Error(message) => Err(message),
        }
    }
}
