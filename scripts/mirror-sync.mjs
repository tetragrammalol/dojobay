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
import { readFile, writeFile, rename, mkdir, open, stat, unlink } from "node:fs/promises";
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
const pairingKey = (n) => {
  const u = n?.payload?.pairing?.url;
  return typeof u === "string" && u ? u.trim().toLowerCase().replace(/\/+$/, "") : null;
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
  if (cfg.adoptLegacy) {
    const codes = new Set(rec.paymentCodes || []);
    const hit = validNodes.some((n) => n.id === rec.id || (n.signerCode && codes.has(n.signerCode)));
    if (hit) return { origin: "oracle", inferred: true };
  }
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
export function planMirror({ oracleNodes, records, seedNodes = [], cfg, now = new Date(), verify, adopt = false, state = /** @type {any} */ ({}) }) {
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
      : !pairingKey(n) ? "no pairing url"
      : typeof n.paymentCode !== "string" || !PAYCODE.test(n.paymentCode) ? "no valid payment code"
      : metadataProblem(n);
    if (why) { if (n && typeof n.id === "string") listedButInvalid.add(n.id); skipped.push({ id: (n && n.id) ?? "?", why }); continue; }
    if (seedIds.has(n.id)) { listedButInvalid.add(n.id); skipped.push({ id: n.id, why: "uses the seed anchor's id; never taken from the oracle" }); continue; }
    const v = verify(n);
    if (!v.ok) { listedButInvalid.add(n.id); skipped.push({ id: n.id, why: "signature rejected: " + v.error }); continue; }
    valid.set(n.id, { ...n, signerCode: v.signerCode || n.paymentCode, signerAddress: v.address || null });
  }
  // A signed block transplanted from another listing: the same pairing URL under a different id.
  const oracleUrlIds = new Map();
  for (const n of valid.values()) oracleUrlIds.set(pairingKey(n), [...(oracleUrlIds.get(pairingKey(n)) || []), n.id]);

  // 2) apply the oracle's view to oracle-origin records; never touch local ones
  const originOfRec = new Map();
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
      if (seedUrls.has(pairingKey(n)) && keptSeedIds.size) { skipped.push({ id: n.id, why: "same Dojo as the local anchor (kept by localIds)" }); continue; }
      const dup = (pairOwner.get(pairingKey(n)) || []).find((id) => id !== n.id);
      if (dup && originOfRec.get(dup)?.origin === "local") { skipped.push({ id: n.id, why: "same Dojo as local listing " + dup }); continue; }
      actions.push({ type: "add", id: n.id, node: n });
      continue;
    }
    const o = originOfRec.get(rec.id);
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
    if (o.origin !== "oracle" || valid.has(rec.id) || listedButInvalid.has(rec.id)) continue;
    const hiddenAt = rec.mirror?.hidden_at ? Date.parse(rec.mirror.hidden_at) : NaN;
    if (rec.status === "rejected" && !Number.isFinite(hiddenAt)) { skipped.push({ id: rec.id, why: "rejected by a moderator; left alone" }); continue; }
    if (rec.mirror?.shadow || (seedIds.has(rec.id) && !cfg.localIds.includes(rec.id))) {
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
    if (rec) continue;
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
  return { actions, skipped, abort, local: records.length - mirroredRecs.length, mirrored: mirroredRecs.length, shadowSeeds: [...shadowSeeds.values()],
    nextState, tally: { adds, pairing, hides, deletes, reviews } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Tor path hardening -------------------------------------------------------
/**
 * Optional checks that the SOCKS endpoint we talk to really is Tor:
 *   torSocksPath: connect through a unix SOCKS socket (only tor and its group can reach it)
 *   torControl:   { port|socket, cookieFile|password } ask Tor's control port for bootstrap-phase=100
 * Returns null when fine, or a reason to refuse the run.
 */
export async function checkTorPath(cfg, { torCfg = probeCfg() } = {}) {
  const tc = cfg.torControl;
  if (!tc) return null;
  return await new Promise((resolve) => {
    const s = tc.socket ? net.connect(tc.socket) : net.connect(+tc.port || 9051, tc.host || "127.0.0.1");
    let buf = "", stage = 0, auth = "";
    const done = (v) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done("Tor control port did not answer"), 10000);
    s.on("error", (e) => done("Tor control port: " + ((/** @type {any} */ (e)).code || e.message)));
    s.on("connect", async () => {
      try {
        if (tc.cookieFile) auth = "AUTHENTICATE " + (await readFile(tc.cookieFile)).toString("hex") + "\r\n";
        else if (tc.password) auth = "AUTHENTICATE \"" + String(tc.password).replace(/["\\]/g, "") + "\"\r\n";
        else auth = "AUTHENTICATE\r\n";
        s.write(auth);
      } catch (e) { done("Tor control cookie unreadable (" + (e.code || e.message) + ")"); }
    });
    s.on("data", (d) => {
      buf += d.toString("utf8");
      if (!buf.endsWith("\r\n")) return;
      if (stage === 0) {
        if (!/^250/m.test(buf)) return done("Tor control port refused authentication");
        stage = 1; buf = ""; s.write("GETINFO status/bootstrap-phase\r\n");
      } else {
        const ok = /BOOTSTRAP PROGRESS=100/.test(buf);
        done(ok ? null : "Tor has not bootstrapped to 100%");
      }
    });
  });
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
  try { await h.writeFile(JSON.stringify(obj, null, 2) + "\n"); await h.sync(); } finally { await h.close(); }
  await rename(tmp, file);
  try { const d = await open(path.dirname(file), "r"); try { await d.sync(); } finally { await d.close(); } } catch { /* best effort */ }
}
/** Read JSON. Missing file -> fallback; unreadable or malformed -> throws (never silently "absent"). */
const readJSONStrict = async (p, fb) => {
  let text;
  try { text = await readFile(p, "utf8"); }
  catch (e) { const code = (/** @type {any} */ (e)).code; if (code === "ENOENT") return fb; const err = Object.assign(new Error("cannot read " + path.basename(p) + " (" + code + ")"), { code }); throw err; }
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error(path.basename(p) + " is not valid JSON"), { code: "EBADJSON" }); }
};

/** Cross-process lock shared by the backend and the command line. */
async function acquireLock(dir) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, LOCK_FILE);
  for (let i = 0; i < 2; i++) {
    try { const h = await open(file, "wx", 0o600); await h.writeFile(String(process.pid)); await h.close(); return async () => { await unlink(file).catch(() => {}); }; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = +(await readFile(file, "utf8").catch(() => "0"));
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch { alive = false; }
      const age = Date.now() - (await stat(file).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
      if (alive && age < 3600000) throw new Error("another mirror sync holds " + LOCK_FILE);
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
 *   fetchDoc?: (p: string) => Promise<any>, fetchCodes?: (nym: string) => Promise<any[]>,
 *   store?: any, seedNodes?: any[], dataDir?: string, serverDir?: string, checkTor?: ((cfg: any) => Promise<string|null>) | null }} [opts]
 * @returns {Promise<{ok:boolean, dryRun:boolean, plan:any, counts:any, error?:string}>}
 */
export async function mirrorSync({
  config, dryRun = false, adopt = false, log = console.error, now = new Date(),
  fetchDoc, store, seedNodes, dataDir = DATA_DIR(), serverDir = SERVER_DIR(), checkTor = null,
} = {}) {
  const cfg = parseConfig(config);
  const { verifySignedPayload, canonicalPairing, verifyOperatorDoc, notificationAddresses, parseSignedBlock } = await import("../server/crypto.ts");
  store = store || (await import("../server/store.ts")).store;
  const usingRealFetch = !fetchDoc;
  fetchDoc = fetchDoc || ((p) => fetchOracleJSON(cfg, p, { log }));
  const statusPath = path.join(dataDir, STATUS_FILE);
  const statePath = path.join(serverDir, STATE_FILE);
  let release = null;
  let prevState = {};
  const writeStatus = async (st) => {
    await writeJSONAtomic(statePath, st);
    await writeJSONAtomic(statusPath, publicStatus(st), 0o644);
  };
  try {
    prevState = (await readJSONStrict(statePath, null)) || {};
    if (!prevState.source_generated_at) {
      // upgrade from the earlier public status, which carried the private fields
      const old = await readJSONStrict(statusPath, {});
      if (old.source_generated_at) prevState.source_generated_at = old.source_generated_at;
      if (old.last_success && !prevState.last_success) prevState.last_success = old.last_success;
      if (old.last_attempt && !prevState.last_attempt) prevState.last_attempt = old.last_attempt;
    }
  } catch (e) { log("mirror: state unreadable: " + e.message); }
  const base = { enabled: true, label: cfg.label, last_attempt: now.toISOString(), last_success: prevState.last_success || null,
    source_generated_at: prevState.source_generated_at || null, window: prevState.window, deleteConfirm: prevState.deleteConfirm,
    sticky_abort: prevState.sticky_abort || null };
  const fail = async (message, { sticky = false } = {}) => {
    log("mirror: FAILED - " + message);
    if (!dryRun) await writeStatus({ ...base, ok: false, error: message, counts: prevState.counts || null,
      sticky_abort: sticky ? { at: now.toISOString(), reason: message } : base.sticky_abort }).catch((e) => log("mirror: could not write status: " + e.message));
    return { ok: false, dryRun, plan: null, counts: null, error: message };
  };
  try {
    if (!dryRun) release = await acquireLock(serverDir);
    if (prevState.sticky_abort && !dryRun) return await fail("mirroring is stopped by a previous abort (" + prevState.sticky_abort.reason + "); clear it with --clear-abort after review");
    if (usingRealFetch || checkTor) {
      const torProblem = await (checkTor ? checkTor(cfg) : checkTorPath(cfg));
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
    // C1: bind the signature to the listing's own payment code.
    const verify = (n) => {
      const parsed = parseSignedBlock(n.signed);
      if (!parsed) return { ok: false, error: "unrecognised signed message format" };
      // Some genuine blocks carry no BIP47 line. They are still bound, because
      // the signature must come from the notification address of the listing's
      // own paymentCode (expectedAddress below). A line that is present must
      // equal that code.
      if (parsed.paymentCode && parsed.paymentCode !== n.paymentCode) return { ok: false, error: "BIP47 line does not match the listing's payment code" };
      const r = verifySignedPayload({
        signedText: n.signed, expectedMessage: canonicalPairing(n.payload),
        expectedAddress: notificationAddresses(n.paymentCode),
        network: n.network === "testnet" ? "testnet" : "bitcoin",
      });
      return r.ok ? { ok: true, signerCode: parsed.paymentCode || n.paymentCode, address: parsed.address } : { ok: false, error: r.error };
    };
    ({ notificationAddresses: notifyAddrs } = await import("../server/crypto.ts"));
    // 3) plan
    const plan = planMirror({ oracleNodes: dojos.nodes, records, seedNodes: seed, cfg, now, adopt,
      state: { window: prevState.window, deleteConfirm: prevState.deleteConfirm },
      verify: (n) => (n.signed ? verify(n) : { ok: false, error: "no signed pairing block" }) });
    if (clockJump) for (const a of plan.actions) if (a.type === "delete") { a.type = "keep"; a.why = "deletion held back after a clock jump"; }
    const counts = { add: 0, update: 0, restore: 0, hide: 0, delete: 0, adopt: 0, keep: 0, review: 0, rejected: plan.skipped.filter((s) => /signature|no signed|BIP47|payment code/.test(s.why)).length, skipped: plan.skipped.length };
    for (const a of plan.actions) counts[a.type]++;
    log("mirror plan (" + (dryRun ? "dry run" : "apply") + "): " + plan.mirrored + " mirrored, " + plan.local + " local listing(s) untouched");
    for (const a of plan.actions) log("  " + a.type.padEnd(7) + " " + a.id + (a.fields?.length ? "  [" + a.fields.join(",") + "]" : "") + (a.why ? "  " + a.why : ""));
    for (const s of plan.skipped) log("  skip    " + s.id + "  " + s.why);
    if (plan.abort) return await fail("refusing to apply: " + plan.abort, { sticky: true });
    if (dryRun) { log("dry run: nothing written."); return { ok: true, dryRun, plan, counts }; }

    // 4) apply: build the new records in memory, then write. Re-read first so a concurrent owner edit is not lost.
    const stamp = now.toISOString();
    const fresh = await store.listSubmissions();
    if (JSON.stringify(fresh) !== snapshot) return await fail("the store changed while the sync was planning; nothing applied");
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
          const next = { ...rec, ...meta, network: n.network, payload: n.payload, signed: n.signed, origin: "oracle", status: "approved", updated_at: stamp };
          // paymentCodes are never changed from upstream data
          delete next.mirror;
          await store.putSubmission(next);
        } else if (a.type === "review") {
          await store.putSubmission({ ...rec, status: "pending", updated_at: stamp,
            mirror: { ...(rec.mirror || {}), review: { at: stamp, reason: a.why } } });
        } else if (a.type === "adopt") {
          await store.putSubmission({ ...rec, origin: "oracle" });
        } else if (a.type === "hide" && a.shadow) {
          const sd = (plan.shadowSeeds || []).find((x) => x.id === a.id) || {};
          const baseRec = rec || { id: sd.id, network: sd.network, name: sd.name || sd.id, paymentCodes: [sd.paymentCode],
            paynym: sd.paynym ?? null, jurisdiction: sd.jurisdiction ?? null, country: sd.country ?? null, hardware: sd.hardware ?? null,
            payload: sd.payload, signed: sd.signed, source: "seed-shadow", created_at: stamp };
          await store.putSubmission({ ...baseRec, origin: "local", status: "rejected", updated_at: stamp,
            mirror: { hidden_at: stamp, shadow: true, reason: "seed anchor replaced by " + cfg.label } });
        } else if (a.type === "hide") {
          const shadow = seedIdsForShadow.has(a.id) ? { shadow: true } : {};
          await store.putSubmission({ ...rec, origin: "oracle", status: "rejected", updated_at: stamp, mirror: { hidden_at: stamp, ...shadow, reason: "no longer listed by " + cfg.label } });
        } else if (a.type === "delete") {
          await store.deleteSubmission(a.id);
        }
      } catch (e) { counts.errors = (counts.errors || 0) + 1; log("  ! " + a.type + " " + a.id + " failed: " + e.message); }
    }
    const ok = !counts.errors;
    await writeStatus({ ...base, ...plan.nextState, ok, error: ok ? null : counts.errors + " change(s) failed",
      last_success: ok ? stamp : base.last_success, source_generated_at: ok ? new Date(gen).toISOString() : base.source_generated_at,
      counts, mirrored: plan.mirrored, sticky_abort: null });
    log("mirror: done - " + JSON.stringify(counts));
    return { ok, dryRun, plan, counts };
  } catch (e) {
    return await fail(e.message);
  } finally {
    if (release) await release();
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
  const st = await readState(serverDir);
  delete st.sticky_abort;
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
