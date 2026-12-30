export const LANDING_HEADLINE =
  "The issuer can take the shares back, and the lender is still paid.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
