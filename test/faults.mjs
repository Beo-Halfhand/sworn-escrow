// Do the tests notice when a rule goes missing? Plants one fault at a time in a copy of the contract, compiles it (no keys) and runs
// the contract tests against it. Every fault has to make a test fail. npm run test:faults (about a minute, needs Compact 0.37.0).
// Exit 0: all caught. 1: a fault went unnoticed, or a fault or the unchanged contract couldn't be judged.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = readFileSync(join(ROOT, 'contracts/sworn-escrow.compact'), 'utf8'), VERSION = readFileSync(join(ROOT, '.compact-version'), 'utf8').trim();
const drop = (circuit, line) => ({ name: `${circuit}: without ${line.trim()}`, circuit, from: line, to: '' });
const swap = (circuit, name, from, to) => ({ name: `${circuit}: ${name}`, circuit, from, to });
const FAULTS = [
  drop('constructor', 'assert(disclose(stakeAmount) > 0, "stake must be positive");'),
  swap('constructor', 'settleBy may equal close', 'disclose(close) < disclose(settleDeadline)', 'disclose(close) <= disclose(settleDeadline)'),
  drop('constructor', 'assert(disclose(settleDeadline) <= disclose(claimStart), "claimFrom must be at or after settleBy");'),
  swap('constructor', 'claimFrom may not equal settleBy', 'disclose(settleDeadline) <= disclose(claimStart)', 'disclose(settleDeadline) < disclose(claimStart)'),
  drop('enter', 'assert(phase == Phase.open, "entries are closed");'),
  drop('enter', 'assert(blockTimeLt(closeTime), "entries are closed");'),
  drop('enter', 'assert(!entries.member(me), "already entered");'),
  drop('enter', 'receiveUnshielded(nativeToken(), stake as Uint<128>);'),
  swap('enter', 'counts an entry twice', 'entryCount.increment(1);', 'entryCount.increment(2);'),
  swap('enter', 'stores the pick seal as the payout address', 'payTo.insert(me, disclose(payout));', 'payTo.insert(me, UserAddress { bytes: disclose(commitment) });'),
  drop('settle', 'assert(disclose(playerId(secretKey())) == judge, "judge only");'),
  drop('settle', 'assert(phase == Phase.open, "already settled or cancelled");'),
  drop('settle', 'assert(blockTimeGte(closeTime), "entries still open");'),
  drop('settle', 'assert(blockTimeLt(settleBy), "too late to settle");'),
  drop('cancel', 'assert(disclose(playerId(secretKey())) == judge, "judge only");'),
  drop('cancel', 'assert(phase == Phase.open, "already settled or cancelled");'),
  swap('cancel', 'only before close', 'assert(phase == Phase.open,', 'assert(phase == Phase.open && blockTimeLt(closeTime),'),
  drop('reveal', 'assert(phase == Phase.settled, "not settled");'),
  drop('reveal', 'assert(blockTimeLt(claimFrom), "reveal window closed");'),
  drop('reveal', 'assert(entries.member(me), "no entry");'),
  drop('reveal', 'assert(!winners.member(me), "already revealed");'),
  drop('reveal', 'assert(commitmentOf(pick, salt) == entries.lookup(me), "reveal does not match entry");'),
  drop('reveal', 'assert(disclose(pick) == winner, "not the winning pick");'),
  drop('reveal', 'rightCount.increment(1);'),
  drop('claim', 'assert(phase == Phase.settled, "not settled");'),
  drop('claim', 'assert(blockTimeGte(claimFrom), "claims not open yet");'),
  drop('claim', 'assert(winners.member(me), "not a winner");'),
  drop('claim', 'assert(!paid.member(me), "already paid");'),
  drop('claim', 'assert(s * n <= pot, "share too large");'),
  drop('claim', 'assert((s + 1) * n > pot, "share too small");'),
  swap('claim', 'the last share test lets one unit less through', '(s + 1) * n > pot', '(s + 1) * n >= pot'),
  drop('claim', 'paid.insert(me);'),
  swap('claim', 'pays the stake instead of the share', 'sendUnshielded(nativeToken(), s as Uint<128>', 'sendUnshielded(nativeToken(), stake as Uint<128>'),
  drop('refund', 'assert(entries.member(me), "no entry");'),
  drop('refund', 'assert(!paid.member(me), "already paid");'),
  drop('refund', 'assert(cancelled || neverSettled || nobodyRight, "no refund: the round is live or has winners");'),
  swap('refund', 'never after a cancel', 'const cancelled = phase == Phase.cancelled;', 'const cancelled = false;'),
  swap('refund', 'never when the judge stays silent', 'const neverSettled = phase == Phase.open && blockTimeGte(settleBy);', 'const neverSettled = false;'),
  swap('refund', 'open after settleBy even with a result', 'phase == Phase.open && blockTimeGte(settleBy)', 'blockTimeGte(settleBy)'),
  swap('refund', 'before settleBy', 'phase == Phase.open && blockTimeGte(settleBy)', 'phase == Phase.open'),
  swap('refund', 'before claimFrom when nobody has revealed yet', 'phase == Phase.settled && blockTimeGte(claimFrom) && rightCount', 'phase == Phase.settled && rightCount'),
  swap('refund', 'although there are winners', ' && rightCount.read() == 0', ''),
  drop('refund', 'paid.insert(me);'),
  swap('playerId', 'another label', 'sworn-escrow:player:v0', 'sworn-escrow:player:v1'),
  swap('commitmentOf', 'the salt is left out', 'pad(32, "sworn-escrow:commit:v0"), pick, salt]', 'pad(32, "sworn-escrow:commit:v0"), pick, pick]'),
];

/** The contract with one fault, changed inside its own circuit only. */
export function plant({ circuit, from, to }) {
  const at = SRC.search(circuit === 'constructor' ? /^constructor\(/m : new RegExp(`^export (pure )?circuit ${circuit}\\(`, 'm'));
  const end = SRC.indexOf('\n}', at), body = SRC.slice(at, end);
  if (at < 0 || body.split(from).length !== 2) throw new Error(`"${from}" is not in ${circuit} exactly once`);
  return SRC.slice(0, at) + body.replace(from, () => to) + SRC.slice(end);
}

const run = (cmd, args, env = {}) => new Promise((res) => execFile(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, timeout: 90_000 }, (e, out, err) => res({ code: e ? e.code ?? 'killed' : 0, text: out + err })));
mkdirSync(join(ROOT, 'contracts/managed'), { recursive: true });
const WORK = mkdtempSync(join(ROOT, 'contracts/managed/.faults-'));
async function judge(source, i) {
  const file = join(WORK, `${i}.compact`), dir = join(WORK, String(i)); writeFileSync(file, source);
  const c = await run('compact', ['compile', `+${VERSION}`, '--skip-zk', file, dir]);
  if (c.code !== 0) return { verdict: 'BROKEN', why: c.text.trim().split('\n').slice(-3).join(' ') };
  const t = await run(process.execPath, ['--test', '--test-reporter=tap', 'test/sworn-escrow.test.mjs'], { MANAGED: relative(join(ROOT, 'test'), dir) });
  const failed = [...t.text.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]), passed = (t.text.match(/^ok \d+ - /gm) ?? []).length;
  if (t.code === 0 && !failed.length && passed) return { verdict: 'ALIVE' };
  if (failed.length && failed.length + passed >= 20) return { verdict: 'caught', why: failed[0] };   // a test file that can't load is no catch
  return { verdict: 'BROKEN', why: t.text.trim().split('\n').slice(-3).join(' ') };
}

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { rmSync(WORK, { recursive: true, force: true }); process.exit(130); });
let bad = 0;
try {
  const base = await judge(SRC, 'unchanged');
  if (base.verdict !== 'ALIVE') { console.log(`the unchanged contract fails its own tests (${base.why}); nothing else means anything`); bad = 1; }
  else {
    const results = []; let next = 0;
    await Promise.all(Array.from({ length: 3 }, async () => { for (let i; (i = next++) < FAULTS.length;) { let r; try { r = await judge(plant(FAULTS[i]), i); } catch (e) { r = { verdict: 'BROKEN', why: e.message }; } results[i] = r; } }));
    results.forEach((r, i) => { if (r.verdict !== 'caught') bad++; console.log(`${r.verdict.padEnd(7)} ${FAULTS[i].name}${r.why ? `  ← ${r.why}` : ''}`); });
    console.log(`${FAULTS.length} faults planted, ${results.filter((r) => r.verdict === 'caught').length} caught, ${bad} not`);
  }
} finally { rmSync(WORK, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
