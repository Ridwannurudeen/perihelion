const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ED25519_PUBLIC_KEY = 6 << 3;
const CONTRACT = 2 << 3;

function decodeBase32(text: string): Uint8Array | null {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(bytes);
}

function crc16xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    }
  }
  return crc & 0xffff;
}

function validVersion(value: string, version: number): boolean {
  if (typeof value !== "string" || value.length !== 56) return false;
  const raw = decodeBase32(value);
  if (!raw || raw.length !== 35 || raw[0] !== version) return false;
  const crc = crc16xmodem(raw.subarray(0, 33));
  return raw[33] === (crc & 0xff) && raw[34] === ((crc >> 8) & 0xff);
}

export function isValidEd25519PublicKey(value: unknown): boolean {
  return typeof value === "string" && validVersion(value, ED25519_PUBLIC_KEY);
}

export function isValidContract(value: unknown): boolean {
  return typeof value === "string" && validVersion(value, CONTRACT);
}
