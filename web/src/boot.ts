export const LANDING_HEADLINE =
  "If the shares freeze, locked cash repays the lender.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
