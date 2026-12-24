// A chat link may be opened only on the public internet, whatever name,
// spelling or redirect it hides behind, and only up to a size.

import { lookup } from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  addressPolicy,
  BodyTooLargeError,
  guardedFetch,
  hashCapped,
  isInternalAddress,
  isPublicUrl,
  readCapped,
  RefusedUrlError,
} from "../GuardedFetch.ts";

vi.mock("node:dns", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dns")>();
  return { ...original, lookup: vi.fn(original.lookup) };
});

const requests: string[] = [];
let respond: http.RequestListener = (_request, response) => response.end("ok");
const server = http.createServer((request, response) => {
  requests.push(request.url ?? "");
  respond(request, response);
});
let origin = "";

/** Let this one local port's address count as public. */
function treatLoopbackAsPublic() {
  vi.spyOn(addressPolicy, "isBlocked").mockImplementation(
    (address) => address !== "127.0.0.1" && isInternalAddress(address),
  );
}

const soon = () => ({ signal: AbortSignal.timeout(5_000) });

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  requests.length = 0;
  respond = (_request, response) => response.end("ok");
});

afterEach(() => vi.restoreAllMocks());

describe("isInternalAddress", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.86.2",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:192.168.86.2",
    "::ffff:c0a8:5602",
    "64:ff9b::c0a8:5602",
    "2002:c0a8:5602::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1%eth0",
    "ff02::1",
    "not-an-address",
  ])("%s is internal", (address) => {
    expect(isInternalAddress(address)).toBe(true);
  });

  it.each([
    "1.1.1.1",
    "100.128.0.1",
    "172.32.0.1",
    "162.159.135.233",
    "2606:4700::6810:84e5",
  ])("%s is public", (address) => {
    expect(isInternalAddress(address)).toBe(false);
  });
});

describe("guardedFetch", () => {
  it("sends nothing to an address on the home network, however it is spelled", async () => {
    const { port } = server.address() as AddressInfo;
    for (const url of [
      origin,
      `http://2130706433:${port}/`,
      `http://0x7f.1:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
      `http://localhost:${port}/`,
      "file:///etc/passwd",
      "not a url",
    ]) {
      await expect(guardedFetch(url, soon())).rejects.toBeInstanceOf(
        RefusedUrlError,
      );
    }
    expect(requests).toEqual([]);
  });

  it.each(["localdomain", "domain", "homelab", "intra", "workgroup"])(
    "refuses a name under .%s, which routers and home networks hand out",
    async (suffix) => {
      vi.mocked(lookup).mockClear();
      const url = `http://files.${suffix}:9000/a.png`;
      expect(await isPublicUrl(url)).toBe(false);
      await expect(guardedFetch(url, soon())).rejects.toBeInstanceOf(
        RefusedUrlError,
      );
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it("refuses a name that is local by definition, whatever it would lead to", async () => {
    vi.mocked(lookup).mockClear();
    const reserved =
      "local localhost internal intranet lan home corp private test invalid example";
    for (const host of [
      "nas",
      "nas.",
      "files.home.arpa",
      "Files.Home.ARPA.",
      "1.86.168.192.in-addr.arpa",
      ...reserved.split(" ").flatMap((name) => [name, `nas.${name}`]),
    ]) {
      const url = `http://${host}:9000/a.png`;
      expect(await isPublicUrl(url), host).toBe(false);
      await expect(guardedFetch(url, soon()), host).rejects.toBeInstanceOf(
        RefusedUrlError,
      );
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses a redirect from a public page into the home network", async () => {
    treatLoopbackAsPublic();
    respond = (_request, response) =>
      response.writeHead(302, { location: "http://192.168.86.2:9000/" }).end();
    await expect(guardedFetch(`${origin}/a`, soon())).rejects.toBeInstanceOf(
      RefusedUrlError,
    );
    expect(requests).toEqual(["/a"]);
  });

  it("follows an ordinary redirect and returns the page", async () => {
    treatLoopbackAsPublic();
    respond = (request, response) =>
      request.url === "/old"
        ? response.writeHead(301, { location: "/new" }).end()
        : response.writeHead(200, { "content-type": "image/png" }).end("pic");
    const response = await guardedFetch(`${origin}/old`, soon());
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(String(await readCapped(response, 1_000))).toBe("pic");
  });

  it("gives up on a redirect loop", async () => {
    treatLoopbackAsPublic();
    respond = (_request, response) =>
      response.writeHead(302, { location: "/again" }).end();
    await expect(guardedFetch(`${origin}/`, soon())).rejects.toBeInstanceOf(
      RefusedUrlError,
    );
  });

  it("refuses a redirect to something that is no address", async () => {
    treatLoopbackAsPublic();
    respond = (_request, response) =>
      response.writeHead(302, { location: "http://[nowhere" }).end();
    await expect(guardedFetch(`${origin}/`, soon())).rejects.toBeInstanceOf(
      RefusedUrlError,
    );
  });

  it("holds the time limit over the body, not only the headers", async () => {
    treatLoopbackAsPublic();
    respond = (_request, response) => {
      response.writeHead(200);
      response.write("first piece, then nothing");
    };
    const response = await guardedFetch(`${origin}/slow`, {
      signal: AbortSignal.timeout(150),
    });
    await expect(readCapped(response, 1_000)).rejects.toThrow();
  });
});

describe("size limits", () => {
  it("refuses a body that declares itself too large without reading it", async () => {
    treatLoopbackAsPublic();
    respond = (_request, response) =>
      response.writeHead(200, { "content-length": "5000" }).write("x");
    const response = await guardedFetch(`${origin}/`, soon());
    await expect(readCapped(response, 100)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });

  it("stops an endless body at the limit", async () => {
    treatLoopbackAsPublic();
    let sent = 0;
    respond = (_request, response) => {
      const more = () => {
        while (!response.destroyed) {
          sent += 65_536;
          if (!response.write(Buffer.alloc(65_536))) break;
        }
      };
      response.on("drain", more);
      more();
    };
    const response = await guardedFetch(`${origin}/`, soon());
    await expect(hashCapped(response, 1024 * 1024)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    expect(sent).toBeLessThan(50 * 1024 * 1024);
  });
});
