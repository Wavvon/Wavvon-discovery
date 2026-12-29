import { setImmediate as nextTurn } from "node:timers/promises";
import { compareChains, ControlChain, controlRecordHash, IdentityConflictError, type ControlRecord } from "@wavvon/sdk";
import { getDb } from "./db";
import { forgetIdentity } from "./identities-db";

/* A controlled identity's listing names the identity id and is signed by the
 * controller at the head of the chain it carries (invite-directory.md §1).
 * The directory keeps the chain it has seen per id, past a delete
 * too, so a controller key that a transfer or a recovery retired cannot
 * publish or delete again.
 *
 * Two transfers off one record are a conflict (identity-control.md §6): one was
 * signed with a retired controller key, and nothing in the chains says which.
 * The directory then keeps both chains as the proof and lists neither, until a
 * chain arrives that wins over both. */

export const CONFLICT_ERROR =
  "Two control chains disagree on who controls this identity, so the directory lists neither";

export const MAX_CONTROL_RECORDS = 256;

/** A request that carries a chain: 256 records with a recovery or two stay well below it. */
export const MAX_CHAIN_BODY_BYTES = 1024 * 1024;

const turns = new Map<string, Promise<unknown>>();

/** Runs the writes for one key one at a time. Judging a chain and checking a
 *  signature both wait, and a conflict recorded in between would be undone by
 *  a write judged before it. */
export async function inTurn<T>(pubkey: string, write: () => Promise<T>): Promise<T> {
  const mine = (turns.get(pubkey) ?? Promise.resolve()).then(write);
  const settled = mine.catch(() => {});
  turns.set(pubkey, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(pubkey) === settled) turns.delete(pubkey);
  }
}

/** The verified chain for `idHex`, or null when `records` is not one. A long
 *  chain takes a second of CPU, so the site answers others between records. */
export async function chainFor(idHex: string, records: unknown): Promise<ControlChain | null> {
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_CONTROL_RECORDS) return null;
  try {
    const [first, ...rest] = records as ControlRecord[];
    const chain = ControlChain.fromGenesis(first);
    if (chain.identityId !== idHex) return null;
    for (const record of rest) {
      await nextTurn();
      await chain.push(record);
    }
    return chain;
  } catch {
    return null;
  }
}

/** The chain held for this listing key, verified again on the way out. */
export async function knownChain(pubkey: string, idHex: string): Promise<ControlChain | null> {
  return heldChain("identity_chains", pubkey, idHex);
}

async function heldChain(
  table: "identity_chains" | "identity_rival_chains",
  pubkey: string,
  idHex: string
): Promise<ControlChain | null> {
  const row = getDb().prepare(`SELECT control FROM ${table} WHERE pubkey = ?`).get(pubkey) as
    | { control: string }
    | undefined;
  return row ? chainFor(idHex, JSON.parse(row.control)) : null;
}

/** Keeps the second chain of a conflict and takes the listing out. */
function holdConflict(pubkey: string, rival: ControlChain): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare("INSERT INTO identity_rival_chains (pubkey, control) VALUES (?,?) ON CONFLICT(pubkey) DO NOTHING").run(
      pubkey,
      JSON.stringify(rival.records)
    );
    forgetIdentity(pubkey);
  })();
}

/** Keeps `chain`, which `chainForWrite` has judged to follow on from what is
 *  held. A new head starts afresh: the dates an earlier controller published
 *  with do not bind it, or a retired one could date its listing far ahead and
 *  shut the owner out. Its old listings carry a chain that is stale now. */
export function keepChain(pubkey: string, chain: ControlChain): void {
  const held = getDb().prepare("SELECT control FROM identity_chains WHERE pubkey = ?").get(pubkey) as
    | { control: string }
    | undefined;
  const head = held && (JSON.parse(held.control) as ControlRecord[]).at(-1);
  if (head && controlRecordHash(head) !== controlRecordHash(chain.head)) forgetIdentity(pubkey);
  getDb()
    .prepare(
      `INSERT INTO identity_chains (pubkey, head_seq, control) VALUES (?,?,?)
       ON CONFLICT(pubkey) DO UPDATE SET head_seq = excluded.head_seq, control = excluded.control`
    )
    .run(pubkey, chain.head.sequence, JSON.stringify(chain.records));
  getDb().prepare("DELETE FROM identity_rival_chains WHERE pubkey = ?").run(pubkey);
}

/**
 * The chain a write for `pubkey` is judged under: the one it carries, when it
 * is the held chain or follows on from it by the clients' own rule
 * (`compareChains`, identity-control.md §6): an extension, or a recovery
 * that wins a fork. A shorter chain or a branch that loses is `stale`. A second
 * transfer off a record the held chain already continues is a `conflict`, and
 * so is every later write the two chains do not both give way to. No chain at
 * all is `null` (a plain key).
 */
export async function chainForWrite(
  pubkey: string,
  idHex: string,
  carried: unknown
): Promise<{ chain: ControlChain | null } | "invalid" | "stale" | "conflict"> {
  const known = await knownChain(pubkey, idHex);
  const rival = await heldChain("identity_rival_chains", pubkey, idHex);
  if (carried === undefined) return rival ? "conflict" : { chain: known };
  const same = known !== null && JSON.stringify(carried) === JSON.stringify(known.records);
  const chain = same ? known : await chainFor(idHex, carried);
  if (!chain) return "invalid";
  if (!known) return { chain };
  if (rival) return replaces(known, chain) && replaces(rival, chain) ? { chain } : "conflict";
  try {
    const { verdict } = compareChains(known, chain);
    return verdict === "loses" ? "stale" : { chain };
  } catch (e) {
    if (!(e instanceof IdentityConflictError)) return "stale";
    holdConflict(pubkey, chain);
    return "conflict";
  }
}

/** Whether `chain` wins a fork against `held`, not merely extends it. */
function replaces(held: ControlChain, chain: ControlChain): boolean {
  try {
    return compareChains(held, chain).verdict === "replaced";
  } catch {
    return false;
  }
}
