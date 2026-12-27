import { expect, it } from "vitest";
import { motionMode, ms } from "./motion";

it("respects reduced motion and the explicit freeze on any network", () => {
  expect(motionMode("", false)).toBe("on");
  expect(motionMode("?motion=on", true)).toBe("off");
  expect(motionMode("?network=local&motion=off", false)).toBe("off");
});

it("keeps feedback within the console budget", () => {
  for (const duration of [ms.press, ms.select, ms.change, ms.receipt]) {
    expect(duration).toBeGreaterThanOrEqual(120);
    expect(duration).toBeLessThanOrEqual(240);
  }
});
