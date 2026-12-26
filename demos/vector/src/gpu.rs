use crate::{DIM, Rankings, top};
use opencl3::{
    command_queue::CommandQueue,
    context::Context,
    device::{CL_DEVICE_TYPE_GPU, Device, get_all_devices},
    kernel::Kernel,
    memory::{Buffer, CL_MEM_READ_ONLY, CL_MEM_WRITE_ONLY, ClMem},
    program::Program,
    types::CL_BLOCKING,
};
use std::{error::Error, ptr, sync::Mutex};
type GpuResult<T> = Result<T, Box<dyn Error>>;

pub struct Gpu {
    device: Device,
    pub name: String,
    pub memory_mib: u32,
}

fn lanes(n: usize, batch: usize, k: usize) -> usize {
    // At least k rows per lane. For large inputs, reduce before crossing PCIe.
    n.div_ceil(256).max(16384usize.div_ceil(batch)).min(n / k)
}

pub fn required(n: usize, batch: usize, k: usize) -> usize {
    (n + batch) * DIM + lanes(n, batch, k) * batch * k * size_of::<[i32; 2]>()
}

pub fn discover(rows: usize, queries: usize, k: usize) -> Result<Gpu, String> {
    let largest = (rows * DIM)
        .max(queries * DIM)
        .max(lanes(rows, queries, k) * queries * k * size_of::<[i32; 2]>());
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

/// A prepared index belongs to exactly one fixed corpus and one application.
pub struct Index<'a> {
    gpu: &'a Gpu,
    rows: &'a [u8],
    batch: usize,
    k: usize,
    state: Mutex<Option<Prepared>>,
}

impl<'a> Index<'a> {
    pub fn new(gpu: &'a Gpu, rows: &'a [u8], batch: usize, k: usize) -> Self {
        Self {
            gpu,
            rows,
            batch,
            k,
            state: Mutex::new(None),
        }
    }

    pub fn search(&self, queries: &[u8]) -> GpuResult<Rankings> {
        if queries.len() != self.batch * DIM {
            return Err("query count changed".into());
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| "device session unavailable")?;
        if state.is_none() {
            *state = Some(Prepared::open(self.gpu, self.rows, self.batch, self.k)?);
        }
        let prepared = state.as_mut().unwrap();
        let candidates = prepared.read(queries)?;
        let width = prepared.grid[0] * self.k;
        drop(state);
        Ok(candidates
            .chunks_exact(width)
            .map(|group| {
                top(
                    group.iter().map(|&[id, score]| (id as usize, score)),
                    self.k,
                )
            })
            .collect())
    }
}

struct Prepared {
    queue: CommandQueue,
    kernel: Kernel,
    _corpus: Buffer<u8>,
    input: Buffer<u8>,
    output: Buffer<[i32; 2]>,
    grid: [usize; 2],
    count: usize,
}

impl Prepared {
    fn open(gpu: &Gpu, rows: &[u8], batch: usize, k: usize) -> GpuResult<Self> {
        const { assert!(DIM.is_multiple_of(16)) };
        let n = rows.len() / DIM;
        if !rows.len().is_multiple_of(DIM)
            || !(1..=1 << 20).contains(&n)
            || !(1..=256).contains(&batch)
            || !(1..=n.min(64)).contains(&k)
            || n * batch > 1 << 24
        {
            return Err("invalid index dimensions".into());
        }
        let grid = [lanes(n, batch, k), batch];
        let count = grid[0] * batch * k;
        let ctx = Context::from_device(&gpu.device)?;
        let queue = CommandQueue::create_default(&ctx, 0)?;
        let program = Program::create_and_build_from_source(
            &ctx,
            include_str!("dot.cl"),
            &format!("-DDIM={DIM} -DTOP_K={k}"),
        )?;
        let kernel = Kernel::create(&program, "top_i8")?;
        // SAFETY: checked dimensions fit the kernel's uint indices. All arguments
        // remain alive until the last blocking read completes. int2 stores two i32s.
        unsafe {
            let mut corpus =
                Buffer::<u8>::create(&ctx, CL_MEM_READ_ONLY, rows.len(), ptr::null_mut())?;
            let input = Buffer::<u8>::create(&ctx, CL_MEM_READ_ONLY, batch * DIM, ptr::null_mut())?;
            let output =
                Buffer::<[i32; 2]>::create(&ctx, CL_MEM_WRITE_ONLY, count, ptr::null_mut())?;
            queue.enqueue_write_buffer(&mut corpus, CL_BLOCKING, 0, rows, &[])?;
            kernel.set_arg(0, &corpus.get())?;
            kernel.set_arg(1, &input.get())?;
            kernel.set_arg(2, &output.get())?;
            kernel.set_arg(3, &(n as u32))?;
            Ok(Self {
                queue,
                kernel,
                _corpus: corpus,
                input,
                output,
                grid,
                count,
            })
        }
    }

    fn read(&mut self, queries: &[u8]) -> GpuResult<Vec<[i32; 2]>> {
        if queries.len() != self.grid[1] * DIM {
            return Err("wrong query size".into());
        }
        let mut hits = vec![[0i32; 2]; self.count];
        // SAFETY: each item owns k adjacent output records. The blocking transfers
        // on the in-order queue keep host storage alive for the duration of use.
        unsafe {
            self.queue
                .enqueue_write_buffer(&mut self.input, CL_BLOCKING, 0, queries, &[])?;
            self.queue.enqueue_nd_range_kernel(
                self.kernel.get(),
                2,
                ptr::null(),
                self.grid.as_ptr(),
                ptr::null(),
                &[],
            )?;
            self.queue
                .enqueue_read_buffer(&self.output, CL_BLOCKING, 0, &mut hits, &[])?;
        }
        Ok(hits)
    }
}

#[cfg(test)]
pub fn scores(gpu: &Gpu, rows: &[u8], queries: &[u8]) -> GpuResult<Vec<i32>> {
    let mut prepared = Prepared::open(gpu, rows, queries.len() / DIM, 1)?;
    assert_eq!(prepared.grid[0], rows.len() / DIM);
    Ok(prepared
        .read(queries)?
        .into_iter()
        .map(|[_, score]| score)
        .collect())
}
