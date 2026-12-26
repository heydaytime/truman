use crate::DIM;
use opencl3::{
    command_queue::CommandQueue,
    context::Context,
    device::{CL_DEVICE_TYPE_GPU, Device, get_all_devices},
    kernel::Kernel,
    memory::{Buffer, CL_MEM_READ_ONLY, CL_MEM_WRITE_ONLY, ClMem},
    program::Program,
    types::CL_BLOCKING,
};
use std::{error::Error, ptr};

pub struct Gpu {
    device: Device,
    pub name: String,
    pub memory_mib: u32,
}

pub fn discover(rows: usize, queries: usize) -> Result<Gpu, String> {
    let largest = (rows * DIM).max(queries * DIM).max(rows * queries * 4);
    let ids = get_all_devices(CL_DEVICE_TYPE_GPU).map_err(|e| format!("OpenCL discovery: {e}"))?;
    for device in ids.into_iter().map(Device::new) {
        let inspect = || -> opencl3::Result<Option<Gpu>> {
            if !device.available()?
                || !device.compiler_available()?
                || device.endian_little()? != cfg!(target_endian = "little")
                || device.max_mem_alloc_size()? < largest as u64
            {
                return Ok(None);
            }
            Ok(Some(Gpu {
                device,
                name: device.name()?,
                memory_mib: (device.global_mem_size()? >> 20) as u32,
            }))
        };
        if let Some(gpu) = inspect().map_err(|e| format!("OpenCL device inspection: {e}"))? {
            return Ok(gpu);
        }
    }
    Err("no available OpenCL GPU with a compiler and sufficient buffer capacity".into())
}

impl Gpu {
    pub fn score(&self, rows: &[u8], queries: &[u8]) -> Result<Vec<i32>, Box<dyn Error>> {
        const { assert!(DIM.is_multiple_of(16)) };
        let grid = [rows.len() / DIM, queries.len() / DIM];
        let mut scores = vec![0i32; grid[0] * grid[1]];
        let ctx = Context::from_device(&self.device)?;
        let queue = CommandQueue::create_default(&ctx, 0)?;
        let program = Program::create_and_build_from_source(
            &ctx,
            include_str!("dot.cl"),
            &format!("-DDIM={DIM}"),
        )?;
        let kernel = Kernel::create(&program, "dot_i8")?;
        // SAFETY: all buffers have the exact element counts used by the 2-D grid.
        // The kernel reads signed bytes and writes one i32 per pair. All transfers
        // block on the same in-order queue, keeping host references valid.
        unsafe {
            let mut a = Buffer::<u8>::create(&ctx, CL_MEM_READ_ONLY, rows.len(), ptr::null_mut())?;
            let mut b =
                Buffer::<u8>::create(&ctx, CL_MEM_READ_ONLY, queries.len(), ptr::null_mut())?;
            let out =
                Buffer::<i32>::create(&ctx, CL_MEM_WRITE_ONLY, scores.len(), ptr::null_mut())?;
            queue.enqueue_write_buffer(&mut a, CL_BLOCKING, 0, rows, &[])?;
            queue.enqueue_write_buffer(&mut b, CL_BLOCKING, 0, queries, &[])?;
            kernel.set_arg(0, &a.get())?;
            kernel.set_arg(1, &b.get())?;
            kernel.set_arg(2, &out.get())?;
            queue.enqueue_nd_range_kernel(
                kernel.get(),
                2,
                ptr::null(),
                grid.as_ptr(),
                ptr::null(),
                &[],
            )?;
            queue.enqueue_read_buffer(&out, CL_BLOCKING, 0, &mut scores, &[])?;
        }
        Ok(scores)
    }
}
