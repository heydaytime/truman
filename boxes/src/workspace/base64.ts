import { WorkspaceError } from "./storage.js";

export function encode(bytes: Uint8Array): string {
  let result = "";
  // Chunks must be divisible by three so only the final chunk needs padding.
  for (let i = 0; i < bytes.length; i += 24_576)
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576)));
  return result;
}

export function decode(data: string, remaining: number): Uint8Array {
  if (typeof data !== "string") throw new WorkspaceError("INVALID", "Expected base64 data");
  if (data.length > 4 * Math.ceil(remaining / 3)) throw new WorkspaceError("QUOTA", "Data exceeds maxBytes");
  let text: string;
  try {
    text = atob(data);
  } catch {
    throw new WorkspaceError("INVALID", "Invalid base64 data");
  }
  if (btoa(text) !== data) throw new WorkspaceError("INVALID", "Invalid base64 data");
  if (text.length > remaining) throw new WorkspaceError("QUOTA", "Data exceeds maxBytes");
  const result = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) result[i] = text.charCodeAt(i);
  return result;
}
