import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { maskSecrets } from "../../e2e/mask-secrets";

describe("maskSecrets", () => {
  it("hides every secret seed and keeps addresses and contract ids", () => {
    const first = Keypair.random();
    const second = Keypair.random();
    const contract = `C${"A".repeat(55)}`;
    const message = (one: string, two: string) =>
      `stellar contract invoke --source-account ${one} --id ${contract} -- approve --from ${first.publicKey()} failed (2):\nerror: "${two}"\n`;
    expect(maskSecrets(message(first.secret(), second.secret()))).toBe(
      message("<secret>", "<secret>"),
    );
  });
});
