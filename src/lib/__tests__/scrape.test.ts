import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { LookupAddress } from "node:dns";
import { fetchCapped, publicOnlyLookup } from "../scrape";

type Resolver = Parameters<typeof publicOnlyLookup>[0];

function fakeResolver(addrs: LookupAddress[]): Resolver {
  return ((_host: string, _opts: unknown, cb: (e: null, a: LookupAddress[]) => void) => cb(null, addrs)) as unknown as Resolver;
}

function run(resolver: Resolver, all: boolean): Promise<{ err: Error | null; address: unknown }> {
  return new Promise((done) =>
    publicOnlyLookup(resolver)("hub.example", { all }, (err, address) => done({ err, address })),
  );
}

describe("publicOnlyLookup", () => {
  it("refuses a name that resolves to a private address", async () => {
    const { err } = await run(fakeResolver([{ address: "10.0.0.5", family: 4 }]), false);
    expect(err?.message).toBe("private address");
  });

  it("refuses when any of the addresses is private", async () => {
    const { err } = await run(fakeResolver([{ address: "93.184.216.34", family: 4 }, { address: "::1", family: 6 }]), true);
    expect(err?.message).toBe("private address");
  });

  it("hands back the public address in the shape the caller asked for", async () => {
    const one = await run(fakeResolver([{ address: "93.184.216.34", family: 4 }]), false);
    expect(one).toEqual({ err: null, address: "93.184.216.34" });
    const all = await run(fakeResolver([{ address: "93.184.216.34", family: 4 }]), true);
    expect(all.address).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });
});

describe("fetchCapped", () => {
  let server: Server;
  let port = 0;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === "/big") return res.end("x".repeat(2000));
      if (req.url === "/moved") {
        res.writeHead(302, { location: "/ok" });
        return res.end();
      }
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  afterEach(() => {
    delete process.env.WAVVON_DISCOVERY_ALLOW_PRIVATE_HUBS;
    hits = 0;
  });

  it("refuses a private IP literal without connecting", async () => {
    await expect(fetchCapped(`http://127.0.0.1:${port}/ok`, 100)).rejects.toThrow("private address");
    expect(hits).toBe(0);
  });

  it("refuses a name that resolves to a private address, at connect time", async () => {
    await expect(fetchCapped(`http://localhost:${port}/ok`, 100)).rejects.toThrow("private address");
    expect(hits).toBe(0);
  });

  it("reads a bounded body when private hubs are allowed", async () => {
    process.env.WAVVON_DISCOVERY_ALLOW_PRIVATE_HUBS = "true";
    const { bytes, type } = await fetchCapped(`http://127.0.0.1:${port}/ok`, 100);
    expect(bytes.toString()).toBe('{"ok":true}');
    expect(type).toBe("application/json");
  });

  it("stops at the size cap and does not follow redirects", async () => {
    process.env.WAVVON_DISCOVERY_ALLOW_PRIVATE_HUBS = "true";
    await expect(fetchCapped(`http://127.0.0.1:${port}/big`, 100)).rejects.toThrow("too large");
    await expect(fetchCapped(`http://127.0.0.1:${port}/moved`, 100)).rejects.toThrow("status 302");
  });
});
