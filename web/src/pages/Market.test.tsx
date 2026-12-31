import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Landing from "../Landing";
import Market from "./Market";
import { SellOrBorrow } from "../components/RealAssets";
import { REAL_ASSETS } from "../lib/real-assets";

const marketDoc = readFileSync(new URL("../../../docs/market.md", import.meta.url), "utf8");
const marketEvidence = JSON.parse(
  readFileSync(new URL("../../../docs/market-evidence.json", import.meta.url), "utf8"),
);

const repoText = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

/** The documents a judge reads that quote the fund holder counts. */
const JUDGE_DOCS = ["README.md", "docs/judges.md", "docs/submission.md", "docs/market.md", "docs/pilot.md"];

type ScanCounts = { own: string; funded: string; benji: string };

/** WTGX's own-key and funded counts and BENJI's funded count in a holder scan, written as the copy writes them. */
function scanCounts(file: string): ScanCounts {
  const assets: {
    assetCode: string;
    fundedAuthorizedAccounts: number;
    signing: { ownMasterKeyCanSignAloneFundedAuthorizedAccounts: number };
  }[] = JSON.parse(repoText(`scripts/market/${file}`)).assets;
  const asset = (code: string) => assets.find((one) => one.assetCode === code)!;
  const text = (count: number) => count.toLocaleString("en-US");
  return {
    own: text(asset("WTGX").signing.ownMasterKeyCanSignAloneFundedAuthorizedAccounts),
    funded: text(asset("WTGX").fundedAuthorizedAccounts),
    benji: text(asset("BENJI").fundedAuthorizedAccounts),
  };
}

/** The cells of the docs/market.md table row whose first cell is `label`. */
function docRow(label: string): string[] {
  const line = marketDoc.split("\n").find((one) => one.startsWith(`| ${label} |`));
  expect(line, `docs/market.md has a row "${label}"`).toBeDefined();
  return line!.split("|").slice(1, -1).map((cell) => cell.trim());
}

/** Every dollar amount in `text`, in order, in whole dollars. */
function dollars(text: string): number[] {
  const scale: Record<string, number> = { billion: 1e9, B: 1e9, million: 1e6, M: 1e6 };
  return [...text.matchAll(/\$(\d[\d,]*(?:\.\d+)?)(?:\s*(billion|million)|([BM])\b)?/g)].map(
    ([, amount, word, letter]) => Math.round(Number(amount!.replace(/,/g, "")) * (scale[word ?? letter ?? ""] ?? 1)),
  );
}

const firstDate = (text: string) => /\d{1,2} [A-Z][a-z]{2} \d{4}/.exec(text)?.[0];

/** Each row of the page's figures table, and the docs/market.md row and amount it repeats. */
const FIGURES = [
  { page: "Distributed asset value on Stellar", doc: "The same, by rwa.xyz's count of distributed assets", amount: 0 },
  { page: "Total value locked in Blend v2", doc: "DefiLlama Blend Pools V2 (all versions)", amount: 0 },
  { page: "Borrowed on Blend v2", doc: "DefiLlama Blend Pools V2 (all versions)", amount: 1 },
  { page: "CETES and TESOURO combined", doc: "RWA tokens visible in DefiLlama's Blend breakdown", amount: 0 },
] as const;

it("shows the same value, date and source in its figures table as docs/market.md", () => {
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  const gap = html.slice(html.indexOf('id="gap"'), html.indexOf('id="authorization"'));
  const rows = [
    ...gap.matchAll(
      /<tr><th scope="row">([^<]+)<\/th><td>([^<]+)<\/td><td>([^<]+)<\/td><td><a href="([^"]+)">/g,
    ),
  ].map(([, measure, value, date, href]) => ({ measure, value, date, href }));
  expect(rows.map(({ measure }) => measure)).toEqual(FIGURES.map(({ page }) => page));
  for (const figure of FIGURES) {
    const row = rows.find(({ measure }) => measure === figure.page)!;
    const [, value, date, , source] = docRow(figure.doc);
    expect(dollars(row.value!), figure.page).toEqual([dollars(value!)[figure.amount]]);
    expect(row.date, figure.page).toBe(firstDate(date!));
    expect(source, figure.page).toContain(`(${row.href})`);
  }
});

it("quotes the foundation's and RedStone's totals as docs/market.md records them", () => {
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  const [foundation] = dollars(docRow("Tokenized real-world assets on Stellar, by the foundation's count")[1]!);
  expect(html).toContain(`passed $${foundation! / 1e9} billion on 17 December 2026`);
  const [collateral] = dollars(docRow("Posted as lending collateral")[1]!);
  const [distributed] = dollars(docRow("RedStone distributed assets on Stellar")[1]!);
  expect(html).toContain(`about 0.1% in use as lending collateral: $${collateral! / 1e6} million of $${distributed! / 1e9}`);
  const counted = /^(\d+) assets .*\((\d+) Dec (\d{4})\)/.exec(marketEvidence.marketContext.rwaXyzAssetsAndHolders)!;
  expect(html).toContain(`On ${counted[2]} December ${counted[3]}, RWA.xyz counted ${counted[1]} real-world assets`);
});

it("gives the fund holder counts of the one scan every judge document cites, on the homepage, this page and the asset table", () => {
  const cited = JUDGE_DOCS.map(
    (doc) => new Set([...repoText(doc).matchAll(/holder-scan-\d{4}-\d{2}-\d{2}\.json/g)].map(([name]) => name)),
  );
  const common = [...cited[0]!].filter((name) => cited.every((names) => names.has(name)));
  expect(common).toHaveLength(1);
  const file = common[0]!;
  const [, year, month, day] = /(\d{4})-(\d{2})-(\d{2})/.exec(file)!;
  expect(month).toBe("12");
  const date = `${Number(day)} December ${year}`;
  const counts = scanCounts(file);
  const others = readdirSync(new URL("../../../scripts/market/", import.meta.url))
    .filter((name) => /^holder-scan-\d{4}-\d{2}-\d{2}\.json$/.test(name) && name !== file)
    .map(scanCounts);
  const wtgx = ({ own, funded }: ScanCounts) => new RegExp(`\\b${own} of (?:the |its )?${funded}\\b`);
  // docs/market.md keeps one dated sentence on the later rescan; it is the only place its counts may appear.
  const rescan = /A new scan on \d+ December showed the same picture: [^.]*\./;
  const globals = globalThis as unknown as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(globals, "__SITE_REPO_URL__");
  const previous = globals.__SITE_REPO_URL__;
  globals.__SITE_REPO_URL__ = "https://github.com/example/perihelion";
  let market: string;
  try {
    const html = renderToStaticMarkup(<Market sandbox={false} />);
    market = html.slice(html.indexOf('id="holders"'), html.indexOf('id="new"'));
  } finally {
    if (had) globals.__SITE_REPO_URL__ = previous;
    else delete globals.__SITE_REPO_URL__;
  }
  expect(market).toContain(`href="https://github.com/example/perihelion/blob/HEAD/scripts/market/${file}"`);
  const surfaces = [
    ...JUDGE_DOCS.map((doc) => ({ name: doc, text: repoText(doc).replace(rescan, "") })),
    { name: "homepage", text: renderToStaticMarkup(<Landing evidence={null} />) },
    { name: "/market", text: market },
  ];
  for (const surface of surfaces) {
    const text = surface.text.replace(/<!-- -->/g, "").replace(/\s+/g, " ");
    expect(text, surface.name).toContain(date);
    expect(text, surface.name).toMatch(wtgx(counts));
    if (text.includes("BENJI")) expect(text, surface.name).toContain(counts.benji);
    for (const other of others) {
      if (other.own !== counts.own || other.funded !== counts.funded) {
        expect(text, surface.name).not.toMatch(wtgx(other));
      }
      if (other.benji !== counts.benji) expect(text, surface.name).not.toContain(other.benji);
    }
  }
  for (const code of ["WTGX", "BENJI"]) {
    const asset = REAL_ASSETS.find((one) => one.code === code)!;
    expect(asset.files, code).toContain(file);
    expect(asset.holders, code).toContain(date);
  }
});

it("says who the buyer is, what it earns, when it should not and who would use it first", () => {
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  expect(html.indexOf('id="buyer"')).toBeLessThan(html.indexOf('id="holders"'));
  expect(html).toContain("locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24 USDC at the start");
  expect(html).toContain("Lending the same cash at 5%, our example rate, earns only 0.71 USDC less.");
  expect(html).toContain(
    "If the issuer takes the shares back, the buyer loses about 850 USDC used to repay the lender, not all it locked, and gets the rest back. That is as much as about 200 such fees. The fee is paid for taking the risk and does not cover the loss.",
  );
  expect(html).toContain("A dealer that does not want the shares should simply lend.");
  expect(html).toContain("No dealer has agreed to them");
  expect(html).toContain("cut-off, 3:30 p.m. in New York, when");
});

it("says five of the six assets were found on the ledger and that locked cash earns in two optional markets", () => {
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  const assets = html.slice(html.indexOf('id="assets"'), html.indexOf('id="sell-or-borrow"'));
  expect(assets).toContain(
    "We looked at six real assets on Stellar: five were found on the ledger and checked, and VALTS was not found, so we could not check it.",
  );
  const risks = html.slice(html.indexOf('id="risks"'), html.indexOf("</section>", html.indexOf('id="risks"')));
  expect(risks).toContain(
    "Buyers lock cash for one loan at a time. In the main market that cash earns no interest; two optional test markets let it earn: <a href=\"/app?market=working\">working cash</a>, deposited in the pool, and <a href=\"/economics#earning-cash\">yield cash</a>, a token that gains value.",
  );
});

it("does not deny the sandbox's public loans once the sandbox is deployed", () => {
  const without = renderToStaticMarkup(<Market sandbox={false} />);
  expect(without).toContain(
    "Our own covered loans have run locally, not yet on a public network.",
  );
  const deployed = renderToStaticMarkup(<Market sandbox />);
  expect(deployed).not.toContain("not yet on a public network");
  expect(deployed).toContain(
    "Our own covered loans have run locally and in our test sandbox, not yet on our main testnet market.",
  );
});


it("links the mainnet take-back replay and the USDY mainnet fork, neither a live loan", () => {
  const plain = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  expect(plain).toContain("docs/replay.md in the repository");
  expect(plain).toContain("docs/asset-no-approval.md in the repository");
  expect(plain).toContain("as a hypothetical loan, not a live loan.");
  expect(plain).toContain(
    "tests opening and repaying loans that need no issuer approval and simulates freezing shares and taking them back, against the real USDY contract on a copy of mainnet state, with nothing sent to mainnet.",
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(globals, "__SITE_REPO_URL__");
  const previous = globals.__SITE_REPO_URL__;
  globals.__SITE_REPO_URL__ = "https://github.com/example/perihelion/";
  try {
    const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
    expect(html).toContain(
      'href="https://github.com/example/perihelion/blob/HEAD/docs/replay.md"',
    );
    expect(html).toContain(
      'href="https://github.com/example/perihelion/blob/HEAD/docs/asset-no-approval.md"',
    );
  } finally {
    if (had) globals.__SITE_REPO_URL__ = previous;
    else delete globals.__SITE_REPO_URL__;
  }
});

it("lists Matrixdock's own XAUm contract, not the look-alike classic asset, as market-evidence.json corrects it", () => {
  const matrixdock = marketEvidence.assets.find(
    (one: { issuer: string }) => one.issuer === "Matrixdock",
  );
  const contractId: string = matrixdock.tokenContract;
  expect(contractId).toMatch(/^C[A-Z2-7]{55}$/);
  expect(matrixdock.flags).toBeNull();
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  const row = /<tr><th scope="row">Matrixdock<\/th>.*?<\/tr>/.exec(html)![0];
  expect(row).toContain(`${contractId.slice(0, 8)}...${contractId.slice(-6)}`);
  expect(row).not.toMatch(/\bG[A-Z2-7]{7}\.\.\./);
  expect(html).not.toContain("stellarmaster");
  const [year, month, day] = matrixdock.flagsChecked.split("-");
  expect(row).toContain(`<td>${Number(day)} Dec ${year}</td>`);
  expect(month).toBe("12");
  expect(html).toContain("We read their names, not their code.");
});

it("keeps the old Blend total and the account once listed as Matrixdock's XAUm out of every document a judge reads", () => {
  const docs = readdirSync(new URL("../../../docs/", import.meta.url))
    .filter((name) => name.endsWith(".md") || name === "market-evidence.json")
    .map((name) => `docs/${name}`);
  for (const doc of ["README.md", "SECURITY.md", ...docs]) {
    const text = repoText(doc);
    for (const old of ["$106.1 million", "$106.1M", "GC2JDS2F", "OZ272IXAUM"]) {
      expect(text, `${doc} says ${old}`).not.toContain(old);
    }
  }
});

it("starts the sell-or-borrow form on a holder who cannot sell, so the first answer is the loan", () => {
  const html = renderToStaticMarkup(<SellOrBorrow />).replace(/<!-- -->/g, "");
  expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
  expect(html).not.toContain("Percent lost by selling today");
  expect(html).toContain("On cost alone, a loan comes out ahead.");
  expect(html).toContain("You cannot sell. Borrowing costs about");
  expect(html).not.toContain("Sell. It costs less than this loan.");
});
