import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { isPublicAddress, NetworkRefusal, type Transport } from "../network.js";

const resolve: LookupFunction = (host, options, done) => {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return done(new NetworkRefusal(`could not find ${host}`), "");
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address)))
      return done(new NetworkRefusal(`${host} is not on the public internet`), "");
    if (options.all) done(null, addresses as never);
    else done(null, addresses[0].address, addresses[0].family);
  });
};
const DECODERS: Record<string, () => NodeJS.ReadWriteStream> = {
  gzip: createGunzip,
  "x-gzip": createGunzip,
  br: createBrotliDecompress,
  deflate: createInflate,
};

export const transport =
  (hosts: Record<string, string>): Transport =>
  ({ url, method, headers, body, signal }) =>
    new Promise((done, fail) => {
      const mapped = Object.hasOwn(hosts, url.hostname)
          ? new URL(url.pathname + url.search, hosts[url.hostname])
          : null,
        target = mapped ?? url;
      const sent: Record<string, string> = {
        "user-agent": "truman",
        "accept-encoding": "gzip, br",
        ...Object.fromEntries(headers),
        ...(mapped ? { host: url.host } : {}),
      };
      if (body) sent["content-length"] = String(body.byteLength);
      const request = (target.protocol === "https:" ? https : http).request(
        target,
        {
          method,
          headers: sent,
          signal,
          agent: false,
          maxHeaderSize: 32 * 1024,
          ...(mapped ? {} : { lookup: resolve }),
        },
        (response) => {
          const got = Object.fromEntries(
            Object.entries(response.headers).map(([name, value]) => [
              name,
              Array.isArray(value) ? value.join(", ") : String(value),
            ]),
          );
          const decoder = method === "HEAD" ? undefined : DECODERS[got["content-encoding"]]?.();
          if (decoder) {
            delete got["content-encoding"];
            delete got["content-length"];
          }
          done({
            status: response.statusCode!,
            statusText: response.statusMessage ?? "",
            headers: got,
            body: (decoder ? pipeline(response, decoder, () => {}) : response) as unknown as AsyncIterable<Uint8Array>,
          });
        },
      );
      request.on("error", (error: NodeJS.ErrnoException) =>
        fail(error instanceof NetworkRefusal ? error : new Error(error.code ?? error.message)),
      );
      request.end(body);
    });
