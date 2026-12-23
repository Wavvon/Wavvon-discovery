import { beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { controlRecordHash, type ControlRecord } from "@wavvon/sdk";
import { initDb } from "../db";
import { chainForWrite, keepChain, knownChain } from "../identity-chain";

// What the directory does with a verdict, not how a chain is verified: the SDK
// tests that, and a real recovery needs hubs to vouch for it.
vi.mock("@wavvon/sdk", async (original) => ({
  ...(await original<typeof import("@wavvon/sdk")>()),
  verifyControlChain: async (identityId: string, records: ControlRecord[]) => ({
    identityId,
    records,
    head: records.at(-1)!,
    sequence: records.length - 1,
  }),
}));

const ID = "a".repeat(64);
const KEY = `ed25519:${ID}`;

function record(kind: string, prev: ControlRecord | null, issued_at: number): ControlRecord {
  return {
    identity_id: ID,
    sequence: prev ? prev.sequence + 1 : 0,
    prev_hash: prev ? controlRecordHash(prev) : "",
    kind,
    controller_pubkey: "b".repeat(64),
    controller_subkey: "c".repeat(64),
    carried_subkeys: [],
    carried_records: [],
    issued_at,
    evidence_hash: "",
    signature: "",
  } as ControlRecord;
}

const genesis = record("genesis", null, 1);
const [one, two] = [record("transfer", genesis, 2), record("transfer", genesis, 3)];
const [low, high] = [controlRecordHash(one), controlRecordHash(two)].sort();

/** A recovery off genesis whose hash satisfies `ok`. */
function recovery(ok: (hash: string) => boolean): ControlRecord {
  for (let at = 10; ; at++) {
    const rec = record("recovery", genesis, at);
    if (ok(controlRecordHash(rec))) return rec;
  }
}

beforeEach(async () => {
  initDb(new Database(":memory:"));
  const first = await chainForWrite(KEY, ID, [genesis, one]);
  if (typeof first === "string") throw new Error(first);
  keepChain(KEY, first.chain!);
  expect(await chainForWrite(KEY, ID, [genesis, two])).toBe("conflict");
});

it("a recovery that wins over both chains ends the conflict", async () => {
  const winner = await chainForWrite(KEY, ID, [genesis, recovery((h) => h < low!)]);
  if (typeof winner === "string") throw new Error(winner);
  keepChain(KEY, winner.chain!);
  expect((await knownChain(KEY, ID))!.head.kind).toBe("recovery");
  expect(await chainForWrite(KEY, ID, undefined)).toEqual({ chain: winner.chain });
  // Neither losing transfer brings the conflict back.
  expect(await chainForWrite(KEY, ID, [genesis, one])).toBe("stale");
  expect(await chainForWrite(KEY, ID, [genesis, two])).toBe("stale");
});

it("one that wins over only one of them, or builds on one of them, does not", async () => {
  const between = recovery((h) => h > low! && h < high!);
  expect(await chainForWrite(KEY, ID, [genesis, between])).toBe("conflict");
  expect(await chainForWrite(KEY, ID, [genesis, one, record("recovery", one, 20)])).toBe("conflict");
  expect(await chainForWrite(KEY, ID, undefined)).toBe("conflict");
});
