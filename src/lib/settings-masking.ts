/** The LLM provider key is always secret, even on legacy rows missing the flag. */
export const LLM_API_KEY_SETTING = 'llm.api_key';

/** Placeholder shown in place of a secret setting's value. */
export const SECRET_PLACEHOLDER = '***********';

type MaskableSetting = {
  isSecret: boolean | null;
  settingValue?: string | null;
  parsedValue?: unknown;
};

/**
 * Removes the stored (ciphertext) value and any parsed value from a secret setting row so it
 * can be returned to the browser. Non-secret rows pass through unchanged.
 */
export function maskSecretSetting<T extends MaskableSetting>(
  row: T,
): T | (Omit<T, 'settingValue' | 'parsedValue'> & { parsedValue: string | null }) {
  if (!row.isSecret) return row;
  // Already masked (no stored value): keep the existing placeholder instead of nulling it.
  if (!('settingValue' in row) && (row.parsedValue === SECRET_PLACEHOLDER || row.parsedValue == null)) return row;

  const { settingValue, parsedValue: _parsedValue, ...rest } = row;
  void _parsedValue;
  return { ...rest, parsedValue: settingValue ? SECRET_PLACEHOLDER : null };
}
