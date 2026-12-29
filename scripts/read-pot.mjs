/** Reads a pot's public state from the indexer. Read-only. Shared by escrow-self.mjs and pot-runner.mjs. */
import { WebSocket } from 'ws';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { indexerPublicDataProvider } from '@midnightntwrk/midnight-js-indexer-public-data-provider';
import * as C from '../contracts/managed/sworn-escrow/contract/index.js';
export { C };

export const publicData = (EP) => indexerPublicDataProvider({ queryURL: EP.indexer, subscriptionURL: EP.indexerWS, webSocket: WebSocket });

export async function readPot(pub, address) {
  const read = await pub.queryContractState(address);
  if (!read) throw new Error(`no contract at ${address}`);
  // v9 only: a pot from before ledger 9 (Compact 0.31.1) is not this build, so it is refused here instead of being misread.
  const state = read.contractState.deserialize({ v9: { deserialize: (bytes) => ContractState.deserialize(bytes) } });
  return C.ledger(state.data);
}
