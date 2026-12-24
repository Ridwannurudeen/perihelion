export const LANDING_HEADLINE =
  "If the shares freeze, the cash is already there.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
