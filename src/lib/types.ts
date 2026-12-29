import type { ControlRecord } from "@wavvon/sdk";
export interface HubListing {
  hub_pubkey: string;
  hub_url: string;
  name: string;
  description: string | null;
  icon: string | null;
  invite_only: boolean;
  min_security_level: number;
  invite_code: string | null;
  bio: string;
  tags: string[];
  languages: string[];
  listed_at: string;
  last_verified_at: string;
  /** Read from the hub's public invite preview; null when it gave none. */
  member_count: number | null;
  online_count: number | null;
  /** When the counts were read. */
  counts_at: string | null;
  /** The preview of the hub's default theme, signed with the listing. */
  theme_preview_url?: string | null;
}

export interface InfoResponse {
  name: string;
  description?: string | null;
  icon?: string | null;
  version: string;
  public_key: string;
  min_security_level: number;
  invite_only: boolean;
}

export interface SubmitPayload {
  /** Carried inside the signed canonical payload when the hub has a theme
   *  with a preview; read from there, never from this field. */
  theme_preview_url?: string;
  hub_url: string;
  tags: string[];
  languages: string[];
  bio: string;
  invite_code?: string | null;
  canonical_payload: string;
  hub_pubkey: string;
  signature: string;
}


/* ── Clients ──────────────────────────────────────────────────────────────
 * A client listing is a signed document, the same shape of thing a theme is.
 * The browse page reads the extracted columns; the detail page reads the
 * whole payload back. */

export type FeatureSupport = "full" | "partial" | "none";

export interface ClientDownload {
  platform: string;
  label: string;
  url: string;
}

/** The signed `.wavvonclient` document. */
export interface ClientDoc {
  format: "wavvon.client";
  version: 1;
  name: string;
  tagline: string;
  description: string;
  author_pubkey: string;
  maintainer: string;
  official?: boolean;
  platforms: string[];
  /** BCP-47 codes the interface is translated into. Open-ended on purpose. */
  languages: string[];
  features: Record<string, { support: FeatureSupport; note?: string }>;
  downloads?: ClientDownload[];
  screenshots?: string[];
  homepage_url?: string;
  source_url?: string;
  license?: string;
  built_with?: string;
  latest_version?: string;
  released_at?: string;
}

/** What the browse grid needs — never the full payload. */
export interface ClientListItem {
  id: string;
  author_pubkey: string;
  name: string;
  tagline: string;
  maintainer: string;
  official: boolean;
  platforms: string[];
  languages: string[];
  listed_at: string;
  updated_at: string;
}

export interface ClientItem extends ClientListItem {
  doc: ClientDoc;
}

export interface RegisterClientPayload {
  /** Full `.wavvonclient` JSON — the canonical signed bytes. */
  payload: string;
  /** base64url Ed25519 signature over `payload`. */
  sig: string;
}

/* ── Identities ───────────────────────────────────────────────────────────
 * The invite directory: a signed `wavvon.identity` document, keyed by the
 * pubkey it names. Everything here is what the author published. */

export type IdentityKind = "person" | "program";

export interface IdentityCommand {
  name: string;
  description: string;
}

export interface IdentityDoc {
  format: "wavvon.identity";
  version: 1;
  pubkey: string;
  name: string;
  tagline: string;
  description: string;
  kind: IdentityKind;
  tags: string[];
  languages: string[];
  contact: { home_hub?: string; endpoint?: string };
  app?: { commands?: IdentityCommand[]; mini_app?: boolean };
  listed_at: number;
  /** A controlled identity's control chain, genesis first; `pubkey` is then the identity id. */
  control?: ControlRecord[];
}

export interface IdentityListItem {
  pubkey: string;
  name: string;
  tagline: string;
  kind: IdentityKind;
  tags: string[];
  languages: string[];
  listed_at: number;
  updated_at: string;
}

export interface IdentityItem extends IdentityListItem {
  doc: IdentityDoc;
}
