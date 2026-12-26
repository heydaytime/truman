import { workerLoop } from "./worker-protocol.js";
const receive = workerLoop((message) => globalThis.postMessage(message));
globalThis.onmessage = ({ data }) => receive(data);
