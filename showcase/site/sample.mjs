// Reproduce the same release incident on every device. No customer data.
export const windows = Array.from({ length: 48 }, (_, i) => [
  100,
  i < 30
    ? [1, 3, 2, 4, 1, 2, 1, 3, 2, 1][i % 10]
    : [14, 19, 16, 24, 23, 21, 18, 22, 23, 25, 23, 17, 19, 20, 24, 22, 18, 26][i - 30],
]);
export const sampleBody = JSON.stringify({ windows });
export function sample() {
  const rows = [];
  for (const [bucket, [n, errors]] of windows.entries()) {
    for (let i = 0; i < n; i++) {
      const id = bucket * n + i;
      const failed = (i * 37 + bucket * 17) % 100 < errors;
      rows.push(
        JSON.stringify({
          id: "run_" + String(id + 1).padStart(5, "0"),
          user: "agent-" + (id % 347) + "@example.com",
          input:
            "Look up today's shipments for order " + (10000 + id) + " and tell the customer what changed.",
          status: failed ? "failed" : "completed",
          output: failed ? null : "The parcel was picked up from the warehouse and will arrive tomorrow.",
          usage: { input_tokens: 300 + (id % 441), output_tokens: 25 + (id % 53) },
          metadata: { version: bucket < 30 ? "v1.8" : "v1.9", trace: "synthetic-" + id },
        }),
      );
    }
  }
  return new Blob([rows.join("\n") + "\n"], { type: "application/x-ndjson" });
}
