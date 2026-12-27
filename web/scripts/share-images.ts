import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { allRoutes, shareLabel, type Route } from "../src/routes.ts";
import { homeCard, shareCard } from "../src/share.ts";

const outDir = fileURLToPath(new URL("../public/share/", import.meta.url));
mkdirSync(outDir, { recursive: true });

// The home card uses the site's own typeface.
const font = readFileSync(
  new URL(
    "../node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2",
    import.meta.url,
  ),
).toString("base64");
const fontFace = `<style>@font-face{font-family:"DM Sans";font-weight:100 1000;src:url(data:font/woff2;base64,${font}) format("woff2")}</style>`;

const cards: Array<[string, string]> = (Object.keys(allRoutes) as Route[])
  .map((path): [string, string] => [
    path === "/" ? "home" : path.slice(1),
    shareLabel(path),
  ])
  .concat([["evidence", "Loan evidence"]]);

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  for (const [name, label] of cards) {
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:#faf9f5">${fontFace}${name === "home" ? homeCard() : shareCard(label)}</body></html>`,
    );
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `${outDir}${name}.png`,
      type: "png",
      clip: { x: 0, y: 0, width: 1200, height: 630 },
    });
    console.log(`wrote public/share/${name}.png`);
  }
} finally {
  await browser.close();
}
