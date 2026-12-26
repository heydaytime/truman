import modules from "../dist/registry.mjs";
import catalog from "../dist/catalog.json";
import { execute, readBounded } from "../web/abi.mjs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
};

function failure(status, error) {
  return Response.json({ error }, { status, headers });
}

function authorized(request, secret) {
  if (!secret) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode(`Bearer ${secret}`);
  const provided = encoder.encode(request.headers.get("Authorization") ?? "");
  return provided.length === expected.length && crypto.subtle.timingSafeEqual(provided, expected);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method === "GET" && pathname === "/health") {
      return Response.json(catalog, { headers });
    }
    const match = /^\/v1\/run\/([0-9a-f]{64})$/.exec(pathname);
    const guest = match && modules.get(match[1]);
    if (request.method !== "POST" || !guest) {
      return failure(404, "Unknown task");
    }
    if (!authorized(request, env.TRUMAN_TOKEN)) return failure(401, "Unauthorized");

    let input;
    try {
      input = await readBounded(request);
    } catch (error) {
      if (error instanceof RangeError) return failure(413, "Input exceeds 1 MiB");
      return failure(400, "Unreadable input");
    }
    try {
      return new Response(execute(guest, input), { headers });
    } catch {
      return failure(500, "Guest execution failed");
    }
  },
};
