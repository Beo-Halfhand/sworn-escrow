/**
 * In-memory private state for Midnight.js 6: records are kept per contract address. Nothing is written to disk, so there is no password.
 * sworn-escrow keeps no private state between calls: every call gets its sk from .judge-key or the ticket file. A deploy also stores
 * the pot's upgrade key here, and it is gone when the process ends.
 */
export function memoryPrivateState() {
  const records = new Map(), signing = new Map(), norm = (a) => String(a).toLowerCase();
  return {
    forContract(address) {
      const pre = `${norm(address)}:`;
      return {
        contractAddress: address,
        set: async (id, state) => { records.set(pre + id, state); },
        get: async (id) => records.get(pre + id) ?? null,
        remove: async (id) => { records.delete(pre + id); },
        clear: async () => { for (const k of [...records.keys()]) if (k.startsWith(pre)) records.delete(k); },
      };
    },
    clearAll: async () => { records.clear(); },
    setSigningKey: async (address, key) => { signing.set(norm(address), key); },
    getSigningKey: async (address) => signing.get(norm(address)) ?? null,
    removeSigningKey: async (address) => { signing.delete(norm(address)); },
    clearSigningKeys: async () => { signing.clear(); },
  };
}
