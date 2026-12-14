#!/usr/bin/env node
// Mirror an upstream Dojo Bay (the "oracle") into this instance. The oracle is
// the primary source: its listings are followed, and listings this instance
// keeps for itself are those created here (origin "local") or named in
// localIds / localCodes.
//
//   node scripts/mirror-sync.mjs [--dry-run] [--apply] [--adopt] [--clear-abort] [--config <file>]
//
// What it does, in order:
//   1. Checks the Tor path (unix SOCKS socket and/or the control port), then
//      fetches the oracle's data/operator.json over Tor and checks that it is
//      signed for the oracle's onion by the payment code PINNED in the config.
//      Nothing is read further from an instance that does not pass.
//   2. Fetches data/dojos.json, refuses an older snapshot than the last one
//      applied, and verifies every listing's signed pairing block offline. The
//      block must carry a BIP47 line, that line must equal the listing's own
//      paymentCode, and the signature must come from that code's notification
//      address. A listing that fails any of this is never applied.
//   3. Plans the difference against the store and, unless this is a dry run,
//      applies it: adds, updates, owner changes sent to moderation, and
//      removals with a grace period. Adds, pairing changes, hides and deletes
//      are capped per run and cumulatively over the grace window; going over a
//      cap aborts the run and sets a sticky abort that a human must clear.
//
// Only records whose provenance is "oracle" are ever changed. A record carries
// origin: "oracle" | "local". Records created by this instance's submit path
// are stamped "local". Unmarked records are local unless a one-time --adopt
// run stamps them (see adoptLegacy below). The seed anchor is not a store
// record and upstream data is never written under a seed id. While mirroring,
// a seed node the oracle does not list under its own id is covered by a hidden
// store record with the same id (a "shadow"), which build-public lets stand in
// front of the seed. A shadow is never deleted or restored from upstream data.
// List the seed id in localIds to keep the anchor published instead.
//
// Removal is a hide, then a delete: an oracle listing that disappears is set to
// "rejected" (never published) and stamped mirror.hidden_at; it is deleted
// graceDays later, after two consecutive runs have both seen it missing past
// the grace, and restored if the oracle lists it again meanwhile. A listing a
// moderator rejected by hand is left alone.
//
// Run from the backend (daily, jittered; see server/index.ts) or by hand.
// --apply from the command line refuses while dojobay-server.service is up,
// because store.ts holds the store in memory as a single writer. The backend
// and the command line also share a lock file.
import { readFile, writeFile, rename, mkdir, open, stat, lstat, unlink, utimes } from "node:fs/promises";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { httpOverTor, probeCfg } from "./update.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = () => process.env.PUBLIC_DATA_DIR || path.join(ROOT, "data");
const SERVER_DIR = () => process.env.SERVER_DATA_DIR || path.join(ROOT, "server", "data");
export const STATUS_FILE = "mirror-status.json";
export const STATE_FILE = "mirror-state.json";
export const LOCK_FILE = "mirror.lock";

/** The listing fields the oracle is authoritative for. Probe results are not mirrored: each instance measures for itself. */
export const MIRRORED_FIELDS = ["name", "network", "paynym", "jurisdiction", "country", "hardware", "payload", "signed"];
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const ONION = /^[a-z2-7]{56}\.onion$/;
const PAYCODE = /^PM8T[1-9A-HJ-NP-Za-km-z]{100,120}$/;
const DAY = 86400000;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/**
 * K2: the key for pairing matching is the 56-character v3 onion label. Upstream
 * pairing URLs must be plain http://<label>.onion[/path]: no https, port,
 * userinfo, query, fragment, subdomain, dot segments or empty segments.
 * Returns the label, or null when the URL is not acceptable.
 */
export function onionLabel(u) {
  if (typeof u !== "string" || u !== u.trim() || /[?#@\s\\]/.test(u)) return null;
  const m = /^http:\/\/([a-z2-7]{56})\.onion(\/[^]*)?$/.exec(u);
  if (!m) return null;
  if (m[2] !== undefined) {
    const segs = m[2].slice(1).split("/");
    if (segs.length && segs[segs.length - 1] === "") segs.pop();   // one trailing slash is fine
    if (segs.some((x) => x === "" || x === "." || x === "..")) return null;
  }
  return m[1];
}
/** Matching key for stored records and seeds, which may predate the strict rule: the onion label if one is present. */
const pairingKey = (n) => {
  const u = n?.payload?.pairing?.url;
  if (typeof u !== "string" || !u) return null;
  const strict = onionLabel(u);
  if (strict) return strict;
  const m = /([a-z2-7]{56})\.onion(?![a-z0-9])/i.exec(u);
  return m ? m[1].toLowerCase() : u.trim().toLowerCase().replace(/\/+$/, "");
};
const clamp = (v, lo, hi, dflt) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : dflt);

/** Validate, default and clamp the config (server/data/mirror.json). Out-of-range values are clamped, not trusted. */
export function parseConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const onion = String(c.onion || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!ONION.test(onion)) throw new Error("mirror config: onion must be a v3 .onion address");
  if (!/^PM8T[1-9A-HJ-NP-Za-km-z]{100,}$/.test(String(c.paymentCode || ""))) {
    throw new Error("mirror config: paymentCode must be the oracle operator's BIP47 payment code (from its data/operator.json)");
  }
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  return {
    onion, paymentCode: c.paymentCode,
    label: String(c.label || "the oracle").slice(0, 80),
    graceDays: clamp(c.graceDays ?? 14, 7, 90, 14),
    maxRemovePct: clamp(c.maxRemovePct ?? 30, 1, 50, 30),
    maxAddPerRun: clamp(c.maxAddPerRun ?? 5, 1, 50, 5),
    maxPairingChangesPerRun: clamp(c.maxPairingChangesPerRun ?? 3, 1, 50, 3),
    adoptLegacy: c.adoptLegacy === true, adoptIds: list(c.adoptIds),
    localIds: list(c.localIds), localCodes: list(c.localCodes),
    timeoutMs: clamp(c.timeoutMs ?? 60000, 1000, 120000, 60000),
    retries: Math.round(clamp(c.retries ?? 3, 0, 5, 3)),
    retryDelayMs: clamp(c.retryDelayMs ?? 30000, 0, 300000, 30000),
    intervalHours: clamp(c.intervalHours ?? 24, 1, 168, 24),
    jitterMinutes: clamp(c.jitterMinutes ?? 120, 0, 720, 120),
    maxSnapshotAgeDays: clamp(c.maxSnapshotAgeDays ?? 7, 1, 60, 7),
    torSocksPath: typeof c.torSocksPath === "string" && c.torSocksPath.startsWith("/") ? c.torSocksPath : (process.env.MIRROR_TOR_SOCKS || null),
    torControl: c.torControl && typeof c.torControl === "object" ? c.torControl : null,
    // Tests and local rehearsals only. Production must use a unix SocksPort or an authenticated control-port check.
    insecureTor: c.insecureTor === true,
  };
}

/**
 * Whose listing is this record? Returns { origin, inferred }. On scheduled runs
 * nothing is inferred from upstream data: an unmarked record is local unless it
 * carries our own bootstrap-import provenance. Inference from the oracle's
 * listings happens only in an explicit one-time --adopt run, and only against
 * listings that verified (validNodes), by exact id or by verified signer code.
 */
export function originOf(rec, cfg, validNodes = [], { adopt = false } = {}) {
  if (cfg.localIds.includes(rec.id)) return { origin: "local", inferred: rec.origin !== "local" };
  if ((rec.paymentCodes || []).some((c) => cfg.localCodes.includes(c))) return { origin: "local", inferred: rec.origin !== "local" };
  if (rec.origin === "oracle" || rec.origin === "local") return { origin: rec.origin, inferred: false };
  if (typeof rec.source === "string" && rec.source.startsWith("bootstrap-import:")
      && rec.source.slice("bootstrap-import:".length).includes(cfg.onion)) return { origin: "oracle", inferred: true };
  if (!adopt) return { origin: "local", inferred: false };
  if (cfg.adoptIds.includes(rec.id)) return { origin: "oracle", inferred: true };
  // Only by exact id. Adopting by signer code would also take a different
  // local-only listing of the same owner, which the oracle may not list and
  // which would then be hidden (H3 note).
  if (cfg.adoptLegacy && validNodes.some((n) => n.id === rec.id)) return { origin: "oracle", inferred: true };
  return { origin: "local", inferred: false };
}

/** Field type and length checks for the unsigned metadata (L2). Returns a reason or null. */
export function metadataProblem(n) {
  const str = (v, max) => v == null || (typeof v === "string" && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v));
  if (typeof n.name !== "undefined" && n.name !== null && (typeof n.name !== "string" || !n.name.trim() || !str(n.name, 80))) return "bad name";
  if (!str(n.paynym, 80)) return "bad paynym";
  if (typeof n.paynym === "string" && n.paynym && !/^\+[A-Za-z0-9._-]{1,79}$/.test(n.paynym)) return "bad paynym";
  if (!str(n.jurisdiction, 80)) return "bad jurisdiction";
  if (!str(n.hardware, 200)) return "bad hardware";
  if (!(n.country == null || (typeof n.country === "string" && /^[A-Za-z]{2}$/.test(n.country)))) return "bad country";
  if (!n.payload || typeof n.payload !== "object" || !n.payload.pairing || typeof n.payload.pairing !== "object") return "bad payload";
  if (typeof n.signed !== "string" || n.signed.length > 8192) return "bad signed block";
  if (JSON.stringify(n.payload).length > 16384) return "payload too large";
  return null;
}

/** Clean metadata copied from upstream. */
const cleanMeta = (n) => ({
  name: typeof n.name === "string" && n.name.trim() ? n.name.trim() : n.id,
  paynym: n.paynym ?? null,
  jurisdiction: n.jurisdiction ?? null,
  country: typeof n.country === "string" ? n.country.toUpperCase() : null,
  hardware: n.hardware ?? null,
});

/**
 * The merge, as a pure function. No I/O, so every rule below is tested directly.
 *   oracleNodes  the nodes of the oracle's dojos.json
 *   records      the store's submissions
 *   seedNodes    the local anchor(s); seed.json itself is never written
 *   verify(node) -> { ok, error, signerCode }  signature check bound to the listing's own payment code
 *   adopt        true only for the one-time --adopt run
 *   state        persisted mirror state (cumulative window, delete confirmations)
 * Returns { actions, skipped, abort, state }.
 */
let notifyAddrs = (/** @type {string} */ _code) => /** @type {string[]} */ ([]);
const cryptoMod = await import("../server/crypto.ts");
const crypto = async () => cryptoMod;
/**
 * The production listing verifier (C1). The signature must come from the
 * notification address of the listing's own paymentCode, and a BIP47 line,
 * when present, must equal that code. mirrorSync and the tests use this one.
 */
export function verifyListing(n) {
  const { verifySignedPayload, canonicalPairing, notificationAddresses, parseSignedBlock } = cryptoMod;
  if (!n.signed) return { ok: false, error: "no signed pairing block" };
  const parsed = parseSignedBlock(n.signed);
  if (!parsed) return { ok: false, error: "unrecognised signed message format" };
  if (parsed.paymentCode && parsed.paymentCode !== n.paymentCode) return { ok: false, error: "BIP47 line does not match the listing's payment code" };
  const r = verifySignedPayload({
    signedText: n.signed, expectedMessage: canonicalPairing(n.payload),
    expectedAddress: notificationAddresses(n.paymentCode),
    network: n.network === "testnet" ? "testnet" : "bitcoin",
  });
  return r.ok ? { ok: true, signerCode: parsed.paymentCode || n.paymentCode, address: parsed.address } : { ok: false, error: r.error };
}
const slugify = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const blockHash = (signed) => createHash("sha256").update(String(signed || "")).digest("hex");
const nymKey = (v) => (typeof v === "string" && v.trim() ? v.trim().replace(/^\+/, "").toLowerCase() : null);
export function planMirror({ oracleNodes, records, seedNodes = [], cfg, now = new Date(), verify, adopt = false, state = /** @type {any} */ ({}),
  verifiedNyms = null }) {
  const actions = [], skipped = [];
  const byId = new Map(records.map((r) => [r.id, r]));
  const seedIds = new Set(seedNodes.filter(Boolean).map((n) => n.id));
  const seedUrls = new Set(seedNodes.filter(Boolean).map(pairingKey).filter(Boolean));
  const keptSeedIds = new Set(seedNodes.filter((n) => n && cfg.localIds.includes(n.id)).map((n) => n.id));

  // 1) which oracle listings can be believed
  const valid = new Map(), listedButInvalid = new Set();
  const pairOwner = new Map();   // pairing url -> ids that publish it
  for (const r of records) { const k = pairingKey(r); if (k) pairOwner.set(k, [...(pairOwner.get(k) || []), r.id]); }
  for (const n of oracleNodes) {
    const why = !n || typeof n !== "object" ? "not an object"
      : !SAFE_ID.test(String(n.id || "")) ? "unsafe id"
      : n.network !== "mainnet" && n.network !== "testnet" ? "unknown network"
      : !onionLabel(n?.payload?.pairing?.url) ? "pairing url is not plain http://<56-char onion>.onion[/path]"
      : typeof n.paymentCode !== "string" || !PAYCODE.test(n.paymentCode) ? "no valid payment code"
      : metadataProblem(n);
    if (why) { if (n && typeof n.id === "string") listedButInvalid.add(n.id); skipped.push({ id: (n && n.id) ?? "?", why }); continue; }
    if (seedIds.has(n.id)) { listedButInvalid.add(n.id); skipped.push({ id: n.id, why: "uses the seed anchor's id; never taken from the oracle" }); continue; }
    const v = verify(n);
    if (!v.ok) { listedButInvalid.add(n.id); skipped.push({ id: n.id, why: "signature rejected: " + v.error }); continue; }
    valid.set(n.id, { ...n, signerCode: v.signerCode || n.paymentCode, signerAddress: v.address || null });
  }
  // R1: an oracle listing that carries a seed anchor's pairing URL must be signed
  // by that anchor's own payment code (the same PayNym, possibly a code variant).
  const seeds = seedNodes.filter(Boolean);
  const seedForUrl = new Map(/** @type {[string, any][]} */ (seeds.map((sd) => [pairingKey(sd), sd]).filter(([k]) => k)));
  const signedBySeed = (n, sd) => !!sd.paymentCode && (n.signerCode === sd.paymentCode
    || !!(n.signerAddress && notifyAddrs(sd.paymentCode).includes(n.signerAddress)));
  for (const n of [...valid.values()]) {
    const sd = seedForUrl.get(pairingKey(n));
    if (sd && !signedBySeed(n, sd)) {
      valid.delete(n.id); listedButInvalid.add(n.id);
      skipped.push({ id: n.id, why: "carries the seed anchor's pairing but is not signed by the anchor's payment code" });
    }
  }
  // R6: pairing URLs published by more than one oracle id are replays or duplicates.
  const oracleUrlIds = new Map();
  for (const n of valid.values()) oracleUrlIds.set(pairingKey(n), [...(oracleUrlIds.get(pairingKey(n)) || []), n.id]);

  // 2) apply the oracle's view to oracle-origin records; never touch local ones
  const originOfRec = new Map();
  const localKept = [];
  const validList = [...valid.values()];
  for (const r of records) originOfRec.set(r.id, originOf(r, cfg, validList, { adopt }));
  // The established owner: the signing code if the block names it, otherwise
  // (blocks without a BIP47 line) the signing address must be the notification
  // address of one of the record's stored owner codes. Code variants of the
  // same PayNym are different strings, so the address comparison matters.
  const ownerChange = (rec, n) => {
    const codes = rec.paymentCodes || [];
    if (codes.includes(n.signerCode)) return false;
    return !(n.signerAddress && codes.some((c) => notifyAddrs(c).includes(n.signerAddress)));
  };
  for (const n of valid.values()) {
    const rec = byId.get(n.id);
    if (!rec) {
      const key = pairingKey(n);
      if (seedUrls.has(key) && keptSeedIds.size) { skipped.push({ id: n.id, why: "same Dojo as the local anchor (kept by localIds)" }); continue; }
      // R6: the same pairing already published by another store record (a seed
      // shadow of the same anchor excepted), or by another oracle id.
      const dup = (pairOwner.get(key) || []).find((id) => id !== n.id && !(byId.get(id)?.mirror?.shadow && seedForUrl.has(key)));
      if (dup) { skipped.push({ id: n.id, why: "pairing already published by " + dup + "; possible replay under a new id" }); continue; }
      const twins = (oracleUrlIds.get(key) || []).filter((id) => id !== n.id);
      if (twins.length) { skipped.push({ id: n.id, why: "pairing also listed upstream under " + twins.join(", ") + "; possible replay under a new id" }); continue; }
      // R2: a new listing may not reuse the name, id slug or paynym of an existing
      // listing or seed that belongs to a different owner.
      const ownsIt = (codes, addrs) => (codes || []).includes(n.signerCode) || !!(n.signerAddress && (codes || []).some((c) => notifyAddrs(c).includes(n.signerAddress)));
      const slug = slugify(n.name), nym = nymKey(n.paynym);
      let clash = null;
      for (const r of records) {
        if (r.mirror?.shadow) continue;
        const nameHit = r.network === n.network && ((slug && slugify(r.name) === slug) || r.id === n.network + "-" + slug || slugify(r.id.replace(/^(mainnet|testnet)-/, "")) === slug);
        const nymHit = nym && nymKey(r.paynym) === nym;
        if ((nameHit || nymHit) && !ownsIt(r.paymentCodes)) { clash = r.id; break; }
      }
      if (!clash) for (const sd of seeds) {
        const nameHit = sd.network === n.network && ((slug && slugify(sd.name) === slug) || sd.id === n.network + "-" + slug);
        const nymHit = nym && nymKey(sd.paynym) === nym;
        if ((nameHit || nymHit) && !signedBySeed(n, sd) && !ownsIt([sd.paymentCode].filter(Boolean))) { clash = sd.id; break; }
      }
      if (!clash) for (const m of valid.values()) {
        if (m.id === n.id || m.signerCode === n.signerCode) continue;
        if ((slug && slugify(m.name) === slug && m.network === n.network) || (nym && nymKey(m.paynym) === nym)) { clash = m.id; break; }
      }
      if (clash) { skipped.push({ id: n.id, why: "name or paynym already used by " + clash + ", which has a different owner" }); continue; }
      // K1: publish an upstream paynym only if it is exactly the paynym already
      // stored on a record owned by the same code. No lookup is made.
      let node = n;
      if (nym) {
        const storedSame = records.some((r) => !r.mirror?.shadow && typeof r.paynym === "string" && r.paynym === n.paynym && ownsIt(r.paymentCodes));
        if (!storedSame) node = { ...n, paynym: null };
      }
      actions.push({ type: "add", id: n.id, node });
      continue;
    }
    const o = originOfRec.get(rec.id);
    if (rec.mirror?.shadow) continue;   // shadows are decided in 3b
    if (o.origin === "local") { skipped.push({ id: n.id, why: "local listing with the same id; left alone" }); continue; }
    if (rec.mirror?.shadow) { skipped.push({ id: n.id, why: "seed anchor shadow; never restored from the oracle" }); continue; }
    const hiddenByUs = rec.status === "rejected" && rec.mirror?.hidden_at;
    if (rec.status === "rejected" && !hiddenByUs) { skipped.push({ id: n.id, why: "rejected by a moderator; left alone" }); continue; }
    if (rec.status === "pending" && rec.mirror?.review) { skipped.push({ id: n.id, why: "waiting for moderation (owner change); left alone" }); continue; }
    if (ownerChange(rec, n)) {
      actions.push({ type: "review", id: n.id, why: "owner payment code changed or not the established owner; sent to moderation" });
      continue;
    }
    const dup = (pairOwner.get(pairingKey(n)) || []).find((id) => id !== n.id);
    if (dup && !same(rec.payload, n.payload)) { skipped.push({ id: n.id, why: "pairing already belongs to " + dup + "; possible transplanted block" }); continue; }
    const changed = MIRRORED_FIELDS.filter((f) => !same(rec[f], f === "country" && typeof n.country === "string" ? n.country.toUpperCase() : (n[f] ?? null)));
    const pairingChanged = !same(rec.payload, n.payload) || !same(rec.signed, n.signed);
    // R5: a block this listing used before and then replaced is never brought back automatically.
    if (pairingChanged && (state.seenBlocks?.[n.id] || []).includes(blockHash(n.signed)) && blockHash(n.signed) !== blockHash(rec.signed)) {
      if (rec.status === "pending" && rec.mirror?.review) skipped.push({ id: n.id, why: "waiting for moderation (owner change); left alone" });
      else actions.push({ type: "review", id: n.id, why: "pairing block was used by this listing before and replaced; possible rollback, sent to moderation" });
      continue;
    }
    if (hiddenByUs) actions.push({ type: "restore", id: n.id, node: n, fields: changed, pairingChanged });
    else if (changed.length || rec.status !== "approved") actions.push({ type: "update", id: n.id, node: n, fields: changed, pairingChanged, approve: rec.status !== "approved" });
    else if (o.inferred) actions.push({ type: "adopt", id: n.id });
  }

  // 3) removals: oracle-origin records the oracle no longer lists
  const graceMs = cfg.graceDays * DAY;
  const confirm = { ...(state.deleteConfirm || {}) };
  const nextConfirm = {};
  for (const rec of records) {
    const o = originOfRec.get(rec.id);
    if (rec.mirror?.shadow) continue;   // shadows are decided in 3b
    if (o.origin === "local") {
      if (adopt && !valid.has(rec.id) && rec.status === "approved" && !seedIds.has(rec.id)) localKept.push(rec.id);
      continue;
    }
    if (valid.has(rec.id) || listedButInvalid.has(rec.id)) continue;
    const hiddenAt = rec.mirror?.hidden_at ? Date.parse(rec.mirror.hidden_at) : NaN;
    if (rec.status === "rejected" && !Number.isFinite(hiddenAt)) { skipped.push({ id: rec.id, why: "rejected by a moderator; left alone" }); continue; }
    if (rec.mirror?.shadow) continue;   // shadows are decided in 3b
    if (seedIds.has(rec.id) && !cfg.localIds.includes(rec.id)) {
      if (!Number.isFinite(hiddenAt)) actions.push({ type: "hide", id: rec.id, graceDays: cfg.graceDays });
      else actions.push({ type: "keep", id: rec.id, why: "seed anchor stays hidden" });
      continue;
    }
    if (!Number.isFinite(hiddenAt)) { actions.push({ type: "hide", id: rec.id, graceDays: cfg.graceDays }); continue; }
    const age = now.getTime() - hiddenAt;
    if (hiddenAt > now.getTime()) { actions.push({ type: "keep", id: rec.id, why: "hidden_at is in the future; clock not trusted" }); continue; }
    if (age < graceMs) { actions.push({ type: "keep", id: rec.id, why: "in grace until " + new Date(hiddenAt + graceMs).toISOString().slice(0, 10) }); continue; }
    // Past the grace: two consecutive runs must both see it missing before it is deleted,
    // so one forward clock jump cannot delete everything at once.
    const c = confirm[rec.id];
    if (c && Date.parse(c) < now.getTime()) actions.push({ type: "delete", id: rec.id });
    else { nextConfirm[rec.id] = now.toISOString(); actions.push({ type: "keep", id: rec.id, why: "past grace; deleted on the next run if still missing" }); }
  }

  // 3b) the seed anchor: unless kept by localIds, a seed node the oracle does not
  // list under its own id is covered by a hidden shadow record.
  const shadowSeeds = new Map();
  for (const sd of seedNodes) {
    if (!sd || !sd.id || keptSeedIds.has(sd.id)) continue;
    const rec = byId.get(sd.id);
    // R1: only step aside for a listing signed by the anchor's own code.
    const replacement = [...valid.values()].some((n) => pairingKey(n) === pairingKey(sd) && signedBySeed(n, sd));
    if (rec) {
      if (rec.mirror?.shadow && rec.status === "rejected" && !replacement) actions.push({ type: "unshadow", id: sd.id, why: "no listing signed by the anchor's code replaces it; anchor published again" });
      continue;
    }
    if (!replacement) { skipped.push({ id: sd.id, why: "seed anchor kept: the oracle lists no replacement signed by the anchor's code" }); continue; }
    if (!(sd.paymentCode && typeof sd.signed === "string" && sd.signed)) { skipped.push({ id: sd.id, why: "seed anchor cannot be shadowed (no payment code or signature)" }); continue; }
    shadowSeeds.set(sd.id, sd);
    actions.push({ type: "hide", id: sd.id, shadow: true, graceDays: null, why: "seed anchor not listed by the oracle under this id" });
  }

  // 4) caps, per run and cumulative over the grace window
  let abort = null;
  const mirroredRecs = records.filter((r) => originOfRec.get(r.id).origin === "oracle" && !r.mirror?.shadow);
  const visible = mirroredRecs.filter((r) => !(r.status === "rejected" && r.mirror?.hidden_at)).length;
  const adds = actions.filter((a) => a.type === "add").length;
  const pairing = actions.filter((a) => (a.type === "update" || a.type === "restore") && a.pairingChanged).length;
  const hides = actions.filter((a) => a.type === "hide" && !a.shadow).length;
  const deletes = actions.filter((a) => a.type === "delete").length;
  const reviews = actions.filter((a) => a.type === "review").length;

  // window: events recorded with their time; base = visible mirrored listings when the window opened
  let win = state.window && Array.isArray(state.window.events) ? state.window : null;
  if (!win || now.getTime() - Date.parse(win.started_at) >= graceMs || Date.parse(win.started_at) > now.getTime()) {
    win = { started_at: now.toISOString(), base: Math.max(visible, 1), events: [] };
  }
  const inWindow = win.events.filter((e) => now.getTime() - Date.parse(e.at) < graceMs);
  const count = (kinds) => inWindow.filter((e) => kinds.includes(e.kind)).length;
  const pct = cfg.maxRemovePct / 100;
  const removalLimit = Math.max(1, Math.ceil(win.base * pct));
  const pairingLimit = Math.max(1, Math.ceil(win.base * pct));
  const addLimit = Math.max(cfg.maxAddPerRun, Math.ceil(win.base * pct));
  if (!valid.size) abort = "the oracle published no listing that verifies";
  else if (adds > cfg.maxAddPerRun) abort = "would add " + adds + " listings in one run (limit " + cfg.maxAddPerRun + ")";
  else if (count(["add"]) + adds > addLimit) abort = "would add " + (count(["add"]) + adds) + " listings within " + cfg.graceDays + " days (limit " + addLimit + ")";
  else if (pairing > cfg.maxPairingChangesPerRun) abort = "would change " + pairing + " pairings in one run (limit " + cfg.maxPairingChangesPerRun + ")";
  else if (count(["pairing"]) + pairing > pairingLimit) abort = "would change " + (count(["pairing"]) + pairing) + " pairings within " + cfg.graceDays + " days (limit " + pairingLimit + ")";
  else if (hides + reviews > removalLimit) abort = "would hide " + (hides + reviews) + " of " + win.base + " mirrored listings in one run (limit " + removalLimit + ")";
  else if (count(["hide", "delete", "review"]) + hides + reviews > removalLimit) {
    abort = "would hide, delete or send to moderation " + (count(["hide", "delete", "review"]) + hides + reviews) + " listings within " + cfg.graceDays
      + " days (limit " + removalLimit + " of " + win.base + ")";
  }
  const events = [...inWindow];
  const at = now.toISOString();
  for (const a of actions) {
    if (a.type === "add") events.push({ at, kind: "add", id: a.id });
    else if ((a.type === "update" || a.type === "restore") && a.pairingChanged) events.push({ at, kind: "pairing", id: a.id });
    else if (a.type === "hide" && !a.shadow) events.push({ at, kind: "hide", id: a.id });
    else if (a.type === "delete") events.push({ at, kind: "delete", id: a.id });
    else if (a.type === "review") events.push({ at, kind: "review", id: a.id });
  }
  const nextState = { window: { ...win, events }, deleteConfirm: nextConfirm };
  return { actions, skipped, abort, localKept, local: records.length - mirroredRecs.length, mirrored: mirroredRecs.length, shadowSeeds: [...shadowSeeds.values()],
    nextState, tally: { adds, pairing, hides, deletes, reviews } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Tor path hardening -------------------------------------------------------
/** K4: insecureTor is honoured only under NODE_ENV=test or MIRROR_TEST=1, and never under systemd (INVOCATION_ID set). */
export const testMode = () => !process.env.INVOCATION_ID && (process.env.NODE_ENV === "test" || process.env.MIRROR_TEST === "1");
const GATE_TIMEOUT_MS = 15000;

/**
 * K3: the production gate needs either
 *   - a unix SocksPort (torSocksPath) plus a unix ControlSocket (torControl.socket), or
 *   - a TCP control port.
 * Both use SAFECOOKIE, where the server proves it knows the cookie (SERVERHASH); the raw cookie is never sent.
 * After authenticating, Tor must report bootstrap 100% and its SOCKS listeners (GETINFO net/listeners/socks)
 * must include the SOCKS endpoint the sync uses. Every wait is bounded by GATE_TIMEOUT_MS.
 */
export function torPathConfigured(cfg) {
  if (cfg.insecureTor) return testMode() ? null : "insecureTor is set but this is not a test run (NODE_ENV=test, and not under systemd); refusing to sync";
  const tc = cfg.torControl;
  if (cfg.torSocksPath && tc && typeof tc.socket === "string" && tc.socket.startsWith("/") && tc.cookieFile) return null;
  if (tc && !tc.socket && tc.cookieFile) return null;
  return "no trusted Tor path configured: set torSocksPath (a unix SocksPort) together with torControl.socket (a unix ControlSocket) and cookieFile, or torControl with a TCP port and cookieFile (SAFECOOKIE); see CATCHUP.md";
}

/** Q2: a unix socket is trusted only if it is a socket owned by the cookie file's owner, in a directory that group and others cannot write. */
async function unixSocketProblem(p, cookieUid, what) {
  let st, dir;
  try { st = await lstat(p); } catch (e) { return what + " " + p + " cannot be checked (" + (e.code || e.message) + ")"; }
  if (!st.isSocket()) return what + " " + p + " is not a socket";
  if (st.uid !== cookieUid) return what + " " + p + " is not owned by the owner of the control cookie";
  try { dir = await stat(path.dirname(p)); } catch (e) { return what + " directory cannot be checked (" + (e.code || e.message) + ")"; }
  if (dir.mode & 0o022) return what + " directory " + path.dirname(p) + " is writable by group or others";
  return null;
}

function controlExchange(conn, send, deadline) {
  // Collect one complete reply (lines until one starting with "250 " or an error code).
  // Rejects on timeout, close, end or error, so a silent endpoint cannot hang the run.
  return new Promise((resolve, reject) => {
    let buf = "";
    const left = Math.max(1, deadline - Date.now());
    const cleanup = () => { clearTimeout(t); conn.off("data", onData); conn.off("error", onErr); conn.off("close", onClose); conn.off("end", onClose); };
    const fail = (why) => { cleanup(); reject(new Error(why)); };
    const onErr = (e) => fail("Tor control connection error (" + (e.code || e.message) + ")");
    const onClose = () => fail("Tor control connection closed before a complete reply");
    const t = setTimeout(() => fail("Tor control endpoint did not answer in time"), left);
    const onData = (d) => {
      buf += d.toString("utf8");
      const lines = buf.split("\r\n");
      if (lines.length < 2) return;
      const complete = lines.slice(0, -1);
      if (complete.some((l) => /^\d{3} /.test(l))) { cleanup(); resolve(buf); }
    };
    conn.on("data", onData);
    conn.once("error", onErr);
    conn.once("close", onClose);
    conn.once("end", onClose);
    if (send) conn.write(send);
  });
}

function connectBounded(conn, deadline) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(t); conn.off("connect", onOk); conn.off("error", onErr); conn.off("close", onClose); };
    const onOk = () => { cleanup(); resolve(); };
    const onErr = (e) => { cleanup(); reject(new Error("Tor control connection failed (" + (e.code || e.message) + ")")); };
    const onClose = () => { cleanup(); reject(new Error("Tor control connection closed before connecting")); };
    const t = setTimeout(() => { cleanup(); reject(new Error("Tor control endpoint did not accept the connection in time")); }, Math.max(1, deadline - Date.now()));
    conn.once("connect", onOk);
    conn.once("error", onErr);
    conn.once("close", onClose);
  });
}

export async function checkTorPath(cfg, { torCfg = probeCfg(), timeoutMs = GATE_TIMEOUT_MS } = {}) {
  const missing = torPathConfigured(cfg);
  if (missing) return missing;
  if (cfg.insecureTor) return null;
  const tc = cfg.torControl;
  const unix = typeof tc.socket === "string" && tc.socket.startsWith("/");
  let cookie, cookieUid;
  try { cookie = await readFile(tc.cookieFile); cookieUid = (await stat(tc.cookieFile)).uid; }
  catch (e) { return "Tor control cookie unreadable (" + (e.code || e.message) + ")"; }
  if (cookie.length !== 32) return "Tor control cookie has the wrong length";
  if (unix) {
    const p1 = await unixSocketProblem(tc.socket, cookieUid, "Tor control socket");
    if (p1) return p1;
    if (cfg.torSocksPath) {
      const p2 = await unixSocketProblem(cfg.torSocksPath, cookieUid, "Tor SOCKS socket");
      if (p2) return p2;
    }
  }
  const deadline = Date.now() + timeoutMs;
  const conn = unix ? net.connect(tc.socket) : net.connect(+tc.port || 9051, tc.host || "127.0.0.1");
  conn.on("error", () => {});   // late errors after a rejection are not fatal
  try {
    await connectBounded(conn, deadline);
    const clientNonce = randomBytes(32);
    const r = await controlExchange(conn, "AUTHCHALLENGE SAFECOOKIE " + clientNonce.toString("hex") + "\r\n", deadline);
    const m = /SERVERHASH=([0-9A-Fa-f]{64}) SERVERNONCE=([0-9A-Fa-f]{64})/.exec(r);
    if (!/^250[ -]/m.test(r) || !m) return "Tor control endpoint does not support SAFECOOKIE";
    const serverNonce = Buffer.from(m[2], "hex");
    const hmac = (key) => createHmac("sha256", key).update(Buffer.concat([cookie, clientNonce, serverNonce])).digest();
    const expect = hmac("Tor safe cookie authentication server-to-controller hash");
    if (!timingSafeEqual(expect, Buffer.from(m[1], "hex"))) return "Tor control endpoint failed SAFECOOKIE server verification (not the Tor that owns the cookie)";
    const a = await controlExchange(conn, "AUTHENTICATE " + hmac("Tor safe cookie authentication controller-to-server hash").toString("hex") + "\r\n", deadline);
    if (!/^250[ -]/m.test(a)) return "Tor control endpoint refused authentication";
    const b = await controlExchange(conn, "GETINFO status/bootstrap-phase\r\n", deadline);
    if (!/BOOTSTRAP PROGRESS=100/.test(b)) return "Tor has not bootstrapped to 100%";
    const l = await controlExchange(conn, "GETINFO net/listeners/socks\r\n", deadline);
    const listeners = [...l.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
    const want = cfg.torSocksPath ? "unix:" + cfg.torSocksPath : null;
    const mt = mirrorTorCfg(cfg, torCfg);
    const hostPort = (mt.proxyHost || "127.0.0.1") + ":" + (mt.proxyPort || 9050);
    const found = want ? listeners.includes(want) : listeners.some((x) => x === hostPort || x === "localhost:" + (mt.proxyPort || 9050));
    if (!found) return "the SOCKS endpoint in use is not a listener of the Tor we authenticated to";
    return null;
  } catch (e) {
    return e.message;
  } finally { conn.destroy(); }
}

export function mirrorTorCfg(cfg, torCfg = probeCfg()) {
  return cfg.torSocksPath ? { ...torCfg, proxyHost: cfg.torSocksPath } : torCfg;
}

/**
 * GET a JSON document from the oracle over Tor, with a timeout and bounded retries.
 * @param {any} cfg
 * @param {string} urlPath
 * @param {{ log?: (...a: any[]) => void, torCfg?: any, wait?: (ms: number) => Promise<any> }} [opts]
 */
export async function fetchOracleJSON(cfg, urlPath, { log = () => {}, torCfg = probeCfg(), wait = sleep } = {}) {
  let last;
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    try {
      const req = "GET " + urlPath + " HTTP/1.0\r\nHost: " + cfg.onion + "\r\nUser-Agent: dojobay-mirror\r\nConnection: close\r\n\r\n";
      const res = await httpOverTor(mirrorTorCfg(cfg, torCfg), cfg.onion, 80, req, cfg.timeoutMs, undefined, { utf8: true });
      if (res.status !== 200) throw new Error("HTTP " + (res.status || "no response"));
      if (/^transfer-encoding:\s*chunked/im.test(res.rawHead || "")) throw new Error("chunked responses are not accepted");
      return JSON.parse(res.body);
    } catch (e) {
      last = e;
      log("  fetch " + urlPath + " failed (attempt " + (attempt + 1) + "/" + (cfg.retries + 1) + "): " + e.message);
      if (attempt < cfg.retries) await wait(cfg.retryDelayMs * (attempt + 1));
    }
  }
  const err = new Error(urlPath + ": " + last.message);
  err.cause = last;
  throw err;
}

async function writeJSONAtomic(file, obj, mode = 0o600) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  const h = await open(tmp, "w", mode);
  // open() applies the caller's umask, so a run from a strict shell (umask 077)
  // would leave the public status file unreadable by the web server. Set it explicitly.
  try { await h.chmod(mode); await h.writeFile(JSON.stringify(obj, null, 2) + "\n"); await h.sync(); } finally { await h.close(); }
  await rename(tmp, file);
  // A directory fsync failure is an error, as in store.ts: the rename may not be durable.
  const d = await open(path.dirname(file), "r");
  try { await d.sync(); } finally { await d.close(); }
}
/** Read JSON. Missing file -> fallback; unreadable or malformed -> throws (never silently "absent"). */
const readJSONStrict = async (p, fb) => {
  let text;
  try { text = await readFile(p, "utf8"); }
  catch (e) { const code = (/** @type {any} */ (e)).code; if (code === "ENOENT") return fb; const err = Object.assign(new Error("cannot read " + path.basename(p) + " (" + code + ")"), { code }); throw err; }
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error(path.basename(p) + " is not valid JSON"), { code: "EBADJSON" }); }
};

/** Cross-process lock shared by the backend and the command line. A live holder is
 * never displaced, however old the lock: EPERM means the pid exists but belongs to
 * another user (for example a root CLI run against the service user). */
async function acquireLock(dir) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, LOCK_FILE);
  for (let i = 0; i < 2; i++) {
    try {
      const h = await open(file, "wx", 0o600);
      await h.writeFile(String(process.pid));
      await h.close();
      let beatWarned = false;
      const beat = setInterval(() => { const t = new Date(); utimes(file, t, t).catch((e) => { if (!beatWarned) { beatWarned = true; console.error("mirror: lock heartbeat failed: " + (e.code || e.message)); } }); }, 60000);
      beat.unref?.();
      return async () => { clearInterval(beat); await unlink(file).catch((e) => { if (e.code !== "ENOENT") console.error("mirror: could not remove lock: " + e.message); }); };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = +(await readFile(file, "utf8").catch(() => "0"));
      let alive = false;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; }
        catch (err) { alive = err.code === "EPERM"; }
      }
      if (alive) throw new Error("another mirror sync holds " + LOCK_FILE + " (pid " + pid + ")");
      await unlink(file).catch(() => {});
    }
  }
  throw new Error("could not acquire " + LOCK_FILE);
}

/** Public status carries only ok, last_success and label. Details stay in the private state file and the journal. */
const publicStatus = (s) => ({ ok: s.ok !== false, last_success: s.last_success || null, label: s.label || "the oracle" });

/**
 * One sync run. Fetchers, the store and the clock are injectable for the tests.
 * @param {{ config?: any, dryRun?: boolean, adopt?: boolean, log?: (...a: any[]) => void, now?: Date,
 *   fetchDoc?: (p: string) => Promise<any>,
 *   store?: any, seedNodes?: any[], dataDir?: string, serverDir?: string, checkTor?: ((cfg: any) => Promise<string|null>) | null }} [opts]
 * @returns {Promise<{ok:boolean, dryRun:boolean, plan:any, counts:any, error?:string}>}
 */
export async function mirrorSync({
  config, dryRun = false, adopt = false, log = console.error, now = new Date(),
  fetchDoc, store, seedNodes, dataDir = DATA_DIR(), serverDir = SERVER_DIR(), checkTor = null,
} = {}) {
  const cfg = parseConfig(config);
  if (cfg.insecureTor) log("mirror: WARNING - insecureTor is set: the Tor path is NOT verified" + (testMode() ? " (test run)" : "; the run will be refused"));
  const { verifyOperatorDoc, notificationAddresses } = await crypto();
  store = store || (await import("../server/store.ts")).store;
  fetchDoc = fetchDoc || ((p) => fetchOracleJSON(cfg, p, { log }));
  const statusPath = path.join(dataDir, STATUS_FILE);
  const statePath = path.join(serverDir, STATE_FILE);
  let release = null;
  let locked = false;       // state is read and written only while this is true
  let stateBroken = false;  // corrupt state is never overwritten by a failure record
  let prevState = /** @type {any} */ ({});
  const writeStatus = async (st) => {
    if (!locked) throw new Error("refusing to write mirror state without the lock");
    if (stateBroken) throw new Error("refusing to overwrite an unreadable mirror state file");
    await writeJSONAtomic(statePath, st);
    await writeJSONAtomic(statusPath, publicStatus(st), 0o644);
  };
  let base = { enabled: true, label: cfg.label, last_attempt: now.toISOString() };
  const fail = async (message, { sticky = false } = {}) => {
    log("mirror: FAILED - " + message);
    if (!dryRun && locked && !stateBroken) await writeStatus({ ...base, ok: false, error: message, counts: prevState.counts || null,
      sticky_abort: sticky ? { at: now.toISOString(), reason: message } : base.sticky_abort }).catch((e) => log("mirror: could not write status: " + e.message));
    return { ok: false, dryRun, plan: null, counts: null, error: message };
  };
  try {
    // The lock comes first. A run that cannot take it writes nothing at all.
    if (!dryRun) {
      try { release = await acquireLock(serverDir); locked = true; }
      catch (e) { log("mirror: FAILED - " + e.message); return { ok: false, dryRun, plan: null, counts: null, error: e.message }; }
    }
    let stateError = null;
    try {
      prevState = (await readJSONStrict(statePath, null)) || {};
      if (!prevState || typeof prevState !== "object" || Array.isArray(prevState)) throw new Error(STATE_FILE + " is not an object");
      if (!prevState.source_generated_at) {
        // upgrade from the earlier public status, which carried the private fields
        const old = /** @type {any} */ (await readJSONStrict(statusPath, {}));
        if (old && old.source_generated_at) prevState.source_generated_at = old.source_generated_at;
        if (old && old.last_success && !prevState.last_success) prevState.last_success = old.last_success;
        if (old && old.last_attempt && !prevState.last_attempt) prevState.last_attempt = old.last_attempt;
      }
    } catch (e) { stateError = e.message; prevState = {}; }
    base = { ...base, last_success: prevState.last_success || null,
      source_generated_at: prevState.source_generated_at || null, window: prevState.window, deleteConfirm: prevState.deleteConfirm,
      seenBlocks: prevState.seenBlocks, sticky_abort: prevState.sticky_abort || null };
    if (stateError) {
      // Fail closed: a lost state file would silently clear the sticky abort, the cap window and the rollback history.
      stateBroken = true;
      log("mirror: FAILED - mirror state unreadable (" + stateError + "); mirroring stays stopped until the state file is repaired and --clear-abort is run");
      if (!dryRun) await writeJSONAtomic(statusPath, publicStatus({ ok: false }), 0o644).catch((e) => log("mirror: could not write status: " + e.message));
      return { ok: false, dryRun, plan: null, counts: null, error: "mirror state unreadable (" + stateError + ")" };
    }
    if (prevState.applying && !dryRun) {
      return await fail("a previous run stopped while applying changes (" + (prevState.applying.at || "?") + "); check the store, then clear with --clear-abort", { sticky: true });
    }
    if (prevState.sticky_abort && !dryRun) return await fail("mirroring is stopped by a previous abort (" + prevState.sticky_abort.reason + "); clear it with --clear-abort after review");
    {
      const torProblem = checkTor ? await checkTor(cfg) : await checkTorPath(cfg);
      if (torProblem) return await fail("Tor path check failed: " + torProblem);
    }
    // clock jump: more than a day past the expected next attempt means the clock moved; do not delete in this run
    const expected = prevState.last_attempt ? Date.parse(prevState.last_attempt) + (cfg.intervalHours + 24) * 3600000 : null;
    const clockJump = expected !== null && now.getTime() > expected + DAY;
    if (clockJump) log("mirror: clock moved forward unexpectedly since the last attempt; deletions are held back this run");

    // 1) trust gate
    const opDoc = await fetchDoc("/data/operator.json");
    const v = verifyOperatorDoc(opDoc, { expectedOnion: "http://" + cfg.onion });
    if (!v.ok) return await fail("operator binding does not verify");
    if (opDoc.paymentCode !== cfg.paymentCode) return await fail("the oracle is now signed by a DIFFERENT payment code than the pinned one");
    // 2) data
    const dojos = await fetchDoc("/data/dojos.json");
    if (!dojos || !Array.isArray(dojos.nodes)) return await fail("dojos.json is not a node list");
    const gen = typeof dojos.generated_at === "string" ? Date.parse(dojos.generated_at.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(dojos.generated_at) ? "" : "Z")) : NaN;
    if (!Number.isFinite(gen)) return await fail("dojos.json has no usable generated_at");
    if (gen > now.getTime() + DAY) return await fail("dojos.json is dated in the future");
    if (gen < now.getTime() - cfg.maxSnapshotAgeDays * DAY) return await fail("dojos.json is older than " + cfg.maxSnapshotAgeDays + " days");
    if (prevState.source_generated_at && gen < Date.parse(prevState.source_generated_at)) return await fail("dojos.json is older than the last snapshot applied (rollback refused)");

    const seed = seedNodes || (await readJSONStrict(path.join(dataDir, "seed.json"), { nodes: [] })).nodes || [];
    const records = await store.listSubmissions();
    const snapshot = JSON.stringify(records);
    ({ notificationAddresses: notifyAddrs } = await crypto());

    // 3) plan
    // Residual 1: on the first run (and the one-time --adopt run) seed the per-listing
    // block history from every block currently in the store, so a block a listing
    // already had cannot be replayed later as if it were new.
    if (!prevState.seenBlocks || adopt) {
      const seeded = { ...(prevState.seenBlocks || {}) };
      for (const r of records) {
        if (typeof r.signed !== "string" || !r.signed) continue;
        const h = blockHash(r.signed);
        const arr = seeded[r.id] || [];
        if (!arr.includes(h)) seeded[r.id] = [...arr, h].slice(-20);
      }
      prevState.seenBlocks = seeded;
      base.seenBlocks = seeded;
    }
    const checkedNodes = [];
    for (const n of dojos.nodes) checkedNodes.push(n && typeof n === "object" ? { ...n, _verified: verifyListing(n) } : n);
    const plan = planMirror({ oracleNodes: checkedNodes, records, seedNodes: seed, cfg, now, adopt,
      state: { window: prevState.window, deleteConfirm: prevState.deleteConfirm, seenBlocks: prevState.seenBlocks },
      verify: (n) => n._verified });
    if (clockJump) for (const a of plan.actions) if (a.type === "delete") { a.type = "keep"; a.why = "deletion held back after a clock jump"; }
    const counts = { add: 0, update: 0, restore: 0, hide: 0, delete: 0, adopt: 0, keep: 0, review: 0, unshadow: 0, rejected: plan.skipped.filter((s) => /signature|no signed|BIP47|payment code/.test(s.why)).length, skipped: plan.skipped.length };
    for (const a of plan.actions) counts[a.type] = (counts[a.type] || 0) + 1;
    log("mirror plan (" + (dryRun ? "dry run" : "apply") + (adopt ? ", adopt" : "") + "): " + plan.mirrored + " mirrored, " + plan.local + " local listing(s) untouched");
    for (const a of plan.actions) if (a.type === "add") log("  AUTO-ADD " + a.id + (dryRun ? " (planned, dry run)" : "") + ": new listing from " + cfg.label + ", check it");
    for (const a of plan.actions) log("  " + a.type.padEnd(7) + " " + a.id + (a.fields?.length ? "  [" + a.fields.join(",") + "]" : "") + (a.why ? "  " + a.why : ""));
    for (const s of plan.skipped) log("  skip    " + s.id + "  " + s.why);
    if (adopt) {
      const kept = plan.localKept || [];
      log("  adopt: " + kept.length + " local-only listing(s) the oracle does not list stay local and published" + (kept.length ? ": " + kept.join(", ") : ""));
    }
    if (plan.abort) return await fail("refusing to apply: " + plan.abort, { sticky: true });
    if (dryRun) { log("dry run: nothing written."); return { ok: true, dryRun, plan, counts }; }

    // 4) apply. Write ahead first: the window, the cap events, the rollback history
    // and an "applying" marker are persisted before the first store write, so a crash
    // mid-apply is seen by the next run, which stops with a sticky abort.
    const stamp = now.toISOString();
    const fresh = await store.listSubmissions();
    if (JSON.stringify(fresh) !== snapshot) return await fail("the store changed while the sync was planning; nothing applied");
    const seenBlocks = { ...(prevState.seenBlocks || {}) };
    const remember = (id, signed) => {
      if (typeof signed !== "string" || !signed) return;
      const h = blockHash(signed);
      const arr = seenBlocks[id] || [];
      if (!arr.includes(h)) seenBlocks[id] = [...arr, h].slice(-20);
    };
    for (const r of records) if (r.origin === "oracle" || r.source === "mirror") remember(r.id, r.signed);
    for (const a of plan.actions) if (a.node && (a.type === "add" || a.type === "update" || a.type === "restore")) remember(a.id, a.node.signed);
    const ahead = { ...base, ...plan.nextState, seenBlocks, applying: { at: stamp }, ok: base.ok };
    await writeJSONAtomic(statePath, ahead);

    const seedIdsForShadow = new Set(seed.map((n) => n && n.id).filter(Boolean));
    for (const a of plan.actions) {
      try {
        const rec = (await store.getSubmission?.(a.id)) ?? fresh.find((r) => r.id === a.id);
        if (a.type === "add") {
          const n = a.node;
          await store.putSubmission({ id: n.id, network: n.network, ...cleanMeta(n), status: "approved", paymentCodes: [n.signerCode],
            payload: n.payload, signed: n.signed, origin: "oracle", source: "mirror", created_at: stamp, updated_at: stamp });
        } else if (a.type === "update" || a.type === "restore") {
          const n = a.node, meta = cleanMeta(n);
          // K1: an upstream paynym is published only if it is exactly the one already stored on this record.
          if (n.paynym != null && !(typeof rec.paynym === "string" && rec.paynym === n.paynym)) meta.paynym = null;
          else meta.paynym = rec.paynym ?? null;
          const next = { ...rec, ...meta, network: n.network, payload: n.payload, signed: n.signed, origin: "oracle", status: "approved", updated_at: stamp };
          // paymentCodes are never changed from upstream data
          delete next.mirror;
          await store.putSubmission(next);
        } else if (a.type === "review") {
          await store.putSubmission({ ...rec, status: "pending", updated_at: stamp,
            mirror: { ...(rec.mirror || {}), review: { at: stamp, reason: a.why } } });
        } else if (a.type === "adopt") {
          await store.putSubmission({ ...rec, origin: "oracle" });
        } else if (a.type === "unshadow") {
          if (rec?.mirror?.shadow) await store.deleteSubmission(a.id);
        } else if (a.type === "hide" && a.shadow) {
          const sd = (plan.shadowSeeds || []).find((x) => x.id === a.id) || {};
          const baseRec = rec || { id: sd.id, network: sd.network, name: sd.name || sd.id, paymentCodes: [sd.paymentCode],
            paynym: sd.paynym ?? null, jurisdiction: sd.jurisdiction ?? null, country: sd.country ?? null, hardware: sd.hardware ?? null,
            payload: sd.payload, signed: sd.signed, source: "seed-shadow", created_at: stamp };
          await store.putSubmission({ ...baseRec, origin: "local", status: "rejected", updated_at: stamp,
            mirror: { hidden_at: stamp, shadow: true, reason: "seed anchor replaced by " + cfg.label } });
        } else if (a.type === "hide") {
          if (rec.origin === "local" && !seedIdsForShadow.has(a.id)) throw new Error("refusing to hide a local listing");
          const shadow = seedIdsForShadow.has(a.id) ? { shadow: true } : {};
          await store.putSubmission({ ...rec, origin: "oracle", status: "rejected", updated_at: stamp, mirror: { hidden_at: stamp, ...shadow, reason: "no longer listed by " + cfg.label } });
        } else if (a.type === "delete") {
          if (rec?.origin === "local") throw new Error("refusing to delete a local listing");
          await store.deleteSubmission(a.id);
        }
      } catch (e) { counts.errors = (counts.errors || 0) + 1; log("  ! " + a.type + " " + a.id + " failed: " + e.message); }
    }
    const ok = !counts.errors;
    const done = { ...ahead, ok, error: ok ? null : counts.errors + " change(s) failed; the store may be partly updated",
      last_success: ok ? stamp : base.last_success, source_generated_at: ok ? new Date(gen).toISOString() : base.source_generated_at,
      counts, mirrored: plan.mirrored, added_since_last_run: counts.add, insecure_tor: cfg.insecureTor || undefined,
      sticky_abort: ok ? null : { at: stamp, reason: counts.errors + " change(s) failed while applying" } };
    delete done.applying;
    await writeStatus(done);
    log("mirror: " + (ok ? "done" : "partly applied, stopped") + " - " + JSON.stringify(counts));
    return { ok, dryRun, plan, counts, error: done.error || undefined };
  } catch (e) {
    return await fail(e.message);
  } finally {
    if (release) { locked = false; await release(); }
  }
}

/** Read server/data/mirror.json (or MIRROR_CONFIG). Returns null when mirroring is not configured. Throws on permission or JSON errors. */
export async function loadConfigFile(file = process.env.MIRROR_CONFIG || path.join(SERVER_DIR(), "mirror.json")) {
  let st;
  try { st = await stat(file); } catch (e) { if (e.code === "ENOENT") return null; throw new Error("mirror config unreadable (" + e.code + ")"); }
  if (st.mode & 0o077) throw new Error("mirror config is readable by group or others; chmod 600 it");
  return await readJSONStrict(file, null);
}

export async function readState(serverDir = SERVER_DIR()) { return (await readJSONStrict(path.join(serverDir, STATE_FILE), {})) || {}; }
export async function clearAbort(serverDir = SERVER_DIR(), dataDir = DATA_DIR()) {
  const release = await acquireLock(serverDir);
  try { return await clearAbortLocked(serverDir, dataDir); } finally { await release(); }
}
async function clearAbortLocked(serverDir, dataDir) {
  let st;
  try { st = await readState(serverDir); }
  catch (e) {
    // The corrupt file is kept aside for inspection; a fresh state starts with no abort.
    await rename(path.join(serverDir, STATE_FILE), path.join(serverDir, STATE_FILE + ".corrupt-" + Date.now()));
    st = {};
  }
  delete st.sticky_abort;
  delete st.applying;
  await writeJSONAtomic(path.join(serverDir, STATE_FILE), st);
  await writeJSONAtomic(path.join(dataDir, STATUS_FILE), publicStatus({ ...st, ok: true }), 0o644);
}

/**
 * Milliseconds until the next sync: the interval after the last success, never
 * sooner than an hour after the last attempt (so a dead oracle is not hammered),
 * plus a random delay so instances do not poll in step. Clamped to setTimeout's limit.
 */
export function nextRunDelayMs(cfgRaw, status = {}, now = Date.now(), rand = Math.random) {
  const cfg = parseConfig(cfgRaw);
  const at = (iso) => (iso && Date.parse(iso)) || 0;
  const due = Math.max(at(status.last_success) + cfg.intervalHours * 3600000, at(status.last_attempt) + 3600000);
  const d = Math.max(0, due - now) + Math.floor(rand() * cfg.jitterMinutes * 60000) + 60000;
  return Math.min(d, 2 ** 31 - 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.umask(0o077);
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  if (argv.includes("--clear-abort")) { await clearAbort(); console.error("sticky abort cleared"); process.exit(0); }
  const apply = (argv.includes("--apply") || argv.includes("--adopt")) && !argv.includes("--dry-run");
  if (apply) {
    let active = "";
    try { active = execFileSync("systemctl", ["is-active", "dojobay-server.service"], { encoding: "utf8" }).trim(); }
    catch (e) { active = (e.stdout || "").trim(); }
    if (active === "active" && !argv.includes("--force-running")) {
      console.error("REFUSING: dojobay-server.service is running. The store is held in memory by the server and would overwrite\n" +
        "this edit. Stop it first (or let the server's own daily sync do this), then start it again and run build-public.");
      process.exit(2);
    }
  } else if (!argv.includes("--dry-run")) console.error("(no --apply given: running as a dry run)");
  let raw;
  try { raw = await loadConfigFile(arg("--config") || undefined); }
  catch (e) { console.error("[mirror] config unreadable: " + e.message); process.exit(1); }
  if (!raw) { console.error("no mirror config found (server/data/mirror.json); see deploy/mirror.json.example"); process.exit(1); }
  if (raw.adoptLegacy && !argv.includes("--adopt")) console.error("note: adoptLegacy only applies to a one-time --adopt run; remove it from the config afterwards");
  const r = await mirrorSync({ config: raw, dryRun: !apply, adopt: argv.includes("--adopt") });
  if (apply && r.ok) console.error("Now run: node server/build-public.mjs");
  process.exit(r.ok ? 0 : 1);
}
