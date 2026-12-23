import { verifyControlChain, type ControlChain, type ControlRecord } from "@wavvon/sdk";
import { getDb } from "./db";

/* A controlled identity's listing names the identity id and is signed by the
 * controller at the head of the chain it carries (invite-directory.md §1).
 * The directory keeps the longest chain it has seen per id, past a delete
 * too, so a controller key that a transfer or a recovery retired cannot
 * publish or delete again. */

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

/** The longest chain held for this listing key, verified again on the way out. */
export async function knownChain(pubkey: string, idHex: string): Promise<ControlChain | null> {
  const row = getDb().prepare("SELECT control FROM identity_chains WHERE pubkey = ?").get(pubkey) as
    | { control: string }
    | undefined;
  return row ? chainFor(idHex, JSON.parse(row.control)) : null;
}

/** Keeps `chain` when it is longer than the one held. */
export function keepChain(pubkey: string, chain: ControlChain): void {
  getDb()
    .prepare(
      `INSERT INTO identity_chains (pubkey, head_seq, control) VALUES (?,?,?)
       ON CONFLICT(pubkey) DO UPDATE SET head_seq = excluded.head_seq, control = excluded.control
       WHERE excluded.head_seq > identity_chains.head_seq`
    )
    .run(pubkey, chain.head.sequence, JSON.stringify(chain.records));
}

/**
 * The chain a write for `pubkey` is judged under: the one it carries, unless
 * the directory holds a longer one. A carried chain shorter than the held one
 * is `stale`; no chain at all is `null` (a plain key).
 */
export async function chainForWrite(
  pubkey: string,
  idHex: string,
  carried: unknown
): Promise<{ chain: ControlChain | null } | "invalid" | "stale"> {
  const known = await knownChain(pubkey, idHex);
  if (carried === undefined) return { chain: known };
  const chain = await chainFor(idHex, carried);
  if (!chain) return "invalid";
  if (known && known.head.sequence > chain.head.sequence) return "stale";
  return { chain };
}
