//! Native admission and execution for one operation, owned by one application session.
//! Handlers are trusted application code. Supply an isolated executor when a task
//! needs memory or time enforcement independent of the handler's cooperation.

use serde::Serialize;
use std::{collections::BTreeMap, sync::Mutex, thread, time::Instant};
use truman_router::{HISTORY_LIMIT, planner::*};

type Handler<'a, T> = dyn Fn(&[u8], &Execution<'_>) -> Result<T, String> + Send + Sync + 'a;

/// Per-call requests can narrow the registered choices. They cannot edit the
/// application's locality, cost, deadline or disclosure policy.
#[derive(Debug, Clone)]
pub struct Options {
    pub target: Option<String>,
    pub implementation: Option<String>,
    pub objective: Objective,
    pub work_units: u32,
    pub max_parallelism: u32,
    pub required_capabilities: Vec<String>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            target: None,
            implementation: None,
            objective: Objective::Latency,
            work_units: 1,
            max_parallelism: 1,
            required_capabilities: vec![],
        }
    }
}

#[derive(Debug)]
pub struct Outcome<T> {
    pub value: T,
    pub plan: ExecutionPlan,
    pub elapsed_ms: f64,
}

/// Metadata for the actual input and the currently eligible implementations.
/// Each resource snapshot corresponds to the plan at the same index and
/// excludes capability lists and capacity already reserved by this dispatcher.
#[derive(Debug)]
#[non_exhaustive]
pub struct Selection<'a> {
    pub bytes: u64,
    pub work_units: u32,
    pub options: &'a [ExecutionPlan],
    pub resources: Vec<&'a Candidate>,
}

/// Execution time includes admission. Native functions must cooperate with
/// deadlines. Use this context when setting transport and sandbox timeouts.
pub struct Execution<'a> {
    pub plan: &'a ExecutionPlan,
    start: Instant,
    deadline_ms: Option<f64>,
}

impl Execution<'_> {
    pub fn remaining_ms(&self) -> Option<f64> {
        self.deadline_ms
            .map(|ms| (ms - self.start.elapsed().as_secs_f64() * 1000.).max(0.0))
    }

    pub fn check_deadline(&self) -> Result<(), String> {
        if self.remaining_ms() == Some(0.0) {
            Err("execution deadline exceeded".into())
        } else {
            Ok(())
        }
    }

    /// Map independent items over at most the reserved lanes and preserve input
    /// order. A failed lane never causes the remaining items to be replayed.
    pub fn parallel_map<I: Sync, O: Send>(
        &self,
        input: &[I],
        f: impl Fn(&I) -> Result<O, String> + Sync,
    ) -> Result<Vec<O>, String> {
        self.check_deadline()?;
        if input.is_empty() {
            return Ok(vec![]);
        }
        let n = (self.plan.parallelism as usize).min(input.len());
        let chunk = |i: usize| {
            let offset = |j: usize| j * (input.len() / n) + j.min(input.len() % n);
            input[offset(i)..offset(i + 1)]
                .iter()
                .map(|item| {
                    self.check_deadline()?;
                    f(item)
                })
                .collect::<Result<Vec<_>, _>>()
        };
        if n == 1 {
            return chunk(0);
        }
        thread::scope(|scope| {
            let mut workers = Vec::with_capacity(n - 1);
            let chunk = &chunk;
            for i in 1..n {
                let worker = thread::Builder::new()
                    .spawn_scoped(scope, move || chunk(i))
                    .map_err(|e| format!("starting execution lane failed: {e}"))?;
                workers.push(worker);
            }
            let mut values = chunk(0)?;
            for worker in workers {
                values.extend(worker.join().map_err(|_| "execution lane panicked")??);
            }
            Ok(values)
        })
    }
}

#[derive(Default, Debug, Clone, Copy)]
struct Reservation {
    slots: u32,
    cpus: u32,
    gpus: u32,
    memory_mib: u32,
}

impl Reservation {
    fn available(self, mut c: Candidate) -> Candidate {
        c.slots = c.slots.saturating_sub(self.slots);
        c.cpus = c.cpus.saturating_sub(self.cpus);
        c.gpus = c.gpus.saturating_sub(self.gpus);
        c.memory_mib = c.memory_mib.saturating_sub(self.memory_mib);
        c
    }
}

#[derive(Default)]
struct State {
    profiles: Vec<Candidate>,
    used: BTreeMap<String, Reservation>,
    history: Vec<Measurement>,
    generation: u64,
}

impl State {
    fn record(&mut self, sample: Measurement) {
        // The planner consults at most the five newest measurements per bucket.
        // Evict a redundant sample before losing the timings of another target.
        let size = |n: u64| n.max(1024).next_power_of_two();
        let work = |n: u32| u64::from(n).next_power_of_two();
        let same = |m: &Measurement| {
            m.target == sample.target
                && m.implementation == sample.implementation
                && m.warm == sample.warm
                && m.parallelism == sample.parallelism
                && m.invocations == sample.invocations
                && size(m.bytes) == size(sample.bytes)
                && work(m.work_units) == work(sample.work_units)
        };
        if let Some((index, _)) = self
            .history
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, m)| same(m))
            .nth(4)
        {
            self.history.remove(index);
        } else if self.history.len() == HISTORY_LIMIT {
            self.history.remove(0);
        }
        self.history.push(sample);
    }
}

struct Permit<'a> {
    state: &'a Mutex<State>,
    target: String,
    held: Reservation,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut state = self.state.lock().unwrap();
        let r = state.used.get_mut(&self.target).unwrap();
        r.slots -= self.held.slots;
        r.cpus -= self.held.cpus;
        r.gpus -= self.held.gpus;
        r.memory_mib -= self.held.memory_mib;
    }
}

fn admit(req: &PlanRequest, chosen: Option<&ExecutionPlan>) -> Result<ExecutionPlan, String> {
    let Some(chosen) = chosen else {
        return plan(req);
    };
    let current = choices(req)?;
    // Ranks can change while the callback runs. Match the exact plan
    // identity and use the current estimates and rejections.
    let mut admitted = current
        .options
        .into_iter()
        .find(|p| {
            p.target == chosen.target
                && p.implementation == chosen.implementation
                && p.parallelism == chosen.parallelism
        })
        .ok_or("selected implementation or lane count is no longer eligible")?;
    admitted.rejected = current.selected.rejected;
    admitted.reason = format!("selector chose {}", admitted.reason);
    Ok(admitted)
}

/// A set of approved implementations for a single operation. Registration
/// binds each executor to a profile. Callers never supply a handler address.
/// Resources are shared across implementations on the same target.
pub struct Dispatcher<'a, T> {
    policy: Constraints,
    epoch: Instant,
    handlers: Vec<Box<Handler<'a, T>>>,
    state: Mutex<State>,
}

impl<'a, T> Dispatcher<'a, T> {
    pub fn new(policy: Constraints) -> Self {
        Self {
            policy,
            epoch: Instant::now(),
            handlers: vec![],
            state: Mutex::default(),
        }
    }

    /// The callback receives the exact JSON bytes used for placement checks.
    pub fn register(
        &mut self,
        profile: Candidate,
        handler: impl Fn(&[u8], &Execution<'_>) -> Result<T, String> + Send + Sync + 'a,
    ) -> Result<(), String> {
        profile.validate()?;
        let state = self.state.get_mut().unwrap();
        if state.profiles.len() >= MAX_CANDIDATES {
            return Err("too many registered candidates".into());
        }
        for existing in &state.profiles {
            if existing.target == profile.target {
                if existing.local != profile.local {
                    return Err("inconsistent locality for target".into());
                }
                if existing.implementation == profile.implementation {
                    return Err("duplicate candidate".into());
                }
            }
        }
        self.handlers.push(Box::new(handler));
        state.profiles.push(profile);
        Ok(())
    }

    /// Replace a live resource snapshot while preserving the executor identity.
    /// Report capacity before subtracting this dispatcher's own reservations.
    pub fn refresh(&self, profile: Candidate) -> Result<(), String> {
        profile.validate()?;
        let mut state = self.state.lock().unwrap();
        let existing = state
            .profiles
            .iter_mut()
            .find(|c| c.target == profile.target && c.implementation == profile.implementation)
            .ok_or("unknown candidate")?;
        if existing.local != profile.local {
            return Err("cannot change candidate locality".into());
        }
        *existing = profile;
        Ok(())
    }

    pub fn diagnostics(&self) -> Vec<Measurement> {
        self.state.lock().unwrap().history.clone()
    }

    pub fn reset_history(&self) {
        let mut state = self.state.lock().unwrap();
        state.generation += 1;
        state.history.clear();
    }

    fn now_ms(&self) -> u64 {
        self.epoch.elapsed().as_millis() as u64
    }

    fn request(
        &self,
        state: &State,
        bytes: u64,
        options: Options,
        start: Instant,
    ) -> Result<PlanRequest, String> {
        let mut policy = self.policy.clone();
        if let Some(deadline) = &mut policy.deadline_ms {
            *deadline -= start.elapsed().as_secs_f64() * 1000.;
            if *deadline <= 0.0 {
                return Err("admission deadline exceeded".into());
            }
        }
        let candidates = state
            .profiles
            .iter()
            .map(|c| {
                state
                    .used
                    .get(&c.target)
                    .copied()
                    .unwrap_or_default()
                    .available(c.clone())
            })
            .collect();
        Ok(PlanRequest {
            policy,
            work_units: options.work_units,
            max_parallelism: options.max_parallelism,
            target: options.target,
            implementation: options.implementation,
            objective: options.objective,
            required_capabilities: options.required_capabilities,
            history: state.history.clone(),
            now_ms: self.now_ms(),
            ..PlanRequest::new(bytes, candidates)
        })
    }

    /// Preview only. A run takes a fresh snapshot and counts actual input bytes.
    pub fn preview(&self, bytes: u64, options: Options) -> Result<ExecutionPlan, String> {
        let start = Instant::now();
        let request = self.request(&self.state.lock().unwrap(), bytes, options, start)?;
        plan(&request)
    }

    /// Preview all rankable options without reserving capacity or sending input.
    pub fn preview_choices(&self, bytes: u64, options: Options) -> Result<Choices, String> {
        let start = Instant::now();
        let request = self.request(&self.state.lock().unwrap(), bytes, options, start)?;
        choices(&request)
    }

    pub fn run(&self, input: &impl Serialize, options: Options) -> Result<Outcome<T>, String> {
        let start = Instant::now();
        let bytes = serde_json::to_vec(input).map_err(|e| e.to_string())?;
        self.dispatch(&bytes, options, start, None)
    }

    pub fn run_bytes(&self, input: &[u8], options: Options) -> Result<Outcome<T>, String> {
        self.dispatch(input, options, Instant::now(), None)
    }

    /// Rank the current options once, returning a zero-based index into
    /// `choices.options`. The callback runs without the dispatcher lock. Its time
    /// counts toward the deadline. Admission checks the chosen implementation
    /// and lane count again under the reservation lock. Invalid or stale choices
    /// fail without trying another handler or rerunning the callback.
    pub fn run_with_selector(
        &self,
        input: &impl Serialize,
        options: Options,
        select: impl FnOnce(&Selection<'_>) -> Result<usize, String>,
    ) -> Result<Outcome<T>, String> {
        let start = Instant::now();
        let bytes = serde_json::to_vec(input).map_err(|e| e.to_string())?;
        self.select_and_dispatch(&bytes, options, start, select)
    }

    /// Like [Self::run_with_selector], with an already encoded input.
    pub fn run_bytes_with_selector(
        &self,
        input: &[u8],
        options: Options,
        select: impl FnOnce(&Selection<'_>) -> Result<usize, String>,
    ) -> Result<Outcome<T>, String> {
        self.select_and_dispatch(input, options, Instant::now(), select)
    }

    fn select_and_dispatch(
        &self,
        input: &[u8],
        options: Options,
        start: Instant,
        select: impl FnOnce(&Selection<'_>) -> Result<usize, String>,
    ) -> Result<Outcome<T>, String> {
        let chosen = {
            let mut snapshot = self.request(
                &self.state.lock().unwrap(),
                input.len() as u64,
                options.clone(),
                start,
            )?;
            let mut plans = choices(&snapshot)?.options;
            for candidate in &mut snapshot.candidates {
                candidate.capabilities.clear();
            }
            let mut resources = Vec::with_capacity(plans.len());
            for plan in &mut plans {
                plan.rejected.clear();
                let candidate = snapshot
                    .candidates
                    .iter()
                    .find(|c| c.target == plan.target && c.implementation == plan.implementation)
                    .ok_or("planner returned an unregistered candidate")?;
                resources.push(candidate);
            }
            let index = select(&Selection {
                bytes: snapshot.bytes,
                work_units: snapshot.work_units,
                options: &plans,
                resources,
            })?;
            let count = plans.len();
            plans
                .into_iter()
                .nth(index)
                .ok_or_else(|| format!("invalid selector index {index} for {count} options"))?
        };
        self.dispatch(input, options, start, Some(&chosen))
    }

    fn dispatch(
        &self,
        input: &[u8],
        options: Options,
        start: Instant,
        chosen: Option<&ExecutionPlan>,
    ) -> Result<Outcome<T>, String> {
        let bytes = input.len() as u64;
        let work_units = options.work_units;
        let mut state = self.state.lock().unwrap();
        let plan = admit(&self.request(&state, bytes, options, start)?, chosen)?;
        let index = state
            .profiles
            .iter()
            .position(|c| c.target == plan.target && c.implementation == plan.implementation)
            .unwrap();
        let c = &state.profiles[index];
        let warm = c.warm;
        let overhead = c.overhead_ms(bytes);
        let held = Reservation {
            slots: plan.parallelism,
            cpus: plan.parallelism * c.required_cpus,
            gpus: plan.parallelism * c.required_gpus,
            memory_mib: plan.parallelism * c.required_memory_mib,
        };
        let r = state.used.entry(plan.target.clone()).or_default();
        r.slots += held.slots;
        r.cpus += held.cpus;
        r.gpus += held.gpus;
        r.memory_mib += held.memory_mib;
        let generation = state.generation;
        let _permit = Permit {
            state: &self.state,
            target: plan.target.clone(),
            held,
        };
        drop(state);

        let context = Execution {
            plan: &plan,
            start,
            deadline_ms: self.policy.deadline_ms,
        };
        context.check_deadline()?;
        let called = Instant::now();
        let value = (self.handlers[index])(input, &context)?;
        let elapsed_ms = called.elapsed().as_secs_f64() * 1000.;
        context.check_deadline()?;
        let mut state = self.state.lock().unwrap();
        if generation == state.generation && elapsed_ms >= overhead {
            let measurement = Measurement {
                invocations: None,
                target: plan.target.clone(),
                implementation: plan.implementation.clone(),
                warm,
                bytes,
                work_units,
                parallelism: plan.parallelism,
                elapsed_ms: elapsed_ms - overhead,
                finished_ms: self.now_ms(),
            };
            state.record(measurement);
        }
        drop(state);
        Ok(Outcome {
            value,
            plan,
            elapsed_ms: start.elapsed().as_secs_f64() * 1000.,
        })
    }
}
