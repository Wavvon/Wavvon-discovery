import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import * as ed from "@noble/ed25519";
import { buildGenesisRecord, buildTransferRecord, seedSigner, type ControlRecord } from "@wavvon/sdk";
import { initDb } from "../db";
import { getIdentity, listIdentities } from "../identities-db";
import { isHttpUrl, isPublicHttpsUrl, validateIdentity } from "../identity";
import { bytesToHex, deleteMessage } from "../signed-listing";
import { POST } from "@/api/identities";
import { DELETE } from "@/api/identity";
import type { IdentityDoc } from "../types";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function keypair() {
  const { secretKey, publicKey } = await ed.keygenAsync();
  return { secretKey, hex: bytesToHex(publicKey) };
}

function doc(hex: string, overrides: Partial<IdentityDoc> = {}): IdentityDoc {
  return {
    format: "wavvon.identity",
    version: 1,
    pubkey: `ed25519:${hex}`,
    name: "Tallyman",
    tagline: "Counts things",
    description: "Body text.",
    kind: "program",
    tags: ["moderation"],
    languages: ["en", "it"],
    contact: { endpoint: "https://tallyman.example/invites" },
    listed_at: 1,
    ...overrides,
  };
}

async function sign(message: string, secretKey: Uint8Array): Promise<string> {
  return b64url(await ed.signAsync(new TextEncoder().encode(message), secretKey));
}

// Each request from its own address: the write budget has its own test.
let caller = 0;
const from = () => ({ "x-forwarded-for": `10.0.0.${++caller}` });

async function publish(d: IdentityDoc, secretKey: Uint8Array, sigOver?: string) {
  const payload = JSON.stringify(d);
  const req = new Request("http://localhost/api/identities", {
    method: "POST",
    headers: from(),
    body: JSON.stringify({ payload, sig: await sign(sigOver ?? payload, secretKey) }),
  });
  return POST(req);
}

async function remove(hex: string, sig?: string) {
  const req = new Request(`http://localhost/api/identities/${hex}`, {
    method: "DELETE",
    headers: sig ? { ...from(), "x-wavvon-signature": sig } : from(),
  });
  return DELETE(req, { params: Promise.resolve({ pubkey: hex }) });
}

beforeEach(() => {
  initDb(new Database(":memory:"));
});

describe("publishing an identity", () => {
  it("stores a document signed by the key it names", async () => {
    const { secretKey, hex } = await keypair();
    const res = await publish(doc(hex), secretKey);
    expect(res.status).toBe(201);
    expect(getIdentity(hex)?.doc.contact.endpoint).toBe("https://tallyman.example/invites");
    expect(listIdentities({ kind: "program", tag: "moderation", language: "it" })).toHaveLength(1);
  });

  it("rejects a signature made by a different key", async () => {
    const { hex } = await keypair();
    const other = await keypair();
    const res = await publish(doc(hex), other.secretKey);
    expect(res.status).toBe(403);
    expect(getIdentity(hex)).toBeNull();
  });

  it("rejects a document edited after signing", async () => {
    const { secretKey, hex } = await keypair();
    const signed = JSON.stringify(doc(hex));
    const res = await publish(doc(hex, { name: "Forged" }), secretKey, signed);
    expect(res.status).toBe(403);
  });

  it("refuses to roll back to an older listing", async () => {
    const { secretKey, hex } = await keypair();
    await publish(doc(hex, { listed_at: 5, name: "New" }), secretKey);
    const res = await publish(doc(hex, { listed_at: 2, name: "Old" }), secretKey);
    expect(res.status).toBe(409);
    expect(getIdentity(hex)?.name).toBe("New");
  });
});

describe("the delivery route rule", () => {
  const HEX = "a".repeat(64);
  const base = doc(HEX);

  it("rejects a listing with no contact", () => {
    expect(validateIdentity({ ...base, contact: undefined }, 100)).toMatch(/delivery route/);
  });

  it("rejects an empty contact", () => {
    expect(validateIdentity({ ...base, contact: {} }, 100)).toMatch(/exactly one/);
  });

  it("rejects both routes at once", () => {
    const contact = { home_hub: "https://hub.example", endpoint: "https://tallyman.example/x" };
    expect(validateIdentity({ ...base, contact }, 100)).toMatch(/exactly one/);
  });

  it("accepts a home_hub alone", () => {
    expect(validateIdentity({ ...base, contact: { home_hub: "https://hub.example" } }, 100)).toBeNull();
  });

  it("rejects a non-http home_hub", () => {
    expect(validateIdentity({ ...base, contact: { home_hub: "ftp://hub.example" } }, 100)).toMatch(/home_hub/);
  });
});

describe("document rules", () => {
  const HEX = "b".repeat(64);
  const base = doc(HEX);

  it("rejects an unknown format or version", () => {
    expect(validateIdentity({ ...base, format: "wavvon.client" }, 100)).toMatch(/format/);
    expect(validateIdentity({ ...base, version: 2 }, 100)).toMatch(/version/);
  });

  it("rejects a kind outside person and program", () => {
    expect(validateIdentity({ ...base, kind: "bot" }, 100)).toMatch(/kind/);
  });

  it("rejects malformed tags and languages", () => {
    expect(validateIdentity({ ...base, tags: ["Has Space"] }, 100)).toMatch(/tags/);
    expect(validateIdentity({ ...base, languages: ["english!"] }, 100)).toMatch(/languages/);
  });

  it("rejects a payload over 32 KB", () => {
    expect(validateIdentity(base, 32769)).toMatch(/32 KB/);
  });

  it("rejects a pubkey that is not a 32-byte key", () => {
    expect(validateIdentity({ ...base, pubkey: "ed25519:abcd" }, 100)).toMatch(/pubkey/);
  });
});

describe("endpoint URL rules", () => {
  it("accepts a public https URL", () => {
    expect(isPublicHttpsUrl("https://tallyman.example/invites")).toBe(true);
  });

  it("rejects http", () => {
    expect(isPublicHttpsUrl("http://tallyman.example/invites")).toBe(false);
  });

  it.each([
    "https://localhost/x",
    "https://app.localhost/x",
    "https://printer.local/x",
    "https://127.0.0.1/x",
    "https://10.1.2.3/x",
    "https://172.16.0.1/x",
    "https://192.168.1.1/x",
    "https://169.254.169.254/latest",
    "https://100.64.0.1/x",
    "https://0.0.0.0/x",
    "https://2130706433/x",
    "https://[::1]/x",
    "https://[fd00::1]/x",
    "https://[fe80::1]/x",
    "https://[::ffff:127.0.0.1]/x",
  ])("rejects %s", (url) => {
    expect(isPublicHttpsUrl(url)).toBe(false);
  });

  it("rejects credentials in the URL", () => {
    expect(isPublicHttpsUrl("https://user:pw@tallyman.example/")).toBe(false);
  });

  it("accepts a public IP literal", () => {
    expect(isPublicHttpsUrl("https://8.8.8.8/x")).toBe(true);
  });

  it("lets home_hub be http or https but nothing else", () => {
    expect(isHttpUrl("http://hub.example")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("removing an identity", () => {
  it("needs a signature", async () => {
    const { secretKey, hex } = await keypair();
    await publish(doc(hex), secretKey);
    expect((await remove(hex)).status).toBe(401);
    expect(getIdentity(hex)).not.toBeNull();
  });

  it("rejects a signature from another key", async () => {
    const { secretKey, hex } = await keypair();
    await publish(doc(hex), secretKey);
    const other = await keypair();
    expect((await remove(hex, await sign(deleteMessage("identity", hex, 1), other.secretKey))).status).toBe(403);
    expect(getIdentity(hex)).not.toBeNull();
  });

  it("removes the listing for a valid signature over the key", async () => {
    const { secretKey, hex } = await keypair();
    await publish(doc(hex), secretKey);
    expect((await remove(hex, await sign(deleteMessage("identity", hex, 1), secretKey))).status).toBe(200);
    expect(getIdentity(hex)).toBeNull();
  });

  it("does not let a captured delete remove the listing once it is re-published", async () => {
    const { secretKey, hex } = await keypair();
    await publish(doc(hex), secretKey);
    const captured = await sign(deleteMessage("identity", hex, 1), secretKey);
    expect((await remove(hex, captured)).status).toBe(200);

    await publish(doc(hex, { listed_at: 2 }), secretKey);
    expect((await remove(hex, captured)).status).toBe(403);
    expect(getIdentity(hex)).not.toBeNull();
  });

  it("does not let a captured publish list an identity again once it is removed", async () => {
    const { secretKey, hex } = await keypair();
    const captured = doc(hex);
    await publish(captured, secretKey);
    await remove(hex, await sign(deleteMessage("identity", hex, 1), secretKey));

    expect((await publish(captured, secretKey)).status).not.toBe(201);
    expect(getIdentity(hex)).toBeNull();
    // The owner, publishing something newer, is listed again.
    expect((await publish(doc(hex, { listed_at: 2 }), secretKey)).status).toBe(201);
  });
});

describe("a controlled identity", () => {
  // Genesis signs record 0 and is dropped; the controller signs listings.
  async function controlled() {
    const genesis = ed.utils.randomSecretKey();
    const controller = ed.utils.randomSecretKey();
    const g = buildGenesisRecord(
      seedSigner(genesis),
      seedSigner(controller).publicKey,
      seedSigner(ed.utils.randomSecretKey()).publicKey,
      1
    );
    return { id: g.identity_id, genesis, controller, chain: [g] as ControlRecord[] };
  }

  function transfer(c: { chain: ControlRecord[]; controller: Uint8Array }) {
    const next = ed.utils.randomSecretKey();
    const subkey = seedSigner(ed.utils.randomSecretKey()).publicKey;
    const rec = buildTransferRecord({
      prev: c.chain.at(-1)!,
      outgoing: seedSigner(c.controller),
      newControllerPubkey: seedSigner(next).publicKey,
      newSubkey: subkey,
      carriedSubkeys: [c.chain.at(-1)!.controller_subkey, subkey],
      carriedRecords: [],
      issuedAt: 2,
    });
    return { chain: [...c.chain, rec], controller: next };
  }

  function removeWith(hex: string, sig: string, control?: ControlRecord[]) {
    const headers: Record<string, string> = { ...from(), "x-wavvon-signature": sig };
    const body = control && JSON.stringify({ control });
    const req = new Request(`http://localhost/api/identities/${hex}`, { method: "DELETE", headers, body });
    return DELETE(req, { params: Promise.resolve({ pubkey: hex }) });
  }

  it("is listed under its id when the head controller signs with the chain", async () => {
    const c = await controlled();
    const res = await publish(doc(c.id, { control: c.chain }), c.controller);
    expect(res.status).toBe(201);
    expect(getIdentity(c.id)?.doc.control).toHaveLength(1);
  });

  it("lists and removes an identity whose chain is as long as it may be", async () => {
    let c: { id: string; chain: ControlRecord[]; controller: Uint8Array } = await controlled();
    while (c.chain.length < 256) c = { id: c.id, ...transfer(c as never) };
    const res = await publish(doc(c.id, { control: c.chain }), c.controller);
    expect(res.status).toBe(201);
    const listed = getIdentity(c.id)!;
    // The site keeps answering while the chain is checked.
    let turns = 0;
    const clock = setInterval(() => turns++, 1);
    const message = deleteMessage("identity", c.id, listed.listed_at);
    const sig = Buffer.from(seedSigner(c.controller).sign(new TextEncoder().encode(message))).toString("base64url");
    expect((await removeWith(c.id, sig, c.chain)).status).toBe(200);
    clearInterval(clock);
    expect(turns).toBeGreaterThan(20);
    expect(getIdentity(c.id)).toBeNull();
  }, 60_000);

  it("refuses a listing signed by anything but the head controller", async () => {
    const c = await controlled();
    expect((await publish(doc(c.id, { control: c.chain }), c.genesis)).status).toBe(403);
    expect(getIdentity(c.id)).toBeNull();
  });

  it("refuses a chain that is not this id's", async () => {
    const c = await controlled();
    const other = await controlled();
    expect((await publish(doc(c.id, { control: other.chain }), other.controller)).status).toBe(403);
  });

  it("refuses a retired controller once a longer chain is known, and a listing without the chain", async () => {
    const c = await controlled();
    const t = transfer(c);
    expect((await publish(doc(c.id, { control: t.chain }), t.controller)).status).toBe(201);

    // The old controller, with the chain as it stood before the transfer.
    expect((await publish(doc(c.id, { control: c.chain, listed_at: 5 }), c.controller)).status).toBe(409);
    expect((await publish(doc(c.id, { listed_at: 5 }), c.controller)).status).toBe(403);
    expect(getIdentity(c.id)?.listed_at).toBe(1);
  });

  it("is removed by the head controller, also with a chain newer than the listing's", async () => {
    const c = await controlled();
    await publish(doc(c.id, { control: c.chain }), c.controller);
    const t = transfer(c);
    const message = deleteMessage("identity", c.id, 1);

    expect((await removeWith(c.id, await sign(message, t.controller))).status).toBe(403);
    expect((await removeWith(c.id, await sign(message, c.controller), t.chain)).status).toBe(403);
    expect((await removeWith(c.id, await sign(message, t.controller), t.chain)).status).toBe(200);
    expect(getIdentity(c.id)).toBeNull();
    // The retired controller cannot list it again with the old chain.
    expect((await publish(doc(c.id, { control: c.chain, listed_at: 3 }), c.controller)).status).toBe(409);
  });

  it("is not held to a date an earlier controller published or removed with", async () => {
    const far = Number.MAX_SAFE_INTEGER;
    for (const removed of [false, true]) {
      const c = await controlled();
      expect((await publish(doc(c.id, { control: c.chain, listed_at: far }), c.controller)).status).toBe(201);
      if (removed) await removeWith(c.id, await sign(deleteMessage("identity", c.id, far), c.controller));
      const t = transfer(c);
      expect((await publish(doc(c.id, { control: t.chain, listed_at: 5 }), t.controller)).status).toBe(201);
      expect(getIdentity(c.id)?.listed_at).toBe(5);
      expect((await publish(doc(c.id, { control: c.chain, listed_at: far }), c.controller)).status).toBe(409);
    }
  });
});

describe("a retired controller forking the chain", () => {
  async function forked() {
    const genesisKey = ed.utils.randomSecretKey();
    const k0 = ed.utils.randomSecretKey();
    const s0 = seedSigner(ed.utils.randomSecretKey()).publicKey;
    const g = buildGenesisRecord(seedSigner(genesisKey), seedSigner(k0).publicKey, s0, 1);
    const id = g.identity_id;
    const step = (prev: ControlRecord, out: Uint8Array, prevSub: string) => {
      const next = ed.utils.randomSecretKey();
      const sub = seedSigner(ed.utils.randomSecretKey()).publicKey;
      const rec = buildTransferRecord({
        prev,
        outgoing: seedSigner(out),
        newControllerPubkey: seedSigner(next).publicKey,
        newSubkey: sub,
        carriedSubkeys: [prevSub, sub],
        carriedRecords: [],
        issuedAt: 2,
      });
      return { rec, key: next, sub };
    };
    // K0, retired by the real transfer, signs a second one off genesis, and extends it.
    const real = step(g, k0, s0);
    const fork = step(g, k0, s0);
    const fork2 = step(fork.rec, fork.key, fork.sub);
    const list = (chain: ControlRecord[], key: Uint8Array, listed_at: number) =>
      publish(doc(id, { control: chain, listed_at }), key);
    return {
      id,
      realKey: real.key,
      real: (at: number) => list([g, real.rec], real.key, at),
      fork: (at: number) => list([g, fork.rec], fork.key, at),
      longFork: (at: number) => list([g, fork.rec, fork2.rec], fork2.key, at),
    };
  }

  it("takes the listing out, and neither branch lists the identity again", async () => {
    const c = await forked();
    expect((await c.real(1)).status).toBe(201);
    const refused = await c.longFork(5);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/lists neither/);
    expect(getIdentity(c.id)).toBeNull();
    expect((await c.fork(6)).status).toBe(409);
    expect((await c.real(7)).status).toBe(409);
    expect(getIdentity(c.id)).toBeNull();
  });

  it("does not keep a place it took before the real controller published", async () => {
    const c = await forked();
    expect((await c.fork(1)).status).toBe(201);
    expect((await c.real(5)).status).toBe(409);
    expect(getIdentity(c.id)).toBeNull();
    expect((await c.longFork(6)).status).toBe(409);
    expect(getIdentity(c.id)).toBeNull();
  });

  it("is caught when both branches publish at the same moment", async () => {
    for (const known of ["none", "fork", "real"] as const) {
      const c = await forked();
      if (known !== "none") await c[known](1);
      await Promise.all(known === "real" ? [c.real(5), c.fork(6)] : [c.fork(5), c.real(6)]);
      expect(getIdentity(c.id), known).toBeNull();
      expect((await c.fork(7)).status, known).toBe(409);
      expect((await c.real(8)).status, known).toBe(409);
    }
  });

  it("is caught when it arrives during a delete", async () => {
    const c = await forked();
    await c.real(1);
    const sig = await sign(deleteMessage("identity", c.id, 1), c.realKey);
    await Promise.all([remove(c.id, sig), c.fork(5)]);
    expect(getIdentity(c.id)).toBeNull();
    expect((await c.real(8)).status).toBe(409);
  });
});

describe("a listing over HTTP", () => {
  async function served(run: (base: string) => Promise<void>) {
    const server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => DELETE(req, { params: Promise.resolve({ pubkey: new URL(req.url).pathname.split("/").at(-1)! }) }),
    });
    await new Promise((up) => (server.listening ? up(null) : server.once("listening", up)));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  }

  it("is removed by a plain key, which sends no body", async () => {
    const { secretKey, hex } = await keypair();
    expect((await publish(doc(hex), secretKey)).status).toBe(201);
    const sig = await sign(deleteMessage("identity", hex, 1), secretKey);
    await served(async (base) => {
      const res = await fetch(`${base}/api/identities/${hex}`, {
        method: "DELETE",
        headers: { ...from(), "x-wavvon-signature": sig },
      });
      expect(await res.json()).toEqual({ ok: true });
    });
    expect(getIdentity(hex)).toBeNull();
  });

  it("counts writes per address", async () => {
    const { hex } = await keypair();
    const ask = () =>
      DELETE(
        new Request(`http://localhost/api/identities/${hex}`, { method: "DELETE", headers: { "x-forwarded-for": "192.0.2.7" } }),
        { params: Promise.resolve({ pubkey: hex }) }
      );
    for (let i = 0; i < 10; i++) expect((await ask()).status).toBe(404);
    expect((await ask()).status).toBe(429);
  });
});
