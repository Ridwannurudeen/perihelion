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
  draw: 900,
  rail: 60,
  reading: 40,
  leg: 360,
  branch: 600,
};

const easing = {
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
