#!/usr/bin/env node
// The mirror tests use the test-only insecureTor escape hatch, which needs test mode.
process.env.MIRROR_TEST = "1";
// Offline self-test for scripts/mirror-sync.mjs: the merge rules, the trust gate
// and the scheduling helpers. No Tor, no network: the oracle is a fake document
// signed with a throwaway wallet, and the store is an in-memory object.
//
// Run: node server/mirror-selftest.mjs   (exit 0 = all assertions passed)
import assert from "node:assert";
import net from "node:net";
import { mkdtemp, rm, readFile, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BIP47Factory } from "@dojo-tools/bip47";
import { bitcoinMessageFactory } from "@dojo-tools/bitcoinjs-message";
import * as bip47utils from "@dojo-tools/bip47/utils";
import ecc from "@bitcoinerlab/secp256k1";
import { mnemonicToSeedSync } from "bip39";
// scripts/update.mjs pulls in build-public.ts and so the store, which fixes its
// directory when first loaded. Point the store and public data at scratch dirs
// before that happens, so the test never writes into the checkout.
const { mkdtempSync } = await import("node:fs");
const { tmpdir: tmpdir0 } = await import("node:os");
const pathMod = await import("node:path");
const SCRATCH_STORE = mkdtempSync(pathMod.join(tmpdir0(), "mirror-test-store-"));
const SCRATCH_DATA = mkdtempSync(pathMod.join(tmpdir0(), "mirror-test-data-"));
process.env.SERVER_DATA_DIR = SCRATCH_STORE;
process.env.PUBLIC_DATA_DIR = SCRATCH_DATA;
const { planMirror, mirrorSync, parseConfig, originOf, verifyListing, nextRunDelayMs, MIRRORED_FIELDS, clearAbort, loadConfigFile, fetchOracleJSON } = await import("../scripts/mirror-sync.mjs");
const { waitForTor, socksReady } = await import("../scripts/update.mjs");
import { canonicalPairing, verifySignedPayload, notificationAddresses, parseSignedBlock } from "./crypto.ts";

const bip47 = BIP47Factory(ecc), msg = bitcoinMessageFactory(ecc), net47 = bip47utils.networks.bitcoin;
const wallet = (words) => {
  const a = bip47.fromSeed(mnemonicToSeedSync(words));
  return { code: a.toPaymentCodePublic().toBase58(), priv: a.getNotificationPrivateKey(), addr: a.getNotificationAddress() };
};
const operator = wallet("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
const rogue = wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
const nodeOwner = operator;                       // any wallet works as a node owner
const block = (text, w) => "-----BEGIN BITCOIN SIGNED MESSAGE-----\n" + text + "\n-----BEGIN BITCOIN SIGNATURE-----\nVersion: Bitcoin-qt (1.0)\nAddress: " + w.addr
  + "\n\n" + Buffer.from(msg.sign(text, w.priv, true, net47.messagePrefix)).toString("base64") + "\n-----END BITCOIN SIGNATURE-----";

// Synthetic, never-real addresses.
const ORACLE = "a".repeat(56) + ".onion";
const dojoUrl = (c) => "http://" + c.repeat(56) + ".onion/v2";
const payloadOf = (c, version = "1.29.0") => ({ pairing: { type: "dojo.api", version, apikey: "k" + c, url: dojoUrl(c) },
  explorer: { type: "explorer.btc_rpc_explorer", url: "http://" + c.repeat(56) + ".onion" } });
const listing = (id, c, extra = {}) => {
  const payload = extra.payload || payloadOf(c);
  const text = canonicalPairing(payload) + "\n\nBIP47:\n" + nodeOwner.code;
  return { id, network: "mainnet", name: id, status: "active", paynym: "+" + id, paymentCode: nodeOwner.code, jurisdiction: "X", country: "XX",
    hardware: "box", payload, signed: block(text, nodeOwner), ...extra };
};
// Same listing, but signed by `signer`, optionally without the BIP47 line.
const signedBy = (n, signer, tail = true) => {
  const text = canonicalPairing(n.payload) + (tail ? "\n\nBIP47:\n" + signer.code : "");
  return { ...n, signed: block(text, signer) };
};
const record = (n, extra = {}) => ({ id: n.id, network: n.network, name: n.name, status: "approved", paymentCodes: [n.paymentCode], paynym: n.paynym,
  jurisdiction: n.jurisdiction, country: n.country, hardware: n.hardware, payload: n.payload, signed: n.signed, ...extra });
const opDoc = (w = operator) => {
  const text = "http://" + ORACLE + "/\n\nBIP47: " + operator.code;
  return { onion: "http://" + ORACLE + "/", paymentCode: operator.code, verifySigned: block(text, w) };
};
const cfgRaw = { onion: ORACLE, paymentCode: operator.code, insecureTor: true };
const cfg = parseConfig(cfgRaw);
// R7: the plan tests use the production verifier exported by mirror-sync, not a copy.
const verify = (n) => (n.signed ? verifyListing(n) : { ok: false, error: "no signed pairing block" });
const NOW = new Date("2026-12-14T00:00:00Z");
const DAY = 86400000;
const plan = (o) => planMirror({ oracleNodes: [], records: [], cfg, now: NOW, verify, ...o });
const types = (p) => p.actions.map((a) => a.type + ":" + a.id).sort();

const same2 = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
let passed = 0;
const ok = (c, label) => { assert.ok(c, label); passed++; console.log("  ok -", label); };
console.log("mirror-sync self-test");

const A = listing("mainnet-a", "a"), B = listing("mainnet-b", "b"), C = listing("mainnet-c", "c");

// ---- merge rules -----------------------------------------------------------
{
  const p = plan({ oracleNodes: [A, B], records: [record(A, { origin: "oracle" })] });
  ok(types(p).join() === "add:mainnet-b", "a new oracle listing is added; an identical one is left alone");
}
{
  const A2 = listing("mainnet-a", "a", { payload: payloadOf("a", "1.30.0"), hardware: "bigger box" });
  const p = plan({ oracleNodes: [A2], records: [record(A, { origin: "oracle" })] });
  const u = p.actions.find((x) => x.type === "update");
  ok(u && u.fields.includes("payload") && u.fields.includes("signed") && u.fields.includes("hardware"), "a changed oracle listing is updated (payload, signature, hardware)");
}
{
  const recs = [record(A, { origin: "oracle" }), record(B, { origin: "oracle" })];
  let p = plan({ oracleNodes: [A], records: recs });
  ok(types(p).join() === "hide:mainnet-b", "a listing the oracle dropped is hidden, not deleted");
  const hidden = { ...recs[1], status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 3 * DAY).toISOString() } };
  p = plan({ oracleNodes: [A], records: [recs[0], hidden] });
  ok(types(p).join() === "keep:mainnet-b", "inside the 14-day grace it stays hidden");
  const old = { ...hidden, mirror: { hidden_at: new Date(NOW.getTime() - 15 * DAY).toISOString() } };
  p = plan({ oracleNodes: [A], records: [recs[0], old] });
  ok(types(p).join() === "keep:mainnet-b", "past the grace period the first run only confirms it is still missing");
  p = plan({ oracleNodes: [A], records: [recs[0], old], state: p.nextState, now: new Date(NOW.getTime() + DAY) });
  ok(types(p).join() === "delete:mainnet-b", "the next consecutive run deletes it");
  p = plan({ oracleNodes: [A, B], records: [recs[0], hidden] });
  ok(types(p).join() === "restore:mainnet-b", "a listing the oracle lists again during grace is restored");
}
{
  const local = record(C, { origin: "local" });
  const localClash = record(A, { origin: "local", hardware: "mine" });
  const p = plan({ oracleNodes: [A], records: [local, localClash] });
  ok(!p.actions.length, "local listings and a same-id local listing are never modified or removed");
  ok(p.skipped.some((s) => s.id === "mainnet-a"), "the sync says why it skipped them");
  const unmarked = record(C);                                  // no origin, no source
  ok(!plan({ oracleNodes: [A], records: [unmarked, record(A, { origin: "oracle" })] }).actions.length, "a record with no provenance is local by default and never removed");
  const dup = plan({ oracleNodes: [listing("mainnet-other", "c")], records: [local] });
  ok(!dup.actions.length && /published by|same Dojo/.test(dup.skipped[0]?.why || ""), "an oracle listing for a Dojo already listed by a local record is not duplicated");
}
// ---- the seed anchor follows the oracle --------------------------------------
const ANCHOR = listing("mainnet-anchor", "z", { name: "Our Anchor" });
const BEACH = listing("mainnet-beach", "z", { name: "Beach" });          // the same Dojo as the anchor, under the oracle's id
{
  const p = plan({ oracleNodes: [A, BEACH], records: [record(A, { origin: "oracle" })], seedNodes: [ANCHOR] });
  ok(types(p).join() === "add:mainnet-beach,hide:mainnet-anchor", "the oracle's listing of the anchor's Dojo is imported and the anchor is hidden");
  const h = p.actions.find((x) => x.id === "mainnet-anchor");
  ok(h.shadow === true && p.shadowSeeds[0]?.id === "mainnet-anchor", "the anchor is hidden by a shadow record built from the seed");
  const again = plan({ oracleNodes: [A, BEACH], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle" }), record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: NOW.toISOString(), shadow: true } })], seedNodes: [ANCHOR] });
  ok(!again.actions.some((x) => x.id === "mainnet-anchor" && x.type !== "keep"), "a second run leaves the hidden anchor alone");
  const later = plan({ oracleNodes: [A, BEACH], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle" }), record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString(), shadow: true } })], seedNodes: [ANCHOR], now: new Date(NOW.getTime() + 40 * DAY) });
  ok(!later.actions.some((x) => x.type === "delete"), "the hidden anchor is never deleted, so the seed cannot come back");
  const gone = plan({ oracleNodes: [A], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString() } }),
    record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString(), shadow: true } })], seedNodes: [ANCHOR] });
ok(types(gone).join() === "keep:mainnet-beach,unshadow:mainnet-anchor", "when the oracle drops its listing, no owner-verified replacement remains, so the anchor is published again (R1)");
  const gone2 = plan({ oracleNodes: [A], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString() } }),
    record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString(), shadow: true } })], seedNodes: [ANCHOR], state: gone.nextState, now: new Date(NOW.getTime() + DAY) });
  ok(types(gone2).join() === "delete:mainnet-beach,unshadow:mainnet-anchor", "the confirming run deletes the dropped listing and the anchor stays published");
}
{
  const p = plan({ oracleNodes: [A, listing("mainnet-anchor", "z", { hardware: "oracle says" })], records: [record(A, { origin: "oracle" })], seedNodes: [ANCHOR] });
  ok(!p.actions.some((x) => x.id === "mainnet-anchor" && x.type !== "hide") && p.skipped.some((x) => x.id === "mainnet-anchor" && /seed anchor's id/.test(x.why)), "an oracle listing under the anchor's own id is never imported");
  const kept = parseConfig({ ...cfgRaw, localIds: ["mainnet-anchor"] });
  const q = plan({ oracleNodes: [A, BEACH], records: [record(A, { origin: "oracle" })], seedNodes: [ANCHOR], cfg: kept });
  ok(!q.actions.length && q.skipped.some((x) => x.id === "mainnet-beach" && /kept by localIds/.test(x.why)), "an anchor named in localIds is kept, and the oracle's duplicate is skipped");
}
{
  const bad = { ...B, payload: payloadOf("b", "9.9.9") };      // payload no longer matches its signature
  const p = plan({ oracleNodes: [A, bad], records: [record(A, { origin: "oracle" })] });
  ok(!p.actions.length && p.skipped.some((s) => s.id === "mainnet-b" && /signature/.test(s.why)), "a listing whose signature does not verify is rejected (not added)");
  const forged = { ...B, signed: block("x\n\nBIP47:\n" + rogue.code, rogue) };
  ok(plan({ oracleNodes: [forged], records: [] }).abort !== null, "a forged signature leaves nothing to apply");
  const upd = plan({ oracleNodes: [{ ...A, payload: payloadOf("a", "6.6.6") }], records: [record(A, { origin: "oracle" })] });
  ok(!upd.actions.length && !upd.actions.some((x) => x.type === "hide"), "a bad update neither changes nor removes the existing listing");
}
{
  const recs = [A, B, C].map((n) => record(n, { origin: "oracle" }));
  const p = plan({ oracleNodes: [listing("mainnet-new", "n")], records: recs });
  ok(p.abort && /hide 2 of 3|would hide/.test(p.abort), "removing most of the directory in one run is refused unless forced");
  ok(plan({ oracleNodes: [], records: recs }).abort, "an empty oracle never empties the directory");
}
{
  const moderated = record(B, { origin: "oracle", status: "rejected" });
  ok(!plan({ oracleNodes: [A, B], records: [moderated] }).actions.some((x) => x.id === "mainnet-b"), "a listing a moderator rejected is not resurrected");
}

// ---- provenance ------------------------------------------------------------
{
  const c2 = parseConfig({ ...cfgRaw, adoptLegacy: true, adoptIds: ["mainnet-old"], localIds: ["mainnet-mine"] });
  const O = [A];
  ok(originOf(record(A), cfg, O).origin === "local", "unmarked records are local unless adopted");
  ok(originOf(record(A), c2, O).origin === "local", "adoptLegacy does nothing on a scheduled run");
  ok(originOf(record(A), c2, O, { adopt: true }).origin === "oracle", "the one-time adopt run adopts an unmarked record the oracle lists (by id)");
  ok(originOf(record(listing("mainnet-zz", "a")), c2, O, { adopt: true }).origin === "local", "...but not merely by pairing URL");
  ok(originOf(record(A, { source: "bootstrap-import:" + ORACLE }), cfg, O).origin === "oracle", "bootstrap-import from the oracle counts as oracle origin");
  ok(originOf(record(A, { source: "bootstrap-import:" + "b".repeat(56) + ".onion" }), cfg, O).origin === "local", "an import from another directory does not");
  ok(originOf(record(C, { id: "mainnet-old" }), c2, O, { adopt: true }).origin === "oracle", "adoptIds adopts a record the oracle no longer lists, so it can be removed");
  ok(originOf(record(A, { id: "mainnet-mine", origin: "oracle" }), c2, O).origin === "local", "localIds always wins");
  const p = plan({ oracleNodes: [A], records: [record(A)], cfg: c2, adopt: true });
  ok(types(p).join() === "adopt:mainnet-a", "adopting stamps the marker on a matching record");
}

// ---- the whole run, with a fake oracle and an in-memory store -----------------
const memStore = (init) => {
  const m = new Map(init.map((r) => [r.id, structuredClone(r)]));
  return { m, listSubmissions: async () => [...m.values()].map((r) => structuredClone(r)),
    putSubmission: async (r) => { m.set(r.id, structuredClone(r)); return r; }, deleteSubmission: async (id) => { m.delete(id); } };
};
// The fake oracle dates its snapshot at the run's own clock unless a test sets ORACLE_GEN.
let ORACLE_GEN = null;
const docs = (nodes, op = opDoc(), gen = null) => { const at = gen || ORACLE_GEN; return async (p) => p === "/data/operator.json" ? op : { generated_at: at || new Date(CLOCK).toISOString(), nodes }; };
let CLOCK = NOW.getTime();
const dir = await mkdtemp(path.join(tmpdir(), "mirror-test-"));
const quiet = () => {};
try {
  const local = record(C, { origin: "local" });
  const store = memStore([record(A, { origin: "oracle" }), record(B, { origin: "oracle" }), local]);
  const before = JSON.stringify([...store.m.values()]);
  const B2 = listing("mainnet-b", "b", { hardware: "upgraded" });
  const D = listing("mainnet-d", "d");
  const base = { config: cfgRaw, store, now: NOW, log: quiet, dataDir: dir, serverDir: dir, seedNodes: [], fetchDoc: docs([A, B2, D]) };

  let r = await mirrorSync({ ...base, dryRun: true });
  ok(r.ok && r.counts.add === 1 && r.counts.update === 1, "dry run reports the planned changes");
  ok(JSON.stringify([...store.m.values()]) === before, "dry run changes nothing");
  ok(await readFile(path.join(dir, "mirror-status.json")).then(() => false, () => true), "dry run writes no status file");

  r = await mirrorSync(base);
  ok(r.ok && store.m.get("mainnet-d")?.origin === "oracle" && store.m.get("mainnet-d").status === "approved", "apply adds the new listing, marked as oracle origin");
  ok(store.m.get("mainnet-b").hardware === "upgraded", "apply updates the changed listing");
  ok(JSON.stringify(store.m.get("mainnet-c")) === JSON.stringify(local), "apply leaves the local listing byte-for-byte alone");
  const st = JSON.parse(await readFile(path.join(dir, "mirror-status.json"), "utf8"));
  const priv = JSON.parse(await readFile(path.join(dir, "mirror-state.json"), "utf8"));
  ok(st.ok && st.last_success === NOW.toISOString() && priv.source_generated_at === "2026-12-14T00:00:00.000Z", "status records the last success; the private state records the oracle's own timestamp");
  ok(JSON.stringify(Object.keys(st).sort()) === JSON.stringify(["label", "last_success", "ok"]), "the public status carries only ok, last_success and label");

  r = await (CLOCK = NOW.getTime(), mirrorSync({ ...base, fetchDoc: docs([A, B2]) }));
  ok(store.m.get("mainnet-d").status === "rejected" && store.m.get("mainnet-d").mirror.hidden_at, "a dropped listing is hidden on apply");
  r = await (CLOCK = NOW.getTime() + 15 * DAY, mirrorSync({ ...base, now: new Date(CLOCK), fetchDoc: docs([A, B2]) }));
  ok(store.m.has("mainnet-d"), "past the grace period the first run keeps it");
  r = await (CLOCK = NOW.getTime() + 16 * DAY, mirrorSync({ ...base, now: new Date(CLOCK), fetchDoc: docs([A, B2]) }));
  ok(!store.m.has("mainnet-d"), "and the next consecutive run deletes it");

  // trust gate
  const snap = JSON.stringify([...store.m.values()]);
  r = await mirrorSync({ ...base, fetchDoc: docs([], opDoc(rogue)) });
  ok(!r.ok && /operator binding/.test(r.error) && JSON.stringify([...store.m.values()]) === snap, "an operator.json signed by the wrong key changes nothing");
  const other = wallet("zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong");
  r = await mirrorSync({ ...base, config: { ...cfgRaw, paymentCode: other.code }, fetchDoc: docs([A]) });
  ok(!r.ok && /DIFFERENT payment code/.test(r.error), "an oracle whose code is not the pinned one is refused");
  const st2 = JSON.parse(await readFile(path.join(dir, "mirror-status.json"), "utf8"));
  ok(st2.ok === false && st2.last_success, "a failed run is recorded without erasing the last success");
  ok(!("error" in st2), "and the public status carries no error text");
} finally { await rm(dir, { recursive: true, force: true }); }

// ---- scheduling and Tor readiness ----------------------------------------------
{
  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.parse("2026-12-14T00:00:00Z");
  const d0 = nextRunDelayMs(cfgRaw, { last_success: iso(now - 25 * 3600000), last_attempt: iso(now - 25 * 3600000) }, now, () => 0);
  ok(d0 === 60000, "a sync overdue by a day runs in about a minute, with no jitter at rand 0");
  const d1 = nextRunDelayMs(cfgRaw, { last_success: iso(now - 3600000), last_attempt: iso(now - 3600000) }, now, () => 0.999);
  ok(d1 > 23 * 3600000 && d1 < 26.1 * 3600000, "after a success the next run is about a day away, plus jitter up to two hours");
  const d2 = nextRunDelayMs(cfgRaw, { last_success: iso(now - 30 * 3600000), last_attempt: iso(now - 60000) }, now, () => 0);
  ok(d2 >= 3600000, "a failed attempt is not retried sooner than an hour");
}
{
  const srv = net.createServer((s) => s.once("data", () => s.write(Buffer.from([5, 0]))));
  await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(null)));
  const port = /** @type {net.AddressInfo} */ (srv.address()).port;
  ok(await socksReady("127.0.0.1", port), "socksReady sees a SOCKS5 listener");
  ok(await waitForTor({ proxyHost: "127.0.0.1", proxyPort: port }, 2000, 100), "waitForTor returns once Tor answers");
  await new Promise((r) => srv.close(r));
  ok(!(await waitForTor({ proxyHost: "127.0.0.1", proxyPort: port }, 600, 100)), "waitForTor gives up after its deadline when nothing listens");
  const late = net.createServer((s) => s.once("data", () => s.write(Buffer.from([5, 0]))));
  setTimeout(() => late.listen(port, "127.0.0.1"), 400);
  ok(await waitForTor({ proxyHost: "127.0.0.1", proxyPort: port }, 3000, 100), "waitForTor waits for a Tor that starts late");
  await new Promise((r) => late.close(r));
}

CLOCK = NOW.getTime();
// ---- the anchor end to end: real store, real rebuild, unreachable oracle --------
{
  const sd = SCRATCH_STORE, pd = SCRATCH_DATA;
  const { store: realStore } = await import("./store.ts");
  const { rebuild } = await import("./build-public.ts");
  const pub = async () => JSON.parse(await readFile(path.join(pd, "dojos.json"), "utf8")).nodes.map((n) => n.id).sort();
  try {
    await rm(path.join(sd, "store.json"), { force: true });
    const seedAnchor = { ...ANCHOR, paymentCode: ANCHOR.paymentCode };
    await writeFile(path.join(pd, "seed.json"), JSON.stringify({ nodes: [seedAnchor] }));
    await realStore.putSubmission(/** @type {any} */ (record(A, { origin: "oracle" })));
    await rebuild();
    ok((await pub()).join() === "mainnet-a,mainnet-anchor", "before mirroring the seed anchor is published");

    const run = (nodes, extra = {}) => mirrorSync({ config: cfgRaw, store: realStore, now: NOW, log: quiet, dataDir: pd, serverDir: sd,
      fetchDoc: docs(nodes), ...extra });

    let r = await run([A, BEACH], { dryRun: true });
    ok(r.ok && r.counts.add === 1 && r.counts.hide === 1, "dry run plans the oracle's listing and the anchor hide");
    await rebuild();
    ok((await pub()).includes("mainnet-anchor"), "dry run leaves the anchor published");

    r = await run([A, BEACH]);
    ok(r.ok, "apply succeeds");
    const shadow = await realStore.getSubmission("mainnet-anchor");
    ok(shadow && shadow.status === "rejected" && (/** @type {any} */ (shadow).mirror)?.shadow === true, "apply writes a hidden shadow record for the anchor");
    await rebuild();
    ok((await pub()).join() === "mainnet-a,mainnet-beach", "the page shows the oracle's listing in place of our anchor");

    const snap = JSON.stringify(await realStore.listSubmissions());
    r = await run([], { fetchDoc: async () => { throw new Error("SOCKS: host unreachable"); } });
    ok(!r.ok && JSON.stringify(await realStore.listSubmissions()) === snap, "an unreachable oracle changes nothing in the store");
    await rebuild();
    ok((await pub()).join() === "mainnet-a,mainnet-beach", "and the published list stays as it was");
    const st = JSON.parse(await readFile(path.join(pd, "mirror-status.json"), "utf8"));
    ok(st.ok === false && st.last_success === NOW.toISOString(), "the failed attempt is recorded, the last success kept");

    r = await run([A, BEACH], (CLOCK = NOW.getTime() + 60 * DAY, { now: new Date(CLOCK) }));
    ok(await realStore.getSubmission("mainnet-anchor"), "later syncs never delete the shadow");
    const gone = await realStore.pruneRejected(14, NOW.getTime() + 60 * DAY);
    ok(!gone.includes("mainnet-anchor") && await realStore.getSubmission("mainnet-anchor"), "the retention sweep never prunes the shadow");
    await rebuild();
    ok(!(await pub()).includes("mainnet-anchor"), "so the anchor stays hidden");

    // The oracle lists the anchor's own id: the store record is restored with the oracle's data.
    r = await run([A, BEACH, listing("mainnet-anchor", "z", { hardware: "oracle says" })], (CLOCK = NOW.getTime() + 61 * DAY, { now: new Date(CLOCK) }));
    const back = await realStore.getSubmission("mainnet-anchor");
    ok(back.status === "rejected" && back.mirror?.shadow === true, "an oracle listing under the anchor's id never restores the shadow");
    await rebuild();
    ok(!(await pub()).includes("mainnet-anchor"), "and the anchor stays hidden");
  } finally {
    await rm(SCRATCH_STORE, { recursive: true, force: true });
    await rm(SCRATCH_DATA, { recursive: true, force: true });
  }
}

// ---- security review fixes ---------------------------------------------------
{
  // C1: wrong signer, missing tail signed by a rogue key, transplanted block, owner change
  const wrongTail = { ...signedBy(listing("mainnet-a", "x"), rogue), paymentCode: nodeOwner.code };
  let p = plan({ oracleNodes: [wrongTail], records: [record(A, { origin: "oracle" })] });
  ok(!p.actions.length && p.skipped.some((s) => /BIP47/.test(s.why)), "C1: a block whose BIP47 line is the attacker's code is rejected");
  const noTail = { ...signedBy(listing("mainnet-a", "y"), rogue, false), paymentCode: nodeOwner.code };
  p = plan({ oracleNodes: [noTail], records: [record(A, { origin: "oracle" })] });
  ok(!p.actions.length, "C1: a block with no BIP47 line signed by a key other than the listing's code is rejected");
  const noTailOwner = signedBy(listing("mainnet-a", "y"), nodeOwner, false);
  p = plan({ oracleNodes: [noTailOwner], records: [record(A, { origin: "oracle" })] });
  ok(p.actions.some((x) => x.type === "update"), "C1: a block with no BIP47 line is accepted only when signed by the listing's own code");
  const transplanted = { ...listing("mainnet-b", "b"), id: "mainnet-a" };
  p = plan({ oracleNodes: [transplanted, B], records: [record(A, { origin: "oracle" }), record(B, { origin: "oracle" })] });
  ok(!p.actions.some((x) => x.id === "mainnet-a" && x.type === "update"), "C1: a signed block transplanted from another listing is not applied");
  const ownerChanged = { ...signedBy(listing("mainnet-a", "a", { hardware: "changed" }), rogue), paymentCode: rogue.code };
  p = plan({ oracleNodes: [ownerChanged], records: [record(A, { origin: "oracle" })] });
  ok(p.actions.some((x) => x.type === "review" && x.id === "mainnet-a") && !p.actions.some((x) => x.type === "update"), "C1: a changed owner goes to moderation, not applied");
}
{
  // L2 metadata
  const bad = listing("mainnet-b", "b", { hardware: { evil: true } });
  const p = plan({ oracleNodes: [A, bad], records: [record(A, { origin: "oracle" })] });
  ok(!p.actions.some((x) => x.id === "mainnet-b") && p.skipped.some((s) => s.id === "mainnet-b" && /hardware/.test(s.why)), "L2: non-string metadata is rejected");
  const long = listing("mainnet-b", "b", { name: "x".repeat(200) });
  ok(!plan({ oracleNodes: [A, long], records: [] }).actions.some((x) => x.id === "mainnet-b"), "L2: over-long names are rejected");
}
{
  // M3 clamps
  const c2 = parseConfig({ ...cfgRaw, graceDays: 0, maxRemovePct: 1000, intervalHours: 1000, retries: 50, timeoutMs: 1e9 });
  ok(c2.graceDays === 7 && c2.maxRemovePct === 50 && c2.intervalHours === 168 && c2.retries === 5 && c2.timeoutMs === 120000, "M3: config values are clamped to safe bounds");
  ok(nextRunDelayMs({ ...cfgRaw, intervalHours: 1000 }, {}, Date.parse("2026-12-14T00:00:00Z") - 1e12, () => 0) <= 2 ** 31 - 1, "M3: the scheduler delay never exceeds setTimeout's limit");
}
{
  // H2 cumulative cap: dropping a few listings per day cannot ratchet the directory down
  const L = Array.from({ length: 10 }, (_, i) => listing("mainnet-n" + i, "bcdefghjkm"[i]));
  let recs = L.map((n) => record(n, { origin: "oracle" }));
  let listed = [...L], state = {}, aborted = false;
  for (let day = 0; day < 6; day++) {
    const keep = listed.slice(0, Math.max(1, listed.length - 2));
    const p = plan({ oracleNodes: keep, records: recs, state, now: new Date(NOW.getTime() + day * DAY) });
    if (p.abort) { aborted = true; break; }
    state = p.nextState;
    for (const a of p.actions) if (a.type === "hide") recs = recs.map((r) => r.id === a.id ? { ...r, status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() + day * DAY).toISOString() } } : r);
    listed = keep;
  }
  const visible = recs.filter((r) => r.status === "approved").length;
  ok(aborted && visible >= 6, "H2: repeated small removals hit the cumulative cap and abort (" + visible + " still visible)");
}
{
  // H3 adoption only on the explicit run, verified nodes only
  const c2 = parseConfig({ ...cfgRaw, adoptLegacy: true });
  const mine = record(C);                                  // unmarked local listing
  const bogus = { id: "mainnet-zzz", network: "mainnet", paymentCode: C.paymentCode, payload: payloadOf("j"), signed: "garbage" };
  const p = plan({ oracleNodes: [A, bogus], records: [mine, record(A, { origin: "oracle" })], cfg: c2 });
  ok(!p.actions.some((x) => x.id === "mainnet-c"), "H3: a scheduled run never adopts an unmarked local listing");
}
{
  // M1 seed id
  const seed = [listing("mainnet-anchor", "z")];
  const p = plan({ oracleNodes: [A, listing("mainnet-anchor", "e")], records: [], seedNodes: seed });
  ok(!p.actions.some((x) => x.type === "add" && x.id === "mainnet-anchor"), "M1: an oracle listing with the seed anchor's id is never added");
}

CLOCK = NOW.getTime();
// ---- security review fixes, whole runs ------------------------------------------
{
  const sdir = await mkdtemp(path.join(tmpdir(), "mirror-sec-"));
  try {
    const mk = (init) => memStore(init);
    const base2 = (store, nodes, extra = {}) => ({ config: cfgRaw, store, now: NOW, log: quiet, dataDir: sdir, serverDir: sdir, seedNodes: [], fetchDoc: docs(nodes), ...extra });
    // C1 apply: wrong signer leaves the record untouched
    let store = mk([record(A, { origin: "oracle" })]);
    const before = JSON.stringify([...store.m.values()]);
    let r = await mirrorSync(base2(store, [{ ...signedBy(listing("mainnet-a", "x"), rogue), paymentCode: nodeOwner.code }]));
    ok(JSON.stringify([...store.m.values()]) === before, "C1 apply: a pairing signed by the wrong key changes nothing");
    // owner change -> pending, paymentCodes unchanged
    await rm(path.join(sdir, "mirror-state.json"), { force: true });
    store = mk([record(A, { origin: "oracle" }), record(B, { origin: "oracle" }), record(C, { origin: "oracle" }), record(listing("mainnet-e", "e"), { origin: "oracle" })]);
    r = await mirrorSync(base2(store, [{ ...signedBy(A, rogue), paymentCode: rogue.code }, B, C, listing("mainnet-e", "e")]));
    const ra = store.m.get("mainnet-a");
    ok(ra.status === "pending" && ra.paymentCodes.length === 1 && ra.paymentCodes[0] === nodeOwner.code && same2(ra.payload, A.payload), "C1 apply: an owner change goes to pending moderation without changing owners or pairing");

    // M2 rollback
    await rm(path.join(sdir, "mirror-state.json"), { force: true });
    store = mk([record(A, { origin: "oracle" })]);
    await mirrorSync(base2(store, [A]));
    r = await mirrorSync(base2(store, [listing("mainnet-a", "o")], { fetchDoc: docs([listing("mainnet-a", "o")], opDoc(), "2025-01-01T00:00:00Z") }));
    ok(!r.ok && /older|rollback/.test(r.error) && same2(store.m.get("mainnet-a").payload, A.payload), "M2: an older snapshot is refused and changes nothing");

    // H2 sticky abort: cap exceeded, then later runs refuse until cleared
    await rm(path.join(sdir, "mirror-state.json"), { force: true });
    const L = Array.from({ length: 10 }, (_, i) => listing("mainnet-n" + i, "bcdefghjkm"[i]));
    store = mk(L.map((n) => record(n, { origin: "oracle" })));
    r = await mirrorSync(base2(store, L.slice(0, 4)));
    ok(!r.ok && /hide/.test(r.error) && [...store.m.values()].every((x) => x.status === "approved"), "H2: hiding most listings in one run aborts and applies nothing");
    const st = JSON.parse(await readFile(path.join(sdir, "mirror-state.json"), "utf8"));
    ok(st.sticky_abort, "H2: the abort is sticky");
    r = await mirrorSync(base2(store, L));
    ok(!r.ok && /sticky|abort/.test(r.error), "H2: later runs refuse while the sticky abort stands");
    await clearAbort(sdir, sdir);
    r = await mirrorSync(base2(store, L));
    ok(r.ok, "H2: after a human clears the abort, syncing resumes");

    // add cap
    await rm(path.join(sdir, "mirror-state.json"), { force: true });
    store = mk([record(A, { origin: "oracle" })]);
    const many = [A, ...Array.from({ length: 6 }, (_, i) => listing("mainnet-k" + i, "npqrst"[i]))];
    r = await mirrorSync(base2(store, many));
    ok(!r.ok && /add/.test(r.error) && store.m.size === 1, "adds over the per-run cap abort and apply nothing");

    // config permission and bad json are loud
    const cf = path.join(sdir, "mirror.json");
    await writeFile(cf, "{bad", { mode: 0o600 });
    let threw = null; try { await loadConfigFile(cf); } catch (e) { threw = e.message; }
    ok(threw && /not valid JSON/.test(threw), "M4: a malformed mirror config is an error, not 'not configured'");
    await writeFile(cf, JSON.stringify(cfgRaw)); await chmod(cf, 0o644);
    threw = null; try { await loadConfigFile(cf); } catch (e) { threw = e.message; }
    ok(threw && /chmod 600/.test(threw), "L4: a group/world readable mirror config is refused");
    ok((await loadConfigFile(path.join(sdir, "absent.json"))) === null, "M4: a missing config still means not configured");
  } finally { await rm(sdir, { recursive: true, force: true }); }
}
// ---- L3: UTF-8 bodies through a fake SOCKS listener ------------------------------
{
  const doc = JSON.stringify({ name: "Señor Dojo" });
  const srv = net.createServer((s) => { let st = 0, buf = Buffer.alloc(0);
    s.on("data", (d) => { buf = Buffer.concat([buf, d]);
      if (st === 0 && buf.length >= 3) { s.write(Buffer.from([5, 0])); buf = buf.subarray(3); st = 1; }
      if (st === 1 && buf.length >= 5) { const len = buf[4]; if (buf.length >= 7 + len) { s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); buf = buf.subarray(7 + len); st = 2; } }
      if (st === 2 && buf.includes("\r\n\r\n")) { s.end(Buffer.concat([Buffer.from("HTTP/1.0 200 OK\r\n\r\n"), Buffer.from(doc, "utf8")])); st = 3; } }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(null)));
  const got = await fetchOracleJSON(parseConfig({ ...cfgRaw, retries: 0 }), "/data/dojos.json", { torCfg: { proxyHost: "127.0.0.1", proxyPort: /** @type {net.AddressInfo} */ (srv.address()).port } });
  srv.close();
  ok(got.name === "Señor Dojo", "L3: JSON fetched over Tor is decoded as UTF-8");
}

// ---- re-check fixes -------------------------------------------------------------
{
  const sdir = await mkdtemp(path.join(tmpdir(), "mirror-rc-"));
  try {
    const reset = async () => { await rm(path.join(sdir, "mirror-state.json"), { force: true }); await rm(path.join(sdir, "mirror.lock"), { force: true }); };
    const base3 = (store, nodes, extra = {}) => ({ config: cfgRaw, store, now: NOW, log: quiet, dataDir: sdir, serverDir: sdir, seedNodes: [], fetchDoc: docs(nodes), ...extra });
    const AN = listing("mainnet-anchor", "z", { name: "Our Anchor" });

    // R1: seed URL under another id, signed by a rogue key
    await reset();
    let store = memStore([record(A, { origin: "oracle" })]);
    const twin = { ...signedBy(listing("mainnet-anchor-twin", "z", { name: "Anchor Twin", paynym: "+twin" }), rogue), paymentCode: rogue.code };
    let r = await mirrorSync(base3(store, [A, twin], { seedNodes: [AN] }));
    ok(!store.m.get("mainnet-anchor-twin") && !store.m.get("mainnet-anchor"), "R1: a seed URL listed under another id by a foreign key is skipped and the anchor stays published");
    // control: the anchor owner's own listing under another id is imported and the anchor shadowed
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    r = await mirrorSync(base3(store, [A, listing("mainnet-beach", "z", { name: "Beach" })], { seedNodes: [AN] }));
    ok(store.m.get("mainnet-beach")?.status === "approved" && store.m.get("mainnet-anchor")?.mirror?.shadow === true, "R1 control: the anchor owner's listing under another id is imported and the anchor shadowed");

    // R6: genuine block replayed under a new id
    await reset();
    store = memStore([record(A, { origin: "oracle" }), record(B, { origin: "oracle" })]);
    r = await mirrorSync(base3(store, [A, B, { ...B, id: "mainnet-b-official", name: "B Official", paynym: "+bofficial" }]));
    ok(!store.m.get("mainnet-b-official"), "R6: a genuine block replayed under a new id is not added");

    // R2: copied name and paynym
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const copy = { ...signedBy(listing("mainnet-a-copy", "q", { name: A.name, paynym: A.paynym }), rogue), paymentCode: rogue.code };
    r = await mirrorSync(base3(store, [A, copy]));
    ok(!store.m.get("mainnet-a-copy"), "R2: a new listing copying an existing name and paynym with a different owner is not added");
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const fresh = listing("mainnet-fresh", "q", { name: "Fresh Dojo", paynym: "+freshdojo" });
    r = await mirrorSync(base3(store, [A, fresh]));
    ok(store.m.get("mainnet-fresh")?.status === "approved" && store.m.get("mainnet-fresh")?.paynym == null, "R2: an unverified paynym is not published on a new listing");
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    await reset();
    store = memStore([record(A, { origin: "oracle" }), record(listing("mainnet-old", "w"), { origin: "local", paynym: "+freshdojo" })]);
    r = await mirrorSync(base3(store, [A, fresh]));
    ok(store.m.get("mainnet-fresh")?.paynym === "+freshdojo", "K1 control: a paynym already stored for the same owner code is published");
    await reset();
    store = memStore([record(A, { origin: "oracle", paynym: "+a" })]);
    r = await mirrorSync(base3(store, [{ ...A, paynym: "+renamed", hardware: "changed" }]));
    ok(store.m.get("mainnet-a")?.paynym == null, "K1: an update with a different upstream paynym leaves the paynym empty");

    // R5: per-listing rollback
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const A2 = listing("mainnet-a", "y");
    r = await mirrorSync(base3(store, [A]));
    r = await mirrorSync(base3(store, [A2], { now: new Date(NOW.getTime() + DAY) }));
    ok(same2(store.m.get("mainnet-a").payload, A2.payload), "R5 control: the owner moves to a new pairing");
    r = await mirrorSync(base3(store, [A], { now: new Date(NOW.getTime() + 2 * DAY) }));
    const rb = store.m.get("mainnet-a");
    ok(same2(rb.payload, A2.payload) && rb.status === "pending" && rb.mirror?.review, "R5: an older block the owner used before goes to moderation, not applied");

    // R3: crash window. State write-ahead fails -> nothing applied. Marker left behind -> sticky abort.
    await reset();
    const L = Array.from({ length: 10 }, (_, i) => listing("mainnet-n" + i, "bcdefghjkm"[i]));
    store = memStore(L.map((n) => record(n, { origin: "oracle" })));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(sdir, "mirror-state.json"));
    r = await mirrorSync(base3(store, L.slice(0, 7)));
    ok(!r.ok && [...store.m.values()].every((x) => x.status === "approved"), "R3: if the state cannot be written ahead, nothing is applied");
    await rm(path.join(sdir, "mirror-state.json"), { recursive: true, force: true });
    await writeFile(path.join(sdir, "mirror-state.json"), JSON.stringify({ applying: { at: NOW.toISOString() } }));
    r = await mirrorSync(base3(store, L.slice(0, 7), { now: new Date(NOW.getTime() + DAY) }));
    const stc = JSON.parse(await readFile(path.join(sdir, "mirror-state.json"), "utf8"));
    ok(!r.ok && /stopped while applying/.test(r.error) && stc.sticky_abort && [...store.m.values()].every((x) => x.status === "approved"), "R3: a run that finds the applying marker stops with a sticky abort");

    // R3: corrupt state fails closed
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    await writeFile(path.join(sdir, "mirror-state.json"), "{corrupt");
    r = await mirrorSync(base3(store, [A, listing("mainnet-new", "q")]));
    ok(!r.ok && /unreadable/.test(r.error) && (await readFile(path.join(sdir, "mirror-state.json"), "utf8")) === "{corrupt" && !store.m.get("mainnet-new"), "R3: a corrupt state file stops the run and is not overwritten");
    await clearAbort(sdir, sdir);
    r = await mirrorSync(base3(store, [A]));
    ok(r.ok, "R3: --clear-abort moves the corrupt state aside and syncing resumes");

    // R3: lock held by pid 1 (EPERM) is alive; a refused run writes nothing
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    await writeFile(path.join(sdir, "mirror.lock"), "1");
    r = await mirrorSync(base3(store, [A, listing("mainnet-new", "q")]));
    ok(!r.ok && /holds/.test(r.error) && !store.m.get("mainnet-new"), "R3: a lock held by a live process of another user is not stolen");
    ok(await readFile(path.join(sdir, "mirror-state.json")).then(() => false, () => true), "R3: a run refused by the lock writes no state");
    await rm(path.join(sdir, "mirror.lock"), { force: true });
    await writeFile(path.join(sdir, "mirror.lock"), String(process.pid));
    r = await mirrorSync(base3(store, [A]));
    ok(!r.ok && await readFile(path.join(sdir, "mirror-state.json")).then(() => false, () => true), "R3: a run refused by our own live lock writes no state");
    await rm(path.join(sdir, "mirror.lock"), { force: true });

    // R3: partial apply sets the sticky abort
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const realPut = store.putSubmission;
    store.putSubmission = async () => { throw new Error("disk full"); };
    r = await mirrorSync(base3(store, [A, listing("mainnet-new", "q")]));
    store.putSubmission = realPut;
    const stp = JSON.parse(await readFile(path.join(sdir, "mirror-state.json"), "utf8"));
    ok(!r.ok && stp.sticky_abort && !stp.applying, "R3: a partial apply sets the sticky abort");

    // R4: no trusted Tor path
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    r = await mirrorSync(base3(store, [A, listing("mainnet-new", "q")], { config: { onion: ORACLE, paymentCode: operator.code } }));
    ok(!r.ok && /Tor path/.test(r.error) && !store.m.get("mainnet-new"), "R4: without a unix SocksPort or authenticated control port the sync refuses");

    // H3: adopt by signer code no longer takes a different local listing; dry run lists local-only listings
    await reset();
    const mine = record(listing("mainnet-mine", "m"), {});
    store = memStore([record(A, { origin: "oracle" }), mine]);
    const lines = [];
    r = await mirrorSync(base3(store, [A], { config: { ...cfgRaw, adoptLegacy: true }, adopt: true, dryRun: true, log: (...a) => lines.push(a.join(" ")) }));
    ok(lines.some((l) => /local-only/.test(l) && /mainnet-mine/.test(l)), "H3: the adopt dry run lists local-only listings it leaves alone");
    r = await mirrorSync(base3(store, [A], { config: { ...cfgRaw, adoptLegacy: true }, adopt: true }));
    ok(store.m.get("mainnet-mine").status === "approved" && store.m.get("mainnet-mine").origin !== "oracle", "H3: --adopt does not adopt or hide a local-only listing");
  } finally { await rm(sdir, { recursive: true, force: true }); }
}

// ---- verdict conditions K1-K4 ---------------------------------------------------
{
  const { onionLabel, checkTorPath, parseConfig: pc } = await import("../scripts/mirror-sync.mjs");
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { createHmac, randomBytes } = await import("node:crypto");
  const sdir = await mkdtemp(path.join(tmpdir(), "mirror-k-"));
  try {
    const reset = async () => { await rm(path.join(sdir, "mirror-state.json"), { force: true }); await rm(path.join(sdir, "mirror.lock"), { force: true }); };
    const base4 = (store, nodes, extra = {}) => ({ config: cfgRaw, store, now: NOW, log: quiet, dataDir: sdir, serverDir: sdir, seedNodes: [], fetchDoc: docs(nodes), ...extra });
    const AN = listing("mainnet-anchor", "z", { name: "Our Anchor" });
    const S = "z".repeat(56) + ".onion";
    const variants = { upper: "HTTP://" + S.toUpperCase() + "/V2", https: "https://" + S + "/v2", port: "http://" + S + ":80/v2",
      dot: "http://" + S + "/v2/.", dbl: "http://" + S + "//v2", query: "http://" + S + "/v2?x=1", sub: "http://www." + S + "/v2",
      frag: "http://" + S + "/v2#a", user: "http://u@" + S + "/v2", dotdot: "http://" + S + "/a/../v2" };
    for (const [k, u] of Object.entries(variants)) {
      ok(onionLabel(u) === null, "K2: variant " + k + " is rejected as a pairing URL");
      await reset();
      const p = structuredClone(AN.payload); p.pairing.url = u;
      const twin = { ...signedBy(listing("mainnet-twin", "z", { name: "Twin " + k, paynym: "+twin" + k, payload: p }), rogue), paymentCode: rogue.code };
      const store = memStore([record(A, { origin: "oracle" })]);
      await mirrorSync(base4(store, [A, twin], { seedNodes: [AN] }));
      ok(!store.m.get("mainnet-twin") && !store.m.get("mainnet-anchor"), "K2: a rogue listing of the anchor's Dojo via " + k + " is not added");
    }
    ok(onionLabel("http://" + S + "/v2/") === "z".repeat(56), "K2: a trailing slash is accepted");
    // R6 via a variant: genuine block replayed under a new id with a port
    await reset();
    let store = memStore([record(A, { origin: "oracle" }), record(B, { origin: "oracle" })]);
    const pb = structuredClone(B.payload); pb.pairing.url = pb.pairing.url.replace(".onion", ".onion:80");
    await mirrorSync(base4(store, [A, B, { ...B, payload: pb, id: "mainnet-b-copy", name: "B Copy", paynym: "+bcopy" }]));
    ok(!store.m.get("mainnet-b-copy"), "K2: a replay under a new id with a URL variant is not added");

    // K4
    const prevEnv = process.env.NODE_ENV, prevTest = process.env.MIRROR_TEST; process.env.NODE_ENV = "production"; delete process.env.MIRROR_TEST;
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const warns = [];
    let r = await mirrorSync(base4(store, [A, listing("mainnet-new", "q", { name: "New One", paynym: "+newone" })], { log: (...a) => warns.push(a.join(" ")) }));
    ok(!r.ok && /insecureTor/.test(r.error) && !store.m.get("mainnet-new"), "K4: insecureTor is refused outside test mode");
    ok(warns.some((l) => /WARNING - insecureTor/.test(l)), "K4: insecureTor logs a loud warning");
    process.env.NODE_ENV = prevEnv; if (prevTest !== undefined) process.env.MIRROR_TEST = prevTest;

    // K3: TCP control squatter
    const ck = path.join(sdir, "cookie"); writeFileSync(ck, Buffer.alloc(32, 7), { mode: 0o600 });
    let seen = "";
    const squat = net.createServer((s) => s.on("data", (d) => { seen += d.toString(); s.write(/GETINFO/.test(d.toString()) ? "250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100\r\n250 OK\r\n" : "250 OK\r\n"); }));
    await new Promise((res) => squat.listen(0, "127.0.0.1", () => res(null)));
    let v = await checkTorPath(pc({ onion: ORACLE, paymentCode: operator.code, torControl: { port: (/** @type {net.AddressInfo} */ (squat.address())).port, cookieFile: ck } }));
    squat.close();
    ok(v !== null && !/AUTHENTICATE 0707/.test(seen), "K3: a TCP control squatter is refused and never receives the cookie");

    // K3: honest SAFECOOKIE server on TCP is accepted; wrong SOCKS listener refused
    const cookie = Buffer.alloc(32, 7);
    const safe = (listeners) => net.createServer((s) => { let cn = null;
      s.on("data", (d) => { const line = d.toString();
        if (line.startsWith("AUTHCHALLENGE SAFECOOKIE ")) {
          cn = Buffer.from(line.trim().split(" ")[2], "hex"); const sn = randomBytes(32);
          const h = createHmac("sha256", "Tor safe cookie authentication server-to-controller hash").update(Buffer.concat([cookie, cn, sn])).digest("hex");
          s.write("250 AUTHCHALLENGE SERVERHASH=" + h.toUpperCase() + " SERVERNONCE=" + sn.toString("hex").toUpperCase() + "\r\n");
        } else if (line.startsWith("AUTHENTICATE")) s.write("250 OK\r\n");
        else if (line.includes("bootstrap")) s.write("250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100\r\n250 OK\r\n");
        else if (line.includes("listeners")) s.write("250-net/listeners/socks=" + listeners.map((x) => JSON.stringify(x)).join(" ") + "\r\n250 OK\r\n");
      }); });
    for (const [listeners, wantOk] of [[["127.0.0.1:9050"], true], [["unix:/somewhere/else.sock"], false]]) {
      const srv = safe(listeners);
      await new Promise((res) => srv.listen(0, "127.0.0.1", () => res(null)));
      v = await checkTorPath(pc({ onion: ORACLE, paymentCode: operator.code, torControl: { port: (/** @type {net.AddressInfo} */ (srv.address())).port, cookieFile: ck } }), { torCfg: /** @type {any} */ ({ proxyHost: "127.0.0.1", proxyPort: 9050 }) });
      srv.close();
      ok((v === null) === wantOk, "K3: SAFECOOKIE server accepted only if it owns the SOCKS listener in use (" + listeners[0] + "): " + v);
    }

    // residual 1: first run seeds history from the store
    await reset();
    store = memStore([record(A, { origin: "oracle" }), record(B, { origin: "oracle" }), record(C, { origin: "oracle" })]);
    const A2 = listing("mainnet-a", "y");
    await mirrorSync(base4(store, [A2, B, C]));
    const st1 = JSON.parse(await readFile(path.join(sdir, "mirror-state.json"), "utf8"));
    ok(st1.seenBlocks?.["mainnet-a"]?.length === 2, "residual 1: the first run records the block the store already had");
    ok(st1.added_since_last_run === 0, "residual 2: added_since_last_run is recorded in the private state");
    await mirrorSync(base4(store, [A, B, C], { now: new Date(NOW.getTime() + DAY) }));
    ok(store.m.get("mainnet-a").status === "pending" && same2(store.m.get("mainnet-a").payload, A2.payload), "residual 1: returning to the pre-deploy block goes to moderation");
    await reset();
    store = memStore([record(A, { origin: "oracle" })]);
    const logs = [];
    await mirrorSync(base4(store, [A, listing("mainnet-new", "q", { name: "New One", paynym: "+newone" })], { log: (...a) => logs.push(a.join(" ")) }));
    const st2 = JSON.parse(await readFile(path.join(sdir, "mirror-state.json"), "utf8"));
    ok(logs.some((l) => /AUTO-ADD mainnet-new/.test(l)) && st2.added_since_last_run === 1, "residual 2: every auto-added listing is logged and counted");
  } finally { await rm(sdir, { recursive: true, force: true }); }
}

// ---- Q1, Q2, K4 systemd ---------------------------------------------------------
{
  const { checkTorPath, torPathConfigured, parseConfig: pc } = await import("../scripts/mirror-sync.mjs");
  const { writeFileSync, chmodSync, existsSync } = await import("node:fs");
  const { createHmac, randomBytes } = await import("node:crypto");
  const cookie = Buffer.alloc(32, 7);
  const safeHandler = (seen, listeners) => (c) => c.on("data", (d) => { const line = d.toString(); seen.push(line);
    if (line.startsWith("AUTHCHALLENGE SAFECOOKIE ")) {
      const cn = Buffer.from(line.trim().split(" ")[2], "hex"); const sn = randomBytes(32);
      const h = createHmac("sha256", "Tor safe cookie authentication server-to-controller hash").update(Buffer.concat([cookie, cn, sn])).digest("hex");
      c.write("250 AUTHCHALLENGE SERVERHASH=" + h + " SERVERNONCE=" + sn.toString("hex") + "\r\n");
    } else if (line.startsWith("AUTHENTICATE")) c.write("250 OK\r\n");
    else if (line.includes("bootstrap")) c.write("250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100\r\n250 OK\r\n");
    else if (line.includes("listeners")) c.write("250-net/listeners/socks=" + listeners.map((x) => JSON.stringify(x)).join(" ") + "\r\n250 OK\r\n");
  });
  const dir = await mkdtemp(path.join(tmpdir(), "mirror-q-"));
  try {
    const ck = path.join(dir, "cookie"); writeFileSync(ck, cookie, { mode: 0o600 });
    // Q1: silent TCP server
    const silent = net.createServer(() => {});
    await new Promise((res) => silent.listen(0, "127.0.0.1", () => res(null)));
    let t0 = Date.now();
    let v = await Promise.race([checkTorPath(pc({ onion: ORACLE, paymentCode: operator.code, torControl: { port: /** @type {net.AddressInfo} */ (silent.address()).port, cookieFile: ck } }), { timeoutMs: 700 }),
      new Promise((res) => setTimeout(() => res("__HUNG__"), 5000))]);
    silent.close();
    ok(v !== "__HUNG__" && /in time/.test(String(v)) && Date.now() - t0 < 5000, "Q1: a silent control port is refused within the timeout (" + v + ")");

    // Q1 through mirrorSync: gate refusal is logged, lock released
    const sdir = path.join(dir, "state");
    const logs = [];
    const store = memStore([record(A, { origin: "oracle" })]);
    const silent2 = net.createServer(() => {});
    await new Promise((res) => silent2.listen(0, "127.0.0.1", () => res(null)));
    const realCheck = (c) => checkTorPath(c, { timeoutMs: 700 });
    const r = await Promise.race([mirrorSync({ config: { onion: ORACLE, paymentCode: operator.code, torControl: { port: /** @type {net.AddressInfo} */ (silent2.address()).port, cookieFile: ck } },
      store, now: NOW, log: (...a) => logs.push(a.join(" ")), dataDir: dir, serverDir: sdir, seedNodes: [], fetchDoc: docs([A]), checkTor: realCheck }),
      new Promise((res) => setTimeout(() => res({ ok: false, error: "__HUNG__" }), 6000))]);
    silent2.close();
    ok(!r.ok && /Tor path check failed: .*in time/.test(r.error || "") && logs.some((l) => /FAILED - Tor path check failed/.test(l)), "Q1: a silent control port fails the run and is logged");
    ok(!existsSync(path.join(sdir, "mirror.lock")), "Q1: the lock is released after the refusal");

    // Q2: unix socket in a world-writable directory
    const udir = path.join(dir, "u"); const { mkdir } = await import("node:fs/promises");
    await mkdir(udir);
    const sock = path.join(udir, "control"), socks = path.join(udir, "socks");
    let seen = [];
    const us = net.createServer(safeHandler(seen, ["unix:" + socks]));
    await new Promise((res) => us.listen(sock, () => res(null)));
    const ss = net.createServer(() => {});
    await new Promise((res) => ss.listen(socks, () => res(null)));
    chmodSync(udir, 0o777);
    const ucfg = pc({ onion: ORACLE, paymentCode: operator.code, torSocksPath: socks, torControl: { socket: sock, cookieFile: ck } });
    v = await checkTorPath(ucfg);
    ok(v !== null && /writable by group or others/.test(v) && seen.length === 0, "Q2: a control socket in a group/world writable directory is refused before anything is sent");
    chmodSync(udir, 0o700);
    v = await checkTorPath(ucfg);
    ok(v === null, "Q2 control: a SAFECOOKIE unix control socket in a private directory owned by the cookie owner passes (" + v + ")");
    ok(seen.length > 0 && !seen.some((l) => /AUTHENTICATE 0707/.test(l)) && seen.some((l) => /AUTHCHALLENGE SAFECOOKIE/.test(l)), "Q2: the raw cookie is never sent over the unix socket");
    chmodSync(socks, 0o600);
    us.close(); ss.close();

    // Q2: owner mismatch cannot be created without another uid; check a non-socket path instead
    const notsock = path.join(udir, "file"); writeFileSync(notsock, "x");
    v = await checkTorPath(pc({ onion: ORACLE, paymentCode: operator.code, torSocksPath: socks, torControl: { socket: notsock, cookieFile: ck } }));
    ok(v !== null && /not a socket|not owned/.test(v), "Q2: a control path that is not a socket is refused (" + v + ")");

    // K4 under systemd
    const prev = { n: process.env.NODE_ENV, t: process.env.MIRROR_TEST, i: process.env.INVOCATION_ID };
    process.env.MIRROR_TEST = "1"; process.env.INVOCATION_ID = "abc";
    ok(torPathConfigured(pc({ onion: ORACLE, paymentCode: operator.code, insecureTor: true })) !== null, "K4: insecureTor is refused under systemd even in test mode");
    delete process.env.INVOCATION_ID;
    ok(torPathConfigured(pc({ onion: ORACLE, paymentCode: operator.code, insecureTor: true })) === null, "K4 control: insecureTor is allowed in test mode outside systemd");
    if (prev.i !== undefined) process.env.INVOCATION_ID = prev.i;
    if (prev.t === undefined) delete process.env.MIRROR_TEST; else process.env.MIRROR_TEST = prev.t;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
ok(MIRRORED_FIELDS.includes("payload") && MIRRORED_FIELDS.includes("signed"), "the signed payload is always mirrored together with its signature");
console.log("\n" + passed + " assertions passed");
