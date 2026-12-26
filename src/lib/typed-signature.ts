/** Spaces, control and invisible characters (zero-width, fillers, blank Braille) that would print as an empty signature. */
const INVISIBLE = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const COMBINING_MARK = /\p{M}/gu;
const MIN_CHARACTERS = 3;
const MIN_BASE_CHARACTERS = 2;

/**
 * A typed signature needs at least three visible characters, at least two of them letters or symbols of their own and
 * not just accents. Vowel signs count toward the three, so a short name in a script such as Devanagari is accepted.
 * Used by the portal page and the signing route.
 */
export function isTypedSignatureValid(value: string): boolean {
  const visible = value.normalize('NFC').replace(INVISIBLE, '');
  return [...visible].length >= MIN_CHARACTERS && [...visible.replace(COMBINING_MARK, '')].length >= MIN_BASE_CHARACTERS;
}
