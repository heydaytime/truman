//! Typed JSON boundary for a single, pure Rust operation per artifact.
use serde::{Deserialize, Serialize, de::DeserializeOwned};

pub const MAX_BYTES: usize = 1 << 20;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Reply<T> {
    Ok(T),
    Error(String),
}

pub fn dispatch<I: DeserializeOwned, O: Serialize>(
    input: &[u8],
    function: fn(I) -> Result<O, String>,
) -> Vec<u8> {
    let result = if input.len() > MAX_BYTES {
        Err("input exceeds 1 MiB".into())
    } else {
        serde_json::from_slice(input)
            .map_err(|e| e.to_string())
            .and_then(function)
    };
    let reply = match result {
        Ok(value) => Reply::Ok(value),
        Err(message) => Reply::Error(message),
    };
    match serde_json::to_vec(&reply) {
        Ok(bytes) if bytes.len() <= MAX_BYTES => bytes,
        Ok(_) => br#"{"error":"output exceeds 1 MiB"}"#.to_vec(),
        Err(_) => br#"{"error":"output serialization failed"}"#.to_vec(),
    }
}

/// Exposes a native byte entry point and a no-import Wasm ABI.
/// One caller owns the buffer until the next call. Hosts discard each instance.
#[macro_export]
macro_rules! export {
    ($function:path) => {
        pub fn execute(input: &[u8]) -> Vec<u8> {
            $crate::dispatch(input, $function)
        }

        #[cfg(target_arch = "wasm32")]
        mod truman_exports {
            use std::cell::RefCell;
            thread_local! {
                static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
            }

            #[unsafe(no_mangle)]
            pub extern "C" fn truman_alloc(len: u32) -> u32 {
                assert!(len as usize <= $crate::MAX_BYTES);
                BUFFER.with_borrow_mut(|buf| {
                    buf.resize(len as usize, 0);
                    buf.as_mut_ptr() as u32
                })
            }

            #[unsafe(no_mangle)]
            pub extern "C" fn truman_run(ptr: u32, len: u32) -> u64 {
                BUFFER.with_borrow_mut(|buf| {
                    assert_eq!((buf.as_ptr() as u32, buf.len() as u32), (ptr, len));
                    *buf = super::execute(buf);
                    ((buf.len() as u64) << 32) | buf.as_ptr() as u64
                })
            }
        }
    };
}
