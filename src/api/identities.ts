import { listIdentities, registerIdentity } from "@/lib/identities-db";
import { normalizeIdentityKey, validateIdentity } from "@/lib/identity";
import { clientAddress, overWriteBudget, readSubmission } from "@/lib/hub-submission";
import { chainForWrite, CONFLICT_ERROR, inTurn, keepChain, MAX_CHAIN_BODY_BYTES } from "@/lib/identity-chain";
import { pubkeyHex, verifyListingSignature } from "@/lib/signed-listing";
import type { IdentityDoc, RegisterClientPayload } from "@/lib/types";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const identities = listIdentities({
    q: searchParams.get("q")?.slice(0, 100) ?? undefined,
    kind: searchParams.getAll("kind").map((k) => k.slice(0, 20)),
    tag: searchParams.getAll("tag").map((t) => t.slice(0, 40)),
    language: searchParams.getAll("language").map((l) => l.slice(0, 20)),
  });
  return Response.json({ identities, total: identities.length });
}

export async function POST(req: Request) {
  if (overWriteBudget(`identity:${clientAddress(req.headers)}`)) {
    return Response.json({ error: "Too many listing updates, try again later" }, { status: 429 });
  }
  const read = await readSubmission(req, MAX_CHAIN_BODY_BYTES);
  if ("error" in read) return Response.json({ error: read.error }, { status: read.status });

  const { payload, sig } = (read.body ?? {}) as Partial<RegisterClientPayload>;
  if (typeof payload !== "string" || typeof sig !== "string") {
    return Response.json({ error: "Missing payload or sig" }, { status: 400 });
  }

  let doc: IdentityDoc;
  try {
    doc = JSON.parse(payload) as IdentityDoc;
  } catch {
    return Response.json({ error: "payload is not valid JSON" }, { status: 400 });
  }

  const problem = validateIdentity(doc, Buffer.byteLength(payload, "utf8"));
  if (problem) return Response.json({ error: problem }, { status: 400 });

  const pubkey = normalizeIdentityKey(doc.pubkey)!;
  return inTurn(pubkey, () => publish(pubkey, doc, payload, sig));
}

async function publish(pubkey: string, doc: IdentityDoc, payload: string, sig: string): Promise<Response> {
  const judged = await chainForWrite(pubkey, pubkeyHex(pubkey), doc.control);
  if (judged === "invalid") {
    return Response.json({ error: "control is not a valid control chain for this identity" }, { status: 403 });
  }
  if (judged === "conflict") return Response.json({ error: CONFLICT_ERROR }, { status: 409 });
  if (judged === "stale") {
    return Response.json({ error: "This control chain does not follow on from the one already known for this identity" }, { status: 409 });
  }
  if (judged.chain && doc.control === undefined) {
    return Response.json({ error: "This identity is controlled: its listing must carry its control chain" }, { status: 403 });
  }
  const signer = judged.chain ? judged.chain.headController : doc.pubkey;
  if (!(await verifyListingSignature(payload, sig, signer))) {
    return Response.json({ error: "Invalid signature" }, { status: 403 });
  }

  if (judged.chain) keepChain(pubkey, judged.chain);
  if (!registerIdentity(pubkey, doc, payload)) {
    return Response.json({ error: "A listing for this key at least as new was already published or removed" }, { status: 409 });
  }
  return Response.json({ ok: true, pubkey }, { status: 201 });
}
