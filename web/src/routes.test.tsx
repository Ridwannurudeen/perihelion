import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  availableRoutes,
  documentTitle,
  loanEvidenceMeta,
  metadata,
  pages,
  resolveRoute,
  routes,
  shareLabel,
  type Route,
} from "./routes";
import { Inline } from "./Inline";
import { HONEST_LINE } from "./sandbox/copy";

it("keeps console aliases on home and isolates public routes", () => {
  const route = (path: string) =>
    resolveRoute(new URL(path, "http://localhost"));
  for (const path of Object.keys(routes)) expect(route(path)).toBe(path);
  for (const path of ["/app/", "/?network=local", "/#title", "/#loans"])
    expect(route(path)).toBe("/app");
  expect(route("/docs/?network=testnet#title")).toBe("/docs");
  expect(route("/missing")).toBeNull();
  expect(route("/try")).toBeNull();
  expect(
    resolveRoute(new URL("/try", "http://localhost"), true),
  ).toBe("/try");
  expect(
    resolveRoute(new URL("/missing", "http://localhost"), true),
  ).toBeNull();
  expect(documentTitle(null)).toBe("Page not found · Perihelion");
  expect(documentTitle("/")).toBe(metadata("/").title);
  expect(metadata("/status").description).not.toContain("**");
  expect(metadata("/").image).toBe("/share/home.png");
});

it("adds the sandbox page and its title and share image only with its data file", () => {
  expect(Object.keys(availableRoutes(false))).not.toContain("/try");
  expect(Object.keys(availableRoutes(true))).toContain("/try");
  expect(Object.keys(pages)).not.toContain("/try");
  expect(metadata("/try").title).toBe("Try to stop a loan · Perihelion");
  expect(metadata("/try").description).toContain(HONEST_LINE);
  expect(metadata("/try").image).toBe("/share/try.png");
  expect(shareLabel("/try")).toBe("Try to stop a loan");
});

it("gives every page a title and share image that name the page", () => {
  for (const path of [
    ...Object.keys(availableRoutes(true)),
    "/app",
  ] as Route[]) {
    const meta = metadata(path);
    expect(meta.title).toBe(`${shareLabel(path)} · Perihelion`);
    expect(meta.image).toMatch(/^\/share\/[a-z-]+\.png$/);
  }
  expect(loanEvidenceMeta.title).toBe("Loan evidence · Perihelion");
  expect(loanEvidenceMeta.image).toBe("/share/evidence.png");
});

it("renders only inline markdown emphasis and code, escaping markup", () => {
  expect(
    renderToStaticMarkup(
      <Inline text={"**Title** `<script>` <img> [x](javascript:x)"} />,
    ),
  ).toBe(
    "<strong>Title</strong> <code>&lt;script&gt;</code> &lt;img&gt; [x](javascript:x)",
  );
});
