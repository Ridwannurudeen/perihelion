import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkDocs,
  formatFailureLines,
  loadSourceTestData,
} from "./check-docs.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE = loadSourceTestData(ROOT, {
  read(rel) {
    const full = path.join(ROOT, rel);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  },
});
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

test("baseline findings are only the uncommitted live market records and the uncorrected gate line", () => {
  for (const line of BASE.failures) {
    if (/^docs\/(?:judges\.md|testnet\/covered-market\.md):/.test(line)) continue;
    assert.equal(
      line,
      "docs/testnet/gate-a.md:58: named file gate_a.log does not exist",
      `unexpected finding: ${line}`,
    );
  }
});

test("README and reference state the number of contracts the Makefile rebuilds", () => {
  const builds = [
    ...readDoc("Makefile").matchAll(/^\t\$\(STELLAR\) contract build --locked --package ([a-z0-9-]+)$/gm),
  ].map((match) => match[1]);
  assert.ok(builds.length > 0);
  assert.ok(
    readDoc("README.md").includes(
      `make verify   # Blend hashes match; ${builds.length} rebuilt contracts match committed files or hashes`,
    ),
  );
  const reference = readDoc("docs/reference.md");
  const stated = reference.match(
    /`make verify` checks the pinned Blend hashes, then rebuilds (\d+) contracts: ([^.]+)\./,
  );
  assert.ok(stated);
  assert.equal(Number(stated[1]), builds.length);
  assert.deepEqual(stated[2].split(/, | and /).sort(), [...builds].sort());
  const templates = Object.keys(JSON.parse(readDoc("deployments/release.json")).templates);
  const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
  assert.ok(
    reference.includes(`compares ${numberWords[templates.length]} of the builds with the hashes in it`),
  );
});

test("working cash is placed below the take-back proof in README, judges and submission", () => {
  const transactions = JSON.parse(readDoc("deployments/working-4-loans.json")).loans.a.transactions;
  const closing = transactions.settle.hash;
  const takeBack = transactions.take_back.hash;
  for (const [file, proofMarker] of [
    ["README.md", "**On record, with separate accounts.**"],
    ["docs/judges.md", "## With separate accounts, on record"],
    ["docs/submission.md", "## Proof"],
  ]) {
    const text = readDoc(file);
    const proofAt = text.indexOf(proofMarker);
    const headingAt = text.search(/the issuer can take the shares back, and the lender is still paid/i);
    const workingAt = text.indexOf("**Optional test market: locked cash that earns in the pool.**");
    assert.ok(proofAt >= 0, `${file} lacks the take-back proof`);
    assert.ok(headingAt >= 0, `${file} lacks the headline`);
    assert.ok(workingAt > proofAt && workingAt > headingAt, `${file} places working cash above the proof`);
    const paragraph = text.slice(workingAt).split("\n\n")[0];
    assert.ok(paragraph.includes("https://perihelion.gudman.xyz/app?market=working"), file);
    assert.ok(paragraph.includes("working-cash.md"), file);
    assert.ok(paragraph.includes(closing), file);
    assert.ok(paragraph.includes(takeBack), file);
    assert.ok(paragraph.includes("not the main product"), file);
    assert.ok(paragraph.includes("reaches the buyer's deposit"), file);
    assert.ok(paragraph.includes("almost zero"), file);
  }
});

test("the same finding is listed once and output is capped at 20 lines per file", () => {
  assert.equal(new Set(BASE.failures).size, BASE.failures.length);
  const failures = Array.from(
    { length: 25 },
    (_, i) => `docs/testnet/covered-market.md:${i + 1}: made-up finding ${i + 1}`,
  );
  const formatted = formatFailureLines(failures);
  const coveredPrinted = formatted.filter((line) => line.startsWith("docs/testnet/covered-market.md:"));
  assert.equal(coveredPrinted.length, 21);
  assert.match(coveredPrinted[20], /^docs\/testnet\/covered-market\.md: and \d+ more$/);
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

test("fails an HTML picture whose file does not exist", async () => {
  await addedFailure(
    "README.md",
    '<img src="docs/images/frozen-loan.png" width="680" alt="A loan">',
    /picture docs\/images\/frozen-loan\.png does not exist/,
  );
});

test("passes an HTML picture whose file exists", async () => {
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: { "README.md": `${original}\n<img src="docs/images/taken-back-loan.png" width="680" alt="A loan">` },
  });
  assert.deepEqual(result.failures.filter((line) => !BASE.failures.includes(line)), []);
});

test("fails a code link whose line does not hold the named function", async () => {
  const link = "[`settle`](contracts/covered-escrow/src/lib.rs#L1)";
  await addedFailure(
    "README.md",
    `See ${link}.`,
    /line link contracts\/covered-escrow\/src\/lib\.rs#L1 does not show settle/,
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

test("fails a missing named file under replay", async () => {
  await addedFailure(
    "docs/replay.md",
    "See `replay/src/not-a-real-file.rs`.",
    /named file replay\/src\/not-a-real-file\.rs does not exist/,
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

test("fails a wrong total gate test count and names the sentence", async () => {
  const wrong = SOURCE.totalGates + 1;
  const { result } = await addedFailure(
    "README.md",
    `The suite has ${wrong} gate tests.`,
    new RegExp(`test count ${wrong} for gates differs from source \\(${SOURCE.totalGates}\\)`),
  );
  const line = result.failures.find((entry) => entry.includes(`test count ${wrong} for gates`));
  assert.ok(line.includes(`change the sentence: "The suite has ${wrong} gate tests."`), line);
});

test("fails a wrong contract unit test count", async () => {
  const wrong = SOURCE.totalContracts + 1;
  await addedFailure(
    "README.md",
    `The contracts have ${wrong} contract unit tests.`,
    new RegExp(`test count ${wrong} for contracts differs from source \\(${SOURCE.totalContracts}\\)`),
  );
});

test("fails a wrong per-file test count", async () => {
  const actual = SOURCE.byFile.get("gates/src/attacks.rs");
  const wrong = actual + 1;
  await addedFailure(
    "README.md",
    `\`gates/src/attacks.rs\` (${wrong} tests) cover the attacks.`,
    new RegExp(`test count ${wrong} for gates/src/attacks\\.rs differs from source \\(${actual}\\)`),
  );
});

test("fails a wrong crate test count", async () => {
  const actual = SOURCE.byCrate.get("contracts/title-escrow");
  const wrong = actual + 1;
  await addedFailure(
    "README.md",
    `\`contracts/title-escrow\` tests (${wrong}) cover the escrow.`,
    new RegExp(`test count ${wrong} for contracts/title-escrow differs from source \\(${actual}\\)`),
  );
});

test("fails a wrong property plus deterministic test count", async () => {
  const actual = SOURCE.byFile.get("gates/src/invariants.rs");
  const wrong = actual + 1;
  const property = Math.floor(wrong / 2);
  const deterministic = wrong - property;
  await addedFailure(
    "README.md",
    `${property} property tests plus ${deterministic} deterministic cases in \`gates/src/invariants.rs\``,
    new RegExp(`test count ${wrong} for gates/src/invariants\\.rs differs from source \\(${actual}\\)`),
  );
});

test("counts are read from source: 289 gate tests in a tree give 289 and flag the stale sentences", async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "check-docs-289-"));
  try {
    mkdirSync(path.join(temp, "gates", "src"), { recursive: true });
    writeFileSync(path.join(temp, "gates", "Cargo.toml"), '[package]\nname = "gates"\n');
    const tests = Array.from({ length: 289 }, (_, i) => `#[test]\nfn synthetic_${i}() {}`).join("\n");
    writeFileSync(path.join(temp, "gates", "src", "lib.rs"), tests);
    const synthetic = loadSourceTestData(temp, {
      read(rel) {
        const full = path.join(temp, rel);
        return existsSync(full) ? readFileSync(full, "utf8") : null;
      },
    });
    assert.equal(synthetic.totalGates, 289);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const extra = Array.from(
    { length: 25 },
    (_, i) => `#[test]\nfn price_feed_overlay_${i}() {}`,
  ).join("\n");
  const expected = SOURCE.totalGates + 25;
  const result = await checkDocs({
    files: { "gates/src/price_feed_overlay.rs": extra },
  });
  const countFailures = result.failures.filter((line) =>
    line.includes(`differs from source (${expected})`),
  );
  const staleFiles = new Set(countFailures.map((line) => line.split(":")[0]));
  for (const file of [
    "README.md",
    "AGENTS.md",
    "docs/conformance.md",
    "docs/reference.md",
    "docs/submission.md",
  ]) {
    assert.ok(staleFiles.has(file), `expected a stale gate count finding in ${file}`);
  }
  for (const line of countFailures) {
    assert.match(line, /change the sentence: "/, line);
  }
  assert.ok(
    countFailures.some(
      (line) =>
        line.startsWith("README.md:") &&
        line.includes(
          `change the sentence: "The ${SOURCE.totalGates}-test suite runs against Blend's own contract files."`,
        ),
    ),
    countFailures.join("\n"),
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

test("allows guaranteed when the same sentence denies it", async () => {
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: {
      "README.md": `${original}
No guaranteed price, return or share delivery.
The return is not guaranteed.
This is not a guaranteed exit price or return.
Payouts are never guaranteed by this design.`,
    },
  });
  const newFailures = result.failures.filter((line) => !BASE.failures.includes(line));
  assert.deepEqual(newFailures, []);
});

test("refuses guaranteed when the denial is in a different sentence", async () => {
  await addedFailure(
    "README.md",
    "The fee is not zero. Returns are guaranteed.",
    /uses a forbidden guarantee word \("guaranteed"\)/,
  );
});

test("accepts only the old gate statements named in GATES-notes.md", async () => {
  assert.ok(BASE.acceptedOldLines.includes("docs/GATES.md:3"));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-a.md:70"));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-a.md:78"));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-ctl.md:112"));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-f.md:80"));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-f.md:88"));
  assert.ok(BASE.accepted.some((line) => line.startsWith("docs/GATES.md:3:")));
  assert.ok(BASE.acceptedOldLines.includes("docs/testnet/gate-a.md:58"));
  assert.equal(BASE.failures.some((line) => line.startsWith("docs/GATES.md:")), false);
  const notes = readDoc("docs/GATES-notes.md")
    .split("\n")
    .filter((line) => !line.includes("`docs/GATES.md:3`"))
    .join("\n");
  const result = await checkDocs({ files: { "docs/GATES-notes.md": notes } });
  assert.ok(
    result.failures.some((line) => line.startsWith("docs/GATES.md:3: named file testnet.contracts.json")),
    result.failures.join("\n"),
  );
});

test("a new wrong count in a recorded gate file still fails", async () => {
  const actual = SOURCE.byPackage.get("title-desk");
  const wrong = actual + 1;
  await addedFailure(
    "docs/testnet/gate-f.md",
    `\`cargo test -p title-desk\` (${wrong} tests) runs.`,
    new RegExp(`test count ${wrong} for title-desk differs from source \\(${actual}\\)`),
  );
  await addedFailure(
    "docs/GATES.md",
    `The suite has ${SOURCE.totalGates + 1} gate tests.`,
    new RegExp(`test count ${SOURCE.totalGates + 1} for gates differs from source \\(${SOURCE.totalGates}\\)`),
  );
});

test("finds nothing wrong once the fresh market records are present", async (t) => {
  if (existsSync(path.join(ROOT, "scripts/testnet/fresh.env"))) {
    assert.deepEqual((await checkDocs()).failures, []);
    return;
  }
  const freshDir = path.resolve(ROOT, "../a-market/scripts/testnet");
  if (!existsSync(freshDir)) {
    t.skip("the fresh market records are not committed yet");
    return;
  }
  assert.deepEqual((await checkDocs({ freshEvidenceDir: freshDir })).failures, []);
});

test("reads deployments/fresh.json, demo.fresh.txs and runs-fresh records when present", async () => {
  const address = `C${"A".repeat(55)}`;
  const hash = "b".repeat(64);
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: {
      "README.md": `${original}
The fresh pool \`${address}\` and transaction \`${hash}\` ran on public testnet.`,
      "deployments/fresh.json": JSON.stringify({ network: "testnet", pool: address }),
      "scripts/testnet/demo.fresh.txs": `demo_loan ${hash}\n`,
      "deployments/runs-fresh/testnet-run-1/run.json": JSON.stringify({ network: "testnet", tx: hash }),
    },
  });
  const newFailures = result.failures.filter(
    (line) => line.includes(address) || line.includes(hash),
  );
  assert.deepEqual(newFailures, []);
});

test("reads runs-plain records of testnet and not of a local network", async () => {
  const hash = "d".repeat(64);
  const files = { "README.md": `${readDoc("README.md")}\nThe plain run sent \`${hash}\`.` };
  const record = JSON.stringify({ network: "testnet", txs: [{ hash }] });
  const missing = async (folder) =>
    (await checkDocs({ files: { ...files, [`deployments/runs-plain/${folder}/run.json`]: record } })).failures.filter(
      (line) => line.includes(hash),
    ).length;
  assert.equal(await missing("testnet-run-1"), 0);
  assert.equal(await missing("local-run-1"), 1);
});

test("accepts the earning loans' testnet record as evidence, not a local one", async () => {
  const hash = "f".repeat(64);
  const missing = async (network) =>
    (
      await checkDocs({
        files: {
          "README.md": `${readDoc("README.md")}\nTransaction \`${hash}\` ran on public testnet.`,
          "deployments/earn-loans.json": JSON.stringify({ network, loans: { A: { hash } } }),
        },
      })
    ).failures.some((line) => line.includes(hash));
  assert.equal(await missing("testnet"), false);
  assert.equal(await missing("local"), true);
});

test("accepts a public buyer-funded record as evidence, not a local one", async () => {
  const publicHash = "d".repeat(64);
  const localHash = "e".repeat(64);
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: {
      "README.md": `${original}
Transactions \`${publicHash}\` and \`${localHash}\` ran on public testnet.`,
      "deployments/runs-standby/testnet-run-1/run.json": JSON.stringify({ network: "testnet", tx: publicHash }),
      "deployments/runs-standby/local-run-1/run.json": JSON.stringify({ network: "local", tx: localHash }),
    },
  });
  assert.equal(result.failures.some((line) => line.includes(publicHash)), false);
  assert.equal(result.failures.some((line) => line.includes(localHash)), true);
});

test("deduplicates the same finding on one line", async () => {
  const hash = "c".repeat(64);
  const original = readDoc("README.md");
  const result = await checkDocs({
    files: { "README.md": `${original}\nHashes \`${hash}\` and \`${hash}\` are missing.` },
  });
  const matching = result.failures.filter((line) =>
    line.includes(`transaction or wasm hash ${hash} is not in any recorded evidence file`),
  );
  assert.equal(matching.length, 1);
  assert.ok(
    formatFailureLines([
      ...Array.from({ length: 22 }, (_, i) => `README.md: test count ${i} differs`),
      ...Array.from({ length: 3 }, (_, i) => `SECURITY.md: test count ${i} differs`),
    ]).includes("README.md: and 2 more"),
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
