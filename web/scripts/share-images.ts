import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { allRoutes, shareLabel, type Route } from "../src/routes.ts";
import { shareCard } from "../src/share.ts";

const outDir = fileURLToPath(new URL("../public/share/", import.meta.url));
mkdirSync(outDir, { recursive: true });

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
      `<!doctype html><html><body style="margin:0;background:#faf9f5">${shareCard(label)}</body></html>`,
    );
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
