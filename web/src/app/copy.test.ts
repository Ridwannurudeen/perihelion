import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_PHRASES } from "../sandbox/copy";
import * as text from "./copy";

/** Every sentence of the app, with a stand-in where a value goes. */
function sentences(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") {
    const made: unknown = value(...Array.from({ length: value.length }, (_, index) => (index === 0 ? "1,000.00" : "2.00")));
    return typeof made === "string" ? [made] : sentences(made);
  }
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(sentences);
  return [];
}

const all = sentences({ ...text });

describe("the app's words", () => {
  it("are plain, with no dashes and no big claims", () => {
    expect(all.length).toBeGreaterThan(200);
    for (const sentence of all) {
      expect(sentence).not.toMatch(/[\u2013\u2014]| - |undefined|\[object/);
      expect(sentence).not.toMatch(/\b(novel|guaranteed?|revolutionary|seamless|unlock|leverage|risk-free)\b/i);
      expect(sentence).not.toMatch(/\bthe (first|only)\b/i);
      expect(sentence).not.toMatch(/\b(escrow|settle|maturity|collateral|liquidat\w*|quote|contract id)\b/i);
      for (const phrase of FORBIDDEN_PHRASES) expect(sentence.toLowerCase()).not.toContain(phrase.toLowerCase());
    }
  });

  it("answer every way a step can fail", () => {
    for (const [kind, sentence] of Object.entries(text.FAILED)) {
      expect(sentence.length, kind).toBeGreaterThan(20);
      expect(sentence, kind).toMatch(/[.]$/);
    }
  });

  it("live in one file, not in the screens", () => {
    for (const file of ["PracticeApp.tsx", "parts.tsx", "tabs/Borrow.tsx", "tabs/Lend.tsx", "tabs/Back.tsx", "tabs/Issuer.tsx", "tabs/Positions.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source.match(/>\s*[A-Z][a-z]+ [a-z]+[^<{}=();]*</g) ?? [], file).toEqual([]);
    }
  });
});
