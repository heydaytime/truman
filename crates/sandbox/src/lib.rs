#![doc = include_str!("../README.md")]
use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
pub use truman_engine::{Cancellation, Engine};
use wasmtime::{InstancePre, Module, Store, StoreLimits, StoreLimitsBuilder};

mod abi;
mod imports;

const MIB: usize = 1024 * 1024;
pub const MAX_FILES: usize = 1024;
const TANK: u64 = i32::MAX as u64;
const INTERPRETER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/quickjs.cwasm"));
const BOOTSTRAP: &str = include_str!(concat!(env!("OUT_DIR"), "/guest.js"));

pub type Files = BTreeMap<String, Vec<u8>>;

/// Runtime and file limits are separate. Host tools must enforce their own
/// cancellation, side effect and size policies in addition to these checks.
#[derive(Clone, Debug)]
pub struct Limits {
    pub memory_mib: u32,
    pub timeout_ms: u64,
    pub fuel: u64,
    pub output_bytes: usize,
    pub storage_bytes: usize,
    pub max_calls: u32,
    pub max_tool_bytes: usize,
    pub cancel: Option<Cancellation>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            memory_mib: 32,
            timeout_ms: 10_000,
            fuel: 1_000_000_000,
            output_bytes: 64 * 1024,
            storage_bytes: 16 * MIB,
            max_calls: 32,
            max_tool_bytes: MIB,
            cancel: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Outcome {
    pub files: Files,
    pub output: String,
    pub fuel_used: u64,
}

/// Clone a compiled adapter to share the engine, pristine snapshot and clock.
/// Every call allocates a new store and isolated linear memory.
#[derive(Clone)]
pub struct Sandbox(Arc<Prepared>);

struct Prepared {
    engine: Engine,
    module: InstancePre<State>,
    image: abi::Image,
}

struct Deferred {
    name: String,
    json: String,
    resolve: i32,
    reject: i32,
}

struct State {
    resources: StoreLimits,
    limits: Limits,
    deadline: Instant,
    files: Files,
    used: usize,
    tools: BTreeSet<String>,
    calls: u32,
    pending: VecDeque<Deferred>,
    pending_bytes: usize,
    rejected: BTreeSet<i32>,
    fuel_left: u64,
    tank: u64,
    instance: Option<wasmtime::Instance>,
}

/// Accept only canonical, relative workspace file names.
pub fn validate_path(path: &str) -> Result<()> {
    let drive = path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic();
    ensure!(
        path.len() <= 1024
            && !drive
            && !path.bytes().any(|b| b == b'\\' || b.is_ascii_control())
            && !path.split('/').any(|part| matches!(part, "" | "." | "..")),
        "Expected a canonical relative workspace path"
    );
    Ok(())
}

fn check_folders(files: &Files) -> Result<()> {
    for name in files.keys() {
        for (i, _) in name.match_indices('/') {
            ensure!(
                !files.contains_key(&name[..i]),
                "file conflicts with a directory"
            );
        }
    }
    Ok(())
}

impl State {
    fn check(&self) -> Result<()> {
        ensure!(
            !self
                .limits
                .cancel
                .as_ref()
                .is_some_and(Cancellation::cancelled),
            "execution cancelled"
        );
        ensure!(Instant::now() < self.deadline, "execution timed out");
        Ok(())
    }

    fn store(
        engine: &Engine,
        limits: Limits,
        files: &Files,
        tools: &[&str],
    ) -> Result<Store<Self>> {
        ensure!(
            (1..=1024).contains(&limits.memory_mib),
            "invalid memory limit"
        );
        ensure!((1..=TANK).contains(&limits.timeout_ms), "invalid timeout");
        ensure!(limits.fuel > 0, "fuel must be positive");
        ensure!(limits.max_calls <= 1024, "invalid call limit");
        ensure!(
            limits.output_bytes <= 16 * MIB && limits.max_tool_bytes <= 16 * MIB,
            "output and tool payloads are capped at 16 MiB"
        );
        ensure!(tools.len() <= 128, "grant at most 128 tools");
        for name in tools {
            ensure!(
                (1..=96).contains(&name.len())
                    && name.as_bytes()[0].is_ascii_alphabetic()
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-')),
                "invalid tool name"
            );
        }
        let deadline = Instant::now() + Duration::from_millis(limits.timeout_ms);
        ensure!(
            files.len() <= MAX_FILES,
            "workspace file count limit exceeded"
        );
        let mut used: usize = 0;
        for (name, data) in files {
            validate_path(name)?;
            used = used
                .checked_add(data.len())
                .ok_or_else(|| anyhow::anyhow!("storage overflow"))?;
        }
        ensure!(used <= limits.storage_bytes, "storage limit exceeded");
        check_folders(files)?;
        let resources = StoreLimitsBuilder::new()
            .memory_size(limits.memory_mib as usize * MIB)
            .table_elements(65_536)
            .tables(1)
            .memories(1)
            .instances(1)
            .trap_on_grow_failure(true)
            .build();
        let state = Self {
            resources,
            deadline,
            files: files.clone(),
            used,
            tools: tools.iter().map(|s| s.to_string()).collect(),
            calls: 0,
            pending: VecDeque::new(),
            pending_bytes: 0,
            rejected: BTreeSet::new(),
            fuel_left: limits.fuel,
            tank: limits.fuel.min(TANK),
            limits,
            instance: None,
        };
        state.check()?;
        let mut store = Store::new(engine.metered_runtime(), state);
        store.limiter(|state| &mut state.resources);
        // Wasmtime counts raw WebAssembly instructions. The public fuel meter
        // counts calls, loops and bulk copies in the instrumented interpreter.
        store.set_fuel(
            store
                .data()
                .limits
                .fuel
                .saturating_mul(500)
                .saturating_add(100_000_000),
        )?;
        engine.watch_deadline(&mut store, State::check)?;
        Ok(store)
    }
}

impl Sandbox {
    /// Live default handles share one prepared runtime. The cache keeps no
    /// resources alive after the last handle is dropped.
    pub fn new() -> Result<Self> {
        static DEFAULT: Mutex<Weak<Prepared>> = Mutex::new(Weak::new());
        let mut cached = DEFAULT
            .lock()
            .map_err(|_| anyhow::anyhow!("sandbox initialization panicked"))?;
        if let Some(shared) = cached.upgrade() {
            return Ok(Self(shared));
        }
        let sandbox = Self::with_engine(Engine::new()?)?;
        *cached = Arc::downgrade(&sandbox.0);
        Ok(sandbox)
    }

    /// Reuse the deadline clock and Wasmtime engine of a task executor.
    pub fn with_engine(engine: Engine) -> Result<Self> {
        let runtime = engine.metered_runtime();
        // SAFETY: INTERPRETER is immutable, linked into this binary directly
        // from Wasmtime's precompile_module output in our trusted build. No
        // runtime input or external cache participates in deserialization.
        let module = unsafe { Module::deserialize(runtime, INTERPRETER) }?;
        let module = imports::linker(runtime)?.instantiate_pre(&module)?;
        let mut store = State::store(&engine, Limits::default(), &Files::new(), &[])?;
        let image = abi::Vm::new(&module, &mut store)?.snapshot()?;
        Ok(Self(Arc::new(Prepared {
            engine,
            module,
            image,
        })))
    }

    /// Run with no tool access. On success, commit the returned files in the owner.
    pub fn run(&self, code: &str, files: &Files, limits: Limits) -> Result<Outcome> {
        self.run_with_tools(code, files, limits, &[], |_, _| {
            anyhow::bail!("no tools granted")
        })
    }

    /// The caller owns the grant list. JSON callbacks run serially and receive
    /// no borrowed Wasm pointers. A failed callback exposes only a generic error.
    pub fn run_with_tools<F>(
        &self,
        code: &str,
        files: &Files,
        limits: Limits,
        tools: &[&str],
        mut call: F,
    ) -> Result<Outcome>
    where
        F: FnMut(&str, Value) -> Result<Value>,
    {
        ensure!(code.len() <= MIB, "script exceeds 1 MiB");
        // ECMAScript trim includes the BOM and excludes the Unicode NEXT LINE character.
        ensure!(
            code.chars()
                .any(|c| c == '\u{85}' || (!c.is_whitespace() && c != '\u{feff}')),
            "expected non-empty JavaScript"
        );
        let mut store = State::store(&self.0.engine, limits, files, tools)?;
        let mut vm = abi::Vm::new(&self.0.module, &mut store)?;
        let result = vm.execute(&self.0.image, code, &mut call);
        vm.ctx.data().check()?;
        if result.is_err() && vm.gauge()? < 0 {
            anyhow::bail!("fuel exhausted");
        }
        let output = result?;
        let state = store.into_data();
        check_folders(&state.files)?;
        state.check()?;
        Ok(Outcome {
            files: state.files,
            output,
            fuel_used: state.limits.fuel - state.fuel_left,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};

    #[test]
    fn concurrent_defaults_share_only_live_prepared_resources() -> Result<()> {
        let ready = Barrier::new(4);
        let handles = thread::scope(|scope| {
            let pending: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        ready.wait();
                        Sandbox::new()
                    })
                })
                .collect();
            pending
                .into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Result<Vec<_>>>()
        })?;
        let shared = Arc::downgrade(&handles[0].0);
        assert!(handles.iter().all(|h| Arc::ptr_eq(&handles[0].0, &h.0)));
        let independent = Sandbox::with_engine(Engine::new()?)?;
        assert!(!Arc::ptr_eq(&handles[0].0, &independent.0));
        assert!(!wasmtime::Engine::same(
            handles[0].0.engine.metered_runtime(),
            independent.0.engine.metered_runtime()
        ));
        let last = handles[1].clone();
        drop(handles);
        assert!(shared.upgrade().is_some());
        drop(last);
        assert!(shared.upgrade().is_none());
        let fresh = Sandbox::new()?;
        assert_eq!(
            fresh
                .run("console.log(42)", &Files::new(), Limits::default())?
                .output,
            "42"
        );
        Ok(())
    }
}
