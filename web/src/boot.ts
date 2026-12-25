export const LANDING_HEADLINE =
  "The issuer froze the shares. The loan still closed.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
