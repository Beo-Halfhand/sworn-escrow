// Simulator tests for the contract: no network, no proofs, no real tokens. npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createConstructorContext, createCircuitContext, sampleContractAddress } from '@midnight-ntwrk/compact-runtime';
// MANAGED picks another build of the contract: test/faults.mjs runs these tests against builds with one planted fault each.
const { Contract, ledger, pureCircuits, Phase } = await import(new URL(`${process.env.MANAGED ?? '../contracts/managed/sworn-escrow'}/contract/index.js`, import.meta.url).href);

const witnesses = { secretKey: ({ privateState }) => [privateState, privateState.sk] };
const b32 = () => new Uint8Array(randomBytes(32));
const COIN = '00'.repeat(32), ADDR = sampleContractAddress();
const T0 = 1_900_000_000, CLOSE = T0 + 3600, SETTLE_BY = CLOSE + 3600, CLAIM_FROM = SETTLE_BY + 600;
const X = b32(), Y = b32();   // two racers (hash of agent id, computed off-chain)

async function newPot(stake = 10n, { close = CLOSE, settleBy = SETTLE_BY, claimFrom = CLAIM_FROM } = {}) {
  const contract = new Contract(witnesses);
  const deployer = { sk: b32() }, judge = { sk: b32() };
  const init = await contract.initialState(createConstructorContext(deployer, COIN), b32(), pureCircuits.playerId(judge.sk), stake, BigInt(close), BigInt(settleBy), BigInt(claimFrom));
  let data = init.currentContractState.data, who = deployer, now = T0;
  const as = (p) => { who = p; };
  const at = (t) => { now = t; };
  // One call on a fresh context, as on chain: a call that throws leaves the state as it was. Returns the call's effects.
  const call = async (name, ...args) => {
    const ctx = createCircuitContext({ circuitId: name, contractAddress: ADDR, coinPublicKeyOrZswapState: COIN, contractState: data, privateState: who, time: now });
    const q = (await contract.impureCircuits[name](ctx, ...args)).context.callContext.currentQueryContext;
    data = q.state; return q.effects;
  };
  return { deployer, judge, as, at, call, state: () => ledger(data) };
}
const player = (pick) => ({ sk: b32(), pick, salt: b32(), addr: { bytes: b32() } });
const idOf = (p) => pureCircuits.playerId(p.sk);
const enter = (r, p) => { r.as(p); return r.call('enter', pureCircuits.commitmentOf(p.pick, p.salt), p.addr); };
const outs = (fx) => [...(fx.unshieldedOutputs?.values?.() ?? [])];
const ins = (fx) => [...(fx.unshieldedInputs?.values?.() ?? [])];

const paidTo = (fx) => [...(fx.claimedUnshieldedSpends?.entries?.() ?? [])].map(([key, amount]) => ({ to: JSON.stringify(key), amount }));
const isTo = (fx, p, amount) => { const all = paidTo(fx); assert.equal(all.length, 1); assert.equal(all[0].amount, amount); assert.ok(all[0].to.includes(Buffer.from(p.addr.bytes).toString('hex')), 'paid to the address given at entry'); };

test('full round: enter → settle → reveal → claim (winners split the pot)', async () => {
  const r = await newPot(10n); const a = player(X), b = player(X), c = player(Y);
  const e = await enter(r, a); await enter(r, b); await enter(r, c);
  assert.ok(ins(e).includes(10n), 'enter takes the stake in');
  assert.equal(r.state().entryCount, 3n);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  assert.equal(r.state().phase, Phase.settled);
  r.as(a); await r.call('reveal', a.pick, a.salt);
  r.as(b); await r.call('reveal', b.pick, b.salt);
  r.as(c); await assert.rejects(() => r.call('reveal', c.pick, c.salt), /not the winning pick/);
  assert.equal(r.state().rightCount, 2n);
  r.at(CLAIM_FROM);
  r.as(a);
  await assert.rejects(() => r.call('claim', 16n), /share too large/);
  await assert.rejects(() => r.call('claim', 14n), /share too small/);
  const pa = await r.call('claim', 15n);
  assert.ok(outs(pa).includes(15n), 'claim pays 15 out of the contract');
  await assert.rejects(() => r.call('claim', 15n), /already paid/);
  r.as(b); await r.call('claim', 15n);
  r.as(c); await assert.rejects(() => r.call('claim', 15n), /not a winner/);
  await assert.rejects(() => r.call('refund'), /no refund/);
});

test('sealed: only the hash is on chain until reveal', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a);
  assert.notDeepEqual(r.state().entries.lookup(idOf(a)), X);
});

test('rejects: double entry, entry at/after close', async () => {
  const r = await newPot(); const a = player(X), late = player(X);
  await enter(r, a); await assert.rejects(() => enter(r, a), /already entered/);
  r.at(CLOSE); await assert.rejects(() => enter(r, late), /entries are closed/);
});

test('nobody but the judge can settle or cancel — not even the deployer', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a); r.at(CLOSE);
  r.as(r.deployer); await assert.rejects(() => r.call('settle', X), /judge only/); await assert.rejects(() => r.call('cancel'), /judge only/);
  r.as(a); await assert.rejects(() => r.call('settle', X), /judge only/);
});

test('rejects: settle before close, settle after settleBy', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a);
  r.as(r.judge); await assert.rejects(() => r.call('settle', X), /entries still open/);
  r.at(SETTLE_BY); await assert.rejects(() => r.call('settle', X), /too late to settle/);
});

test('cancel → everyone pulls their own stake back, once', async () => {
  const r = await newPot(10n); const a = player(X), b = player(Y); await enter(r, a); await enter(r, b);
  r.as(a); await assert.rejects(() => r.call('refund'), /no refund/);
  r.as(r.judge); await r.call('cancel');
  r.as(a); const ra = await r.call('refund'); assert.ok(outs(ra).includes(10n));
  await assert.rejects(() => r.call('refund'), /already paid/);
  r.as(b); await r.call('refund');
  r.as(r.judge); await assert.rejects(() => r.call('settle', X), /already settled or cancelled/);
});

test('judge never settles → refunds open at settleBy, not before', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a);
  r.at(SETTLE_BY - 1); r.as(a); await assert.rejects(() => r.call('refund'), /no refund/);
  r.at(SETTLE_BY); await r.call('refund');
});

test('nobody reveals the winning pick → refunds at claimFrom, not before', async () => {
  const r = await newPot(); const a = player(X), b = player(Y); await enter(r, a); await enter(r, b);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  r.as(a); await assert.rejects(() => r.call('refund'), /no refund/);
  r.at(CLAIM_FROM); await r.call('refund'); r.as(b); await r.call('refund');
});

test('a revealed winner blocks refunds for everyone', async () => {
  const r = await newPot(); const a = player(X), b = player(Y); await enter(r, a); await enter(r, b);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X); r.as(a); await r.call('reveal', a.pick, a.salt);
  r.at(CLAIM_FROM); r.as(b); await assert.rejects(() => r.call('refund'), /no refund/);
  r.as(a); await r.call('claim', 20n);
});

test('rejects: reveal after claimFrom, claim before claimFrom, wrong salt, someone else\'s pick', async () => {
  const r = await newPot(); const a = player(X), thief = player(Y); await enter(r, a); await enter(r, thief);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  r.as(a); await assert.rejects(() => r.call('reveal', a.pick, b32()), /does not match/);
  r.as(thief); await assert.rejects(() => r.call('reveal', a.pick, a.salt), /does not match/);
  r.as(a); await r.call('reveal', a.pick, a.salt); await assert.rejects(() => r.call('claim', 20n), /claims not open yet/);
  r.at(CLAIM_FROM); r.as(thief); await assert.rejects(() => r.call('reveal', thief.pick, thief.salt), /reveal window closed/);
});

test('rounding: 4 × 7 = 28 split 3 ways → 9 each, 1 unit of dust stays', async () => {
  const r = await newPot(7n); const ps = [player(X), player(X), player(X), player(Y)]; for (const p of ps) await enter(r, p);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  for (const p of ps.slice(0, 3)) { r.as(p); await r.call('reveal', p.pick, p.salt); }
  r.at(CLAIM_FROM); for (const p of ps.slice(0, 3)) { r.as(p); await r.call('claim', 9n); }
});

// ---------- added with the move to ledger 9 (2026-12-29): rules the first eleven tests never touched ----------
test('a payout and a refund go to the address the player gave at entry', async () => {
  const r = await newPot(10n); const a = player(X), b = player(Y); await enter(r, a); await enter(r, b);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X); r.as(a); await r.call('reveal', a.pick, a.salt);
  r.at(CLAIM_FROM); isTo(await r.call('claim', 20n), a, 20n);
  const q = await newPot(10n); const c = player(X); await enter(q, c); q.as(q.judge); await q.call('cancel');
  q.as(c); isTo(await q.call('refund'), c, 10n);
});

test('the constructor refuses a zero stake and deadlines out of order', async () => {
  await assert.rejects(() => newPot(0n), /stake must be positive/);
  await assert.rejects(() => newPot(10n, { settleBy: CLOSE }), /settleBy must be after close/);
  await assert.rejects(() => newPot(10n, { claimFrom: SETTLE_BY - 1 }), /claimFrom must be at or after settleBy/);
  const s = (await newPot(10n, { claimFrom: SETTLE_BY })).state();
  assert.deepEqual([s.closeTime, s.settleBy, s.claimFrom], [CLOSE, SETTLE_BY, SETTLE_BY].map(BigInt));
});

test('a cancelled pot takes no more entries, before close too', async () => {
  const r = await newPot(); r.as(r.judge); await r.call('cancel');
  await assert.rejects(() => enter(r, player(X)), /entries are closed/);
});

test('the judge decides once: no cancel after a result, no second result', async () => {
  const r = await newPot(); await enter(r, player(X)); r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  await assert.rejects(() => r.call('cancel'), /already settled or cancelled/);
  await assert.rejects(() => r.call('settle', Y), /already settled or cancelled/);
  assert.deepEqual(r.state().winner, X);
});

test('the judge can still cancel after close, as long as there is no result', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a);
  r.at(CLOSE + 60); r.as(r.judge); await r.call('cancel');
  assert.equal(r.state().phase, Phase.cancelled); r.as(a); await r.call('refund');
});

test('one reveal per player, and only a player can reveal', async () => {
  const r = await newPot(); const a = player(X); await enter(r, a);
  r.at(CLOSE); r.as(r.judge); await r.call('settle', X);
  r.as(player(X)); await assert.rejects(() => r.call('reveal', X, b32()), /no entry/);
  r.as(a); await r.call('reveal', a.pick, a.salt);
  await assert.rejects(() => r.call('reveal', a.pick, a.salt), /already revealed/);
  assert.equal(r.state().rightCount, 1n);
});

test('no reveal and no claim before there is a result, not even for a pick of all zeros', async () => {
  const r = await newPot(); const z = player(new Uint8Array(32)); await enter(r, z);
  await assert.rejects(() => r.call('reveal', z.pick, z.salt), /not settled/);
  r.at(CLAIM_FROM); await assert.rejects(() => r.call('claim', 10n), /not settled/);
});

test('someone who never entered gets no refund', async () => {
  const r = await newPot(); await enter(r, player(X)); r.as(r.judge); await r.call('cancel');
  r.as(player(X)); await assert.rejects(() => r.call('refund'), /no entry/);
});

test('the ids and seals are plain SHA-256, the same as in October, so old tickets keep their meaning', () => {
  const tag = (t) => Buffer.concat([Buffer.from(t)], 32), sha = (...p) => new Uint8Array(createHash('sha256').update(Buffer.concat(p)).digest());
  const sk = b32(), pick = b32(), salt = b32(); for (const u of [sk, pick, salt]) u[31] = 7;
  assert.deepEqual(pureCircuits.playerId(sk), sha(tag('sworn-escrow:player:v0'), sk));
  assert.deepEqual(pureCircuits.commitmentOf(pick, salt), sha(tag('sworn-escrow:commit:v0'), pick, salt));
});
