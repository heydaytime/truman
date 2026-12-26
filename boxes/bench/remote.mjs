import { createRequire } from "node:module";
import { once } from "node:events";
import { newWebSocketRpcSession } from "capnweb";

const web = createRequire(new URL("../../web/package.json", import.meta.url));
const { startRemoteProxySession } = web("wrangler");

// Use Wrangler's service binding transport with one WebSocket for the whole experiment.
// A separate Miniflare request per call would also time a new RPC connection per sample.
export async function withRemote(service, run) {
  const session = await startRemoteProxySession({ SERVICE: { type: "service", service, remote: true } });
  try {
    await session.ready;
    const url = new URL(session.remoteProxyConnectionString);
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.protocol !== "http:")
      throw Error("Expected a loopback Wrangler proxy");
    url.protocol = "ws:";
    url.searchParams.set("MF-Binding", "SERVICE");
    const ws = new WebSocket(url);
    try {
      const stub = newWebSocketRpcSession(ws);
      try {
        return await run(stub);
      } finally {
        stub[Symbol.dispose]();
      }
    } finally {
      if (ws.readyState !== WebSocket.CLOSED) {
        const closed = once(ws, "close", { signal: AbortSignal.timeout(10000) });
        ws.close(1000);
        await closed;
      }
    }
  } finally {
    await session.dispose();
  }
}
