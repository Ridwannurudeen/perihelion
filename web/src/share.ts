export function shareCard(label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
 <rect width="1200" height="630" fill="#faf9f5"/>
 <defs><linearGradient id="sun" x2=".35" y2="1"><stop stop-color="#ffba52"/><stop offset=".48" stop-color="#ff6126"/><stop offset="1" stop-color="#d2280c"/></linearGradient></defs>
 <g transform="translate(890 315) rotate(-32)">
 <circle r="193" fill="url(#sun)"/>
 ${[88, 128, 168, 208].map((r) => `<ellipse rx="330" ry="${r}" fill="none" stroke="#675948" stroke-width="2"/>`).join("")}
 <circle cx="268" cy="98" r="44" fill="#201e1b"/>
 </g>
 <g font-family="sans-serif" fill="#201e1b"><text x="64" y="302" font-size="90" font-weight="bold">Perihelion</text><text x="70" y="378" font-size="46">${label}</text></g></svg>`;
}
