//! The WASI shim has no ambient files, descriptors, sockets or environment.
use super::{State, abi::Vm};
use anyhow::Result;
use std::time::{SystemTime, UNIX_EPOCH};
use wasmtime::{AsContextMut, Caller, Engine, Linker, Memory};

const WASI: &str = "wasi_snapshot_preview1";
const BAD_FD: i32 = 8;

fn memory(caller: &mut Caller<'_, State>) -> wasmtime::Result<Memory> {
    caller
        .get_export("memory")
        .and_then(|e| e.into_memory())
        .ok_or_else(|| wasmtime::Error::msg("missing memory"))
}

fn host_call(
    mut caller: Caller<'_, State>,
    _: i32,
    _: i32,
    _: i32,
    argc: i32,
    argv: i32,
) -> wasmtime::Result<i32> {
    Vm::bind(caller.as_context_mut())
        .and_then(|mut vm| vm.host_call(argc, argv))
        .map_err(wasmtime::Error::from_anyhow)
}
fn interrupt(mut caller: Caller<'_, State>) -> wasmtime::Result<i32> {
    let mut vm = Vm::bind(caller.as_context_mut()).map_err(wasmtime::Error::from_anyhow)?;
    vm.check().map_err(wasmtime::Error::from_anyhow)?;
    Ok(0)
}
fn rejection(
    mut caller: Caller<'_, State>,
    promise: i32,
    reason: i32,
    handled: i32,
) -> wasmtime::Result<()> {
    let mut vm = Vm::bind(caller.as_context_mut()).map_err(wasmtime::Error::from_anyhow)?;
    let id = vm
        .int("qjs_get_value_ptr", promise)
        .map_err(wasmtime::Error::from_anyhow)?;
    if handled == 0 {
        vm.ctx.data_mut().rejected.insert(id);
    } else {
        vm.ctx.data_mut().rejected.remove(&id);
    }
    vm.void("qjs_free_value", promise)
        .map_err(wasmtime::Error::from_anyhow)?;
    vm.void("qjs_free_value", reason)
        .map_err(wasmtime::Error::from_anyhow)?;
    Ok(())
}
fn clock(mut caller: Caller<'_, State>, id: i32, _: i64, dest: i32) -> wasmtime::Result<i32> {
    if id != 0 && id != 1 {
        return Ok(52);
    }
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let data = (elapsed.as_nanos() as u64).to_le_bytes();
    memory(&mut caller)?.write(&mut caller, dest as usize, &data)?;
    Ok(0)
}
fn random(mut caller: Caller<'_, State>, dest: i32, len: i32) -> wasmtime::Result<i32> {
    let Some(buffer) = memory(&mut caller)?
        .data_mut(&mut caller)
        .get_mut(dest as usize..)
        .and_then(|data| data.get_mut(..len as usize))
    else {
        return Ok(21);
    };
    getrandom::fill(buffer).map_err(|_| wasmtime::Error::msg("unable to get entropy"))?;
    Ok(0)
}

pub fn linker(engine: &Engine) -> Result<Linker<State>> {
    let mut linker = Linker::new(engine);
    linker.func_wrap("env", "host_call", host_call)?;
    linker.func_wrap("env", "host_interrupt", interrupt)?;
    linker.func_wrap("env", "host_promise_rejection", rejection)?;
    linker.func_wrap("env", "host_get_timezone_offset", |_: i32, _: i32| 0)?;
    linker.func_wrap("env", "host_module_normalize", |_: i32, _: i32| 0)?;
    linker.func_wrap("env", "host_module_load", |_: i32, _: i32| 0)?;
    linker.func_wrap(WASI, "clock_time_get", clock)?;
    linker.func_wrap(WASI, "random_get", random)?;
    linker.func_wrap(WASI, "fd_close", |_: i32| BAD_FD)?;
    linker.func_wrap(WASI, "fd_fdstat_get", |_: i32, _: i32| BAD_FD)?;
    linker.func_wrap(WASI, "fd_seek", |_: i32, _: i64, _: i32, _: i32| BAD_FD)?;
    linker.func_wrap(WASI, "fd_write", |_: i32, _: i32, _: i32, _: i32| BAD_FD)?;
    Ok(linker)
}
