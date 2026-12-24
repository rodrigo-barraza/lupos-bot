// ============================================================
// GuardedFetch — opening an address a chat message names
// ============================================================
// The bot runs inside the home network, next to its database, its file
// store and the other services. A link a member posts (or a page such a
// link redirects to) must not make it call one of those, nor hand it a
// file without end. guardedFetch is the only way a chat link is opened:
//
//   - http and https only;
//   - a private, loopback, link-local, CGNAT or reserved address is
//     refused, IPv4 and IPv6, in every spelling the URL parser knows;
//   - so is a name that means something only on the network that gave it,
//     whatever it leads to: a machine at home may well have a public IPv6
//     address;
//   - a host name is checked as the request CONNECTS (its `lookup`), so
//     the address checked is the address used and a name that answers
//     differently a moment later gains nothing;
//   - redirects are followed here, each hop checked the same way.
//
// readCapped / hashCapped stop reading at a size limit; the caller's
// signal covers the body as well as the headers. The bot's own calls to
// MinIO, Prism and its other services are not chat links and use fetch.
// ============================================================

import crypto from "node:crypto";
import { lookup as resolveHost, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { pipeline, Readable } from "node:stream";
import zlib from "node:zlib";

const MAX_REDIRECTS = 5;
const HOST_LOOKUP_TIMEOUT_MS = 5_000;

// Two lists: one list would match every IPv4 address against ::/8, which
// holds their IPv6-mapped spellings.
const internalIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network, unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  internalIpv4.addSubnet(network, prefix, "ipv4");
}
const internalIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::", 8], // unspecified, loopback, IPv4-mapped/-compatible, NAT64
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (carries an IPv4 address)
  ["fc00::", 7], // unique-local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local
  ["ff00::", 8], // multicast
] as const) {
  internalIpv6.addSubnet(network, prefix, "ipv6");
}

// Top-level names kept for local networks and for examples, by standard
// (.arpa holds home.arpa) or by custom (routers hand out .lan, .home and
// .localdomain). No public site lives under one.
const LOCAL_SUFFIXES = new Set([
  "arpa",
  "corp",
  "domain",
  "example",
  "home",
  "homelab",
  "internal",
  "intra",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "private",
  "test",
  "workgroup",
]);

/** Whether a host name, as the URL parser spells it, is a local one. */
function isLocalName(hostname: string): boolean {
  const labels = hostname.replace(/\.+$/, "").split(".");
  return labels.length < 2 || LOCAL_SUFFIXES.has(labels[labels.length - 1]);
}

/** Whether an IP address is not a public one (not an IP at all counts too). */
export function isInternalAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const family = isIP(bare);
  if (family === 0) return true;
  return family === 4
    ? internalIpv4.check(bare, "ipv4")
    : internalIpv6.check(bare, "ipv6");
}

/**
 * The check every address goes through — an object so a test can let a
 * local server stand in for a public host.
 */
export const addressPolicy = {
  isBlocked(address: string): boolean {
    return isInternalAddress(address);
  },
};

/** An address the guard will not open. */
export class RefusedUrlError extends Error {
  constructor(reason: string) {
    super(`Refused to open a link: ${reason}`);
    this.name = "RefusedUrlError";
  }
}

/** A body larger than its reader's limit. */
export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Body is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    this.name = "BodyTooLargeError";
  }
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  resolveHost(
    hostname,
    { family: options.family, hints: options.hints, all: true },
    (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => {
      if (error) return callback(error, []);
      if (addresses.some((entry) => addressPolicy.isBlocked(entry.address))) {
        return callback(
          new RefusedUrlError(`${hostname} is on an internal network`),
          [],
        );
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    },
  );
};

function checkedUrl(rawUrl: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(rawUrl, base);
  } catch {
    throw new RefusedUrlError("not a valid address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RefusedUrlError(`${url.protocol} is not http(s)`);
  }
  // A literal address never reaches `lookup`, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) ? addressPolicy.isBlocked(host) : isLocalName(host)) {
    throw new RefusedUrlError(`${host} is on an internal network`);
  }
  return url;
}

/**
 * Whether anyone on the internet could open the link: its host is looked
 * up, and leads to public addresses only. One that does not answer in time
 * counts as private.
 */
export async function isPublicUrl(rawUrl: string): Promise<boolean> {
  try {
    const { hostname } = checkedUrl(rawUrl);
    if (isIP(hostname.replace(/^\[|\]$/g, ""))) return true;
    return await new Promise<boolean>((resolve) => {
      const late = setTimeout(() => resolve(false), HOST_LOOKUP_TIMEOUT_MS);
      publicLookup(hostname, { all: true }, (error) => {
        clearTimeout(late);
        resolve(!error);
      });
    });
  } catch {
    return false;
  }
}

const DECODERS: Partial<Record<string, () => NodeJS.ReadWriteStream>> = {
  gzip: () => zlib.createGunzip(),
  "x-gzip": () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
};

const BODILESS_STATUSES = new Set([204, 205, 304]);

/** The message as a WHATWG Response, its body decoded as fetch would. */
function toResponse(message: http.IncomingMessage): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) headers.append(name, item);
    }
  }
  const status = message.statusCode ?? 502;
  if (BODILESS_STATUSES.has(status)) {
    message.resume();
    return new Response(null, { status, headers });
  }
  const encoding = (message.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  const decoder = DECODERS[encoding];
  const body = decoder
    ? (pipeline(message, decoder(), () => {}) as unknown as Readable)
    : message;
  // The declared length counts the encoded bytes, not what is read here.
  if (decoder) headers.delete("content-length");
  return new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, {
    status,
    headers,
  });
}

function requestOnce(url: URL, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).get(
      url,
      {
        headers: {
          accept: "*/*",
          "accept-encoding": "gzip, deflate, br",
          "user-agent": "node",
        },
        lookup: publicLookup,
        // A pooled socket would skip the lookup, and its check.
        agent: false,
        signal,
      },
      (message) => {
        try {
          resolve(toResponse(message));
        } catch (error: unknown) {
          message.destroy();
          reject(error as Error);
        }
      },
    );
    request.on("error", reject);
  });
}

/**
 * GET a link that came from chat. Rejects with RefusedUrlError when it, or
 * anything it redirects to, is not a public http(s) address. `signal`
 * bounds the whole exchange, the reading of the body included.
 */
export async function guardedFetch(
  rawUrl: string,
  { signal }: { signal: AbortSignal },
): Promise<Response> {
  let url = checkedUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await requestOnce(url, signal);
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    url = checkedUrl(location, url);
  }
  throw new RefusedUrlError(`more than ${MAX_REDIRECTS} redirects`);
}

/** Feed a body to `take` piece by piece, giving up past `maxBytes`. */
async function readUpTo(
  response: Response,
  maxBytes: number,
  take: (chunk: Uint8Array) => void,
): Promise<number> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(maxBytes);
  }
  const reader = response.body?.getReader();
  if (!reader) return 0;
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError(maxBytes);
    }
    take(value);
  }
}

/** The whole body, or BodyTooLargeError as soon as it passes `maxBytes`. */
export async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  await readUpTo(response, maxBytes, (chunk) => chunks.push(chunk));
  return Buffer.concat(chunks);
}

/** The body's SHA-256, read without ever holding the file in memory. */
export async function hashCapped(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const hash = crypto.createHash("sha256");
  await readUpTo(response, maxBytes, (chunk) => hash.update(chunk));
  return hash.digest("hex");
}
