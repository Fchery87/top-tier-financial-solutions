/**
 * True for a same-origin path that is safe to redirect to after sign-in. Refuses protocol-relative (`//host`)
 * and backslash (`/\host`) forms, which browsers treat as another origin, encoded forms of either, and any
 * control character.
 */
export function isInternalPath(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (value.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return !decoded.startsWith('//') && !decoded.includes('\\');
}
