/** Shared text normalisation for whole-token matching. */

/** Lowercase, drop dots inside abbreviations (U.S. → us), turn other punctuation into spaces. */
export function normalize(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/\./g, "")
    .replace(/[^a-z0-9+]+/g, " ")
    .trim();
}

export function tokens(value: string): string[] {
  const n = normalize(value);
  return n ? n.split(" ") : [];
}

/** True when `phrase` occurs in `text` as whole tokens (both normalised). */
export function containsPhrase(text: string, phrase: string): boolean {
  const t = normalize(text);
  const p = normalize(phrase);
  if (!t || !p) return false;
  return ` ${t} `.includes(` ${p} `);
}

/** Very small singulariser for plural nouns in user text ("agencies" → "agency"). */
export function singular(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return token.slice(0, -3) + "y";
  if (token.length > 4 && /(ches|shes|sses|xes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

export function stemmedTokens(value: string): string[] {
  return tokens(value).map(singular);
}

/** Every token of `phrase` matches a token of `text` (equal after singularising, or sharing a 6+ char stem). */
export function tokensCover(text: string, phrase: string): boolean {
  const t = stemmedTokens(text);
  const p = stemmedTokens(phrase);
  if (!p.length || !t.length) return false;
  return p.every((pt) =>
    t.some((tt) => tt === pt || (pt.length >= 6 && tt.length >= 6 && tt.slice(0, 6) === pt.slice(0, 6))),
  );
}
