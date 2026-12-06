import { describe, it, expect } from "vitest";
import { buildCanonicalPayload, currentNonce } from "../canonical";

describe("buildCanonicalPayload", () => {
  it("signs the theme preview last, byte-for-byte as the hub does", () => {
    // The string the hub's own test pins (routes/directory.rs).
    expect(
      buildCanonicalPayload({ hub_url: "https://h", tags: [], languages: ["en"], bio: "", nonce: "n", theme_preview_url: "https://h/p" }),
    ).toBe('{"bio":"","hub_url":"https://h","languages":["en"],"nonce":"n","tags":[],"theme_preview_url":"https://h/p"}');
  });

  it("serializes fields in alphabetical key order", () => {
    const payload = buildCanonicalPayload({
      hub_url: "https://hub.example",
      tags: ["gaming"],
      languages: ["en"],
      bio: "hello",
      nonce: "2024-01-01T00:00Z",
    });
    const keys = Object.keys(JSON.parse(payload));
    expect(keys).toEqual(["bio", "hub_url", "languages", "nonce", "tags"]);
  });

  it("sorts tags for determinism", () => {
    const a = buildCanonicalPayload({
      hub_url: "https://hub.example",
      tags: ["zzz", "aaa", "mmm"],
      languages: ["en"],
      bio: "",
      nonce: "n",
    });
    const b = buildCanonicalPayload({
      hub_url: "https://hub.example",
      tags: ["aaa", "mmm", "zzz"],
      languages: ["en"],
      bio: "",
      nonce: "n",
    });
    expect(a).toBe(b);
  });

  it("sorts languages for determinism", () => {
    const base = { hub_url: "u", tags: [], bio: "", nonce: "n" };
    expect(buildCanonicalPayload({ ...base, languages: ["it", "en"] }))
      .toBe(buildCanonicalPayload({ ...base, languages: ["en", "it"] }));
  });

  it("does not mutate the input tags array", () => {
    const tags = ["zzz", "aaa"];
    buildCanonicalPayload({ hub_url: "u", tags, languages: ["en"], bio: "", nonce: "n" });
    expect(tags).toEqual(["zzz", "aaa"]);
  });

  it("produces identical output for same inputs", () => {
    const fields = {
      hub_url: "https://hub.example",
      tags: ["alpha"],
      languages: ["it", "de"],
      bio: "a bio",
      nonce: "2024-06-01T12:00Z",
    };
    expect(buildCanonicalPayload(fields)).toBe(buildCanonicalPayload(fields));
  });
});

describe("currentNonce", () => {
  it("returns an ISO 8601 string ending with Z", () => {
    expect(currentNonce()).toMatch(/Z$/);
  });

  it("has seconds zeroed out", () => {
    const nonce = currentNonce();
    expect(nonce).toMatch(/T\d{2}:\d{2}:00Z$/);
  });

  it("two calls within the same minute return the same nonce", () => {
    const a = currentNonce();
    const b = currentNonce();
    expect(a).toBe(b);
  });
});
