#!/usr/bin/env node
// Mirror an upstream Dojo Bay (the "oracle") into this instance. The oracle is
// the primary source: its listings are followed exactly, and listings this
// instance keeps for itself are only those named in localIds / localCodes.
//
//   node scripts/mirror-sync.mjs [--dry-run] [--apply] [--force] [--config <file>]
//
// What it does, in order:
//   1. Fetches the oracle's data/operator.json over Tor and checks that it is
//      signed for the oracle's onion by the payment code PINNED in the config.
//      Nothing is read further from an instance that does not pass.
//   2. Fetches data/dojos.json and verifies every listing's signed pairing
//      block offline, exactly as bootstrap-import does. A listing that does not
//      verify is never applied.
//   3. Plans the difference against the store and, unless this is a dry run,
//      applies it: adds, updates, and removals with a grace period.
//
// Only records whose provenance is "oracle" are ever changed. A record carries
// origin: "oracle" | "local". Listings without a marker are local, except those
// that arrived from the oracle through bootstrap-import (recognised by their
// source), or that the config adopts (adoptLegacy / adoptIds). The seed anchor
// is not a store record. While mirroring, a seed node the oracle does not list
// under its own id is covered by a hidden store record with the same id (a
// "shadow"), which build-public lets stand in front of the seed, so the page
// shows the oracle's view only. A shadow is never deleted, so the seed cannot
// come back later. List the seed id in localIds to keep the anchor instead.
//
// Removal is a hide, then a delete: an oracle listing that disappears is set to
// "rejected" (never published) and stamped mirror.hidden_at; it is deleted
// graceDays later, and restored if the oracle lists it again meanwhile. A
// listing a moderator rejected by hand is left alone.
//
// Run from the backend (daily, jittered; see server/index.ts) or by hand.
// --apply from the command line refuses while dojobay-server.service is up,
// because store.ts holds the store in memory as a single writer.
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { httpOverTor, probeCfg } from "./update.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = () => process.env.PUBLIC_DATA_DIR || path.join(ROOT, "data");
const SERVER_DIR = () => process.env.SERVER_DATA_DIR || path.join(ROOT, "server", "data");
export const STATUS_FILE = "mirror-status.json";

/** The listing fields the oracle is authoritative for. Probe results are not mirrored: each instance measures for itself. */
export const MIRRORED_FIELDS = ["name", "network", "paynym", "jurisdiction", "country", "hardware", "payload", "signed"];
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const ONION = /^[a-z2-7]{56}\.onion$/;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const pairingKey = (n) => {
  const u = n?.payload?.pairing?.url;
  return typeof u === "string" && u ? u.trim().toLowerCase().replace(/\/+$/, "") : null;
};

/** Validate and default the config (server/data/mirror.json). */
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
    label: String(c.label || "the oracle"),
    graceDays: Number.isFinite(+c.graceDays) && +c.graceDays >= 0 ? +c.graceDays : 14,
    maxRemovePct: Number.isFinite(+c.maxRemovePct) ? +c.maxRemovePct : 30,
    adoptLegacy: c.adoptLegacy === true, adoptIds: list(c.adoptIds),
    localIds: list(c.localIds), localCodes: list(c.localCodes),
    timeoutMs: +c.timeoutMs > 0 ? +c.timeoutMs : 60000,
    retries: Number.isInteger(+c.retries) && +c.retries >= 0 ? +c.retries : 3,
    retryDelayMs: +c.retryDelayMs >= 0 ? +c.retryDelayMs : 30000,
    intervalHours: +c.intervalHours > 0 ? +c.intervalHours : 24,
    jitterMinutes: +c.jitterMinutes >= 0 ? +c.jitterMinutes : 120,
  };
}

/**
 * Whose listing is this record? Returns { origin, inferred }. inferred means the
 * record carried no marker and the sync is deciding, so the plan stamps it.
 */
export function originOf(rec, cfg, oracleNodes = []) {
  if (cfg.localIds.includes(rec.id)) return { origin: "local", inferred: rec.origin !== "local" };
  if ((rec.paymentCodes || []).some((c) => cfg.localCodes.includes(c))) return { origin: "local", inferred: rec.origin !== "local" };
  if (rec.origin === "oracle" || rec.origin === "local") return { origin: rec.origin, inferred: false };
  if (typeof rec.source === "string" && rec.source.startsWith("bootstrap-import:")
      && rec.source.slice("bootstrap-import:".length).includes(cfg.onion)) return { origin: "oracle", inferred: true };
  if (cfg.adoptIds.includes(rec.id)) return { origin: "oracle", inferred: true };
  if (cfg.adoptLegacy) {
    const key = pairingKey(rec);
    const codes = new Set(rec.paymentCodes || []);
    const hit = oracleNodes.some((n) => n.id === rec.id || (key && pairingKey(n) === key)
      || (n.paymentCode && codes.has(n.paymentCode)));
    if (hit) return { origin: "oracle", inferred: true };
  }
  return { origin: "local", inferred: false };
}

/**
 * The merge, as a pure function. No I/O, so every rule below is tested directly.
 *   oracleNodes  the nodes of the oracle's dojos.json
 *   records      the store's submissions
 *   seedNodes    the local anchor(s); seed.json itself is never written, but unless kept by localIds an
 *                anchor the oracle does not list under its own id is hidden behind a shadow record
 *   verify(node) -> { ok, error }  the listing's signature check
 * Returns { actions, skipped, abort } where each action is
 *   { type: add|update|restore|hide|delete|adopt|keep, id, fields?, why? }.
 */
export function planMirror({ oracleNodes, records, seedNodes = [], cfg, now = new Date(), verify }) {
  const actions = [], skipped = [];
  const byId = new Map(records.map((r) => [r.id, r]));
  const seedIds = new Set(seedNodes.map((n) => n.id));
  const urlOwner = new Map(records.map((r) => [pairingKey(r), r.id]).filter(([k]) => k));

  // 1) which oracle listings can be believed
  const valid = new Map(), listedButInvalid = new Set();
  for (const n of oracleNodes) {
    const why = !n || typeof n !== "object" ? "not an object"
      : !SAFE_ID.test(String(n.id || "")) ? "unsafe id"
      : n.network !== "mainnet" && n.network !== "testnet" ? "unknown network"
      : !pairingKey(n) ? "no pairing url"
      : null;
    if (why) { if (n && n.id) listedButInvalid.add(n.id); skipped.push({ id: n?.id ?? "?", why }); continue; }
    const v = verify(n);
    if (!v.ok) { listedButInvalid.add(n.id); skipped.push({ id: n.id, why: "signature rejected: " + v.error }); continue; }
    valid.set(n.id, n);
  }

  // A seed node kept on purpose (its id is in localIds) still shields its Dojo.
  const keptSeeds = seedNodes.filter((n) => n && cfg.localIds.includes(n.id));
  const keptSeedIds = new Set(keptSeeds.map((n) => n.id));
  const keptSeedUrls = new Set(keptSeeds.map(pairingKey).filter(Boolean));

  // 2) apply the oracle's view to oracle-origin records; never touch local ones
  const originOfRec = new Map();
  for (const r of records) originOfRec.set(r.id, originOf(r, cfg, oracleNodes));
  for (const n of valid.values()) {
    if (keptSeedIds.has(n.id) || keptSeedUrls.has(pairingKey(n))) { skipped.push({ id: n.id, why: "same Dojo as the local anchor (kept by localIds)" }); continue; }
    const rec = byId.get(n.id);
    if (!rec) {
      const dup = urlOwner.get(pairingKey(n));
      if (dup && originOfRec.get(dup).origin === "local") { skipped.push({ id: n.id, why: "same Dojo as local listing " + dup }); continue; }
      actions.push({ type: "add", id: n.id, node: n });
      continue;
    }
    const o = originOfRec.get(rec.id);
    if (o.origin === "local") { skipped.push({ id: n.id, why: "local listing with the same id; left alone" }); continue; }
    const hiddenByUs = rec.status === "rejected" && rec.mirror?.hidden_at;
    if (rec.status === "rejected" && !hiddenByUs) { skipped.push({ id: n.id, why: "rejected by a moderator; left alone" }); continue; }
    const changed = MIRRORED_FIELDS.filter((f) => !same(rec[f], n[f] ?? null));
    if (hiddenByUs) actions.push({ type: "restore", id: n.id, node: n, fields: changed });
    else if (changed.length || rec.status !== "approved") actions.push({ type: "update", id: n.id, node: n, fields: changed, approve: rec.status !== "approved" });
    else if (o.inferred) actions.push({ type: "adopt", id: n.id });
  }

  // 3) removals: oracle-origin records the oracle no longer lists
  const graceMs = cfg.graceDays * 86400000;
  for (const rec of records) {
    const o = originOfRec.get(rec.id);
    if (o.origin !== "oracle" || valid.has(rec.id) || listedButInvalid.has(rec.id)) continue;
    const hiddenAt = rec.mirror?.hidden_at ? Date.parse(rec.mirror.hidden_at) : NaN;
    if (rec.status === "rejected" && !Number.isFinite(hiddenAt)) { skipped.push({ id: rec.id, why: "rejected by a moderator; left alone" }); continue; }
    // A store record that shares the seed anchor's id stands in front of the seed.
    // Deleting it would bring the seed back, so once hidden it stays hidden.
    const coversSeed = seedIds.has(rec.id) && !cfg.localIds.includes(rec.id);
    if (!Number.isFinite(hiddenAt)) actions.push({ type: "hide", id: rec.id, graceDays: cfg.graceDays });
    else if (coversSeed || rec.mirror?.shadow) actions.push({ type: "keep", id: rec.id, why: "seed anchor stays hidden" });
    else if (now.getTime() - hiddenAt >= graceMs) actions.push({ type: "delete", id: rec.id });
    else actions.push({ type: "keep", id: rec.id, why: "in grace until " + new Date(hiddenAt + graceMs).toISOString().slice(0, 10) });
  }

  // 3b) the seed anchor: unless kept by localIds, a seed node the oracle does not
  // list under its own id is covered by a hidden shadow record, so our own
  // duplicate (or any anchor the oracle does not carry) leaves the page.
  const shadowSeeds = new Map();
  for (const sd of seedNodes) {
    if (!sd || !sd.id || keptSeedIds.has(sd.id) || valid.has(sd.id)) continue;
    const rec = byId.get(sd.id);
    if (rec) continue;   // a store record with the seed's id is handled by the removal rules above
    if (!(sd.paymentCode && typeof sd.signed === "string" && sd.signed)) { skipped.push({ id: sd.id, why: "seed anchor cannot be shadowed (no payment code or signature)" }); continue; }
    shadowSeeds.set(sd.id, sd);
    actions.push({ type: "hide", id: sd.id, shadow: true, graceDays: null, why: "seed anchor not listed by the oracle under this id" });
  }

  // 4) refuse implausible runs: an empty or truncated oracle must not empty the directory
  let abort = null;
  const mirrored = records.filter((r) => originOfRec.get(r.id).origin === "oracle").length;
  const hides = actions.filter((a) => a.type === "hide" && !a.shadow).length;
  if (!valid.size) abort = "the oracle published no listing that verifies";
  else if (hides > Math.max(2, Math.ceil(mirrored * cfg.maxRemovePct / 100))) {
    abort = "would hide " + hides + " of " + mirrored + " mirrored listings (limit " + cfg.maxRemovePct + "%); use --force if this is intended";
  }
  return { actions, skipped, abort, local: records.length - mirrored, mirrored, shadowSeeds: [...shadowSeeds.values()] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      const res = await httpOverTor(torCfg, cfg.onion, 80, req, cfg.timeoutMs);
      if (res.status !== 200) throw new Error("HTTP " + (res.status || "no response"));
      return JSON.parse(res.body);
    } catch (e) {
      last = e;
      log("  fetch " + urlPath + " failed (attempt " + (attempt + 1) + "/" + (cfg.retries + 1) + "): " + e.message);
      if (attempt < cfg.retries) await wait(cfg.retryDelayMs * (attempt + 1));
    }
  }
  throw new Error(urlPath + ": " + last.message);
}

async function writeJSONAtomic(file, obj) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(obj, null, 2) + "\n");
  await rename(tmp, file);
}
const readJSON = async (p, fb) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return fb; } };

/**
 * One sync run. Fetchers, the store and the clock are injectable for the tests.
 * @param {{ config?: any, dryRun?: boolean, force?: boolean, log?: (...a: any[]) => void, now?: Date,
 *   fetchDoc?: (p: string) => Promise<any>, fetchCodes?: (nym: string) => Promise<any[]>,
 *   store?: any, seedNodes?: any[], dataDir?: string }} [opts]
 * @returns {Promise<{ok:boolean, dryRun:boolean, plan:any, counts:any, error?:string}>}
 */
export async function mirrorSync({
  config, dryRun = false, force = false, log = console.error, now = new Date(),
  fetchDoc, fetchCodes, store, seedNodes, dataDir = DATA_DIR(),
} = {}) {
  const cfg = parseConfig(config);
  const { verifySignedPayload, canonicalPairing, verifyOperatorDoc } = await import("../server/crypto.ts");
  store = store || (await import("../server/store.ts")).store;
  fetchDoc = fetchDoc || ((p) => fetchOracleJSON(cfg, p, { log }));
  fetchCodes = fetchCodes || (async (nym) => (await import("../server/paynym.mjs")).fetchNymCodes(nym));
  const statusPath = path.join(dataDir, STATUS_FILE);
  const prev = await readJSON(statusPath, {});
  const base = { enabled: true, label: cfg.label, last_attempt: now.toISOString(), last_success: prev.last_success || null,
    source_generated_at: prev.source_generated_at || null };
  const fail = async (message) => {
    log("mirror: FAILED - " + message);
    if (!dryRun) await writeJSONAtomic(statusPath, { ...base, ok: false, error: message, counts: prev.counts || null });
    return { ok: false, dryRun, plan: null, counts: null, error: message };
  };
  try {
    // 1) trust gate
    const opDoc = await fetchDoc("/data/operator.json");
    const v = verifyOperatorDoc(opDoc, { expectedOnion: "http://" + cfg.onion });
    if (!v.ok) return await fail("operator binding does not verify (" + v.error + ")");
    if (opDoc.paymentCode !== cfg.paymentCode) return await fail("the oracle is now signed by a DIFFERENT payment code than the pinned one");
    // 2) data
    const dojos = await fetchDoc("/data/dojos.json");
    if (!dojos || !Array.isArray(dojos.nodes)) return await fail("dojos.json is not a node list");
    const seed = seedNodes || (await readJSON(path.join(dataDir, "seed.json"), { nodes: [] })).nodes || [];
    const records = await store.listSubmissions();
    const verify = (n) => verifySignedPayload({
      signedText: n.signed, expectedMessage: canonicalPairing(n.payload),
      network: n.network === "testnet" ? "testnet" : "bitcoin",
    });
    // 3) plan
    const plan = planMirror({ oracleNodes: dojos.nodes, records, seedNodes: seed, cfg, now, verify: (n) => (n.signed ? verify(n) : { ok: false, error: "no signed pairing block" }) });
    const counts = { add: 0, update: 0, restore: 0, hide: 0, delete: 0, adopt: 0, keep: 0, rejected: plan.skipped.filter((s) => /signature|no signed/.test(s.why)).length, skipped: plan.skipped.length };
    for (const a of plan.actions) counts[a.type]++;
    log("mirror plan (" + (dryRun ? "dry run" : "apply") + "): " + plan.mirrored + " mirrored, " + plan.local + " local listing(s) untouched");
    for (const a of plan.actions) log("  " + a.type.padEnd(7) + " " + a.id + (a.fields?.length ? "  [" + a.fields.join(",") + "]" : "") + (a.why ? "  " + a.why : ""));
    for (const s of plan.skipped) log("  skip    " + s.id + "  " + s.why);
    if (plan.abort && !force) return await fail("refusing to apply: " + plan.abort);
    if (dryRun) { log("dry run: nothing written."); return { ok: true, dryRun, plan, counts }; }

    // 4) apply
    const stamp = now.toISOString();
    const seedIdsForShadow = new Set(seed.map((n) => n && n.id).filter((id) => id && !cfg.localIds.includes(id)));
    for (const a of plan.actions) {
      try {
        const rec = records.find((r) => r.id === a.id);
        if (a.type === "add") {
          const n = a.node;
          let codes = n.paymentCode ? [n.paymentCode] : [];
          if (n.paynym) codes = [...new Set([...(await fetchCodes(n.paynym).catch(() => [])).map((c) => c.code), ...codes])];
          await store.putSubmission({ id: n.id, network: n.network, name: n.name || n.id, status: "approved", paymentCodes: codes,
            paynym: n.paynym ?? null, jurisdiction: n.jurisdiction ?? null, country: n.country ?? null, hardware: n.hardware ?? null,
            payload: n.payload, signed: n.signed, origin: "oracle", source: "mirror", created_at: stamp, updated_at: stamp });
        } else if (a.type === "update" || a.type === "restore") {
          const n = a.node, next = { ...rec, origin: "oracle", status: "approved", updated_at: stamp };
          for (const f of MIRRORED_FIELDS) next[f] = n[f] ?? null;
          next.name = n.name || n.id;
          if (n.paymentCode) next.paymentCodes = [...new Set([...(rec.paymentCodes || []), n.paymentCode])];
          delete next.mirror;
          await store.putSubmission(next);
        } else if (a.type === "adopt") {
          await store.putSubmission({ ...rec, origin: "oracle" });
        } else if (a.type === "hide" && a.shadow) {
          // Cover a seed anchor: a hidden store record with the seed's id stands
          // in front of the seed in build-public. mirror.shadow marks it as never
          // to be deleted or pruned, so the seed stays hidden.
          const sd = (plan.shadowSeeds || []).find((x) => x.id === a.id) || {};
          const baseRec = rec || { id: sd.id, network: sd.network, name: sd.name || sd.id, paymentCodes: [sd.paymentCode],
            paynym: sd.paynym ?? null, jurisdiction: sd.jurisdiction ?? null, country: sd.country ?? null, hardware: sd.hardware ?? null,
            payload: sd.payload, signed: sd.signed, source: "seed-shadow", created_at: stamp };
          await store.putSubmission({ ...baseRec, origin: "oracle", status: "rejected", updated_at: stamp,
            mirror: { hidden_at: stamp, shadow: true, reason: "seed anchor replaced by " + cfg.label } });
        } else if (a.type === "hide") {
          const shadow = seedIdsForShadow.has(a.id) ? { shadow: true } : {};
          await store.putSubmission({ ...rec, origin: "oracle", status: "rejected", updated_at: stamp, mirror: { hidden_at: stamp, ...shadow, reason: "no longer listed by " + cfg.label } });
        } else if (a.type === "delete") {
          await store.deleteSubmission(a.id);
        }
      } catch (e) { counts.errors = (counts.errors || 0) + 1; log("  ! " + a.type + " " + a.id + " failed: " + e.message); }
    }
    await writeJSONAtomic(statusPath, { ...base, ok: !counts.errors, error: counts.errors ? counts.errors + " change(s) failed" : null,
      last_success: counts.errors ? base.last_success : stamp, source_generated_at: dojos.generated_at || null, counts, mirrored: plan.mirrored });
    log("mirror: done - " + JSON.stringify(counts));
    return { ok: !counts.errors, dryRun, plan, counts };
  } catch (e) {
    return await fail(e.message);
  }
}

/** Read server/data/mirror.json (or MIRROR_CONFIG). Returns null when mirroring is not configured. */
export async function loadConfigFile(file = process.env.MIRROR_CONFIG || path.join(SERVER_DIR(), "mirror.json")) {
  const raw = await readJSON(file, null);
  return raw ? raw : null;
}

/**
 * Milliseconds until the next sync: the interval after the last success, never
 * sooner than an hour after the last attempt (so a dead oracle is not hammered),
 * plus a random delay so instances do not poll in step.
 */
export function nextRunDelayMs(cfgRaw, status = {}, now = Date.now(), rand = Math.random) {
  const cfg = parseConfig(cfgRaw);
  const at = (iso) => (iso && Date.parse(iso)) || 0;
  const due = Math.max(at(status.last_success) + cfg.intervalHours * 3600000, at(status.last_attempt) + 3600000);
  return Math.max(0, due - now) + Math.floor(rand() * cfg.jitterMinutes * 60000) + 60000;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const apply = argv.includes("--apply") && !argv.includes("--dry-run");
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
  const raw = await loadConfigFile(arg("--config") || undefined);
  if (!raw) { console.error("no mirror config found (server/data/mirror.json); see deploy/mirror.json.example"); process.exit(1); }
  const r = await mirrorSync({ config: raw, dryRun: !apply, force: argv.includes("--force") });
  if (apply && r.ok) console.error("Now run: node server/build-public.mjs");
  process.exit(r.ok ? 0 : 1);
}
