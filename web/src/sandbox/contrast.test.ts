import { describe, expect, it } from "vitest";

function luminance(hex: string): number {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((char) => char + char)
          .join("")
      : clean;
  const channels = [0, 2, 4].map((index) => {
    const value = parseInt(full.slice(index, index + 2), 16) / 255;
    return value <= 0.04045
      ? value / 12.92
      : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

const PAIRS: Array<[string, string, string, number]> = [
  ["main button white on accent", "#ffffff", "#be3516", 5.66],
  ["main button hover white on accent-deep", "#ffffff", "#93290f", 8.19],
  ["main button disabled", "#4a4540", "#f0eee8", 8.17],
  ["button ink on white", "#201e1b", "#ffffff", 16.63],
  ["button hover accent-deep on white", "#93290f", "#ffffff", 8.19],
  ["button disabled", "#4a4540", "#f0eee8", 8.17],
  ["quiet button on accent-soft", "#201e1b", "#ffede6", 14.65],
  ["quiet button hover on accent-soft", "#93290f", "#ffede6", 7.22],
  ["link button accent-deep on white", "#93290f", "#ffffff", 8.19],
  ["link button accent-deep on paper", "#93290f", "#faf9f5", 7.77],
  ["link button disabled on white", "#605b54", "#ffffff", 6.73],
  ["link button disabled on paper", "#605b54", "#faf9f5", 6.39],
  ["link button hover ink on white", "#201e1b", "#ffffff", 16.63],
];

describe("sandbox button contrast", () => {
  it("keeps every button state at 4.5 to 1 or better by calculation", () => {
    for (const [name, foreground, background, expected] of PAIRS) {
      const value = contrast(foreground, background);
      expect(value, name).toBeGreaterThanOrEqual(4.5);
      expect(value, name).toBeCloseTo(expected, 2);
    }
  });
});
