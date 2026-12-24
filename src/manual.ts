import { roughMB } from "./files.js";
import { REQUESTS } from "./network.js";
import { MB } from "./sql.js";
import type { Limits, VisibleSettings } from "./types.js";

export const FUNCTIONS: Record<string, string> = {
  read: "read(path, {from, lines})      text of a file, or some lines from line `from`; {bytes: true} for a Uint8Array",
  write: "write(path, data)              save text or bytes; folders are made for you; {append: true} adds to the end",
  edit: "edit(path, old, new)           replace text that occurs exactly once; {all: true} for every place",
  remove: "remove(path)                   delete a file or folder",
  list: 'list(folder)                   [{name, size}]; folder names end in "/"',
  find: 'find(glob)                     paths, such as find("src/**/*.js")',
  grep: "grep(regex, path)              [{path, line, text}]; path is a file, folder or glob",
  compress: 'await compress(data, format)   bytes; format is "gzip", "deflate" (zlib) or "deflate-raw" (zip)',
  decompress: "await decompress(data, format) bytes",
  computeLeft: "computeLeft()                  seconds of compute this run may still use",
  fetch: "await fetch(url, options)      the standard fetch",
};

export function manual({
  network,
  secrets,
  limits,
}: Pick<VisibleSettings, "network" | "secrets"> & { limits: Limits }): string {
  const signed = Object.keys(secrets);
  const rules =
    network === null
      ? "There is no network."
      : `fetch reaches ${network.allow.includes("*") ? "any public address" : network.allow.join(", ")} (${network.methods.join(", ")}), up to ${REQUESTS} requests a run.${signed.length ? ` Requests to ${signed.join(", ")} are signed in for you; send no key.` : ""}`;
  return `You have a box. Run JavaScript in it with the run tool. It is not Linux and not Node: there is no shell, Python, npm, packages or require.
Files are saved between runs; variables are not. Print what you need to see with console.log.

${Object.entries(FUNCTIONS)
  .filter(([name]) => name !== "fetch" || network !== null)
  .map(([, line]) => line)
  .join("\n")}

Standard JavaScript works, with top-level await, and so do setTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, structuredClone, crypto.subtle (digest, importKey, sign, verify, encrypt, decrypt), Intl dates and numbers with time zones, and import of your own files: import { x } from "./src/a.js". A file you change after importing it is loaded fresh in the next run.
There is no DOM, Buffer, WebAssembly, streams or Blob. Clocks do not measure compute; computeLeft() does.
${rules} A run may use ${limits.computeSeconds} s of compute and ${limits.memoryMB} MB of memory; read at most ${roughMB((limits.memoryMB * MB) / 3)} MB at once.
Do as much as you can in one run.`;
}
