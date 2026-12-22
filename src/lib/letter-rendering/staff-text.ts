import { REASON_CODE_REGISTRY, WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

const PRESET_DESCRIPTIONS = new Set(
  [
    ...REASON_CODE_REGISTRY.flatMap(definition => [definition.wizard?.description, definition.api?.description]),
    ...WIZARD_REASON_PRESETS.map(preset => preset.description),
  ].filter((text): text is string => Boolean(text)).map(normalize),
);

/**
 * The part of a free-text field that a person typed. A preset's description guides staff in choosing a reason (some
 * carry warnings to them, others bureau demands) and the reason code already prints its approved wording, so a
 * description sent as text is dropped: it is never letter text or prompt text.
 */
export function typedStaffText(text: string | null | undefined): string | undefined {
  if (!text || PRESET_DESCRIPTIONS.has(normalize(text))) return undefined;
  const typed = text.split('\n').filter(line => !PRESET_DESCRIPTIONS.has(normalize(line))).join('\n').trim();
  return typed || undefined;
}
