//! Execute one operator-provisioned Truman module. Only inputs cross the network.

use anyhow::{Context, Result, ensure};
use wasmtime::{
    Config, Engine, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
};

pub use truman_guest::MAX_BYTES;
const LINEAR_MEMORY: usize = 32 * 1024 * 1024;
const FUEL: u64 = 500_000_000;

/// A reusable compiled module. Each call gets a new store and instance.
pub struct Executor(Module);

struct Call {
    store: Store<StoreLimits>,
    memory: Memory,
    alloc: TypedFunc<i32, i32>,
    run: TypedFunc<(i32, i32), i64>,
}

impl Executor {
    /// Validate the ABI and resource limits before accepting requests.
    pub fn new(wasm: &[u8]) -> Result<Self> {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .wasm_multi_memory(false)
            .wasm_memory64(false);
        let engine = Engine::new(&config)?;
        let module = Module::from_binary(&engine, wasm)?;
        ensure!(
            module.imports().next().is_none(),
            "Truman modules cannot import host capabilities"
        );
        let executor = Self(module);
        executor.instantiate().context("invalid Truman module")?;
        Ok(executor)
    }

    fn instantiate(&self) -> Result<Call> {
        let limits = StoreLimitsBuilder::new()
            .memory_size(LINEAR_MEMORY)
            .table_elements(65_536)
            .tables(1)
            .memories(1)
            .instances(1)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(self.0.engine(), limits);
        store.limiter(|limits| limits);
        store.set_fuel(FUEL)?;
        let instance = Instance::new(&mut store, &self.0, &[])?;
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

    /// Pass JSON bytes to the guest and return its JSON success or error envelope.
    pub fn run(&self, input: &[u8]) -> Result<Vec<u8>> {
        ensure!(input.len() <= MAX_BYTES, "input exceeds 1 MiB");
        let Call {
            mut store,
            memory,
            alloc,
            run,
        } = self.instantiate()?;
        let len = input.len() as i32;
        let ptr = alloc.call(&mut store, len)?;
        memory.write(&mut store, ptr as u32 as usize, input)?;
        let packed = run.call(&mut store, (ptr, len))? as u64;
        let start = packed as u32 as usize;
        let size = (packed >> 32) as usize;
        ensure!(size <= MAX_BYTES, "output exceeds 1 MiB");
        let output = memory
            .data(&store)
            .get(start..start.checked_add(size).context("output range overflow")?)
            .context("output outside guest memory")?;
        serde_json::from_slice::<truman_guest::Reply<serde_json::Value>>(output)
            .context("invalid guest response")?;
        Ok(output.to_vec())
    }
}
pub mod server;
