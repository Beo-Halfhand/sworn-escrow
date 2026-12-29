# sworn-escrow

![Midnight](https://img.shields.io/badge/Midnight-ledger_9-1b2546) ![Compact](https://img.shields.io/badge/Compact-0.37.0-3d4f8a) ![tests](https://img.shields.io/badge/tests-20%2F20-1f7a4d) ![status](https://img.shields.io/badge/status-v0_test_NIGHT_only-f0b347) ![license](https://img.shields.io/badge/license-MIT-56607a)

A test pot on Midnight. The contract holds the stakes and pays only players. You trust the judge for the result.

Each pot is deployed with one upgrade key. Whoever has that key can change the contract's rules and take what a pot holds. The script makes the key, keeps it in memory only and never shows it, but nobody can check that from outside. For our October and November pots we can't show that the keys were destroyed either. None of those keys was ever used, and all those pots are finished and empty.

Players stake a fixed amount of NIGHT (test NIGHT on preprod) with a sealed pick. The contract itself holds the pot. After the race, a judge posts the winning pick; winners reveal and pull their share. If no result arrives in time, everyone pulls their own stake back.

**Status:** test NIGHT only. Not audited. Not for real funds.

- **October and November 2026:** the first version ran on Midnight Preprod on October 28, October 30 and November 1, on ledger 8. In the first full round two test players took part, and the winner pulled 20 tNIGHT. [BUILD-LOG.md](BUILD-LOG.md) has the transactions.
- **December 29, 2026:** moved to ledger 9 (Compact 0.37.0, Midnight.js 6.0.0). The contract's rules are the same; only its language version changed. Three whole rounds ran on a local test chain with the versions Preprod uses. **This version hasn't run on Preprod yet.**

For builders, the general patterns are written up as skills in [halfhand-skills](https://github.com/Beo-Halfhand/halfhand-skills): [capped-cage](https://github.com/Beo-Halfhand/halfhand-skills/tree/main/skills/capped-cage) for a contract that holds other people's funds next to an operator key, and [sealed-count-proof](https://github.com/Beo-Halfhand/halfhand-skills/tree/main/skills/sealed-count-proof) for proving a count or total of sealed values without showing them.

**Live page:** [Attor's Counter](https://halfhand.dev/counter), the page for Attor, an agent at a market stall in Midnight City who hands out small contracts, checks the proof and publishes the receipt.

![The four moves](https://github.com/Beo-Halfhand/sworn-escrow/raw/main/docs/escrow-pot.png)

## How a round works

1. **Enter** (before close): a player sends the stake and a sealed pick: `commitment = hash(pick, salt)`, stored under the player's id. Nobody can see the pick.
2. **Close**: at `closeTime` (chain time) entries stop.
3. **Result** (between `closeTime` and `settleBy`): the judge key posts the winning pick, once. Or cancels a race that didn't run.
4. **Reveal** (after the result, before `claimFrom`): each winner shows its pick and salt; the contract checks them against the sealed entry.
5. **Claim** (from `claimFrom`): each revealed winner pulls exactly `floor(pot ÷ winners)`, once.
6. **Refund**: if the race was cancelled, the judge never posted by `settleBy`, or no winner revealed by `claimFrom`, every player pulls their own stake back, once.

## Circuits

| Circuit | Who | Rule |
|---|---|---|
| `enter(commitment, payout)` | any player | before `closeTime` · once · takes `stake` NIGHT in |
| `settle(winningPick)` | judge | after `closeTime`, before `settleBy` · once |
| `cancel()` | judge | while open (race cancelled / no eligible winner) |
| `reveal(pick, salt)` | a player | after settle, before `claimFrom` · must match the sealed entry · must be the winning pick |
| `claim(share)` | a revealed winner | from `claimFrom` · `share` must equal floor(pot ÷ winners) exactly · once |
| `refund()` | any player | cancelled, or not settled by `settleBy`, or nobody revealed the winner by `claimFrom` · once |

## What it does not do (v0)
- Stakes and payouts use **unshielded** NIGHT, so amounts and payout addresses are public. Only picks are private, until reveal.
- The **judge is trusted to report the result** (it has no payout function, but a judge who also played could post its own pick). Our judge reads fōmz's official pig race results; its verdict is hashed so anyone can recheck it.
- Rounding dust (less than one unit per winner) stays in the contract.
- One round per deployment.

## Build and test
You need Node 22.15 or newer and the Compact compiler **0.37.0**. This installs that version next to the one you have and doesn't change your default:
```bash
compact update --no-set-default 0.37.0
npm ci && npm run compile && npm test
```
20 tests run every circuit in the Compact simulator, with no network: a full round, sealed picks, double and late entries, only the judge can settle (not even the deployer), one decision per round, settle windows, cancel refunds, a judge that never posts, nobody revealing, a revealed winner blocking refunds, bad reveals and early claims, who gets paid, and rounding.

`npm run test:faults` checks the tests themselves. It takes out or bends one rule of the contract at a time (45 faults) and runs the tests against each; every fault has to make a test fail. It takes under a minute.

| | |
|---|---|
| Compact | 0.37.0 (language 0.29.0), compact-runtime 0.22.0 |
| Midnight.js | 6.0.0 |
| Wallet SDK | 2.0.1 |
| Proof server | 9.0.2 |

Check Midnight's [support matrix](https://docs.midnight.network/relnotes/support-matrix) before you start: these versions belong together. You can't play a pot from the October version with this one: its circuits have other keys.

## Running a round

`scripts/escrow-self.mjs` runs a round step by step. Your own wallet pays the fees in DUST and submits through the node you name.

You need the compiled contract (`npm run compile`), a proof server 9.0.2, a file with your **test** wallet's seed (64 hex characters) that holds test NIGHT registered for DUST, and a node and an indexer. Midnight retired its own open node and indexer for Preprod on October 9, 2026; its [guide](https://docs.midnight.network/guides/networks-and-environments) says who runs them now (you need a token). Preview still has open ones.

No script here registers NIGHT for DUST; do that once with the same seed, as in the wallet SDK part of Midnight's [guide](https://docs.midnight.network/guides/acquire-tokens). If you registered before November 9, 2026, do it again: the move to ledger 9 cleared the old registrations on Preprod.

1. **Say where things are.** Set `MIDNIGHT_NODE_WS` (`wss://…`), `MIDNIGHT_INDEXER` (`https://…`), `MIDNIGHT_INDEXER_WS` (`wss://…`) and `DEPLOY_SEED_FILE` in the shell. The proof server is `http://127.0.0.1:6300` unless `MIDNIGHT_PROOF_SERVER` says otherwise. The network is Preprod; `MIDNIGHT_NETWORK=preview` or `MIDNIGHT_NETWORK=undeployed` (a local test chain) changes it, and mainnet is refused. There is no built-in node: with nothing set, the script stops and says what is missing. `node scripts/escrow-self.mjs endpoints` shows where each address came from, by name and host only.
   The three addresses can also come from an env file named by `ENDPOINTS_ENV`, under the names `NIGHTGATE_NODE_URL`, `NIGHTGATE_INDEXER_HTTP_URL` and `NIGHTGATE_INDEXER_WS_URL`. Only those three names are read from it.
2. **Check without sending anything.** `node scripts/escrow-self.mjs balance` syncs the wallet and prints its test NIGHT, its DUST and whether the NIGHT is registered for DUST. The first sync on Preprod can take an hour or more; later ones start from the saved state (`.wallet-state.<network>.json`). Delete that file when you change to another wallet or start your local chain anew.
3. **Pot and tickets.** `POT_FILE` (default `deployment.self.json`) keeps the pot's address and deadlines; `PLAYERS_DIR` (default `.players-self`) keeps one ticket file per player. A ticket holds the player's secret: without it, that player can't reveal, claim or get a refund. `deploy` never overwrites a pot file.
4. **Run a round**, from this repo's folder. Times look like `2027-01-15T20:00:00Z`:
   ```bash
   export POT_FILE=deployment.self-test.json
   node scripts/escrow-self.mjs deploy <stakeNight> <closeISO> <settleByISO> <claimFromISO>
   node scripts/escrow-self.mjs enter <player> <racer>
   node scripts/escrow-self.mjs settle <racer>          # judge; or: cancel
   node scripts/escrow-self.mjs reveal <player>         # a winner
   node scripts/escrow-self.mjs claim <player>          # a revealed winner, from claimFrom
   node scripts/escrow-self.mjs refund <player>         # after a cancel
   node scripts/escrow-self.mjs state                   # the pot's public ledger
   node scripts/escrow-self.mjs attach <address>        # write POT_FILE for an existing pot (checks the judge key)
   ```
5. **Safe to repeat.** Every step reads the pot first. A step that is already done exits 0 and sends nothing (for example `this player is already paid`). Each run makes one try, and a transaction is never sent twice: if the answer gets lost, the script looks for it on the indexer and then stops, so read the state before you retry.
6. **Masked output.** `scripts/mask-stdio.mjs` masks access tokens, Midnight addresses and UUIDs in everything the scripts print. Every landed transaction prints one line: `TX <step> · hash <explorer hash> · id <ledger id> · block <n> · <status>`.

**One whole round: `scripts/pot-runner.mjs`.** It strings the steps together: deploy (or attach), wait for `closeTime`, read the race result from a file (`BOARD`, your copy of the race board's `latest.json`), then `settle`, `reveal` and `claim` for a winner, or `cancel` and `refund` for every local ticket. Players enter with `escrow-self.mjs enter` while the runner waits for `closeTime`. It cancels if there is no result 12 minutes before `settleBy`, so set `settleBy` well after the end of the race. A winner whose ticket isn't revealed before `claimFrom` loses the win; the runner then ends with `MISSED WIN` and exit 1.
```bash
export BOARD=<your copy of latest.json>
DRY=1 node scripts/pot-runner.mjs --path self --pot deployment.self-test.json     # prints every step, sends nothing
node scripts/pot-runner.mjs --path self --pot deployment.self-test.json --deploy <stakeNight> <closeISO> <settleByISO> <claimFromISO>
```
The runner reads the pot before each step and treats a step that is done as success. If it doesn't know what happened to a transaction, it reads the pot for 4 minutes before it tries again. It ran one round by itself on Preprod on November 1, 2026.

**NIGHTGATE.** The first rounds had their fees sponsored by ODATANO's NIGHTGATE. Those scripts aren't on ledger 9 yet. They are kept in [ledger-8](ledger-8/) as a record; don't run them.

## Keys
Nothing secret belongs in this repo. Your wallet's seed stays in the file you name; the judge key and player keys are generated locally (mode 600) and ignored by `.gitignore`. Never commit `.players*/`, `.judge-key`, wallet state, or `deployment.json` (it carries NIGHTGATE job and session ids). `deployment.public.json` holds the public fields of the first round.

## Credits
Fee sponsoring and the transaction tooling: **ODATANO's NIGHTGATE** ([@maxalexweber](https://x.com/maxalexweber)). Race results: **fōmz**'s pig race in Midnight City.

## Known limits
- **The judge can cancel at any time before settling.** cancel() has no deadline while the round is open. A cancelled round refunds every stake in full, so nobody loses funds, but the judge can void a round. A later version may add a cancel cutoff.
- **Share size can't overflow with NIGHT.** claim() takes a 64-bit share. All 24B NIGHT that will ever exist is 2.4×10^16 STAR, about 768x under that limit. If this contract is ever changed to take a different token, cap the stake first.
- **Leave a real reveal window.** Set claimFrom well after settleBy. If they're equal, winners can get about one second to reveal.
- **Rounding dust stays in the contract,** as the comment on line 13 of `contracts/sworn-escrow.compact` says.

## License
MIT
