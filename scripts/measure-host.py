"""Compare the two release hosts on loopback. Run from the repository root."""
import concurrent.futures
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time


CATALOG = json.loads(Path("dist/catalog.json").read_text())
PATH = "/v1/run/" + CATALOG["tasks"]["itinerary"]
BODY = json.dumps({
    "points": [
        {"x": (i * 67 + 29 * i * i) % 101, "y": (i * 31 + 43 * i * i) % 103}
        for i in range(16)
    ]
}, separators=(",", ":")).encode()


def rss_mib(pid):
    kib = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)])
    return round(int(kib) / 1024, 2)


def measure(engine, width):
    token = secrets.token_hex(32)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    address = f"127.0.0.1:{port}"
    cmd = (["target/release/truman-host", "dist"] if engine == "wasmtime"
           else ["target/release/examples/native"])
    connections = [http.client.HTTPConnection(address, timeout=10) for _ in range(width)]

    def request(conn):
        conn.request("POST", PATH, BODY, {"Authorization": "Bearer " + token})
        response = conn.getresponse()
        body = response.read()
        if response.status != 200:
            raise RuntimeError(response.status)
        return body

    start = time.perf_counter()
    proc = subprocess.Popen(cmd + [address], env={**os.environ, "TRUMAN_TOKEN": token})
    try:
        while True:
            try:
                with closing(http.client.HTTPConnection(address, timeout=10)) as probe:
                    probe.request("GET", "/health")
                    if json.loads(probe.getresponse().read()) != CATALOG:
                        raise RuntimeError("wrong catalog")
                break
            except ConnectionRefusedError:
                if proc.poll() is not None or time.perf_counter() - start > 15:
                    raise RuntimeError("host failed to start")
                time.sleep(0.002)
        ready = round(1000 * (time.perf_counter() - start), 2)
        idle = rss_mib(proc.pid)
        times = []
        with concurrent.futures.ThreadPoolExecutor(width) as pool:
            for trial in range(24):
                begin = time.perf_counter()
                results = list(pool.map(request, connections))
                elapsed = (time.perf_counter() - begin) * 1000
                for result in results:
                    route = json.loads(result)["ok"]
                    if route["distance"] != 504 or sorted(route["order"]) != [0, *range(16)]:
                        raise RuntimeError("incorrect route")
                if trial >= 3:
                    times.append(round(elapsed, 3))
        end = rss_mib(proc.pid)
    finally:
        for conn in connections:
            conn.close()
        if proc.poll() is None:
            proc.terminate()
            _, status, usage = os.wait4(proc.pid, 0)
            proc.returncode = os.waitstatus_to_exitcode(status)
    if proc.returncode != -15:
        raise RuntimeError(f"unexpected host exit {proc.returncode}")
    peak = usage.ru_maxrss / (1024 ** 2 if sys.platform == "darwin" else 1024)
    return dict(engine=engine, width=width, readyMs=ready, idleMiB=idle,
                peakMiB=round(peak, 2), endMiB=end, samplesMs=times)


if __name__ == "__main__":
    runs = []
    for repeat in range(3):
        for width in [1, 6]:
            for backend in ["wasmtime", "native"][::(-1 if repeat % 2 else 1)]:
                runs.append(measure(backend, width))
    print(json.dumps(runs, indent=2))
