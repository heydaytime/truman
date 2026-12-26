# First execution measurements

For this task the data starts in the browser. Keeping it there was fastest in every measured batch. This supports a local default for small, bounded jobs. It establishes no advantage over an app that already does the same work locally.

## Warm call medians

Mac Studio, Apple silicon, headless Chrome. Each cell is the median of 11 sequential calls with a separate warm-up per destination and batch size. The order rotated between rounds. Times include serialization, routing, execution, transfers and result decoding inside the SDK. Initial SDK and module loading are excluded.

| Synthetic invoices | Browser worker | Wasmtime over loopback | Cloudflare via app gateway | Request bytes per remote call |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 0.3 ms | 1.1 ms | 30.7 ms | 5,684 |
| 2,000 | 1.6 ms | 5.1 ms | 64.3 ms | 119,484 |
| 10,000 | 6.7 ms | 21.1 ms | 146.8 ms | 606,684 |

Each call used the same Wasm task with SHA-256 `5d789a68ba12fed0aaedf8662d74c68a6ded5b931c892fb07894742a20ccd93f`. The [measurement harness](web/measure.mjs) checked every duplicate pair and total against the generated data. Browser execution sent zero input bytes to a server. The Wasmtime service ran on the same computer. The Cloudflare path included the local Rust gateway and a real network round trip.

The benchmark pinned destinations to measure each path. Separate [playground checks](web/playground.test.mjs) exercised automatic routing with explicit device profiles and tested the privacy override. Those profiles change estimates, not physical device speed. A speedup from moving a genuinely constrained device's task to a server remains unproven. The next useful comparison is against a simple hand-written local/remote rule on real phones, measuring tail latency, energy, memory and transfer volume.
