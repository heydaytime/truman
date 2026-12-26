// A bound instance belongs to one trusted client. Consume or copy the view before its next call.
export const MAX_BYTES = 1024 * 1024;

export function execute(module, input) {
  return bind(module)(input);
}

export function bind(module) {
  const { memory, truman_alloc, truman_run } = new WebAssembly.Instance(module).exports;
  return (input) => {
    if (input.byteLength > MAX_BYTES) throw new RangeError("Input exceeds 1 MiB");
    const ptr = truman_alloc(input.byteLength) >>> 0;
    new Uint8Array(memory.buffer, ptr, input.byteLength).set(input);
    const result = BigInt.asUintN(64, truman_run(ptr, input.byteLength));
    const length = Number(result >> 32n);
    if (length > MAX_BYTES) throw new RangeError("Output exceeds 1 MiB");
    // Running the guest can grow memory, invalidating the previous view.
    return new Uint8Array(memory.buffer, Number(result & 0xffffffffn), length);
  };
}

export async function readBounded(message) {
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new RangeError("Message exceeds 1 MiB");
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
