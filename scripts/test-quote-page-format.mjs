// The loan page's own parser accepts what export_quote_loans.py writes.
//
//   node scripts/test-quote-page-format.mjs WEB_DIR QUOTE_PART.json
//
// WEB_DIR is a web folder with src/lib/loan-evidence.ts, its paid fixture and
// installed packages. The quote part replaces the one in the fixture, which is
// dated now because its own date can be older than the run. Until the page knows
// the new fields, use the output of export_quote_loans.py --basic.
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [webDir, partFile] = process.argv.slice(2).map((path) => resolve(path));
const bundler = createRequire(join(webDir, "package.json")).resolve("rolldown");
const { build } = await import(pathToFileURL(bundler));
const out = mkdtempSync(join(tmpdir(), "loan-page-"));
let failed = 0;
const report = (good, text) => {
  if (!good) failed += 1;
  console.log(`${good ? "PASS" : "FAIL"}  ${text}`);
};
try {
  await build({
    input: join(webDir, "src/lib/loan-evidence.ts"),
    output: { file: join(out, "parser.mjs"), format: "esm" },
    logLevel: "silent",
  });
  const { parseLoanEvidence } = await import(pathToFileURL(join(out, "parser.mjs")));
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const part = read(partFile);
  const page = () => {
    const file = read(join(webDir, "test-fixtures/loan-evidence-paid.json"));
    file.exportedAt = new Date().toISOString();
    file.verifier.quote = structuredClone(part.verifier.quote);
    file.quoteLoans = structuredClone(part.quoteLoans);
    return file;
  };
  const view = parseLoanEvidence(page());
  report(view.status === "ready", `the page accepts the export${view.error ? `: ${view.error}` : ""}`);
  const wrong = page();
  wrong.quoteLoans.loans.clawback.net.buyer.amounts.USDC = "0";
  report(parseLoanEvidence(wrong).status === "invalid", "the page refuses it when one amount is changed");
} finally {
  rmSync(out, { recursive: true });
}
process.exitCode = failed ? 1 : 0;
