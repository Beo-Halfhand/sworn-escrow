// sworn-escrow, SELF-FUNDED: your own wallet pays its DUST fees and submits through the node you name. First version 2026-11-01;
// moved to ledger 9 on 2026-12-29 (Compact 0.37.0, Midnight.js 6.0.0, wallet SDK 2.0.1).
//   1. Endpoints come from the shell or an env file you name (endpoints.mjs) and are never printed. There is no built-in node.
//   2. One-shot submit: author_submitExtrinsic on a fresh socket. (The wallet SDK's subscription was closed by the node on every
//      10-28 deploy; see BUILD-LOG.md.)
//   3. One try per run. A submit refused before the pool frees its DUST (wallet.revert) and the run stops. Wallet state is saved
//      only after a sync and after a landed tx, so a retry is a fresh run from clean state.
//   4. A lost socket is never resent. The indexer is asked for the transaction; if it is still unknown, the run stops.
//      Read state before any retry.
//   5. Each step reads pot state first. Already entered, settled, cancelled, revealed or paid means exit 0 and nothing is sent.
//   6. Every landed tx is logged as one line: TX <step> · hash <64-hex explorer hash> · id <ledger identifier> · block <n> · <status>
//   7. POT_FILE (default deployment.self.json) and PLAYERS_DIR (default .players-self) say where the pot and the tickets are kept.
//      deploy never overwrites a file and refuses deployment.json (the October NIGHTGATE pot file).
//   8. All output goes through mask-stdio.mjs.
// Usage (from <repo>):
//   node scripts/escrow-self.mjs endpoints        which variable each endpoint comes from (names + host only)
//   node scripts/escrow-self.mjs balance          sync the fee wallet; print tNIGHT + DUST (raw) and DUST registration; send nothing
//   POT_FILE=deployment.self-X.json node scripts/escrow-self.mjs deploy <stakeNight> <closeISO> <settleByISO> <claimFromISO>
//   POT_FILE=deployment.self-X.json node scripts/escrow-self.mjs attach <address>   write POT_FILE from on-chain state (never overwrites; checks the judge)
//   POT_FILE=… node scripts/escrow-self.mjs state [address]
//   POT_FILE=… node scripts/escrow-self.mjs enter <player> <racer> | settle <racer> | cancel | reveal <player> | claim <player> | refund <player>
// Wallet: DEPLOY_SEED_FILE (required, no default). Its synced state is saved in .wallet-state.<network>.json (600).
// Network: MIDNIGHT_NETWORK = preprod (default), preview, or undeployed (a local test chain). Never mainnet.
// Judge key: .judge-key (made here, 600). Proof server: MIDNIGHT_PROOF_SERVER (default http://127.0.0.1:6300).
import './mask-stdio.mjs';
import { WebSocket } from 'ws';
globalThis.WebSocket = WebSocket;
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { dirname } from 'node:path';
import { inspect } from 'node:util';
import pino from 'pino';
import { WalletFacade, WalletSeeds, ShieldedWallet, DustWallet, UnshieldedWallet, createKeystore, PublicKey, InMemoryTransactionHistoryStorage, WalletEntrySchema, mergeWalletEntries } from '@midnightntwrk/wallet-sdk';
import { Transaction, unshieldedToken } from '@midnightntwrk/midnight-js-protocol/v9';
import { CompiledContract } from '@midnightntwrk/midnight-js-protocol/v9/compact-js';
import { deployContract, submitCallTx } from '@midnightntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnightntwrk/midnight-js-http-client-proof-provider';
import { NodeZkConfigProvider } from '@midnightntwrk/midnight-js-node-zk-config-provider';
import { MidnightWalletProvider } from '@midnightntwrk/testkit-js';
import { memoryPrivateState } from './mem-private-state.mjs';
import { loadEndpoints, NETWORK } from './endpoints.mjs';
import { publicData, readPot, C } from './read-pot.mjs';
const { Contract, pureCircuits, Phase } = C;

const [mode = 'state', ...args] = process.argv.slice(2);
const t0 = Date.now(); const log = (m) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
const SEED_FILE = process.env.DEPLOY_SEED_FILE;
const STATE_FILE = `.wallet-state.${NETWORK}.json`, ZK = new URL('../contracts/managed/sworn-escrow', import.meta.url).pathname;
const POT_FILE = process.env.POT_FILE ?? 'deployment.self.json';
const PLAYERS = process.env.PLAYERS_DIR ?? '.players-self';
const EP = loadEndpoints();
const secretFile = (f) => { if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' }); return readFileSync(f, 'utf8').trim(); };
// Private state is in memory (mem-private-state.mjs): nothing on disk, no password. A deploy's upgrade key is not kept.
const env = {
  walletNetworkId: NETWORK, networkId: NETWORK,
  indexer: EP.indexer, indexerWS: EP.indexerWS, node: EP.nodeHttp, nodeWS: EP.node,
  proofServer: process.env.MIDNIGHT_PROOF_SERVER ?? 'http://127.0.0.1:6300', faucet: undefined,
};
const witnesses = { secretKey: ({ privateState }) => [privateState, Buffer.from(privateState.sk, 'hex')] };
const compiled = CompiledContract.make('SwornEscrow', Contract).pipe(CompiledContract.withWitnesses(witnesses), CompiledContract.withCompiledFileAssets(ZK));
const toSec = (iso) => { const ms = Date.parse(iso); if (!Number.isFinite(ms)) throw new Error(`bad time ${iso}`); return BigInt(Math.floor(ms / 1000)); };
const fmt = (s) => new Date(Number(s) * 1000).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ' PT';
const hex = (u8) => Buffer.from(u8).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function needEndpoints() {
  if (EP.missing.length) throw new Error(`endpoints missing: ${EP.missing.join(', ')}\n  ${EP.describe().join('\n  ')}`);
}

// ---------- wallet (state saved after sync, never after a failed submit) ----------
async function openWallet() {
  needEndpoints();
  if (!SEED_FILE) throw new Error('set DEPLOY_SEED_FILE to your test wallet\'s seed file (64 hex characters)');
  const master = readFileSync(SEED_FILE, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(master)) throw new Error('DEPLOY_SEED_FILE is not 64 hex characters');
  const seeds = WalletSeeds.fromMasterSeed(new Uint8Array(Buffer.from(master, 'hex')));
  const ks = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, NETWORK);
  const saved = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : null;
  const configuration = WalletFacade.resolveConfiguration({ networkId: NETWORK, indexerClientConnection: { indexerHttpUrl: env.indexer, indexerWsUrl: env.indexerWS },
    provers: { v9: { kind: 'server', url: new URL(env.proofServer) } }, relayURL: new URL(env.nodeWS),
    txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
    costParameters: { additionalFeeOverhead: 300_000_000_000_000n, feeBlocksMargin: 5 } });
  const wallet = await WalletFacade.init({ configuration,
    shielded: (c) => saved ? ShieldedWallet(c).restore(saved.shielded) : ShieldedWallet(c).startWithSeed(seeds.shielded),
    unshielded: (c) => saved ? UnshieldedWallet(c).restore(saved.unshielded) : UnshieldedWallet(c).startWithPublicKey(PublicKey.fromKeyStore(ks)),
    dust: (c) => saved ? DustWallet(c).restore(saved.dust) : DustWallet(c).startWithSeed(seeds.dust) });
  await wallet.start(seeds);
  for (const line of EP.describe()) log(line);
  log(saved ? `wallet restored from saved state (${saved.savedAt ?? '?'}) — catching up…` : 'no saved state — full sync from genesis (about an hour the first time)…');
  const prog = (x) => { if (!x || typeof x !== 'object') return '?'; const a = x.appliedIndex ?? x.appliedId, t = x.highestRelevantWalletIndex ?? x.highestTransactionId ?? x.highestIndex; const done = typeof x.isStrictlyComplete === 'function' ? x.isStrictlyComplete() : false; return `${a ?? '?'}/${t ?? '?'}${done ? ' ✓' : ''}`; };
  let last = null; const sub = wallet.state().subscribe({ next: (x) => { last = x; }, error: (e) => log(`state stream error: ${inspect(e, { depth: 6 })}`) });
  const tick = setInterval(() => { if (!last) return log('… connecting (no wallet state yet)');
    log(`… sync shielded ${prog(last.shielded?.progress)} · unshielded ${prog(last.unshielded?.progress)} · dust ${prog(last.dust?.progress)} · isSynced ${last.isSynced}`); }, 30000);
  const s = await wallet.waitForSyncedState(); clearInterval(tick); sub.unsubscribe();
  log(`synced · tNIGHT(raw) ${s.unshielded.balances[unshieldedToken().raw] ?? 0n} · DUST(raw) ${s.dust.balance(new Date())}`);
  const save = async () => { writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify({ savedAt: new Date().toISOString(),
    shielded: await wallet.shielded.serializeState(), unshielded: await wallet.unshielded.serializeState(), dust: await wallet.dust.serializeState() }), { mode: 0o600 });
    renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
    log(`wallet state saved (${STATE_FILE}, 600)`); };
  await save();
  return { wallet, seeds, ks, save, synced: s };
}

// ---------- submit: one shot, never resent blind ----------
// Midnight.js 6 wraps an error thrown by submitTx and drops its fields, so what happened to the send is kept here, not on the error.
let lastId = null, left = false;   // left: the transaction may have reached the node
async function probeLanded(identifier) {
  const query = `{ transactions(offset:{identifier:"${identifier}"}) { hash block { height } ... on RegularTransaction { identifiers transactionResult { status } } } }`;
  try {
    const r = await fetch(env.indexer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null; const t = (await r.json())?.data?.transactions?.[0];
    if (t?.block?.height == null || t?.transactionResult?.status == null) return null;
    return { hash: t.hash, height: t.block.height, status: t.transactionResult.status };
  } catch { return null; }
}
async function waitLanded(identifier, ms) { const end = Date.now() + ms; for (;;) { const f = await probeLanded(identifier); if (f || Date.now() > end) return f; await sleep(6000); } }

async function encodeExtrinsic(bytes) {   // encode over HTTP, submit over WS
  const { ApiPromise, HttpProvider } = await import('@polkadot/api');
  const api = await ApiPromise.create({ provider: new HttpProvider(env.node), noInitWarn: true });
  try { return api.tx.midnight.sendMnTransaction('0x' + hex(bytes)).toHex(); }
  finally { try { await api.disconnect(); } catch { /* best effort */ } }
}
function submitExtrinsic(extrinsicHex, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(env.nodeWS); let done = false;
    const settle = (fn, v) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch { /* gone */ } fn(v); };
    const lost = (m) => { const e = new Error(m); e.transport = true; settle(reject, e); };
    const timer = setTimeout(() => lost(`no reply in ${timeoutMs / 1000}s`), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'author_submitExtrinsic', params: [extrinsicHex] }));
    ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } if (m?.id !== 1) return;
      if (m.error) settle(reject, Object.assign(new Error(`node rejected: ${m.error.code} ${m.error.message}${m.error.data !== undefined ? ' | ' + JSON.stringify(m.error.data) : ''}`), { code: m.error.code }));
      else settle(resolve, String(m.result)); };
    ws.onerror = (ev) => lost(`websocket error during submit: ${ev?.message ?? 'connection failed'}`);
    ws.onclose = (ev) => lost(`socket closed before the reply (${ev?.code ?? '?'})`);
  });
}
async function submitOnce(wallet, bytes) {
  const id = String(Transaction.deserialize('signature', 'proof', 'binding', bytes).identifiers().at(-1)); lastId = id; left = false;
  const release = () => wallet.revert(wallet.adoptTransaction(bytes, 'Finalized'));
  let xt;
  try { xt = await encodeExtrinsic(bytes); }
  catch (e) { try { await release(); } catch { /* run stops, state not saved */ } throw new Error(`could not encode the extrinsic (nothing sent): ${e?.message ?? e}`); }
  log(`submitting ${id} (one-shot author_submitExtrinsic)…`);
  left = true;
  try { await submitExtrinsic(xt); log('node took it into the pool; waiting for the indexer…'); return id; }
  catch (e) {
    const m = String(e?.message ?? e);
    if (/\b1013\b|already imported/i.test(m)) { log('node: already in the pool (1013), so the first send worked'); return id; }
    if (e?.transport) {
      log(`lost the socket before the reply: ${m}. NOT resending; probing the indexer for ${id.slice(0, 18)}… for 90 s`);
      if (await waitLanded(id, 90000)) { log('it landed'); return id; }
      throw new Error(`submit outcome unknown for ${id}: it may still land. Run "state" before any retry; do not resend.`);
    }
    left = false;
    try { await release(); log('refused before the pool: DUST note released (wallet.revert); nothing spent'); } catch { log('refused before the pool; DUST release failed (state is not saved this run)'); }
    throw e;
  }
}

/** A call or deploy threw. Works out from the chain what happened, and never resends. Returns the landed record, or throws. */
async function afterError(step, e) {
  const failed = e?.name === 'TxFailedError' ? e.record : null;
  if (failed) { txLine(step, failed); return { ...failed, applied: false }; }
  if (!left || !lastId) throw e;   // nothing left this machine, or the node refused it
  const f = await waitLanded(lastId, 120000);
  if (!f) throw new Error(step === 'deploy'
    ? `deploy: outcome unknown for ${lastId}: it may still land. Do NOT deploy again before you have looked this id up on the indexer or an explorer. If it landed: attach <address>. (${e?.message ?? e})`
    : `${step}: outcome unknown for ${lastId}: it may still land. Run "state" before any retry; do not resend. (${e?.message ?? e})`);
  const rec = { txHash: f.hash, blockHeight: f.height, status: f.status };
  txLine(step, rec);
  log(`(the run errored after sending, but the transaction is on chain: ${e?.message ?? e})`);
  return { ...rec, applied: f.status === 'SUCCESS' };
}

async function providers(w) {
  const wp = await MidnightWalletProvider.withWallet(pino({ level: 'warn' }), env, w.wallet, w.seeds, w.ks);
  wp.submitTx = (tx) => submitOnce(w.wallet, tx.serialize());
  const pub = Object.create(publicData(EP)), watch = pub.watchForTxData;
  pub.watchForTxData = (id) => Promise.race([watch.call(pub, id), sleep(360000).then(() => { throw new Error(`${id} not on the indexer after 6 min: it may still land. Run "state" before any retry.`); })]);
  const zk = new NodeZkConfigProvider(ZK);
  return { privateStateProvider: memoryPrivateState(), publicDataProvider: pub, zkConfigProvider: zk, proofProvider: httpClientProofProvider(env.proofServer, zk),
    walletProvider: wp, midnightProvider: wp, config: { networkId: NETWORK, ttlSeconds: 3600 } };
}
const txLine = (step, d) => log(`TX ${step} · hash ${d?.txHash ?? '?'} · id ${lastId ?? d?.txId ?? '?'} · block ${d?.blockHeight ?? '?'} · ${d?.status ?? '?'}`);

// ---------- pot ----------
// NFC first (11-01): the board's "fōmz" is precomposed (U+014D); a decomposed o + U+0304 typed in a shell would hash differently.
// For ASCII names, and for NFC input, this gives the same bytes as the October scripts.
const racer = (name) => new Uint8Array(createHash('sha256').update(`sworn-escrow:racer:v0:${String(name).normalize('NFC').trim().toLowerCase()}`).digest());
const addrOf = () => { if (!existsSync(POT_FILE)) throw new Error(`no pot file ${POT_FILE} (set POT_FILE)`); return JSON.parse(readFileSync(POT_FILE, 'utf8')).address; };
const playerFile = (n) => `${PLAYERS}/${String(n).replace(/[^a-z0-9_-]/gi, '')}.json`;
const loadPlayer = (n) => { const f = playerFile(n); if (!existsSync(f)) throw new Error(`no player ${n} in ${PLAYERS} — enter first`); return JSON.parse(readFileSync(f, 'utf8')); };
const idOf = (skHex) => pureCircuits.playerId(Buffer.from(skHex, 'hex'));
const phaseName = (L) => Object.keys(Phase).find((k) => Phase[k] === L.phase);

async function pubLedger(addr) {
  needEndpoints();
  return readPot(publicData(EP), addr);
}
async function showState(addr) {
  const L = await pubLedger(addr);
  log(`pot ${addr}\n  phase ${phaseName(L)} · stake(raw) ${L.stake} · entries ${L.entryCount} · winners revealed ${L.rightCount}`
    + `\n  close ${fmt(L.closeTime)} · settleBy ${fmt(L.settleBy)} · claimFrom ${fmt(L.claimFrom)}`);
  return L;
}

async function call(circuitId, who, sk, argsFor) {
  const addr = addrOf(), w = await openWallet(), p = await providers(w);
  await p.privateStateProvider.forContract(addr).set(who, { sk });
  const args = typeof argsFor === 'function' ? argsFor(w) : argsFor;
  log(`${circuitId} as ${who}: proving + submitting (one try)…`);
  try {
    const r = await submitCallTx(p, { compiledContract: compiled, contractAddress: addr, circuitId, privateStateId: who, args });
    txLine(circuitId, r.public);
  } catch (e) {   // nothing landed: afterError throws and the wallet state is not saved, so the next run starts from before the submit
    const rec = await afterError(circuitId, e);
    if (!rec.applied) { await w.save(); await w.wallet.stop(); throw new Error(`${circuitId} landed but the call was NOT applied (${rec.status}): fee spent, pot unchanged`); }
  }
  await w.save(); await w.wallet.stop(); await showState(addr);
}

// ---------- pot file from chain (attach, and deploy recovery) ----------
async function gql(query) {
  const r = await fetch(env.indexer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(20000) });
  const j = await r.json(); if (j.errors) throw new Error(`indexer: ${JSON.stringify(j.errors).slice(0, 300)}`); return j.data;
}
async function deployTxOf(address) {
  const d = await gql(`{ contractAction(address:"${address}") { __typename ... on ContractDeploy { transaction { hash block { height } ... on RegularTransaction { identifiers transactionResult { status } } } } } }`);
  const t = d?.contractAction?.transaction; return t ? { hash: t.hash, id: t.identifiers?.at(-1) ?? null, block: t.block?.height, status: t.transactionResult?.status } : null;
}
async function writePotFile(address, how) {
  if (/(^|\/)deployment\.json$/.test(POT_FILE)) throw new Error('POT_FILE=deployment.json is the NIGHTGATE pot file — pick a new name');
  if (existsSync(POT_FILE)) throw new Error(`${POT_FILE} exists — will not overwrite`);
  const L = await pubLedger(address), tx = await deployTxOf(address);
  const judgeId = hex(pureCircuits.playerId(Buffer.from(secretFile('.judge-key'), 'hex')));
  if (hex(L.judge) !== judgeId) throw new Error('this pot\'s judge is NOT our .judge-key: settle/cancel would be refused. Not writing a pot file.');
  const iso = (s) => new Date(Number(s) * 1000).toISOString().replace('.000Z', 'Z');
  writeFileSync(POT_FILE, JSON.stringify({ address, txHash: tx?.hash ?? null, txId: tx?.id ?? lastId ?? null, round: hex(L.round), judgeId,
    stakeRaw: String(L.stake), close: iso(L.closeTime), settleBy: iso(L.settleBy), claimFrom: iso(L.claimFrom), via: 'self', [how]: new Date().toISOString() }, null, 1) + '\n', { flag: 'wx', mode: 0o644 });
  if (tx && how === 'attachedAt') log(`TX deploy · hash ${tx.hash} · id ${tx.id ?? '?'} · block ${tx.block} · ${tx.status}`);
  log(`${how === 'attachedAt' ? 'ATTACHED' : 'RECOVERED'} ${address} · judge = our .judge-key ✓ · saved ${POT_FILE}`);
}

// Pre-checks: read the pot first; a step that is already done exits 0 without sending anything.
const done = (msg) => { log(`already done: ${msg}. Nothing sent.`); return true; };
async function preJudge(want) {
  const L = await pubLedger(addrOf()), ph = phaseName(L);
  if (ph === 'open') return false;
  if (want === 'cancel') { if (ph === 'cancelled') return done('pot is cancelled'); throw new Error(`pot is ${ph}, not cancelled — will not cancel`); }
  if (ph === 'settled' && hex(L.winner) === hex(want)) return done('pot is settled with this winner');
  throw new Error(`pot is ${ph}${ph === 'settled' ? ' with a DIFFERENT winner' : ''} — will not settle`);
}
async function prePlayer(pl, step) {
  const L = await pubLedger(addrOf()), me = idOf(pl.sk);
  if (!L.entries.member(me)) { if (step === 'enter') return false; throw new Error('this player has no entry in this pot'); }
  if (step === 'enter') return done('this player is entered');
  if (step === 'reveal' && L.winners.member(me)) return done('this player has revealed');
  if ((step === 'claim' || step === 'refund') && L.paid.member(me)) return done('this player is already paid');
  return false;
}

try {
  if (mode === 'endpoints') { for (const line of EP.describe()) log(line); if (EP.missing.length) { log(`missing: ${EP.missing.join(', ')}`); process.exitCode = 1; } }
  else if (mode === 'balance') {
    const w = await openWallet();
    const coins = w.synced.unshielded.availableCoins ?? [];
    log(`NIGHT coins ${coins.length} · registered for DUST ${coins.filter((c) => c.meta?.registeredForDustGeneration === true).length}`);
    await w.wallet.stop();
  } else if (mode === 'deploy') {
    const [stakeNight, close, settleBy, claimFrom] = args;
    if (!claimFrom) throw new Error('usage: POT_FILE=deployment.<name>.json deploy <stakeNight> <closeISO> <settleByISO> <claimFromISO>');
    if (/(^|\/)deployment\.json$/.test(POT_FILE)) throw new Error('POT_FILE=deployment.json is the NIGHTGATE pot file — pick a new name');
    if (existsSync(POT_FILE)) throw new Error(`${POT_FILE} exists — pick a new name (deploy never overwrites)`);
    if (!existsSync(dirname(POT_FILE))) throw new Error(`the folder for ${POT_FILE} doesn't exist. Nothing was sent`);
    const stake = BigInt(Math.round(Number(stakeNight) * 1e6));   // tNIGHT has 6 decimals
    const judgeSk = secretFile('.judge-key'), judgeId = pureCircuits.playerId(Buffer.from(judgeSk, 'hex'));
    const round = randomBytes(32);
    const w = await openWallet(), p = await providers(w);
    log(`deploying · stake ${stakeNight} tNIGHT · close ${close} · settleBy ${settleBy} · claimFrom ${claimFrom} — proving takes a minute…`);
    let d;
    try {
      d = await deployContract(p, { compiledContract: compiled, privateStateId: 'deployer', initialPrivateState: { sk: randomBytes(32).toString('hex') },
        args: [round, judgeId, stake, toSec(close), toSec(settleBy), toSec(claimFrom)] });
    } catch (e) {   // a failure after the deploy landed must not lose the pot (it happened on 11-01)
      const rec = await afterError('deploy', e);
      await w.save(); await w.wallet.stop();
      if (!rec.applied) throw new Error(`the deploy landed but was NOT applied (${rec.status}): fee spent, no pot`);
      const dep = (await gql(`{ transactions(offset:{identifier:"${lastId}"}) { contractActions { __typename address } } }`))?.transactions?.[0]?.contractActions?.find((x) => x.__typename === 'ContractDeploy');
      if (!dep) throw new Error(`the deploy landed (${lastId}) but the indexer names no pot for it. Look it up before you deploy again.`);
      log(`THE POT IS AT ${dep.address}`);
      await writePotFile(dep.address, 'recoveredAt'); await showState(dep.address);
      throw new Error(`the pot is live and ${POT_FILE} was written; only a step after landing failed: ${e?.message ?? e}`);
    }
    const pub = d.deployTxData.public, address = pub.contractAddress;
    txLine('deploy', pub);
    log(`THE POT IS AT ${address}`);   // before the file is written: a full disk must not lose the address
    writeFileSync(POT_FILE, JSON.stringify({ address, txHash: pub.txHash ?? null, txId: lastId ?? pub.txId ?? null, round: hex(round), judgeId: hex(judgeId),
      stakeRaw: String(stake), close, settleBy, claimFrom, via: 'self', deployedAt: new Date().toISOString() }, null, 1) + '\n', { flag: 'wx' });
    log(`saved ${POT_FILE}`);
    await w.save(); await w.wallet.stop();
    await showState(address);
  } else if (mode === 'enter') {
    const [name, pick] = args; if (!pick) throw new Error('usage: enter <player> <racer>');
    mkdirSync(PLAYERS, { recursive: true, mode: 0o700 });
    const f = playerFile(name), addr = addrOf();
    let pl;
    if (existsSync(f)) {   // a retry after a failed run reuses the same keys, but only for this pot and only while not entered
      pl = JSON.parse(readFileSync(f, 'utf8'));
      if (pl.contract !== addr) throw new Error(`${name} already has an entry file for another pot`);
      if (pl.racer !== pick) throw new Error(`${name}'s entry file picks a different racer — use that racer or a new player name`);
      log(`${name}: entry file exists for this pot — checking the pot before retrying`);
    } else {
      pl = { sk: randomBytes(32).toString('hex'), salt: randomBytes(32).toString('hex'), racer: pick, contract: addr };
      writeFileSync(f, JSON.stringify(pl) + '\n', { mode: 0o600, flag: 'wx' });
    }
    if (!(await prePlayer(pl, 'enter'))) {
      const commitment = pureCircuits.commitmentOf(racer(pick), Buffer.from(pl.salt, 'hex'));
      await call('enter', `player:${name}`, pl.sk, (w) => [commitment, { bytes: Buffer.from(String(w.ks.getAddress()), 'hex') }]);
    }
  } else if (mode === 'settle') {
    if (!args[0]) throw new Error('usage: settle <racer>');
    if (!(await preJudge(racer(args[0])))) await call('settle', 'judge', secretFile('.judge-key'), [racer(args[0])]);
  } else if (mode === 'cancel') {
    if (!(await preJudge('cancel'))) await call('cancel', 'judge', secretFile('.judge-key'), []);
  } else if (mode === 'reveal') {
    const pl = loadPlayer(args[0]);
    if (!(await prePlayer(pl, 'reveal'))) await call('reveal', `player:${args[0]}`, pl.sk, [racer(pl.racer), Buffer.from(pl.salt, 'hex')]);
  } else if (mode === 'claim') {
    const pl = loadPlayer(args[0]);
    if (!(await prePlayer(pl, 'claim'))) {
      const L = await pubLedger(addrOf()); if (!L.rightCount) throw new Error('no revealed winners — nothing to claim (refund opens at claimFrom)');
      const share = (L.stake * L.entryCount) / L.rightCount; log(`share = ${L.stake} × ${L.entryCount} ÷ ${L.rightCount} = ${share} (raw)`);
      await call('claim', `player:${args[0]}`, pl.sk, [share]);
    }
  } else if (mode === 'refund') {
    const pl = loadPlayer(args[0]);
    if (!(await prePlayer(pl, 'refund'))) await call('refund', `player:${args[0]}`, pl.sk, []);
  } else if (mode === 'attach') {
    if (!/^[0-9a-f]{64}$/.test(args[0] ?? '')) throw new Error('usage: POT_FILE=deployment.<name>.json attach <64-hex contract address>');
    needEndpoints(); await writePotFile(args[0], 'attachedAt'); await showState(args[0]);
  } else if (mode === 'state') {
    await showState(args[0] ?? addrOf());
  } else throw new Error(`unknown mode ${mode}`);
} catch (e) { log(`FAILED: ${e?.message ?? e}\n${inspect(e?.cause ?? e, { depth: 5 }).slice(0, 2000)}`); process.exitCode = 1; }
process.exit();
