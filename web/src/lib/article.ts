/**
 * article is "a" or "an" for the word or name that follows it, by how it is said rather than
 * how it is spelt: "an AI Buddy account", "an hour", "a user", "a Podium account".
 *
 * A word that starts with capitals read letter by letter (AI, SSO, FAQ, MCP) takes "an" where
 * its first letter's name starts with a vowel sound: A, E, F, H, I, L, M, N, O, R, S and X.
 */
export function article(word: string): "a" | "an" {
  const w = word.trim();
  if (w === "") return "a";
  if (/^\d/.test(w)) return /^(8|11|18|8\d)(\D|$)/.test(w) ? "an" : "a";
  const first = w.split(/[\s-]/)[0];
  if (isInitialism(first)) return "AEFHILMNORSX".includes(first[0]) ? "an" : "a";
  const lower = first.toLowerCase();
  if (SILENT_H.some((p) => lower.startsWith(p))) return "an";
  if (SAID_YOO_OR_WUN.some((p) => lower.startsWith(p))) return "a";
  return /^[aeiou]/.test(lower) ? "an" : "a";
}

/** withArticle is word with its article before it: withArticle("AI Buddy") is "an AI Buddy". */
export function withArticle(word: string): string {
  return `${article(word)} ${word.trim()}`;
}

/** isInitialism is a word of two or more capitals, read letter by letter: AI, SSO, MCPs. */
function isInitialism(word: string): boolean {
  return /^[A-Z]{2,}s?$/.test(word) && !/^[A-Z][a-z]/.test(word);
}

const SILENT_H = ["hour", "honest", "honor", "honour", "heir"];
// Words that start with a vowel but are said with a consonant sound.
const SAID_YOO_OR_WUN = ["uni", "use", "usu", "uti", "ura", "uro", "eu", "ewe", "one", "once", "ubi"];
