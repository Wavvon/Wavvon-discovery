import { beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { controlRecordHash, type ControlRecord } from "@wavvon/sdk";
import { initDb } from "../db";
import { chainForWrite, keepChain, knownChain } from "../identity-chain";

// What the directory does with a verdict, not how a chain is verified: the SDK
// tests that, and a real recovery needs hubs to vouch for it.
vi.mock("@wavvon/sdk", async (original) => ({
  ...(await original<typeof import("@wavvon/sdk")>()),
  ControlChain: {
    fromGenesis(genesis: ControlRecord) {
      const records = [genesis];
      return {
        identityId: genesis.identity_id,
        records,
        get head() {
          return records.at(-1)!;
        },
        get sequence() {
          return records.length - 1;
        },
        push: async (record: ControlRecord) => void records.push(record),
      };
    },
  },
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
const recovered = record("recovery", genesis, 10);

beforeEach(async () => {
  initDb(new Database(":memory:"));
  const first = await chainForWrite(KEY, ID, [genesis, one]);
  if (typeof first === "string") throw new Error(first);
  keepChain(KEY, first.chain!);
  expect(await chainForWrite(KEY, ID, [genesis, two])).toBe("conflict");
});

it("a recovery that wins over both chains ends the conflict", async () => {
  const winner = await chainForWrite(KEY, ID, [genesis, recovered]);
  if (typeof winner === "string") throw new Error(winner);
  keepChain(KEY, winner.chain!);
  expect((await knownChain(KEY, ID))!.head.kind).toBe("recovery");
  expect(await chainForWrite(KEY, ID, undefined)).toMatchObject({ chain: { records: winner.chain!.records } });
  // Neither losing transfer brings the conflict back.
  expect(await chainForWrite(KEY, ID, [genesis, one])).toBe("stale");
  expect(await chainForWrite(KEY, ID, [genesis, two])).toBe("stale");
});

it("one that builds on one of them does not", async () => {
  expect(await chainForWrite(KEY, ID, [genesis, one, record("recovery", one, 20)])).toBe("conflict");
  expect(await chainForWrite(KEY, ID, undefined)).toBe("conflict");
});

it("a recovery wins over a longer branch of transfers, and is not undone by one", async () => {
  const key = `${KEY}-longer`;
  const long = [genesis, one];
  while (long.length < 5) long.push(record("transfer", long.at(-1)!, 10 + long.length));
  const held = await chainForWrite(key, ID, long);
  if (typeof held === "string") throw new Error(held);
  keepChain(key, held.chain!);
  const winner = await chainForWrite(key, ID, [genesis, recovered]);
  if (typeof winner === "string") throw new Error(winner);
  keepChain(key, winner.chain!);
  expect(await chainForWrite(key, ID, long)).toBe("stale");
});
