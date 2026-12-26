import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = ["../landing.css", "./app.css"]
  .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
  .join("\n");

function luminance(hex: string): number {
  const full = hex.length === 4 ? hex.slice(1).replace(/./g, "$&$&") : hex.slice(1);
  const [red, green, blue] = [0, 2, 4].map((at) => {
    const value = parseInt(full.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** A name from the stylesheet, or a colour that the stylesheet must still use. */
function colour(name: string): string {
  if (!name.startsWith("#")) return css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{3,6})`))![1]!;
  expect(css).toContain(name);
  return name;
}

const PAIRS: [text: string, on: string, least: number][] = [
  ...["ink", "muted", "app-soft", "accent", "app-accent-deep", "app-green"].flatMap((name): [string, string, number][] => [
    [name, "paper", 4.5],
    [name, "app-card", 4.5],
  ]),
  ["ink", "app-deep", 4.5],
  ["app-soft", "app-deep", 4.5],
  ["app-green", "app-deep", 4.5],
  ["app-rust", "app-deep", 4.5],
  ["app-green", "app-green-soft", 4.5],
  ["app-soft", "app-green-soft", 4.5],
  ["accent", "app-green-soft", 4.5],
  ["app-amber", "app-amber-soft", 4.5],
  ["app-rust", "app-rust-soft", 4.5],
  ["app-cold", "app-cold-soft", 4.5],
  ["app-cold-deep", "app-cold-soft", 4.5],
  ["app-soft", "app-cold-soft", 4.5],
  ["#fff", "accent", 4.5],
  ["#fff", "app-accent-deep", 4.5],
  ["#fff", "app-green", 4.5],
  // The frozen picture: words, moves, the ice at its darkest, the warm cash.
  ["#fff", "#12365f", 4.5],
  ["#d3e4f7", "#12365f", 4.5],
  ["#9be8bf", "#12365f", 4.5],
  ["#ffc2b3", "#12365f", 4.5],
  ["#12365f", "#a9cbef", 4.5],
  ["#12365f", "#9be8bf", 4.5],
  ["app-green", "#dff5e8", 4.5],
  // Edges of boxes a visitor types in.
  ["app-line", "app-card", 3],
];

it("keeps every pair of colours readable", () => {
  for (const [text, on, least] of PAIRS) {
    const [light, dark] = [luminance(colour(text)), luminance(colour(on))].sort((a, b) => b - a) as [number, number];
    expect((light + 0.05) / (dark + 0.05), `${text} on ${on}`).toBeGreaterThanOrEqual(least);
  }
});
