import { deleteIdentity, getIdentity } from "@/lib/identities-db";
import { normalizeIdentityKey } from "@/lib/identity";
import { keyParam } from "@/lib/links";
import { chainForWrite, CONFLICT_ERROR, inTurn, keepChain } from "@/lib/identity-chain";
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
 * controller of the longest chain known, which `x-wavvon-control`
 * (base64url JSON) may extend when the controller changed since the listing.
 */
export async function DELETE(req: Request, { params }: Ctx) {
  const { pubkey } = await params;
  return inTurn(normalizeIdentityKey(pubkey) ?? pubkey, () => remove(req, pubkey));
}

async function remove(req: Request, pubkey: string): Promise<Response> {
  const identity = getIdentity(pubkey);
  if (!identity) return Response.json({ error: "Not found" }, { status: 404 });

  const sig = req.headers.get("x-wavvon-signature");
  if (!sig) return Response.json({ error: "Missing x-wavvon-signature" }, { status: 401 });

  let carried: unknown;
  const control = req.headers.get("x-wavvon-control");
  if (control) {
    try {
      carried = JSON.parse(Buffer.from(control, "base64url").toString("utf8"));
    } catch {
      return Response.json({ error: "x-wavvon-control is not base64url JSON" }, { status: 400 });
    }
  }
  const judged = await chainForWrite(identity.pubkey, pubkeyHex(identity.pubkey), carried);
  if (judged === "invalid") {
    return Response.json({ error: "x-wavvon-control is not a valid control chain for this identity" }, { status: 403 });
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
