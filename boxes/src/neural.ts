import childProcess, { type ChildProcessWithoutNullStreams } from "node:child_process";
import { decode, encode, integer, validateProbabilities } from "./common.js";
import type { LatencyPredictor, Prediction } from "./learning.js";
import type { RoutingContext, RoutingOutcome } from "./planner.js";

interface WorkerSettings {
  /** Trusted interpreter where torch and numpy are installed. */
  python: string;
  /** Trusted directory containing the learning package. Defaults to process.cwd(). */
  cwd?: string;
  device?: "cpu" | "cuda" | "mps";
  /** Intra-op threads used by PyTorch for CPU work. Defaults to one. */
  cpuThreads?: number;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  /** Cancels opening the worker. */
  signal?: AbortSignal;
}

export type NeuralOptions = WorkerSettings &
  (
    | {
        checkpoint: string;
        stream?: never;
        /** Single-writer SQLite file for online corrections. */ state?: string;
      }
    | {
        /** Train every layer on a rolling window of successful executions. Memory-only. */
        stream: {
          size: "tiny" | "small" | "large" | "xl";
          /** Successful observations per fit, including verified probes. Default 48. */
          every?: number;
          /** Retain up to this many successful observations. Default 192. */
          window?: number;
          epochs?: number;
          seed?: number;
          /** Keep serving during a refit. Set false to wait for each fit in a controlled test. */
          background?: boolean;
        };
        checkpoint?: never;
        state?: never;
      }
  );

interface Pending extends PromiseWithResolvers<Prediction[]> {
  timer: NodeJS.Timeout;
  expires: number;
  count: number | null;
  flush: boolean;
  bytes: number;
}

const MiB = 1 << 20;
const maxReply = 64 * 1024;

function validPrediction(value: Prediction) {
  return (
    Number.isFinite(value?.ms) &&
    value.ms > 0 &&
    Number.isFinite(value.uncertainty) &&
    value.uncertainty >= 0 &&
    (value.samples === undefined ||
      (Number.isInteger(value.samples) && value.samples >= 0 && value.samples <= 4096))
  );
}

/** One local scorer shared by concurrent tasks. Close it to drain observations and stop Python. */
export class NeuralPredictor implements LatencyPredictor {
  readonly #worker: ChildProcessWithoutNullStreams;
  readonly #ready = Promise.withResolvers<void>();
  readonly #done = Promise.withResolvers<void>();
  readonly #timeout: number;
  readonly #pending = new Map<number, Pending>();
  readonly #waiting: (() => void)[] = [];
  readonly #batch: Uint8Array[] = [];
  #width = 0;
  #batchBytes = 0;
  #id = 0;
  #bytes = 0;
  #buffer = Buffer.alloc(0);
  #started = false;
  readonly #window?: number;
  readonly #background: boolean;
  #training = { fits: 0, ms: 0, lastWindow: 0, coalesced: 0 };
  #failure?: Error;
  #closing?: Promise<void>;
  #flushing?: Promise<void>;

  static async open(options: NeuralOptions): Promise<NeuralPredictor> {
    const { signal } = options;
    signal?.throwIfAborted();
    const timeout = integer("startupTimeoutMs", options.startupTimeoutMs ?? 60_000, 1, 2_147_483_647);
    const expires = performance.now() + timeout;
    const instance = new NeuralPredictor(options);
    const cancel = () => instance.#fail(signal!.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => instance.#fail(new Error("Neural worker startup timed out")), timeout);
    try {
      await instance.#ready.promise;
      if (performance.now() >= expires) instance.#fail(new Error("Neural worker startup timed out"));
      if (instance.#failure) throw instance.#failure;
      return instance;
    } catch (error) {
      await instance.#done.promise;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  private constructor(options: NeuralOptions) {
    this.#background = options.stream?.background ?? options.stream !== undefined;
    this.#timeout = integer("timeoutMs", options.timeoutMs ?? 5_000, 1, 2_147_483_647);
    const args = [
      "-B",
      "-s",
      "-m",
      "learning.torch_router",
      "serve",
      "--device",
      options.device ?? "cpu",
      "--cpu-threads",
      String(integer("cpuThreads", options.cpuThreads ?? 1, 1, 256)),
    ];
    if (options.stream !== undefined) {
      const { size, every = 48, window = 192, epochs = 200, seed = 19 } = options.stream;
      this.#window = window;
      if (options.checkpoint !== undefined || options.state !== undefined)
        throw new TypeError("Streaming training requires a fresh worker without a checkpoint or state");
      if (!["tiny", "small", "large", "xl"].includes(size)) throw new TypeError("Invalid stream size");
      args.push(
        "--stream",
        size,
        "--every",
        String(integer("every", every, 1, 4096)),
        "--window",
        String(integer("window", window, every, 4096)),
        "--epochs",
        String(integer("epochs", epochs, 1, 1000)),
        "--seed",
        String(integer("seed", seed, 0, 0xffffffff)),
      );
      if (this.#background) args.push("--background");
    } else {
      if (!options.checkpoint) throw new TypeError("Supply a neural checkpoint or stream settings");
      args.push("--checkpoint", options.checkpoint);
      if (options.state !== undefined) args.push("--state", options.state);
    }
    const { PATH, SystemRoot, CUDA_VISIBLE_DEVICES } = process.env;
    const worker = (this.#worker = childProcess.spawn(options.python, args, {
      cwd: options.cwd,
      shell: false,
      env: { PATH, SystemRoot, CUDA_VISIBLE_DEVICES },
    }));
    let diagnostic = "";
    worker.stderr.on("data", (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-2048);
    });
    for (const emitter of [worker, worker.stdin, worker.stdout, worker.stderr])
      emitter.on("error", this.#fail);
    worker.stdout.on("data", (chunk: Buffer) => {
      try {
        this.#receive(chunk);
      } catch (error) {
        this.#fail(error);
      }
    });
    worker.once("close", (code, signal) => {
      if (
        !this.#closing ||
        !worker.stdin.writableEnded ||
        code !== 0 ||
        this.#buffer.length ||
        this.#pending.size
      )
        this.#fail(new Error(`Neural worker exited (${signal ?? code}) ${diagnostic.trim()}`));
      this.#done.resolve();
    });
  }

  #fail = (reason: unknown) => {
    if (this.#failure) return;
    this.#failure = reason instanceof Error ? reason : new Error(String(reason));
    this.#ready.reject(this.#failure);
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.#failure);
    }
    this.#pending.clear();
    for (const send of this.#waiting.splice(0)) send();
    this.#batch.length = 0;
    this.#worker.kill("SIGKILL");
  };

  #receive(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const end = this.#buffer.indexOf(10);
      if ((end < 0 ? this.#buffer.length : end) > maxReply) throw new Error("Oversized neural worker reply");
      if (end < 0) return;
      const line = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + 1);
      const msg = decode(line) as Record<string, unknown>;
      if (!this.#started) {
        if (msg.ready !== true) throw new Error("Expected neural worker readiness");
        this.#started = true;
        this.#ready.resolve();
        continue;
      }
      const id = msg.id as number;
      const request = this.#pending.get(id);
      if (!request) throw new Error("Unknown neural worker reply ID");
      if (performance.now() >= request.expires) throw new Error(`Neural request ${id} timed out`);
      if ("error" in msg) throw new Error(`Neural worker rejected request ${id} (${msg.error})`);
      const predictions = request.count === null ? [] : msg.predictions;
      if (request.count === null && msg.ok !== true)
        throw new Error("Expected neural observation acknowledgement");
      if (msg.fit !== undefined) {
        const fit = msg.fit as { ms: number; labels: number };
        if (
          !this.#window ||
          this.#background ||
          request.count !== null ||
          !Number.isFinite(fit?.ms) ||
          fit.ms <= 0
        )
          throw new Error("Invalid neural training acknowledgement");
        this.#training.lastWindow = integer("training labels", fit.labels, 1, this.#window);
        this.#training.ms += fit.ms;
        this.#training.fits++;
      }
      if (request.flush) {
        const stats = msg.training as { fits: number; ms: number; lastWindow: number; coalesced: number };
        if (!Number.isFinite(stats?.ms) || stats.ms < this.#training.ms)
          throw new Error("Invalid training time");
        this.#training = {
          ms: stats.ms,
          fits: integer("fits", stats.fits, this.#training.fits, Number.MAX_SAFE_INTEGER),
          lastWindow: integer("lastWindow", stats.lastWindow, 0, this.#window!),
          coalesced: integer("coalesced", stats.coalesced, this.#training.coalesced, Number.MAX_SAFE_INTEGER),
        };
      }
      if (
        !Array.isArray(predictions) ||
        predictions.length !== (request.count ?? 0) ||
        !predictions.every(validPrediction) ||
        (this.#window !== undefined &&
          predictions.some((p) => p.samples === undefined || p.samples > this.#window!))
      )
        throw new Error("Invalid neural predictions");
      validateProbabilities(predictions);
      clearTimeout(request.timer);
      this.#pending.delete(id);
      this.#bytes -= request.bytes;
      request.resolve(predictions);
      this.#waiting.shift()?.();
    }
  }

  // Coalesce simultaneous reads only. Observations are ordering barriers for the online fit.
  #send = () => {
    if (!this.#batch.length) return;
    const parts =
      this.#batch.length === 1
        ? [this.#batch[0]]
        : [
            Buffer.from("["),
            ...this.#batch.flatMap((data, i) => (i ? [Buffer.from(","), data] : [data])),
            Buffer.from("]"),
          ];
    this.#batch.length = this.#width = this.#batchBytes = 0;
    try {
      this.#worker.stdin.write(Buffer.concat([...parts, Buffer.from("\n")]));
    } catch (error) {
      this.#fail(error);
    }
  };

  #request(context?: RoutingContext, observation?: { index: number; outcome: RoutingOutcome }) {
    if (this.#failure) throw this.#failure;
    if (this.#closing && context) throw new Error("Neural worker is closing");
    if (this.#flushing && context) throw new Error("Neural worker is flushing");
    const id = integer("request ID", ++this.#id, 1, Number.MAX_SAFE_INTEGER);
    const op = !context ? "flush" : observation ? "observe" : "predict";
    const data = encode({ id, op, context, ...observation }, MiB - 1, "neural request");
    const bytes = data.length + 1;
    if (
      this.#bytes + bytes > 4 * MiB ||
      this.#waiting.length >= 1024 ||
      (!observation && this.#pending.size >= 64)
    )
      throw new Error("Neural worker queue full");
    const response = Promise.withResolvers<Prediction[]>();
    this.#bytes += bytes;
    const count = !context || observation ? null : context.options.length;
    const send = () => {
      if (this.#failure) return response.reject(this.#failure);
      this.#post(id, data, count, op, response);
    };
    if (this.#pending.size < 64) send();
    else this.#waiting.push(send);
    return response.promise;
  }

  #post(
    id: number,
    data: Uint8Array,
    count: number | null,
    op: "predict" | "observe" | "flush",
    response: PromiseWithResolvers<Prediction[]>,
  ) {
    const timeout = op === "flush" ? Math.max(this.#timeout, 120_000) : this.#timeout;
    const expires = performance.now() + timeout;
    const timer = setTimeout(() => this.#fail(new Error(`Neural request ${id} timed out`)), timeout);
    this.#pending.set(id, {
      ...response,
      timer,
      expires,
      bytes: data.length + 1,
      count,
      flush: op === "flush",
    });
    const width = count ?? 0;
    if (
      op !== "predict" ||
      this.#batchBytes + data.length + 3 > MiB ||
      (this.#batch.length + 1) * Math.max(this.#width, width) > 128
    )
      this.#send();
    if (!this.#failure) {
      this.#batch.push(data);
      this.#width = Math.max(width, this.#width);
      this.#batchBytes += data.length + 1;
      if (op !== "predict") this.#send();
      else if (this.#batch.length === 1) queueMicrotask(this.#send);
    }
  }

  async predict(context: RoutingContext, signal: AbortSignal) {
    signal.throwIfAborted();
    const reply = this.#request(context);
    // Consume even cancelled replies so later attempts cannot be misattributed.
    const cancellation = Promise.withResolvers<never>();
    const cancel = () => cancellation.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([reply, cancellation.promise]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  observe(context: RoutingContext, index: number, outcome: RoutingOutcome) {
    const reply = this.#request(context, { index, outcome });
    reply.catch(this.#fail);
    // Pause a serial producer at capacity. Bursts of concurrent completions may
    // also wait here, in order, without extending the worker's in-flight queue.
    if (this.#pending.size >= 64) return reply.then(() => {}, this.#fail);
  }

  /** Wait for outstanding replies and all scheduled fits, including the newest waiting window. */
  flush() {
    return (this.#flushing ??= this.#drain().finally(() => {
      this.#flushing = undefined;
    }));
  }

  async #drain() {
    if (this.#failure) throw this.#failure;
    while (this.#pending.size)
      await Promise.all(Array.from(this.#pending.values(), (request) => request.promise));
    if (this.#background && !this.#worker.stdin.writableEnded) await this.#request();
    if (this.#failure) throw this.#failure;
  }

  /** Completed streaming fits and time in the training process. Call flush() for current counts. */
  training() {
    return { ...this.#training };
  }

  close() {
    return (this.#closing ??= this.#shutdown());
  }

  async #shutdown() {
    try {
      await this.flush();
      this.#worker.stdin.end();
    } finally {
      const timer = setTimeout(
        () => this.#fail(new Error("Neural worker shutdown timed out")),
        this.#timeout,
      );
      await this.#done.promise;
      clearTimeout(timer);
    }
    if (this.#failure) throw this.#failure;
  }
}
