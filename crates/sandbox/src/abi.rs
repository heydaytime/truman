//! Only the pinned quickjs-wasi module is linked. All pointers are 32-bit
//! offsets into a single store, accessed through checked Wasmtime APIs.
use super::{BOOTSTRAP, Deferred, MIB, State, TANK, validate_path};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use wasmtime::{
    AsContextMut, Global, Instance, InstancePre, Memory, Store, StoreContextMut, Val, WasmParams,
};

pub(crate) struct Image {
    bytes: Vec<u8>,
    stack: i32,
    runtime: i32,
    context: i32,
    install: i32,
}

pub(crate) struct Vm<'a> {
    pub ctx: StoreContextMut<'a, State>,
    instance: Instance,
    memory: Memory,
    fuel: Global,
}

impl<'a> Vm<'a> {
    pub fn new(module: &InstancePre<State>, store: &'a mut Store<State>) -> Result<Self> {
        let instance = module.instantiate(&mut *store)?;
        store.data_mut().instance = Some(instance);
        Self::bind(store.as_context_mut())
    }

    pub fn bind(mut ctx: StoreContextMut<'a, State>) -> Result<Self> {
        let instance = ctx.data().instance.context("missing QuickJS instance")?;
        let memory = instance
            .get_memory(&mut ctx, "memory")
            .context("missing QuickJS memory")?;
        let fuel = instance
            .get_global(&mut ctx, "fuel")
            .context("missing QuickJS fuel")?;
        Ok(Self {
            ctx,
            instance,
            memory,
            fuel,
        })
    }

    pub fn int(&mut self, name: &str, args: impl WasmParams) -> Result<i32> {
        let f = self
            .instance
            .get_typed_func::<_, i32>(&mut self.ctx, name)?;
        Ok(f.call(&mut self.ctx, args)?)
    }

    pub fn void(&mut self, name: &str, args: impl WasmParams) -> Result<()> {
        let f = self.instance.get_typed_func::<_, ()>(&mut self.ctx, name)?;
        Ok(f.call(&mut self.ctx, args)?)
    }

    pub fn gauge(&mut self) -> Result<i32> {
        self.fuel
            .get(&mut self.ctx)
            .i32()
            .context("invalid QuickJS fuel")
    }

    pub fn check(&mut self) -> Result<()> {
        self.ctx.data().check()?;
        let value = self.gauge()?;
        let state = self.ctx.data_mut();
        ensure!(
            (0..=state.tank as i32).contains(&value),
            "invalid fuel counter"
        );
        state.fuel_left -= state.tank - value as u64;
        ensure!(state.fuel_left > 0, "fuel exhausted");
        state.tank = state.fuel_left.min(TANK);
        let tank = state.tank as i32;
        self.fuel.set(&mut self.ctx, Val::I32(tank))?;
        Ok(())
    }

    fn alloc(&mut self, len: usize) -> Result<i32> {
        let ptr = self.int("wasm_malloc", i32::try_from(len)?)?;
        ensure!(ptr > 0, "QuickJS allocation failed");
        Ok(ptr)
    }

    fn put(&mut self, data: &[u8]) -> Result<i32> {
        let ptr = self.alloc(data.len() + 1)?;
        self.memory.write(&mut self.ctx, ptr as usize, data)?;
        self.memory
            .write(&mut self.ctx, ptr as usize + data.len(), &[0])?;
        Ok(ptr)
    }

    pub fn word(&self, ptr: i32) -> Result<i32> {
        let mut bytes = [0; 4];
        self.memory.read(&self.ctx, ptr as usize, &mut bytes)?;
        Ok(i32::from_le_bytes(bytes))
    }

    fn slice(&self, ptr: i32, len: i32) -> Result<&[u8]> {
        let start = usize::try_from(ptr)?;
        self.memory
            .data(&self.ctx)
            .get(start..)
            .and_then(|tail| tail.get(..len as usize))
            .context("bad QuickJS memory range")
    }

    fn new_value(&mut self, factory: &str, data: &[u8]) -> Result<i32> {
        let ptr = self.put(data)?;
        let handle = self.int(factory, (ptr, data.len() as i32))?;
        self.void("wasm_free", ptr)?;
        self.checked(handle)
    }

    fn string(&mut self, value: &str) -> Result<i32> {
        self.new_value("qjs_new_string", value.as_bytes())
    }

    fn text(&mut self, handle: i32) -> Result<String> {
        ensure!(self.int("qjs_is_string", handle)? != 0, "expected a string");
        self.stringify(handle)
    }

    fn stringify(&mut self, handle: i32) -> Result<String> {
        let size = self.alloc(4)?;
        let ptr = self.int("qjs_get_string_len", (handle, size))?;
        ensure!(ptr > 0, "QuickJS string conversion failed");
        let len = self.word(size)?;
        let value = String::from_utf8_lossy(self.slice(ptr, len)?).into_owned();
        self.void("qjs_free_cstring", ptr)?;
        self.void("wasm_free", size)?;
        Ok(value)
    }

    fn bytes(&mut self, handle: i32) -> Result<Vec<u8>> {
        let p = self.alloc(16)?;
        let ab = self.int("qjs_get_typed_array_buffer", (handle, p, p + 4, p + 8))?;
        self.checked(ab)?;
        let base = self.int("qjs_get_array_buffer", (ab, p + 12))?;
        let offset = self.word(p)?;
        let len = self.word(p + 4)?;
        let size = self.word(p + 12)?;
        ensure!(
            base >= 0 && offset >= 0 && len >= 0 && offset <= size && len <= size - offset,
            "bad QuickJS typed array"
        );
        let value = self
            .slice(
                base.checked_add(offset).context("invalid byte offset")?,
                len,
            )?
            .to_vec();
        self.void("qjs_free_value", ab)?;
        self.void("wasm_free", p)?;
        Ok(value)
    }

    fn checked(&mut self, value: i32) -> Result<i32> {
        ensure!(value > 0, "QuickJS allocation failed");
        if self.int("qjs_is_exception", value)? != 0 {
            let exc = self.int("qjs_get_exception", ())?;
            return self.error(exc);
        }
        Ok(value)
    }

    fn error(&mut self, exc: i32) -> Result<i32> {
        let message = self.stringify(exc)?;
        bail!("{}", message.chars().take(1024).collect::<String>())
    }

    fn eval(&mut self, script: &str, flags: i32) -> Result<i32> {
        let src = self.put(script.as_bytes())?;
        let filename = self.put(b"run.js")?;
        let value = self.int("qjs_eval", (src, script.len() as i32, filename, flags))?;
        self.void("wasm_free", src)?;
        self.void("wasm_free", filename)?;
        self.checked(value)
    }

    fn invoke(&mut self, func: i32, args: &[i32]) -> Result<i32> {
        let receiver = self.int("qjs_get_undefined", ())?;
        let argv = self.put(
            &args
                .iter()
                .flat_map(|arg| arg.to_le_bytes())
                .collect::<Vec<_>>(),
        )?;
        let value = self.int("qjs_call", (func, receiver, args.len() as i32, argv))?;
        self.void("wasm_free", argv)?;
        self.void("qjs_free_value", receiver)?;
        self.checked(value)
    }

    fn stack(&mut self) -> Result<Global> {
        self.instance
            .get_global(&mut self.ctx, "__stack_pointer")
            .context("missing QuickJS stack")
    }

    pub fn snapshot(&mut self) -> Result<Image> {
        self.void("_initialize", ())?;
        ensure!(self.int("qjs_init", ())? == 0, "QuickJS init failed");
        let install = self.eval(BOOTSTRAP, 0)?;
        let runtime = self.int("qjs_get_runtime_ptr", ())?;
        let context = self.int("qjs_get_context_ptr", ())?;
        let stack = self
            .stack()?
            .get(&mut self.ctx)
            .i32()
            .context("invalid QuickJS stack")?;
        Ok(Image {
            bytes: self.memory.data(&self.ctx).to_vec(),
            stack,
            runtime,
            context,
            install,
        })
    }

    fn restore(&mut self, image: &Image) -> Result<i32> {
        let pages = (image.bytes.len() as u64).div_ceil(65536);
        let size = self.memory.size(&self.ctx);
        if pages > size {
            self.memory.grow(&mut self.ctx, pages - size)?;
        }
        self.memory.write(&mut self.ctx, 0, &image.bytes)?;
        self.void(
            "qjs_set_runtime_and_context",
            (image.runtime, image.context),
        )?;
        self.stack()?.set(&mut self.ctx, Val::I32(image.stack))?;
        let memory = self.ctx.data().limits.memory_mib * MIB as u32;
        self.void("qjs_set_memory_limit", memory)?;
        self.void("qjs_set_max_stack_size", 256 * 1024)?;
        self.void("qjs_set_interrupt_handler", 1)?;
        self.void("qjs_set_promise_rejection_handler", 1)?;
        let state = self.ctx.data();
        let limits = &state.limits;
        let metadata = json!({
            "limits": {
                "outputBytes": limits.output_bytes, "storageBytes": limits.storage_bytes,
                "maxCalls": limits.max_calls, "maxToolBytes": limits.max_tool_bytes,
            },
            "sizes": state.files.iter().map(|(name, value)| (name, value.len())).collect::<Vec<_>>(),
            "tools": state.tools,
        });
        let tank = state.tank as i32;
        self.fuel.set(&mut self.ctx, Val::I32(tank))?;
        let name = self.put(b"truman")?;
        let host = self.int("qjs_new_host_function", (name, 6, 0))?;
        self.void("wasm_free", name)?;
        let data = self.string(&metadata.to_string())?;
        self.invoke(image.install, &[host, data])
    }

    pub fn execute<F>(&mut self, image: &Image, code: &str, call: &mut F) -> Result<String>
    where
        F: FnMut(&str, Value) -> Result<Value>,
    {
        let finish = self.restore(image)?;
        self.check()?;
        // Use the same strict async function body as the Worker adapter.
        let main = self.eval(&format!("(async function(){{\n{code}\n}})()"), 8)?;
        ensure!(
            self.int("qjs_is_promise", main)? != 0,
            "expected an async function body"
        );
        loop {
            while self.int("qjs_is_job_pending", ())? != 0 {
                if self.int("qjs_execute_pending_job", ())? < 0 {
                    let exc = self.int("qjs_get_exception", ())?;
                    self.error(exc)?;
                }
            }
            self.check()?;
            let status = self.int("qjs_promise_state", main)?;
            if status == 2 {
                let reason = self.int("qjs_promise_result", main)?;
                self.error(reason)?;
            }
            ensure!(
                self.ctx.data().rejected.is_empty(),
                "unhandled promise rejection"
            );
            if status == 1 {
                ensure!(
                    self.ctx.data().pending.is_empty(),
                    "pending tool call, await every call before returning"
                );
                let result = self.invoke(finish, &[])?;
                let output = self.text(result)?;
                ensure!(
                    output.len() <= self.ctx.data().limits.output_bytes,
                    "output limit exceeded"
                );
                self.check()?;
                return Ok(output);
            }
            let work = self
                .ctx
                .data_mut()
                .pending
                .pop_front()
                .context("unresolved promise without an active tool")?;
            self.ctx.data_mut().pending_bytes -= work.json.len();
            let value = call(&work.name, serde_json::from_str(&work.json)?);
            self.check()?;
            let (func, arg) = match value {
                Ok(value) => {
                    let json = serde_json::to_string(&value)?;
                    ensure!(
                        json.len() <= self.ctx.data().limits.max_tool_bytes,
                        "tool payload limit exceeded"
                    );
                    (work.resolve, self.string(&json)?)
                }
                Err(_) => (work.reject, self.eval("new Error('Tool call failed')", 0)?),
            };
            let unused = self.invoke(func, &[arg])?;
            for ptr in [unused, arg, work.resolve, work.reject] {
                self.void("qjs_free_value", ptr)?;
            }
        }
    }

    pub fn host_call(&mut self, argc: i32, args: i32) -> Result<i32> {
        ensure!((2..=3).contains(&argc), "bad host call");
        ensure!(
            (1..=i32::MAX - 8).contains(&args),
            "bad host call arguments"
        );
        let op = self.text(self.word(args)?)?;
        let arg = self.word(args + 4)?;
        let extra = if argc == 3 { self.word(args + 8)? } else { 0 };
        match op.as_str() {
            "entropy" => {
                let mut bytes = [0u8; 1024];
                getrandom::fill(&mut bytes)
                    .map_err(|_| anyhow::anyhow!("unable to get entropy"))?;
                self.new_value("qjs_new_uint8_array", &bytes)
            }
            "encode" => {
                let text = self.text(arg)?;
                self.new_value("qjs_new_uint8_array", text.as_bytes())
            }
            "decode" => {
                ensure!(extra > 0, "missing decoding option");
                let bytes = self.bytes(arg)?;
                let data = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
                if self.int("qjs_get_bool", extra)? != 0 {
                    match std::str::from_utf8(data) {
                        Ok(value) => self.string(value),
                        Err(_) => self.int("qjs_get_undefined", ()),
                    }
                } else {
                    self.string(&String::from_utf8_lossy(data))
                }
            }
            "read" => {
                let path = self.text(arg)?;
                validate_path(&path)?;
                let bytes = self.ctx.data().files.get(&path).context("file not found")?;
                ensure!(
                    bytes.len() <= self.ctx.data().limits.memory_mib as usize * MIB,
                    "file exceeds memory limit"
                );
                self.new_value("qjs_new_uint8_array", &bytes.clone())
            }
            "write" => {
                ensure!(extra > 0, "missing file data");
                let path = self.text(arg)?;
                validate_path(&path)?;
                let bytes = self.bytes(extra)?;
                let state = self.ctx.data_mut();
                ensure!(
                    state.files.len() < super::MAX_FILES || state.files.contains_key(&path),
                    "workspace file count limit exceeded"
                );
                let used = state.used - state.files.get(&path).map_or(0, Vec::len);
                ensure!(
                    bytes.len() <= state.limits.storage_bytes - used,
                    "storage limit exceeded"
                );
                state.used = used + bytes.len();
                state.files.insert(path, bytes);
                self.int("qjs_get_undefined", ())
            }
            "remove" => {
                let path = self.text(arg)?;
                validate_path(&path)?;
                let state = self.ctx.data_mut();
                if let Some(prev) = state.files.remove(&path) {
                    state.used -= prev.len();
                }
                self.int("qjs_get_undefined", ())
            }
            "call" => {
                ensure!(extra > 0, "missing tool arguments");
                let name = self.text(arg)?;
                let json = self.text(extra)?;
                let state = self.ctx.data_mut();
                ensure!(state.tools.contains(&name), "tool not granted");
                ensure!(
                    state.calls < state.limits.max_calls,
                    "tool call limit exceeded"
                );
                state.calls += 1;
                ensure!(
                    json.len() <= state.limits.max_tool_bytes,
                    "tool payload limit exceeded"
                );
                ensure!(
                    json.len() <= state.limits.memory_mib as usize * MIB - state.pending_bytes,
                    "pending tool input limit exceeded"
                );
                state.pending_bytes += json.len();
                let ptr = self.alloc(8)?;
                let promise = self.int("qjs_new_promise", (ptr, ptr + 4))?;
                let resolve = self.word(ptr)?;
                let reject = self.word(ptr + 4)?;
                self.void("wasm_free", ptr)?;
                self.ctx.data_mut().pending.push_back(Deferred {
                    name,
                    json,
                    resolve,
                    reject,
                });
                self.checked(promise)
            }
            _ => bail!("unknown guest operation"),
        }
    }
}
