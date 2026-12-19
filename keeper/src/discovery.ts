import { Address, StrKey, hash, xdr } from "@stellar/stellar-sdk";

export const MAX_DISCOVERED_LOANS = 10_000;

export interface DiscoveryResult {
  /** Every discovered escrow, deterministic counter order first. */
  escrows: string[];
  /** Escrows derived from the cover's loan counter. */
  counterEscrows: string[];
  /** Escrows listed in the deployment file that were not already found by counter. */
  listedEscrows: string[];
  /** Listed escrows the cover does not know about. */
  ignoredListed: string[];
  /** Number of is_escrow probes used by the counter scan. */
  probes: number;
}

export interface DiscoveryParams {
  cover: string;
  networkPassphrase: string;
  listedLoans?: readonly string[];
  isEscrow: (escrow: string) => Promise<boolean>;
  maxScan?: number;
}

/**
 * The cover deploys loan escrows with `deployer().with_current_contract(salt)`
 * where `salt` is the loan counter (`u64` big-endian in the last 8 bytes,
 * starting at 0). The contract id depends only on the cover address, the salt
 * and the network id, so every loan can be derived without events or a cover
 * list view and then confirmed with the permissionless `is_escrow` view.
 */
export function escrowAddressForCounter(
  cover: string,
  counter: number,
  networkPassphrase: string,
): string {
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new Error(`loan counter must be a non-negative safe integer: ${counter}`);
  }
  const salt = Buffer.alloc(32);
  salt.writeBigUInt64BE(BigInt(counter), 24);
  const networkId = hash(Buffer.from(networkPassphrase, "utf8"));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId,
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(cover).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/**
 * Discover all loans for a cover. The deterministic counter scan is the
 * primary source; any escrows listed in the deployment file are verified
 * with `is_escrow` and merged in so a future cover change cannot hide loans.
 */
export async function discoverLoans(params: DiscoveryParams): Promise<DiscoveryResult> {
  const maxScan = params.maxScan ?? MAX_DISCOVERED_LOANS;
  const scanned: string[] = [];
  let probes = 0;
  for (let counter = 0; counter < maxScan; counter += 1) {
    const candidate = escrowAddressForCounter(params.cover, counter, params.networkPassphrase);
    probes += 1;
    if (!(await params.isEscrow(candidate))) break;
    scanned.push(candidate);
    if (counter === maxScan - 1) {
      throw new Error(
        `loan discovery reached the scan cap of ${maxScan}; refusing to truncate loans silently`,
      );
    }
  }

  const escrows = [...scanned];
  const listedEscrows: string[] = [];
  const ignoredListed: string[] = [];
  const seen = new Set(escrows);
  for (const listed of params.listedLoans ?? []) {
    if (seen.has(listed)) continue;
    if (await params.isEscrow(listed)) {
      seen.add(listed);
      escrows.push(listed);
      listedEscrows.push(listed);
    } else {
      ignoredListed.push(listed);
    }
  }
  return { escrows, counterEscrows: scanned, listedEscrows, ignoredListed, probes };
}
