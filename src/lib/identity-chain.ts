import { compareChains, IdentityConflictError, verifyControlChain, type ControlChain, type ControlRecord } from "@wavvon/sdk";
import { getDb } from "./db";
import { deleteIdentity } from "./identities-db";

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

export const MAX_CONTROL_RECORDS = 64;

/** The verified chain for `idHex`, or null when `records` is not one. */
export async function chainFor(idHex: string, records: unknown): Promise<ControlChain | null> {
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_CONTROL_RECORDS) return null;
  try {
    return await verifyControlChain(idHex, records as ControlRecord[]);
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
    deleteIdentity(pubkey);
  })();
}

/** Keeps `chain`, which `chainForWrite` has judged to follow on from what is held. */
export function keepChain(pubkey: string, chain: ControlChain): void {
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
  const chain = await chainFor(idHex, carried);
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
