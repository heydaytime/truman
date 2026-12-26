# HTTPS tool

Node applications can grant read access to specific HTTPS origins. A Box starts with no network grant. Keep credentials in the host application.

```js
import { httpTool } from "@truman/box/node";

const tools = {
  fetch: httpTool({
    origins: ["https://api.example.org"],
    credentials: {
      "https://api.example.org": { authorization: "Bearer " + serverToken },
    },
    maxBytes: 256 * 1024,
    timeoutMs: 5000,
  }),
};
const box = truman.box({ workspace, tools });
await box.run('const r = await fetch("https://api.example.org/data"); console.log(r.status)');
```

An origin grant allows **every path** and query string at that origin. A script can send data to a permitted site, even with GET. Use a narrowly scoped host function in place of this tool for operations where the caller must restrict paths, inspect query data or prevent read access to unrelated account data. Local-only boxes reject network grants.

## Policy

- `origins` accepts canonical HTTPS origins on port 443. Every redirect must also be permitted. `publicInternet: true` enables arbitrary public HTTPS origins for uses such as web research. Make that choice only for workspaces whose contents can be disclosed.
- Every DNS answer is checked against reserved and nonpublic ranges. The client connects to one approved IP, retaining the original hostname for certificate validation and the HTTP Host header. It repeats this check at every redirect. Host routing and DNS are trusted infrastructure. Use an independent egress policy where internal services are reachable over globally routable addresses.
- Guest methods are GET and HEAD. Guest headers are limited to `accept`, `accept-language`, `if-none-match` and `if-modified-since`. The host accepts `authorization`, `api-key`, `x-api-key` and `x-auth-token` under `credentials` only for explicitly listed origins. The tool strips caller and credential headers permanently on a cross-origin redirect. It redacts literal and URL-encoded credential echoes and rejects obvious echoes in redirects. An authorized server can encode and return data in other ways. Only grant credentials to trusted endpoints.
- Responses must be uncompressed UTF-8 text. The tool requests identity encoding and rejects invalid UTF-8. It returns `{status, headers, body, url}`. The header list includes content type, length, cache control, ETag, last modified and retry after when present. It excludes cookies. The guest's fetch helper offers text, JSON and a UTF-8 encoding of the decoded text. Use a separate host capability to handle raw binary data.
- Defaults are `maxBytes: 524288` per response, `timeoutMs: 10000` across resolution, connection, redirects and body consumption, `maxRedirects: 4` and `maxConcurrent: 4` per tool instance. The Box's own time, total call count and serialized tool input/output limits also apply. Each fetch call can follow multiple redirects. Leave room for headers and JSON escaping in the Box output budget. Cancellation stops waiting on a pending DNS lookup and prevents it from opening a later connection.

This tool is for Node hosts. Private HTTP services and credentials remain outside guest code. Tests use synthetic DNS responses and mocked HTTPS streams.
