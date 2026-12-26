import { parentPort } from "node:worker_threads";
import { workerLoop } from "./worker-protocol.js";
if (!parentPort) throw new Error("Expected a Truman worker thread");
const port = parentPort;
port.on(
  "message",
  workerLoop((message) => port.postMessage(message)),
);
