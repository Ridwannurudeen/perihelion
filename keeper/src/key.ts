import { execFileSync } from "node:child_process";
import { Keypair } from "@stellar/stellar-sdk";

export type KeySource =
  | { kind: "secret"; secret: string }
  | { kind: "identity"; identity: string; stellarBin: string }
  | { kind: "none" };

export interface LoadedKeeper {
  keypair: Keypair;
  address: string;
}

export type CommandRunner = (bin: string, args: readonly string[]) => string;

function defaultRunner(bin: string, args: readonly string[]): string {
  return execFileSync(bin, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function loadKeeperKeypair(
  source: KeySource,
  runCommand: CommandRunner = defaultRunner,
): LoadedKeeper {
  if (source.kind === "none") {
    throw new Error("watch-only mode has no keeper key");
  }
  let secret: string;
  if (source.kind === "secret") {
    secret = source.secret.trim();
    if (secret.length === 0) throw new Error("KEEPER_SECRET is empty");
  } else {
    if (source.identity.trim().length === 0) {
      throw new Error("stellar-cli identity name is empty");
    }
    try {
      secret = runCommand(source.stellarBin, ["keys", "secret", source.identity]).trim();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `could not read stellar-cli identity "${source.identity}" with "${source.stellarBin}": ${detail}`,
      );
    }
    if (secret.length === 0) {
      throw new Error(`stellar-cli returned an empty secret for identity "${source.identity}"`);
    }
  }
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(secret);
  } catch {
    throw new Error("keeper secret is not a valid Stellar secret key");
  }
  return { keypair, address: keypair.publicKey() };
}
