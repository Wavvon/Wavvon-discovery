import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP } from "node:net";
import { isPrivateAddress } from "./identity";
import type { InfoResponse } from "./types";

/** /info carries the hub icon as a data URL, so it is not small. */
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ICON_CHARS = 512 * 1024;
const ICON_RE = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/** Test topologies run hubs on localhost over http; a public directory never does. */
export function allowPrivateHubs(): boolean {
  return process.env.WAVVON_DISCOVERY_ALLOW_PRIVATE_HUBS === "true";
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for http(s).request that refuses private addresses. It runs when
 * the socket connects, on the very addresses it connects to: checking first
 * and letting fetch resolve again would leave a DNS-rebinding window.
 */
export function publicOnlyLookup(resolve: typeof dnsLookup = dnsLookup) {
  return (hostname: string, options: LookupOptions, callback: LookupCb) => {
    resolve(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return callback(err, []);
      const list = addrs as LookupAddress[];
      if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
        return callback(Object.assign(new Error("private address"), { code: "EPRIVATE" }), []);
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  };
}

/**
 * GET a URL on a publisher's behalf: no redirects, no private address, a
 * bounded body. The URL itself was already checked; this checks what its name
 * resolves to, at connect time.
 */
export function fetchCapped(
  url: string,
  max: number,
  headers: Record<string, string> = {},
): Promise<{ bytes: Buffer; type: string | null }> {
  const target = new URL(url);
  const guard = !allowPrivateHubs();
  const literal = target.hostname.replace(/^\[|\]$/g, "");
  // An IP literal never goes through lookup.
  if (guard && isIP(literal) && isPrivateAddress(literal)) return Promise.reject(new Error("private address"));
  const get = target.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const req = get(target, { headers, timeout: 8000, ...(guard ? { lookup: publicOnlyLookup() } : {}) }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 299) {
        res.resume();
        return reject(new Error(`status ${status}`));
      }
      if (Number(res.headers["content-length"] ?? 0) > max) {
        res.destroy();
        return reject(new Error("too large"));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > max) {
          res.destroy();
          reject(new Error("too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve({ bytes: Buffer.concat(chunks), type: res.headers["content-type"] ?? null }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const { bytes } = await fetchCapped(url, MAX_JSON_BYTES, headers);
  return JSON.parse(bytes.toString("utf8"));
}

const base = (hubUrl: string) => hubUrl.trim().replace(/\/+$/, "");

/** The hub's /info, with every field it is listed under checked for type and size. */
export async function fetchHubInfo(hubUrl: string): Promise<InfoResponse> {
  const info = (await fetchJson(`${base(hubUrl)}/info`)) as Record<string, unknown> | null;
  const optional = (v: unknown, max: number) =>
    v === undefined || v === null || (typeof v === "string" && v.length <= max);
  if (
    typeof info !== "object" || info === null ||
    typeof info.name !== "string" || info.name.trim() === "" || info.name.length > 100 ||
    !optional(info.description, 1000) ||
    typeof info.public_key !== "string" ||
    typeof info.invite_only !== "boolean" ||
    !Number.isInteger(info.min_security_level)
  ) {
    throw new Error("unusable /info");
  }
  // Only an inline image: a remote icon would show its host every visitor.
  const icon = typeof info.icon === "string" && info.icon.length <= MAX_ICON_CHARS && ICON_RE.test(info.icon)
    ? info.icon
    : null;
  return { ...info, icon } as unknown as InfoResponse;
}

export interface HubCounts {
  member_count: number | null;
  online_count: number | null;
}

/** The counts a hub shows anyone holding its public invite. Null when it
 * shows none, or could not be asked: the listing goes ahead either way. */
export async function fetchHubCounts(hubUrl: string, inviteCode: string | null | undefined): Promise<HubCounts> {
  const none = { member_count: null, online_count: null };
  if (!inviteCode) return none;
  try {
    const body = (await fetchJson(`${base(hubUrl)}/join/${encodeURIComponent(inviteCode)}`, {
      accept: "application/json",
    })) as Record<string, unknown>;
    const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
    return { member_count: count(body.member_count), online_count: count(body.online_count) };
  } catch {
    return none;
  }
}
