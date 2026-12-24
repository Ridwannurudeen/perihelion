export const LANDING_HEADLINE =
  "When an issuer freezes the shares, a lender has nothing to sell.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
