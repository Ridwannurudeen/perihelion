import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { documentTitle, resolveRoute, routes, metadata } from "./routes";
import { Inline } from "./Inline";

it("keeps console aliases on home and isolates public routes", () => {
  const route = (path: string) =>
    resolveRoute(new URL(path, "http://localhost"));
  for (const path of Object.keys(routes)) expect(route(path)).toBe(path);
  for (const path of ["/app/", "/?network=local", "/#title", "/#loans"])
    expect(route(path)).toBe("/app");
  expect(route("/docs/?network=testnet#title")).toBe("/docs");
  expect(route("/missing")).toBeNull();
  expect(documentTitle(null)).toBe("Page not found · Perihelion");
  expect(documentTitle("/")).toBe(metadata("/").title);
  expect(metadata("/status").description).not.toContain("**");
  expect(metadata("/").image).toBe("/share/home.png");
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
