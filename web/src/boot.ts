export const LANDING_HEADLINE = "Every loan starts with a buyer.";

export function bootShellHtml(headline: string): string {
  return `<div class="boot-shell" data-boot><p>Perihelion</p><h1>${headline}</h1></div>`;
}
