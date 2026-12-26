//! Embeddable executor for the import-free Truman task ABI.
//! An executor retains compiled code. Each invocation owns its store, memory and fuel.
use anyhow::{Context, Result, ensure};
use std::{
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};
use wasmtime::{
    Config, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
    UpdateDeadline,
};

pub use truman_guest::MAX_BYTES;
mod clock;
use clock::Clock;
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
    clock: OnceLock<Result<Arc<Clock>, String>>,
}
impl Engine {
    /// Shared by the runtime and trusted adapters precompiling embedded modules.
    pub fn metered_config() -> Config {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .epoch_interruption(true)
            .wasm_multi_memory(false)
            .wasm_memory64(false);
        config
    }

    pub fn new() -> Result<Self> {
        Ok(Self(Arc::new(Shared {
            engine: wasmtime::Engine::new(&Self::metered_config())?,
            clock: OnceLock::new(),
        })))
    }

    /// Trusted adapters provide their own restricted linker and configure each
    /// store's fuel, allocator limits and deadline with [Self::watch_deadline].
    pub fn metered_runtime(&self) -> &wasmtime::Engine {
        &self.0.engine
    }

    /// Check a store's cancellation and deadline while Wasm is running. The
    /// clock is active only while at least one store owns a callback.
    pub fn watch_deadline<T: 'static>(
        &self,
        store: &mut Store<T>,
        check: impl Fn(&T) -> Result<()> + Send + Sync + 'static,
    ) -> Result<()> {
        ensure!(
            wasmtime::Engine::same(store.engine(), self.metered_runtime()),
            "store and deadline clock must share a Wasmtime engine"
        );
        let clock = self
            .0
            .clock
            .get_or_init(|| Clock::start(self.0.engine.clone()).map_err(|e| e.to_string()));
        let lease = clock
            .as_ref()
            .map_err(|e| anyhow::anyhow!("starting deadline clock: {e}"))?
            .acquire();
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(move |ctx| {
            // Capturing the lease ties it to this store, including error paths.
            let _keep_alive = &lease;
            check(ctx.data()).map_err(|e| wasmtime::Error::msg(e.to_string()))?;
            Ok(UpdateDeadline::Continue(1))
        });
        Ok(())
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
            let budget = limits.clone();
            self.engine
                .watch_deadline(&mut store, move |_| budget.check())?;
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
