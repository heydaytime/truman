//! Embeddable executor for the import-free Truman task ABI.
//! An executor retains compiled code. Each invocation owns its store, memory and fuel.
use anyhow::{Context, Result, ensure};
use std::{
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use wasmtime::{
    Config, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
    UpdateDeadline,
};

pub use truman_guest::MAX_BYTES;
const LINEAR_MEMORY: usize = 32 * 1024 * 1024;
const FUEL: u64 = 500_000_000;

#[derive(Debug, Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// Per invocation. Budgets can only tighten the engine ceilings.
#[derive(Debug, Clone)]
pub struct Limits {
    pub memory_bytes: usize,
    pub fuel: u64,
    pub deadline: Option<Instant>,
    pub cancel: Option<Cancellation>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            memory_bytes: LINEAR_MEMORY,
            fuel: FUEL,
            deadline: None,
            cancel: None,
        }
    }
}
impl Limits {
    fn check(&self) -> Result<()> {
        ensure!(
            !self.cancel.as_ref().is_some_and(Cancellation::cancelled),
            "execution cancelled"
        );
        ensure!(
            !self.deadline.is_some_and(|d| d <= Instant::now()),
            "execution deadline exceeded"
        );
        Ok(())
    }
}

#[derive(Debug)]
pub struct Execution {
    pub output: Vec<u8>,
    pub fuel_used: u64,
    pub linear_memory_bytes: usize,
}

/// Clones and compiled modules share a single Wasmtime engine and lazy deadline clock.
#[derive(Clone)]
pub struct Engine(Arc<Shared>);
struct Shared {
    engine: wasmtime::Engine,
    clock: OnceLock<Result<(), String>>,
}
impl Engine {
    pub fn new() -> Result<Self> {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .epoch_interruption(true)
            .wasm_multi_memory(false)
            .wasm_memory64(false);
        Ok(Self(Arc::new(Shared {
            engine: wasmtime::Engine::new(&config)?,
            clock: OnceLock::new(),
        })))
    }

    /// For trusted adapters implementing their own restricted linker. The adapter
    /// is responsible for configuring each store's deadline, fuel and allocator limits.
    pub fn metered_runtime(&self) -> Result<&wasmtime::Engine> {
        self.start_clock()?;
        Ok(&self.0.engine)
    }

    fn start_clock(&self) -> Result<()> {
        let clock = self.0.clock.get_or_init(|| {
            let weak = Arc::downgrade(&self.0);
            thread::Builder::new()
                .name("truman-deadlines".into())
                .spawn(move || {
                    loop {
                        thread::sleep(Duration::from_millis(2));
                        let Some(shared) = weak.upgrade() else { break };
                        shared.engine.increment_epoch();
                    }
                })
                .map(|_| ())
                .map_err(|e| e.to_string())
        });
        clock
            .as_ref()
            .map(|_| ())
            .map_err(|e| anyhow::anyhow!("starting deadline clock: {e}"))
    }

    pub fn compile(&self, wasm: &[u8]) -> Result<Executor> {
        let module = Module::from_binary(&self.0.engine, wasm)?;
        ensure!(
            module.imports().next().is_none(),
            "Truman modules cannot import host capabilities"
        );
        let executor = Executor {
            engine: self.clone(),
            module,
        };
        executor
            .instantiate(&Limits::default())
            .context("invalid Truman module")?;
        Ok(executor)
    }
}
#[derive(Clone)]
pub struct Executor {
    engine: Engine,
    module: Module,
}

struct Call {
    store: Store<StoreLimits>,
    memory: Memory,
    alloc: TypedFunc<i32, i32>,
    run: TypedFunc<(i32, i32), i64>,
}

impl Executor {
    pub fn new(wasm: &[u8]) -> Result<Self> {
        Engine::new()?.compile(wasm)
    }

    fn instantiate(&self, limits: &Limits) -> Result<Call> {
        ensure!(
            (1..=LINEAR_MEMORY).contains(&limits.memory_bytes),
            "invalid memory budget"
        );
        ensure!((1..=FUEL).contains(&limits.fuel), "invalid fuel budget");
        limits.check()?;
        let resources = StoreLimitsBuilder::new()
            .memory_size(limits.memory_bytes)
            .table_elements(65_536)
            .tables(1)
            .memories(1)
            .instances(1)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(self.module.engine(), resources);
        store.limiter(|limits| limits);
        store.set_fuel(limits.fuel)?;
        if limits.deadline.is_some() || limits.cancel.is_some() {
            self.engine.start_clock()?;
            let budget = limits.clone();
            store.set_epoch_deadline(1);
            store.epoch_deadline_callback(move |_| {
                budget
                    .check()
                    .map_err(|err| wasmtime::Error::msg(err.to_string()))?;
                Ok(UpdateDeadline::Continue(1))
            });
        } else {
            store.set_epoch_deadline(1 << 60);
        }
        let instance = Instance::new(&mut store, &self.module, &[])?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .context("missing memory export")?;
        let alloc = instance.get_typed_func(&mut store, "truman_alloc")?;
        let run = instance.get_typed_func(&mut store, "truman_run")?;
        Ok(Call {
            store,
            memory,
            alloc,
            run,
        })
    }

    pub fn run(&self, input: &[u8]) -> Result<Vec<u8>> {
        Ok(self.execute(input, &Limits::default())?.output)
    }

    /// Memory is Wasm linear memory, excluding compilation and host allocations.
    pub fn execute(&self, input: &[u8], limits: &Limits) -> Result<Execution> {
        ensure!(input.len() <= MAX_BYTES, "input exceeds 1 MiB");
        let Call {
            mut store,
            memory,
            alloc,
            run,
        } = self.instantiate(limits)?;
        let len = input.len() as i32;
        let ptr = alloc.call(&mut store, len)?;
        memory.write(&mut store, ptr as u32 as usize, input)?;
        let packed = run.call(&mut store, (ptr, len))? as u64;
        limits.check()?;
        let start = packed as u32 as usize;
        let size = (packed >> 32) as usize;
        ensure!(size <= MAX_BYTES, "output exceeds 1 MiB");
        let output = memory
            .data(&store)
            .get(start..start.checked_add(size).context("output range overflow")?)
            .context("output outside guest memory")?;
        serde_json::from_slice::<truman_guest::Reply<serde_json::Value>>(output)
            .context("invalid guest response")?;
        Ok(Execution {
            output: output.to_vec(),
            fuel_used: limits.fuel - store.get_fuel()?,
            linear_memory_bytes: memory.data_size(&store),
        })
    }
}
