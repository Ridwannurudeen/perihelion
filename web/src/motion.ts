export const ms = {
  press: 120,
  select: 160,
  route: 180,
  change: 200,
  copyHold: 1600,
  receipt: 240,
  spin: 750,
  "slow-spin": 1000,
  pulse: 1800,
  approach: 1800,
  period: 32000,
  surface: 12000,
  draw: 900,
  rail: 60,
  reading: 40,
  leg: 360,
  branch: 600,
};

const easing = {
  arrive: "cubic-bezier(.16,1,.3,1)",
  enter: "cubic-bezier(.22,1,.36,1)",
  breathe: "cubic-bezier(.42,0,.58,1)",
  exit: "cubic-bezier(.7,0,.84,0)",
};

export function motionMode(search: string, reduced: boolean) {
  return new URLSearchParams(search).get("motion") === "off" || reduced
    ? "off"
    : "on";
}

export function installMotion() {
  const root = document.documentElement;
  for (const [key, value] of Object.entries(ms))
    root.style.setProperty("--" + key, value + "ms");
  for (const [key, value] of Object.entries(easing))
    root.style.setProperty("--" + key, value);

  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  function update() {
    root.dataset.motion = motionMode(location.search, preference.matches);
  }
  update();
  preference.addEventListener("change", update);
  function visibility() {
    root.toggleAttribute("data-hidden", document.hidden);
  }
  visibility();
  document.addEventListener("visibilitychange", visibility);
}

export const track = { x: 348, y: 130, e: 0.24 };

// Project an inclined ellipse with the sun at the focus. Equal intervals
// advance mean anomaly uniformly. Solve Kepler's equation for the position.
export function position(elapsed: number) {
  const mean = (elapsed / ms.period) * Math.PI * 2 - 0.44;
  let angle = mean;
  for (let i = 0; i < 4; i++) {
    angle -=
      (angle - track.e * Math.sin(angle) - mean) /
      (1 - track.e * Math.cos(angle));
  }
  const x = track.x * Math.sin(angle);
  const y = track.y * (Math.cos(angle) - track.e);
  return { x, y };
}
