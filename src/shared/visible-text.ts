/** Separators, controls and formatting alone are blank. Preserve joiners within real text. */
export function hasVisibleText(text: string): boolean {
  return /[^\p{Z}\p{Cc}\p{Cf}]/u.test(text);
}
