import { deleteIdentity, getIdentity } from "@/lib/identities-db";
import { normalizeIdentityKey } from "@/lib/identity";
import { keyParam } from "@/lib/links";
import { clientAddress, overWriteBudget, readSubmission } from "@/lib/hub-submission";
import { chainForWrite, CONFLICT_ERROR, inTurn, keepChain, MAX_CHAIN_BODY_BYTES } from "@/lib/identity-chain";
import { deleteMessage, pubkeyHex, verifyListingSignature } from "@/lib/signed-listing";

interface Ctx {
  params: Promise<{ pubkey: string }>;
}

export async function GET(_req: Request, { params }: Ctx) {
  const { pubkey } = await params;
  const identity = getIdentity(pubkey);
  if (!identity) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(identity);
}

/**
 * The caller signs `deleteMessage` over the bare-hex key, as it appears in
 * the URL: with that same key, or for a controlled identity with the head
 * controller of the chain that stands, which `{"control": [...]}` in the body
 * may extend when the controller changed since the listing. A chain grows with
 * every change of the guardians, too long for a header soon.
 */
export async function DELETE(req: Request, { params }: Ctx) {
  const { pubkey } = await params;
  if (overWriteBudget(`identity:${clientAddress(req.headers)}`)) {
    return Response.json({ error: "Too many listing updates, try again later" }, { status: 429 });
  }
  return inTurn(normalizeIdentityKey(pubkey) ?? pubkey, () => remove(req, pubkey));
}

async function remove(req: Request, pubkey: string): Promise<Response> {
  const identity = getIdentity(pubkey);
  if (!identity) return Response.json({ error: "Not found" }, { status: 404 });

  const sig = req.headers.get("x-wavvon-signature");
  if (!sig) return Response.json({ error: "Missing x-wavvon-signature" }, { status: 401 });

  const read = await readSubmission(req, MAX_CHAIN_BODY_BYTES, true);
  if ("error" in read) return Response.json({ error: read.error }, { status: read.status });
  const carried = (read.body as { control?: unknown } | null | undefined)?.control;
  const judged = await chainForWrite(identity.pubkey, pubkeyHex(identity.pubkey), carried);
  if (judged === "invalid") {
    return Response.json({ error: "control is not a valid control chain for this identity" }, { status: 403 });
  }
  if (judged === "conflict") return Response.json({ error: CONFLICT_ERROR }, { status: 409 });
  if (judged === "stale") {
    return Response.json({ error: "This control chain does not follow on from the one already known for this identity" }, { status: 409 });
  }

  const signer = judged.chain ? judged.chain.headController : identity.pubkey;
  const message = deleteMessage("identity", keyParam(identity.pubkey), identity.listed_at);
  if (!(await verifyListingSignature(message, sig, signer))) {
    return Response.json({ error: "Invalid signature" }, { status: 403 });
  }
  if (judged.chain) keepChain(identity.pubkey, judged.chain);

  deleteIdentity(identity.pubkey);
  return Response.json({ ok: true });
}
