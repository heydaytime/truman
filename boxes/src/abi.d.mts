export const MAX_BYTES: number;
export function bind(module: WebAssembly.Module): (input: Uint8Array) => Uint8Array;
export function readBounded(message: Response): Promise<Uint8Array>;
