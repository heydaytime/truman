// Import-free, single-threaded benchmark module. The host creates one instance per call.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[unsafe(no_mangle)]
pub extern "C" fn tiny() -> u32 {
    40 + 2
}

static mut INPUT: [u32; 256] = [0; 256];

#[unsafe(no_mangle)]
pub extern "C" fn buffer() -> *mut u32 {
    (&raw mut INPUT).cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn sum() -> u32 {
    // The host writes the array before entering Wasm. No imported functions can reenter.
    unsafe { INPUT }.into_iter().fold(0, u32::wrapping_add)
}

#[unsafe(no_mangle)]
pub extern "C" fn loop_steps(mut value: u32, steps: u32) -> u32 {
    for _ in 0..steps {
        value = value.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    }
    value
}
