import type { Plugin } from "vite";
import { metadata, routes, type Route } from "./src/routes.ts";

function shareCard(label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
 <rect width="1200" height="630" fill="#faf9f5"/>
 <defs><linearGradient id="sun" x2=".35" y2="1"><stop stop-color="#ffba52"/><stop offset=".48" stop-color="#ff6126"/><stop offset="1" stop-color="#d2280c"/></linearGradient></defs>
 <g transform="translate(890 315) rotate(-32)">
 <circle r="193" fill="url(#sun)"/>
 ${[88, 128, 168, 208].map((r) => `<ellipse rx="330" ry="${r}" fill="none" stroke="#675948" stroke-width="2"/>`).join("")}
 <circle cx="268" cy="98" r="44" fill="#201e1b"/>
 </g>
 <g font-family="sans-serif" fill="#201e1b"><text x="64" y="302" font-size="90" font-weight="bold">Perihelion</text><text x="70" y="378" font-size="46">${label}</text></g></svg>`;
}

export interface SiteMetaOptions {
  /** True for a release build: a public SITE_URL/CF_PAGES_URL is required. */
  release?: boolean;
  command?: "serve" | "build";
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * Resolve the canonical public origin. Release builds refuse to guess or to
 * use a loopback origin; ordinary local builds without SITE_URL emit relative
 * metadata only (never loopback URLs).
 */
function resolveOrigin(release: boolean): string | null {
  const configured = process.env.SITE_URL || process.env.CF_PAGES_URL;
  if (!configured) {
    if (release) {
      throw new Error(
        "Release builds require SITE_URL or CF_PAGES_URL set to the approved public origin (for example RELEASE_BUILD=1 SITE_URL=https://example.org npm run build).",
      );
    }
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error(`SITE_URL/CF_PAGES_URL is not a valid URL: ${configured}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("SITE_URL/CF_PAGES_URL must be an http(s) URL.");
  }
  if (release && (isLoopback(parsed.hostname) || parsed.protocol !== "https:")) {
    throw new Error(
      `Release builds require a public https origin; got ${parsed.origin}`,
    );
  }
  return parsed.origin;
}

export function siteMeta(options: SiteMetaOptions = {}): Plugin {
  const release = options.release === true;
  const origin = resolveOrigin(release);
  const paths = Object.keys(routes) as Route[];
  const assets = new Map<string, [string, string]>();
  for (const path of paths) {
    const label = path === "/" ? "Covered loans on Stellar" : routes[path][0];
    assets.set(metadata(path).image, ["image/svg+xml", shareCard(label)]);
  }
  if (origin) {
    assets.set("/robots.txt", [
      "text/plain",
      `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`,
    ]);
    assets.set("/sitemap.xml", [
      "application/xml",
      `<?xml version="1.0" encoding="UTF-8"?>
 <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
 ${paths.map((path) => `<url><loc>${origin}${path}</loc></url>`).join("\n")}
 </urlset>`,
    ]);
  }
  return {
    name: "perihelion-pages",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const asset = assets.get((req.url ?? "").split("?")[0]);
        if (!asset) return next();
        res.setHeader("Content-Type", asset[0] + "; charset=utf-8");
        res.end(asset[1]);
      });
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset")
          throw new Error("Missing built index.html");
        const template = String(index.source);
        const emit = (fileName: string, source: string) =>
          this.emitFile({ type: "asset", fileName, source });
        if (!origin) {
          this.warn(
            "SITE_URL/CF_PAGES_URL is not set: built pages omit absolute canonical URLs, share images and sitemap. Set it (and RELEASE_BUILD=1 for releases) before deploying.",
          );
        }
        for (const path of paths) {
          const { title, description, image } = metadata(path);
          const canonical =
            path === "/" ? `${origin ?? ""}/` : `${origin ?? ""}${path}`;
          const head = `<title>${title}</title>
 <meta name="description" content="${description}" />
 ${origin ? `<link rel="canonical" href="${canonical}" />` : ""}
 <meta property="og:title" content="${title}" />
 <meta property="og:description" content="${description}" />
 ${origin ? `<meta property="og:url" content="${canonical}" />` : ""}
 <meta property="og:image" content="${origin ? `${origin}${image}` : image}" />`;
          const html = template.replace(/<title>.*?<\/title>/, head);
          if (path === "/") index.source = html;
          else emit(path.slice(1) + "/index.html", html);
        }
        for (const [url, [, source]] of assets) emit(url.slice(1), source);
      },
    },
  };
}
