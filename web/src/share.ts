import { LANDING_HEADLINE } from "./boot.ts";

/** Splits text into lines of at most `max` characters, at the spaces. */
function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && `${last} ${word}`.length <= max)
      lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function textLines(lines: string[], x: number, y: number, leading: number): string {
  return lines
    .map((line, index) => `<tspan x="${x}" y="${y + index * leading}">${line}</tspan>`)
    .join("");
}

export function shareCard(label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
 <rect width="1200" height="630" fill="#faf9f5"/>
 <defs><linearGradient id="sun" x2=".35" y2="1"><stop stop-color="#ffba52"/><stop offset=".48" stop-color="#ff6126"/><stop offset="1" stop-color="#d2280c"/></linearGradient></defs>
 <g transform="translate(890 315) rotate(-32)">
 <circle r="193" fill="url(#sun)"/>
 ${[88, 128, 168, 208].map((r) => `<ellipse rx="330" ry="${r}" fill="none" stroke="#675948" stroke-width="2"/>`).join("")}
 <circle cx="268" cy="98" r="44" fill="#201e1b"/>
 </g>
 <g font-family="sans-serif" fill="#201e1b"><text x="64" y="302" font-size="90" font-weight="bold">Perihelion</text><text font-size="46">${textLines(wrap(label, 25), 70, 378, 56)}</text></g></svg>`;
}

const SHARES = `<path d="M36 6H56L64 14V46H36Z" stroke="#201e1b" stroke-linejoin="round"/><path d="M43 23H57M43 30H57M43 37H52" stroke="#201e1b"/>`;
const SHARES_STUCK = `<path d="M36 6H56L64 14V46H36Z" stroke="#605b54" stroke-dasharray="3 4" stroke-linejoin="round"/><path d="M28 44L72 8" stroke="#201e1b" stroke-width="3"/>`;
const CASH = `<circle cx="150" cy="26" r="21" fill="#be3516"/><rect x="141" y="24" width="18" height="13" rx="2" fill="#fff"/><path d="M145 24V20a5 5 0 0 1 10 0V24" stroke="#fff" stroke-width="2.5"/>`;
const CASH_PAID = `<circle cx="150" cy="26" r="20" stroke="#605b54" stroke-dasharray="3 4"/><path d="M178 26H214M207 19L214 26L207 33" stroke="#be3516"/>`;
const LENDER = `<circle cx="250" cy="26" r="21" stroke="#201e1b"/>`;
const LENDER_PAID = `<circle cx="250" cy="26" r="21" fill="#be3516"/><path d="M241 26L248 33L260 20" stroke="#fff" stroke-width="3"/>`;

/** The three steps of the home page's picture, in the same words. */
const HOME_STEPS: Array<{ text: string[]; note?: string; art: string; labels: string[] }> = [
  {
    text: ["1. A buyer locks cash. Then the loan opens."],
    art: `${SHARES}${CASH}${LENDER}<path d="M277 26H297M290 19L297 26L290 33" stroke="#201e1b"/>`,
    labels: ["Shares held", "Cash locked", "Lender lends"],
  },
  {
    text: ["2. The fund company freezes or takes back", "the shares."],
    art: `${SHARES_STUCK}${CASH}${LENDER}`,
    labels: ["Frozen or gone", "Cash locked", "Lender owed"],
  },
  {
    text: ["3. Loan due: locked cash repays the lender."],
    note: "Frozen: the buyer waits. Taken back: the buyer loses.",
    art: `${SHARES_STUCK}${CASH_PAID}${LENDER_PAID}`,
    labels: ["Frozen or gone", "Cash paid", "Lender repaid"],
  },
];

const CARD_TOP = 29;

/** The home page's share card: its headline and its picture. */
export function homeCard() {
  let top = CARD_TOP;
  const steps = HOME_STEPS.map(({ text, note, art, labels }, index) => {
    const start = top;
    const scene = start + 30 + (text.length + (note ? 1 : 0)) * 28;
    top = scene + 114;
    return `${index > 0 ? `<path d="M648 ${start}H1128" stroke="#dcd8cf"/>` : ""}
 <text font-size="22" font-weight="600">${textLines(text, 648, start + 38, 28)}</text>
 ${note ? `<text x="648" y="${start + 38 + text.length * 28}" font-size="18" fill="#605b54">${note}</text>` : ""}
 <g transform="translate(678 ${scene}) scale(1.4)" fill="none" stroke-width="2" stroke-linecap="round">${art}</g>
 <g font-size="17" fill="#605b54" text-anchor="middle">${labels.map((label, column) => `<text x="${678 + (50 + column * 100) * 1.4}" y="${scene + 96}">${label}</text>`).join("")}</g>`;
  }).join("\n ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
 <rect width="1200" height="630" fill="#faf9f5"/>
 <g font-family="'DM Sans', sans-serif" fill="#201e1b">
 <g transform="translate(56 50) scale(1.25)"><circle cx="24" cy="24" r="17" fill="#e8481c"/><g transform="rotate(-32 24 24)" fill="none"><path d="M7 18C-17 37 65 37 41 18" stroke="#faf9f5" stroke-width="6"/><path d="M7 18C-17 37 65 37 41 18" stroke="#201e1b" stroke-width="3"/></g></g>
 <text x="126" y="92" font-size="36" font-weight="600" letter-spacing="-1">Perihelion</text>
 <text font-size="74" font-weight="550" letter-spacing="-3">${textLines(wrap(LANDING_HEADLINE, 15), 60, 230, 78)}</text>
 <text x="62" y="570" font-size="23" fill="#605b54">Stellar testnet, test money, our own accounts.</text>
 <rect x="616" y="${CARD_TOP}" width="544" height="${top - CARD_TOP}" rx="18" fill="#fff" stroke="#dcd8cf"/>
 ${steps}
 </g></svg>`;
}
