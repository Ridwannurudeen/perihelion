/** Replace Stellar secret seeds, so a failed command can be printed in a public log. */
export function maskSecrets(text: string): string {
  return text.replace(/\bS[A-Z2-7]{55}\b/g, "<secret>");
}
