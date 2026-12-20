import { expect, it } from "vitest";
import { motionMode, ms, position, track } from "./motion";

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

it("closes the projected orbit and sweeps equal areas in equal times", () => {
  const start = position(0);
  expect(position(ms.period).x).toBeCloseTo(start.x, 8);
  expect(position(ms.period).y).toBeCloseTo(start.y, 8);
  const areas = [];
  const speeds = [];
  for (let t = 0; t < ms.period; t += 100) {
    const { x, y } = position(t);
    const next = position(t + 1);
    expect((x / track.x) ** 2 + (y / track.y + track.e) ** 2).toBeCloseTo(1, 8);
    areas.push(y * next.x - x * next.y);
    speeds.push({ y, speed: Math.hypot(next.x - x, next.y - y) });
  }
  expect(Math.min(...areas)).toBeCloseTo(Math.max(...areas), 5);
  speeds.sort((a, b) => a.y - b.y);
  expect(speeds.at(-1)!.speed / speeds[0].speed).toBeCloseTo(
    (1 + track.e) / (1 - track.e),
    2,
  );
});
