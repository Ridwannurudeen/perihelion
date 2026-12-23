import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs } from "./check-docs.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BASE = await checkDocs();

function readDoc(rel) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

async function addedFailure(rel, addedLine, messageRe, options = {}) {
  const original = readDoc(rel);
  const files = { [rel]: `${original}\n${addedLine}`, ...(options.files ?? {}) };
  const result = await checkDocs({ ...options, files });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.ok(
    newFailures.some((line) => line.startsWith(`${rel}:`) && messageRe.test(line)),
    `expected a new ${rel} failure matching ${messageRe}; got:\n${newFailures.join("\n")}`,
  );
  return { result, newFailures };
}

test("baseline findings are only in recorded evidence files", () => {
  for (const line of BASE.failures) {
    assert.match(
      line,
      /^docs\/(?:GATES\.md|testnet\/gate-(?:a|f|ctl)\.md):/,
      `unexpected non-recorded-evidence finding: ${line}`,
    );
  }
});

test("fails an unrecorded transaction hash", async () => {
  await addedFailure(
    "README.md",
    `Transaction \`${"a".repeat(64)}\` is not recorded.`,
    /transaction or wasm hash a{64} is not in any recorded evidence file/,
  );
});

test("fails an unrecorded contract address", async () => {
  await addedFailure(
    "README.md",
    `Contract \`C${"A".repeat(55)}\` is not recorded.`,
    /contract address CAAAA+ is not in any recorded evidence file/,
  );
});

test("fails an unrecorded account", async () => {
  await addedFailure(
    "README.md",
    `Account \`G${"A".repeat(55)}\` is not recorded.`,
    /account GAAAA+ is not in any recorded evidence file/,
  );
});

test("fails a recorded testnet address described as mainnet", async () => {
  await addedFailure(
    "README.md",
    "The pool `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` runs on mainnet.",
    /CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2 is recorded on testnet but the text names mainnet/,
  );
});

test("fails a missing relative link", async () => {
  await addedFailure(
    "README.md",
    "[missing](docs/does-not-exist-at-all.md)",
    /relative link docs\/does-not-exist-at-all\.md does not exist/,
  );
});

test("fails a missing heading link", async () => {
  await addedFailure(
    "README.md",
    "[bad heading](docs/judges.md#not-a-real-heading)",
    /heading link docs\/judges\.md#not-a-real-heading does not match a heading/,
  );
});

test("fails a missing named file", async () => {
  await addedFailure(
    "README.md",
    "See `scripts/release/not-a-real-file.mjs`.",
    /named file scripts\/release\/not-a-real-file\.mjs does not exist/,
  );
});

test("fails a missing make target", async () => {
  await addedFailure(
    "README.md",
    "Run `make not-a-real-target`.",
    /make target not-a-real-target does not exist/,
  );
});

test("fails a missing script option", async () => {
  await addedFailure(
    "README.md",
    "Run `bash scripts/demo.sh --not-a-real-option`.",
    /script option --not-a-real-option does not exist/,
  );
});

test("fails a missing test name", async () => {
  await addedFailure(
    "README.md",
    "The test `not_a_real_test_case` checks it.",
    /test name not_a_real_test_case does not exist/,
  );
});

test("fails a wrong total gate test count", async () => {
  await addedFailure(
    "README.md",
    "The suite has 265 gate tests.",
    /test count 265 for gates differs from source \(264\)/,
  );
});

test("fails a wrong contract unit test count", async () => {
  await addedFailure(
    "README.md",
    "The contracts have 93 contract unit tests.",
    /test count 93 for contracts differs from source \(92\)/,
  );
});

test("fails a wrong per-file test count", async () => {
  await addedFailure(
    "README.md",
    "`gates/src/attacks.rs` (53 tests) cover the attacks.",
    /test count 53 for gates\/src\/attacks\.rs differs from source \(52\)/,
  );
});

test("fails a wrong crate test count", async () => {
  await addedFailure(
    "README.md",
    "`contracts/title-escrow` tests (22) cover the escrow.",
    /test count 22 for contracts\/title-escrow differs from source \(21\)/,
  );
});

test("fails a wrong property plus deterministic test count", async () => {
  await addedFailure(
    "README.md",
    "five property tests plus four deterministic cases in `gates/src/invariants.rs`",
    /test count 9 for gates\/src\/invariants\.rs differs from source \(8\)/,
  );
});

test("fails a written-down web or keeper test count", async () => {
  await addedFailure(
    "README.md",
    "The web suite has 42 tests.",
    /web or keeper test count is written down/,
  );
});

test("fails a wasm hash that differs from the manifest and file", async () => {
  await addedFailure(
    "README.md",
    `Current covered-escrow fixture \`gates/testdata/covered_escrow.wasm\` hash \`${"0".repeat(64)}\`.`,
    /wasm or hash value 0{64} does not match deployments\/release\.json or any wasm file/,
  );
});

test("fails a wasm size that differs from the file", async () => {
  await addedFailure(
    "README.md",
    "The `gates/testdata/covered_escrow.wasm` fixture has a wasm size of 999 bytes.",
    /size 999 bytes does not match file gates\/testdata\/covered_escrow\.wasm \(21740 bytes\)/,
  );
});

test("fails a covered-loan claim when loan-evidence.json is absent", async () => {
  await addedFailure(
    "README.md",
    "Four covered loans ran on public testnet.",
    /covered loan count 4 differs from deployments\/loan-evidence\.json \(0\)/,
  );
});

test("fails a paid-loan claim when loan-evidence.json is absent", async () => {
  await addedFailure(
    "README.md",
    "Two paid loans have run on public testnet.",
    /paid loan count 2 differs from deployments\/loan-evidence\.json \(0\)/,
  );
});

test("compares loan claims with deployments/loan-evidence.json when present", async () => {
  await addedFailure(
    "README.md",
    "Two covered loans ran on public testnet.",
    /covered loan count 2 differs from deployments\/loan-evidence\.json \(4\)/,
    {
      files: {
        "deployments/loan-evidence.json": JSON.stringify({
          coveredLoans: 4,
          paidLoans: 0,
        }),
      },
    },
  );
});

test("does not flag an honest no-covered-loan statement", async () => {
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: { "README.md": `${original}\nNo covered loan has run on public testnet yet.` },
  });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.deepEqual(newFailures, []);
});

test("fails production ready without not or no", async () => {
  await addedFailure(
    "README.md",
    "These contracts are production ready.",
    /uses "production ready" without "not" or "no" in the same sentence/,
  );
});

test("fails audited without not or no", async () => {
  await addedFailure(
    "README.md",
    "These contracts were audited.",
    /uses "audited" without "not" or "no" in the same sentence/,
  );
});

test("fails guaranteed", async () => {
  await addedFailure(
    "README.md",
    "Returns are guaranteed.",
    /uses a forbidden guarantee word \("guaranteed"\)/,
  );
});

test("fails risk-free", async () => {
  await addedFailure(
    "README.md",
    "This strategy is risk-free.",
    /uses a forbidden risk-free claim/,
  );
});

test("fails a first or only claim about competitors", async () => {
  await addedFailure(
    "README.md",
    "Perihelion is the only covered-loan market on Stellar.",
    /claims a first or only position about competitors/,
  );
  await addedFailure(
    "README.md",
    "Perihelion is the first protocol to lock cash before a loan.",
    /claims a first or only position about competitors/,
  );
});

test("fails a claim that a real issuer, buyer or lender has joined", async () => {
  await addedFailure(
    "README.md",
    "A real lender has joined the pilot.",
    /claims a real issuer, buyer or lender has joined/,
  );
});

test("allows honest negations and the allow list", async () => {
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: {
      "README.md": `${original}
These contracts are not audited and not production ready.
No guaranteed exit price, return or delivery.
We do not claim first or only.
No real issuer, buyer or lender has joined.`,
    },
  });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.deepEqual(newFailures, []);
});

test("fails a market figure without a date", async () => {
  const original = readDoc("docs/market.md");
  const result = await checkDocs({
    files: {
      "docs/market.md": `${original}\nDefiLlama reports the market is worth $12 billion.`,
    },
  });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.ok(
    newFailures.some((line) => /docs\/market\.md:\d+: market figure has no date in the same paragraph/.test(line)),
    newFailures.join("\n"),
  );
});

test("fails a market figure without a source", async () => {
  const original = readDoc("docs/market.md");
  const result = await checkDocs({
    files: {
      "docs/market.md": `${original}\nOn 21 December 2026 the market is worth $12 billion.`,
    },
  });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.ok(
    newFailures.some((line) => /docs\/market\.md:\d+: market figure has no source in the same paragraph/.test(line)),
    newFailures.join("\n"),
  );
});

test("online fails a missing transaction and a failed transaction with a generic User-Agent", async () => {
  const missing = "896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405";
  const failed = "574a66c818bdac941ed7c84c88028c2ad1199f3077b44968bb48658dc915fb09";
  const agents = new Set();
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    agents.add(init.headers["User-Agent"]);
    if (url.endsWith(`/transactions/${missing}`)) {
      return { status: 404, ok: false, json: async () => ({}) };
    }
    if (url.endsWith(`/transactions/${failed}`)) {
      return { status: 200, ok: true, json: async () => ({ successful: false }) };
    }
    return { status: 200, ok: true, json: async () => ({ successful: true }) };
  };
  const result = await checkDocs({ online: true, fetchImpl });
  assert.deepEqual([...agents], ["perihelion-docs-check/1.0"]);
  assert.equal(calls, result.onlineChecked);
  assert.ok(result.onlineChecked > 200);
  assert.ok(
    result.failures.some((line) => line === `online: transaction ${missing} is missing on Horizon (404)`),
    result.failures.join("\n"),
  );
  assert.ok(
    result.failures.some((line) => line === `online: transaction ${failed} failed on Horizon (successful=false)`),
    result.failures.join("\n"),
  );
});

test("online passes when every recorded testnet transaction succeeded", async () => {
  const fetchImpl = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ successful: true }),
  });
  const result = await checkDocs({ online: true, fetchImpl });
  assert.equal(result.failures.filter((line) => line.startsWith("online:")).length, 0);
  assert.ok(result.onlineChecked > 200);
});
