import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import type { HubListing } from "./types";

// Overridable so a test topology never shares the dev database. A suite that
// writes into `data/discovery.db` is a suite whose second run disagrees with its
// first, for reasons that have nothing to do with the code under test.
const DATA_DIR = process.env.WAVVON_DISCOVERY_DATA_DIR
  ? path.resolve(process.env.WAVVON_DISCOVERY_DATA_DIR)
  : path.join(process.cwd(), "data");
const DB_PATH = path.join(DATA_DIR, "discovery.db");

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (_db) return _db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  _db = new Database(DB_PATH);
  _db.pragma("journal_mode = WAL");
  _db.pragma("foreign_keys = ON");
  migrate(_db);
  return _db;
}

export function initDb(db: Database.Database): void {
  migrate(db);
  _db = db;
}

function migrate(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hubs (
      hub_pubkey         TEXT PRIMARY KEY,
      hub_url            TEXT NOT NULL,
      name               TEXT NOT NULL,
      description        TEXT,
      icon               TEXT,
      invite_only        INTEGER NOT NULL DEFAULT 0,
      min_security_level INTEGER NOT NULL DEFAULT 0,
      invite_code        TEXT,
      bio                TEXT NOT NULL DEFAULT '',
      tags               TEXT NOT NULL DEFAULT '[]',
      languages          TEXT NOT NULL DEFAULT '[]',
      listed_at          TEXT NOT NULL,
      last_verified_at   TEXT NOT NULL,
      member_count       INTEGER,
      online_count       INTEGER,
      counts_at          TEXT,
      theme_preview_url  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_hubs_listed_at ON hubs(listed_at);

    DROP TABLE IF EXISTS bots;

  `);

  // Client listings. Like themes, the signed document is kept whole in
  // `payload` and only the fields the browse page filters on are columns —
  // so a new field in the format costs no migration here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
      id            TEXT PRIMARY KEY,
      author_pubkey TEXT NOT NULL,
      name          TEXT NOT NULL,
      tagline       TEXT NOT NULL DEFAULT '',
      maintainer    TEXT NOT NULL DEFAULT '',
      official      INTEGER NOT NULL DEFAULT 0,
      platforms     TEXT NOT NULL DEFAULT '[]',
      languages     TEXT NOT NULL DEFAULT '[]',
      features      TEXT NOT NULL DEFAULT '[]',
      payload       TEXT NOT NULL,
      listed_at     TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_clients_author ON clients(author_pubkey);
    CREATE INDEX IF NOT EXISTS idx_clients_official ON clients(official);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS identities (
      pubkey     TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      tagline    TEXT NOT NULL DEFAULT '',
      kind       TEXT NOT NULL,
      tags       TEXT NOT NULL DEFAULT '[]',
      languages  TEXT NOT NULL DEFAULT '[]',
      payload    TEXT NOT NULL,
      listed_at  INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_identities_kind ON identities(kind);
    CREATE TABLE IF NOT EXISTS identity_tombstones (
      pubkey    TEXT PRIMARY KEY,
      listed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS identity_chains (
      pubkey   TEXT PRIMARY KEY,
      head_seq INTEGER NOT NULL,
      control  TEXT NOT NULL
    );

    -- A second valid chain that conflicts with the one in identity_chains.
    CREATE TABLE IF NOT EXISTS identity_rival_chains (
      pubkey   TEXT PRIMARY KEY,
      control  TEXT NOT NULL
    );
  `);

  // Theme listings (themes.md §5), keyed by author and name: see themes-db.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS themes (
      id            TEXT PRIMARY KEY,
      author_pubkey TEXT NOT NULL,
      name          TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      payload       TEXT NOT NULL,
      listed_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_themes_listed_at ON themes(listed_at DESC);
    CREATE TABLE IF NOT EXISTS other_themes (
      id            TEXT PRIMARY KEY,
      author_pubkey TEXT NOT NULL,
      name          TEXT NOT NULL,
      client        TEXT NOT NULL,
      description   TEXT NOT NULL,
      link          TEXT NOT NULL,
      listed_at     INTEGER NOT NULL
    );
  `);

  // Language pack listings (language-packs.md §3), keyed by author, code and
  // name: see languages-db.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS languages (
      id            TEXT PRIMARY KEY,
      author_pubkey TEXT NOT NULL,
      code          TEXT NOT NULL,
      name          TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      payload       TEXT NOT NULL,
      listed_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_languages_listed_at ON languages(listed_at DESC);
  `);
}

interface HubRow {
  hub_pubkey: string;
  hub_url: string;
  name: string;
  description: string | null;
  icon: string | null;
  invite_only: number;
  min_security_level: number;
  invite_code: string | null;
  bio: string;
  tags: string;
  languages: string;
  listed_at: string;
  last_verified_at: string;
  member_count: number | null;
  online_count: number | null;
  counts_at: string | null;
  theme_preview_url: string | null;
}

function rowToListing(row: HubRow): HubListing {
  return {
    ...row,
    invite_only: row.invite_only === 1,
    name: String(row.name ?? ""),
    tags: parseStrings(row.tags),
    languages: parseStrings(row.languages),
  };
}

// A bad row must cost its own card, never the page.
function parseStrings(raw: string): string[] {
  try {
    const tags: unknown = JSON.parse(raw);
    return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

export interface ListOptions {
  q?: string;
  tag?: string | string[];
  language?: string | string[];
  /** Undefined means both; true or false narrows to one. */
  inviteOnly?: boolean;
  page?: number;
  sort?: HubSort;
}

export type HubSort = "recent" | "members" | "online";

// A hub that published no counts sorts after every hub that did, never as 0.
const ORDER: Record<HubSort, string> = {
  recent: "listed_at DESC",
  members: "member_count IS NULL, member_count DESC, listed_at DESC",
  online: "online_count IS NULL, online_count DESC, listed_at DESC",
};

export function listHubs(opts: ListOptions = {}): { hubs: HubListing[]; total: number } {
  const db = getDb();
  const page = Math.max(1, opts.page ?? 1);
  const limit = 20;
  const offset = (page - 1) * limit;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (opts.q) {
    conditions.push("(name LIKE ? OR bio LIKE ?)");
    params.push(`%${opts.q}%`, `%${opts.q}%`);
  }
  // Several languages read as "any of these"; several tags read as "all of
  // these". A hub speaks several languages, so a listing matches on any one.
  const languages = opts.language ? (Array.isArray(opts.language) ? opts.language : [opts.language]) : [];
  if (languages.length > 0) {
    conditions.push(
      `EXISTS (SELECT 1 FROM json_each(hubs.languages) WHERE json_each.value IN (${languages.map(() => "?").join(", ")}))`
    );
    params.push(...languages);
  }
  if (opts.inviteOnly !== undefined) {
    conditions.push("invite_only = ?");
    params.push(opts.inviteOnly ? 1 : 0);
  }

  const tags = opts.tag ? (Array.isArray(opts.tag) ? opts.tag : [opts.tag]) : [];
  for (const tag of tags) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(hubs.tags) WHERE json_each.value = ?)");
    params.push(tag);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM hubs ${where} ORDER BY ${ORDER[opts.sort ?? "recent"]} LIMIT ? OFFSET ?`)
    .all([...params, limit, offset]) as HubRow[];
  const { count } = db.prepare(`SELECT COUNT(*) as count FROM hubs ${where}`)
    .get(params) as { count: number };

  return { hubs: rows.map(rowToListing), total: count };
}

/* Keys are stored as `ed25519:<hex>` but URLs carry the hex alone, because a
 * colon in a path segment does not survive the router. Both forms resolve. */
function keyVariants(pubkey: string): [string, string] {
  const hex = pubkey.startsWith("ed25519:") ? pubkey.slice(8) : pubkey;
  return [pubkey, pubkey === hex ? `ed25519:${hex}` : hex];
}

export function getHub(pubkey: string): HubListing | null {
  const db = getDb();
  const [given, other] = keyVariants(pubkey);
  const row = db
    .prepare("SELECT * FROM hubs WHERE hub_pubkey = ? OR hub_pubkey = ?")
    .get(given, other) as HubRow | undefined;
  return row ? rowToListing(row) : null;
}

export function upsertHub(listing: Omit<HubListing, "listed_at" | "last_verified_at" | "member_count" | "online_count" | "counts_at"> & {
  listed_at?: string; last_verified_at?: string;
  member_count?: number | null; online_count?: number | null;
}): HubListing {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = getHub(listing.hub_pubkey);

  db.prepare(`
    INSERT INTO hubs (hub_pubkey, hub_url, name, description, icon, invite_only,
      min_security_level, invite_code, bio, tags, languages, listed_at, last_verified_at,
      member_count, online_count, counts_at, theme_preview_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hub_pubkey) DO UPDATE SET
      hub_url = excluded.hub_url,
      name = excluded.name,
      description = excluded.description,
      icon = excluded.icon,
      invite_only = excluded.invite_only,
      min_security_level = excluded.min_security_level,
      invite_code = excluded.invite_code,
      bio = excluded.bio,
      tags = excluded.tags,
      languages = excluded.languages,
      last_verified_at = excluded.last_verified_at,
      member_count = excluded.member_count,
      online_count = excluded.online_count,
      counts_at = excluded.counts_at,
      theme_preview_url = excluded.theme_preview_url
  `).run(
    listing.hub_pubkey,
    listing.hub_url,
    listing.name,
    listing.description ?? null,
    listing.icon ?? null,
    listing.invite_only ? 1 : 0,
    listing.min_security_level,
    listing.invite_code ?? null,
    listing.bio,
    JSON.stringify(listing.tags),
    JSON.stringify(listing.languages),
    existing?.listed_at ?? now,
    now,
    listing.member_count ?? null,
    listing.online_count ?? null,
    listing.member_count != null || listing.online_count != null ? now : null,
    listing.theme_preview_url ?? null,
  );

  return getHub(listing.hub_pubkey)!;
}

export function deleteHub(pubkey: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM hubs WHERE hub_pubkey = ?").run(pubkey);
  return result.changes > 0;
}

/* Facet counts for the hub rail.
 *
 * Tags and languages are open sets — whatever hubs declare — so the rail is
 * built from the data rather than from a list kept in the code. */

export function hubTagCounts(): Array<{ value: string; count: number }> {
  return getDb()
    .prepare(
      `SELECT json_each.value AS value, COUNT(*) AS count
         FROM hubs, json_each(hubs.tags)
        GROUP BY value ORDER BY count DESC, value`
    )
    .all() as Array<{ value: string; count: number }>;
}

export function hubLanguageCounts(): Array<{ value: string; count: number }> {
  return getDb()
    .prepare(
      `SELECT json_each.value AS value, COUNT(*) AS count
         FROM hubs, json_each(hubs.languages)
        GROUP BY value ORDER BY count DESC, value`
    )
    .all() as Array<{ value: string; count: number }>;
}

export function hubAccessCounts(): { open: number; invite: number } {
  const rows = getDb()
    .prepare("SELECT invite_only, COUNT(*) AS n FROM hubs GROUP BY invite_only")
    .all() as Array<{ invite_only: number; n: number }>;
  return {
    open: rows.find((r) => r.invite_only === 0)?.n ?? 0,
    invite: rows.find((r) => r.invite_only === 1)?.n ?? 0,
  };
}
