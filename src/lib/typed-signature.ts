/** Spaces, control and invisible characters (zero-width, fillers, blank Braille) that would print as an empty signature. */
const INVISIBLE = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const MIN_VISIBLE_CHARACTERS = 3;

/** A typed signature needs at least three characters a person can see. Used by the portal page and the signing route. */
export function isTypedSignatureValid(value: string): boolean {
  return [...value.replace(INVISIBLE, '')].length >= MIN_VISIBLE_CHARACTERS;
}
