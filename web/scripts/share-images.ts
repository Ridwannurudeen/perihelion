import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { routes, type Route } from "../src/routes.ts";
import { shareCard } from "../src/share.ts";

const outDir = fileURLToPath(new URL("../public/share/", import.meta.url));
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  for (const path of Object.keys(routes) as Route[]) {
    const label = path === "/" ? "Covered loans on Stellar" : routes[path][0];
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:#faf9f5">${shareCard(label)}</body></html>`,
    );
    const name = path === "/" ? "home" : path.slice(1);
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
