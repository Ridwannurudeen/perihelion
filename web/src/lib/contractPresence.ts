/**
 * Minimal read-only contract existence check for public pages that must not
 * load the Stellar SDK. It encodes each contract's instance LedgerKey and
 * asks the Soroban RPC for those ledger entries.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeContractId(id: string): Uint8Array | null {
  if (!/^C[A-Z2-7]{55}$/.test(id)) return null;
  let bits = "";
  for (const character of id) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value < 0) return null;
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  if (bytes.length !== 35 || bytes[0] !== 0x10) return null;
  return new Uint8Array(bytes.slice(1, 33));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function contractInstanceKey(id: string): string | null {
  const payload = decodeContractId(id);
  if (!payload) return null;
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 6); // LedgerKey CONTRACT_DATA
  view.setInt32(4, 1); // ScAddress CONTRACT
  bytes.set(payload, 8);
  view.setInt32(40, 20); // ScVal LEDGER_KEY_CONTRACT_INSTANCE
  view.setInt32(44, 1); // ContractDataDurability PERSISTENT
  return toBase64(bytes);
}

export async function readContractPresence(
  rpcUrl: string,
  ids: string[],
): Promise<Record<string, boolean> | null> {
  const keys = ids.map(contractInstanceKey);
  if (keys.length === 0 || keys.some((key) => key === null)) return null;
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getLedgerEntries",
      params: { keys },
    }),
  });
  if (!response.ok) return null;
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) return null;
  const result = (body as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return null;
  const entries = (result as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;
  const present = new Set(
    entries
      .map((entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { key?: unknown }).key === "string"
          ? (entry as { key: string }).key
          : null,
      )
      .filter((key): key is string => key !== null),
  );
  const presence: Record<string, boolean> = {};
  ids.forEach((id, index) => {
    presence[id] = present.has(keys[index]!);
  });
  return presence;
}
