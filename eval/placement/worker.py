"""Single-queue Linux worker. Only accepts bounded, synthetic benchmark inputs."""
import base64
import ctypes as c
import json
import multiprocessing as mp
import os
from pathlib import Path
import resource
import sqlite3
import sys
import time
import zlib


def cuda():
    try:
        lib = c.CDLL("libcuda.so.1")
    except OSError:
        return None

    def call(name, *args):
        status = getattr(lib, "cu" + name)(*args)
        if status:
            raise RuntimeError(f"{name} returned CUDA error {status}")

    count = c.c_int()
    call("Init", 0)
    call("DeviceGetCount", c.byref(count))
    return call if count.value else None


def probe():
    return cuda() is not None


def square_vector(seed):
    # One block of 256 threads. Read back every element for independent checking.
    driver = cuda()
    if driver is None:
        return {"error": "no-cuda"}
    context, module, kernel, buf = (c.c_void_p() for _ in range(4))
    driver("CtxCreate_v2", c.byref(context), 0, 0)
    try:
        driver("ModuleLoadData", c.byref(module), b"""
.version 7.0
.target sm_75
.address_size 64
.visible .entry square(.param .u64 out, .param .u32 seed) {
    .reg .b32 r, s;
    .reg .b64 p, off;
    ld.param.u64 p, [out];
    ld.param.u32 s, [seed];
    mov.u32 r, %tid.x;
    mul.wide.u32 off, r, 4;
    add.u64 p, p, off;
    add.u32 r, r, s;
    mul.lo.u32 r, r, r;
    st.global.u32 [p], r;
    ret;
}""")
        driver("ModuleGetFunction", c.byref(kernel), module, b"square")
        result = (c.c_uint32 * 256)()
        driver("MemAlloc_v2", c.byref(buf), c.c_size_t(c.sizeof(result)))
        value = c.c_uint32(seed)
        args = (c.c_void_p * 2)(c.addressof(buf), c.addressof(value))
        driver("LaunchKernel", kernel, 1, 1, 1, 256, 1, 1, 0, None, args, None)
        driver("MemcpyDtoH_v2", result, buf, c.c_size_t(c.sizeof(result)))
        return {"value": list(result)}
    finally:
        driver("CtxDestroy_v2", context)


def allocate(mib):
    # Limit just this child. CUDA can reserve large virtual ranges in its host.
    cap = limit << 20
    resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    try:
        data = bytearray(mib << 20)
        for i in range(0, len(data), 4096):
            data[i] = 1
        return {"value": data.count(1)}
    except MemoryError:
        return {"error": "memory"}


def tile(seed):
    # Escape-time sum for one fixed-point Mandelbrot tile.
    total = 0
    for i in range(1024):
        a = (seed % 256 - 128) * 16 + (i % 32)
        b = ((seed // 256) % 128 - 64) * 16 + i // 32
        x = y = 0
        for _ in range(40):
            if x*x + y*y > 4194304:
                break
            x, y = (x*x - y*y) // 1024 + a, (2*x*y) // 1024 + b
            total += 1
    return total


def isolated(fn, *args):
    reader, writer = fork.Pipe(duplex=False)
    child = fork.Process(target=lambda: writer.send(fn(*args)))
    child.start()
    writer.close()
    try:
        if not reader.poll(10):
            raise TimeoutError(fn.__name__)
        return reader.recv()
    finally:
        reader.close()
        child.join(1)
        if child.is_alive():
            child.kill()
            child.join()
        if child.exitcode:
            raise RuntimeError(f"{fn.__name__} worker exited {child.exitcode}")


def execute(op, seed, units, payload):
    if op == "cuda":
        return isolated(square_vector, seed)
    if op == "heap":
        if units not in (96, 320):
            raise ValueError("unexpected allocation")
        return isolated(allocate, units)
    if op in ("device-db", "home-db"):
        path = directory / op
        try:
            db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        except sqlite3.OperationalError:
            if path.exists():
                raise
            return {"error": "missing-db"}
        try:
            return {"value": db.execute("select v from t where k=?", (seed % 256,)).fetchone()[0]}
        finally:
            db.close()
    if op == "crc":
        return {"value": zlib.crc32(base64.b64decode(payload, validate=True))}
    if op == "chain":
        for _ in range(units):
            seed = tile(seed) + 16512
        return {"value": seed}
    if op == "tiles":
        inputs = [seed + i for i in range(units)]
        if width > 1:
            with fork.Pool(width) as pool:
                return {"value": pool.map_async(tile, inputs, chunksize=1).get(timeout=10)}
        return {"value": list(map(tile, inputs))}
    raise ValueError(op)


def serve():
    profile = {"cpus": width, "memoryMiB": limit, "cuda": has_cuda,
               "db": database, "python": sys.version.split()[0]}
    print(json.dumps(profile), flush=True)
    while line := sys.stdin.buffer.readline(2 << 20):
        op, seed, units, payload, backlog = json.loads(line)
        if not (0 <= seed < 65536 and 1 <= units <= 320 and 0 <= backlog <= 100):
            raise ValueError("out of bounds")
        start = time.monotonic_ns()
        # Drain a CPU-bound item already ahead of this one on the serial queue.
        while time.monotonic_ns() - start < backlog * 1_000_000:
            tile(16512)
        ready = time.monotonic_ns()
        result = execute(op, seed, units, payload)
        result["service"] = (time.monotonic_ns() - ready) / 1e6
        result["queue"] = (ready - start) / 1e6
        print(json.dumps(result, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    import tempfile
    role, = sys.argv[1:]
    width, limit = {"device": (1, 64), "home": (4, 256)}[role]
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:width])
    if len(os.sched_getaffinity(0)) != width:
        raise RuntimeError("insufficient CPUs")
    fork = mp.get_context("fork")
    database = role + "-db"
    with tempfile.TemporaryDirectory() as root:
        directory = Path(root)
        db = sqlite3.connect(directory / database)
        db.execute("create table t(k integer primary key, v integer)")
        db.executemany("insert into t values(?, ?)", ((i, i*i) for i in range(256)))
        db.commit()
        db.close()
        # Probe and run CUDA in separate processes to keep pool children CUDA-free.
        has_cuda = isolated(probe)
        serve()
