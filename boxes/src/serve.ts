import { startBoxServer } from "./server.js";

async function main() {
  const raw = process.env.TRUMAN_BOX_CREDENTIALS;
  delete process.env.TRUMAN_BOX_CREDENTIALS;
  const directory = process.env.TRUMAN_BOX_DIR;
  if (!raw || !directory) throw new Error("Set TRUMAN_BOX_DIR and TRUMAN_BOX_CREDENTIALS");
  let credentials: Record<string, string>;
  try {
    credentials = JSON.parse(raw);
  } catch {
    throw new Error("TRUMAN_BOX_CREDENTIALS must be a JSON object");
  }
  const port = Number(process.env.TRUMAN_BOX_PORT ?? 8792);
  const server = await startBoxServer({ directory, credentials, port });
  console.log("Truman Box service listening at " + server.url);
  const stop = () =>
    server.close().catch(() => {
      console.error("Truman Box service could not shut down cleanly");
      process.exitCode = 1;
    });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Truman Box service could not start");
  process.exitCode = 1;
});
