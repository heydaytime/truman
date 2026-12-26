//! Blocking native SDK. Bind each function to its own configuration and artifact.
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::time::Duration;
use truman_guest::{MAX_BYTES, Reply};
pub use truman_router::{DEVICE, Decision, Policy, Profile, Request, Target, plan};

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
    pub policy: Policy,
    pub device: Profile,
    pub remotes: Vec<Remote>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Run<T> {
    pub decision: Decision,
    pub value: T,
}

pub struct Client {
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
        plan(Request {
            bytes,
            placement: placement.into(),
            policy: self.config.policy.clone(),
            targets: self.targets(),
        })
    }

    pub fn run<I: Serialize, O: DeserializeOwned>(
        &self,
        input: &I,
        placement: &str,
    ) -> Result<Run<O>, String> {
        let bytes = serde_json::to_vec(input).map_err(|e| e.to_string())?;
        self.run_bytes(&bytes, placement)
    }

    /// The requested placement is always checked against this client's policy.
    pub fn run_bytes<O: DeserializeOwned>(
        &self,
        input: &[u8],
        placement: &str,
    ) -> Result<Run<O>, String> {
        let decision = self.decide(input.len(), placement)?;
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
            let mut res = self
                .http
                .post(url)
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", remote.token))
                .send(input)
                .map_err(|e| format!("{} execution failed: {e}", remote.name))?;
            if res.status() != 200 {
                return Err(format!("unexpected HTTP status {}", res.status()));
            }
            res.body_mut()
                .with_config()
                .limit(MAX_BYTES as u64)
                .read_to_vec()
                .map_err(|e| e.to_string())?
        };
        if output.len() > MAX_BYTES {
            return Err("output exceeds 1 MiB".into());
        }
        match parse(&output)? {
            Reply::Ok(value) => Ok(Run { decision, value }),
            Reply::Error(message) => Err(message),
        }
    }
}
