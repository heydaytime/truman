import { crc32 } from "node:zlib";

export function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

// The baseline and reserved mixes were fixed before collection. The separate
// stale-metadata stress test followed the first baseline session.
export const splits = {
  baseline: { seed: 24591, blocks: 16, tiles: 12, kb: 256, queue: 75, rate: 12 },
  stale: { seed: 51107, blocks: 16, queue: 75 },
  reserved: { seed: 85329, blocks: 16, tiles: 19, kb: 384, queue: 58, rate: 21 },
};

export function* schedule(split) {
  const { seed, blocks, tiles, kb, queue, rate } = splits[split];
  const rng = random(seed);
  for (let block = 0; block < blocks; block++) {
    if (split === "stale") {
      // The controller gets identical metadata in both states. Only the device
      // packet changes so even the advertised remote upload size is constant.
      for (let i = 0; i < 4; i++) {
        yield { block, name: "jitter", op: "crc", input: 1107, units: 1, hidden: rng() < 0.5 ? queue : 0 };
      }
      continue;
    }
    const center = 16512 + Math.floor(rng() * 12);
    const edge = 16384 + Math.floor(rng() * 10);
    const key = Math.floor(rng() * 65536);
    const jobs = [
      ["tiny", "crc", key],
      ["upload", "crc", key, 1, { kb }],
      ["slow-link", "crc", key, 1, { kb, rate }],
      ["sequence", "chain", center, 8],
      ["parallel", "tiles", center, tiles],
      ["opaque", "tiles", block % 2 ? edge : center, tiles],
      ["interactive", "crc", key, 1, { device: queue, deadline: 35 }],
      ["home-busy", "tiles", center, tiles, { home: queue }],
      ["background", "tiles", center, tiles * 2],
      ["memory", "heap", key, 96],
      ["impossible", "heap", key, 320],
      ["gpu", "cuda", key],
      ["device-data", "device-db", key],
      ["home-data", "home-db", key],
    ];
    if (split === "reserved") jobs.push(["combined", "crc", key, 1, { kb, rate, device: queue }]);
    for (let i = jobs.length - 1; i > 0; --i) {
      const j = Math.floor(rng() * (i + 1));
      [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
    }
    // Contiguous arrivals, identical metadata except for advertised queue.
    for (const [phase, delay] of [
      ["idle", 0],
      ["busy", queue],
      ["recovered", 0],
    ]) {
      for (let i = 0; i < 3; ++i) jobs.push([phase, "crc", (key + i) & 65535, 1, { device: delay }]);
    }
    for (const [name, op, input, units = 1, options = {}] of jobs) {
      yield { block, name, op, input, units, ...options };
    }
  }
}

function tile(seed) {
  let total = 0;
  for (let i = 0; i < 1024; ++i) {
    const a = ((seed % 256) - 128) * 16 + (i % 32);
    const b = (((seed >> 8) % 128) - 64) * 16 + (i >> 5);
    let x = 0,
      y = 0;
    for (let j = 0; j < 40 && x * x + y * y <= 4194304; ++j) {
      const next = Math.floor((x * x - y * y) / 1024) + a;
      y = Math.floor((2 * x * y) / 1024) + b;
      x = next;
      total++;
    }
  }
  return total;
}

export function payload(job) {
  const rng = random(job.input);
  const data = Buffer.alloc(job.kb ? job.kb * 1024 : 0);
  for (let i = 0; i < data.length; i++) data[i] = rng() * 256;
  return data.toString("base64");
}

export function expected({ op, input, units }, data) {
  switch (op) {
    case "tiles":
      return Array.from({ length: units }, (_, i) => tile(input + i));
    case "chain":
      for (let i = 0; i < units; ++i) input = tile(input) + 16512;
      return input;
    case "heap":
      return units * 256;
    case "cuda":
      return Array.from({ length: 256 }, (_, i) => ((input + i) ** 2) >>> 0);
    case "device-db":
    case "home-db":
      return (input % 256) ** 2;
    case "crc":
      return crc32(Buffer.from(data, "base64"));
    default:
      throw new Error(op);
  }
}
