#!/usr/bin/env node
// Offline self-test for scripts/mirror-sync.mjs: the merge rules, the trust gate
// and the scheduling helpers. No Tor, no network: the oracle is a fake document
// signed with a throwaway wallet, and the store is an in-memory object.
//
// Run: node server/mirror-selftest.mjs   (exit 0 = all assertions passed)
import assert from "node:assert";
import net from "node:net";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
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
const { planMirror, mirrorSync, parseConfig, originOf, nextRunDelayMs, MIRRORED_FIELDS } = await import("../scripts/mirror-sync.mjs");
const { waitForTor, socksReady } = await import("../scripts/update.mjs");
import { canonicalPairing, verifySignedPayload } from "./crypto.ts";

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
const record = (n, extra = {}) => ({ id: n.id, network: n.network, name: n.name, status: "approved", paymentCodes: [n.paymentCode], paynym: n.paynym,
  jurisdiction: n.jurisdiction, country: n.country, hardware: n.hardware, payload: n.payload, signed: n.signed, ...extra });
const opDoc = (w = operator) => {
  const text = "http://" + ORACLE + "/\n\nBIP47: " + operator.code;
  return { onion: "http://" + ORACLE + "/", paymentCode: operator.code, verifySigned: block(text, w) };
};
const cfgRaw = { onion: ORACLE, paymentCode: operator.code };
const cfg = parseConfig(cfgRaw);
const verify = (n) => verifySignedPayload({ signedText: n.signed, expectedMessage: canonicalPairing(n.payload), network: "bitcoin" });
const NOW = new Date("2026-12-14T00:00:00Z");
const DAY = 86400000;
const plan = (o) => planMirror({ oracleNodes: [], records: [], cfg, now: NOW, verify, ...o });
const types = (p) => p.actions.map((a) => a.type + ":" + a.id).sort();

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
  ok(types(p).join() === "delete:mainnet-b", "after the grace period it is deleted");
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
  ok(!dup.actions.length && dup.skipped[0].why.includes("same Dojo"), "an oracle listing for a Dojo already listed by a local record is not duplicated");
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
  ok(types(again).join() === "keep:mainnet-anchor", "a second run leaves the hidden anchor alone");
  const later = plan({ oracleNodes: [A, BEACH], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle" }), record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString(), shadow: true } })], seedNodes: [ANCHOR], now: new Date(NOW.getTime() + 40 * DAY) });
  ok(!later.actions.some((x) => x.type === "delete"), "the hidden anchor is never deleted, so the seed cannot come back");
  const gone = plan({ oracleNodes: [A], records: [record(A, { origin: "oracle" }), record(BEACH, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString() } }),
    record(ANCHOR, { origin: "oracle", status: "rejected", mirror: { hidden_at: new Date(NOW.getTime() - 40 * DAY).toISOString(), shadow: true } })], seedNodes: [ANCHOR] });
  ok(types(gone).join() === "delete:mainnet-beach,keep:mainnet-anchor", "when the oracle drops its listing the anchor stays hidden");
}
{
  const p = plan({ oracleNodes: [A, listing("mainnet-anchor", "z", { hardware: "oracle says" })], records: [record(A, { origin: "oracle" })], seedNodes: [ANCHOR] });
  ok(types(p).join() === "add:mainnet-anchor" && !p.actions.some((x) => x.shadow), "an oracle listing under the anchor's own id is imported as a store record and needs no shadow");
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
  ok(originOf(record(A), c2, O).origin === "oracle", "adoptLegacy adopts an unmarked record the oracle lists (by id)");
  ok(originOf(record(listing("mainnet-zz", "a")), c2, O).origin === "oracle", "...or by pairing URL");
  ok(originOf(record(A, { source: "bootstrap-import:" + ORACLE }), cfg, O).origin === "oracle", "bootstrap-import from the oracle counts as oracle origin");
  ok(originOf(record(A, { source: "bootstrap-import:" + "b".repeat(56) + ".onion" }), cfg, O).origin === "local", "an import from another directory does not");
  ok(originOf(record(C, { id: "mainnet-old" }), c2, O).origin === "oracle", "adoptIds adopts a record the oracle no longer lists, so it can be removed");
  ok(originOf(record(A, { id: "mainnet-mine", origin: "oracle" }), c2, O).origin === "local", "localIds always wins");
  const p = plan({ oracleNodes: [A], records: [record(A)], cfg: c2 });
  ok(types(p).join() === "adopt:mainnet-a", "adopting stamps the marker on a matching record");
}

// ---- the whole run, with a fake oracle and an in-memory store -----------------
const memStore = (init) => {
  const m = new Map(init.map((r) => [r.id, structuredClone(r)]));
  return { m, listSubmissions: async () => [...m.values()].map((r) => structuredClone(r)),
    putSubmission: async (r) => { m.set(r.id, structuredClone(r)); return r; }, deleteSubmission: async (id) => { m.delete(id); } };
};
const docs = (nodes, op = opDoc()) => async (p) => p === "/data/operator.json" ? op : { generated_at: "2026-12-14T00:00:00Z", nodes };
const dir = await mkdtemp(path.join(tmpdir(), "mirror-test-"));
const quiet = () => {};
try {
  const local = record(C, { origin: "local" });
  const store = memStore([record(A, { origin: "oracle" }), record(B, { origin: "oracle" }), local]);
  const before = JSON.stringify([...store.m.values()]);
  const B2 = listing("mainnet-b", "b", { hardware: "upgraded" });
  const D = listing("mainnet-d", "d");
  const base = { config: cfgRaw, store, now: NOW, log: quiet, dataDir: dir, seedNodes: [], fetchCodes: async () => [], fetchDoc: docs([A, B2, D]) };

  let r = await mirrorSync({ ...base, dryRun: true });
  ok(r.ok && r.counts.add === 1 && r.counts.update === 1, "dry run reports the planned changes");
  ok(JSON.stringify([...store.m.values()]) === before, "dry run changes nothing");
  ok(await readFile(path.join(dir, "mirror-status.json")).then(() => false, () => true), "dry run writes no status file");

  r = await mirrorSync(base);
  ok(r.ok && store.m.get("mainnet-d")?.origin === "oracle" && store.m.get("mainnet-d").status === "approved", "apply adds the new listing, marked as oracle origin");
  ok(store.m.get("mainnet-b").hardware === "upgraded", "apply updates the changed listing");
  ok(JSON.stringify(store.m.get("mainnet-c")) === JSON.stringify(local), "apply leaves the local listing byte-for-byte alone");
  const st = JSON.parse(await readFile(path.join(dir, "mirror-status.json"), "utf8"));
  ok(st.ok && st.last_success === NOW.toISOString() && st.source_generated_at === "2026-12-14T00:00:00Z", "status records the last success and the oracle's own timestamp");

  r = await mirrorSync({ ...base, fetchDoc: docs([A, B2]) });
  ok(store.m.get("mainnet-d").status === "rejected" && store.m.get("mainnet-d").mirror.hidden_at, "a dropped listing is hidden on apply");
  r = await mirrorSync({ ...base, now: new Date(NOW.getTime() + 15 * DAY), fetchDoc: docs([A, B2]) });
  ok(!store.m.has("mainnet-d"), "and deleted once the grace period has passed");

  // trust gate
  const snap = JSON.stringify([...store.m.values()]);
  r = await mirrorSync({ ...base, fetchDoc: docs([], opDoc(rogue)) });
  ok(!r.ok && /operator binding/.test(r.error) && JSON.stringify([...store.m.values()]) === snap, "an operator.json signed by the wrong key changes nothing");
  const other = wallet("zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong");
  r = await mirrorSync({ ...base, config: { ...cfgRaw, paymentCode: other.code }, fetchDoc: docs([A]) });
  ok(!r.ok && /DIFFERENT payment code/.test(r.error), "an oracle whose code is not the pinned one is refused");
  const st2 = JSON.parse(await readFile(path.join(dir, "mirror-status.json"), "utf8"));
  ok(st2.ok === false && st2.last_success, "a failed run is recorded without erasing the last success");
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

    const run = (nodes, extra = {}) => mirrorSync({ config: cfgRaw, store: realStore, now: NOW, log: quiet, dataDir: pd,
      fetchCodes: async () => [], fetchDoc: docs(nodes), ...extra });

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

    r = await run([A, BEACH], { now: new Date(NOW.getTime() + 60 * DAY) });
    ok(await realStore.getSubmission("mainnet-anchor"), "later syncs never delete the shadow");
    const gone = await realStore.pruneRejected(14, NOW.getTime() + 60 * DAY);
    ok(!gone.includes("mainnet-anchor") && await realStore.getSubmission("mainnet-anchor"), "the retention sweep never prunes the shadow");
    await rebuild();
    ok(!(await pub()).includes("mainnet-anchor"), "so the anchor stays hidden");

    // The oracle lists the anchor's own id: the store record is restored with the oracle's data.
    r = await run([A, BEACH, listing("mainnet-anchor", "z", { hardware: "oracle says" })], { now: new Date(NOW.getTime() + 61 * DAY) });
    const back = await realStore.getSubmission("mainnet-anchor");
    ok(back.status === "approved" && back.hardware === "oracle says" && !back.mirror, "an oracle listing under the anchor's id takes the shadow's place");
    await rebuild();
    ok((await pub()).includes("mainnet-anchor"), "and is published from the store");
  } finally {
    await rm(SCRATCH_STORE, { recursive: true, force: true });
    await rm(SCRATCH_DATA, { recursive: true, force: true });
  }
}
ok(MIRRORED_FIELDS.includes("payload") && MIRRORED_FIELDS.includes("signed"), "the signed payload is always mirrored together with its signature");
console.log("\n" + passed + " assertions passed");
