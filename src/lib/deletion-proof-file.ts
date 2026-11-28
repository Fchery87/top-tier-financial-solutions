export const PROOF_FILE_TYPES: readonly string[] = ['application/pdf', 'image/png', 'image/jpeg'];
export const PROOF_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** Bureau letters are accepted as PDF, PNG or JPEG under 10 MB, with a usable file name. */
export function validateProofFile(file: { name: string; type: string; size: number }): { ok: true } | { ok: false; error: string } {
  if (!PROOF_FILE_TYPES.includes(file.type)) return { ok: false, error: 'Upload the bureau letter as a PDF, PNG or JPEG' };
  if (file.size <= 0) return { ok: false, error: 'The file is empty' };
  if (file.size > PROOF_FILE_MAX_BYTES) return { ok: false, error: 'File too large. Maximum size is 10MB.' };
  if (file.name.trim().length === 0 || file.name.length > 255) return { ok: false, error: 'Invalid file name' };
  return { ok: true };
}
