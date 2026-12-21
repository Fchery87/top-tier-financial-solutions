import fs from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { PRESET_DISPUTE_INSTRUCTIONS as WIZARD_UTILS_PRESETS } from '@/lib/dispute-wizard-utils';
import { PRESET_DISPUTE_INSTRUCTIONS as WIZARD_TYPES_PRESETS } from '@/components/workspace/dispute-wizard/types';
import { DISPUTE_REASON_CODES, REASON_CODE_REGISTRY, WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
import { EMBEDDED_STRATEGIES_CONFIG } from '@/lib/dispute-strategies-embedded';
import { EVIDENCE_REQUIREMENTS } from '@/lib/dispute-evidence';
import { HIGH_RISK_CLAIM_TYPES } from '@/lib/high-risk-claim-registry';
import { NON_BUREAU_REASON_DESCRIPTIONS, REASON_CODE_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';

const yamlConfig = load(fs.readFileSync(path.join(process.cwd(), 'config', 'dispute-strategies.yaml'), 'utf8')) as {
  reason_codes: Record<string, Array<{ code: string }>>;
};
const registryCodes = new Set(REASON_CODE_REGISTRY.map(definition => definition.code));
const missingFromRegistry = (codes: Iterable<string>) => [...codes].filter(code => !registryCodes.has(code));

describe('strategy configuration', () => {
  it('has an embedded copy identical to config/dispute-strategies.yaml (run `npm run config:sync` after editing the YAML)', () => {
    const fromYaml = JSON.parse(JSON.stringify(load(fs.readFileSync(path.join(process.cwd(), 'config', 'dispute-strategies.yaml'), 'utf8'))));
    expect(JSON.parse(JSON.stringify(EMBEDDED_STRATEGIES_CONFIG))).toEqual(fromYaml);
  });
});

describe('reason-code registry', () => {
  it('has no duplicate codes', () => {
    expect(registryCodes.size).toBe(REASON_CODE_REGISTRY.length);
  });

  it.each([
    ['the YAML strategy config', Object.values(yamlConfig.reason_codes).flat().map(entry => entry.code)],
    ['the embedded strategy config', Object.values(EMBEDDED_STRATEGIES_CONFIG.reason_codes).flat().map(entry => entry.code)],
    ['the API reason-code list', DISPUTE_REASON_CODES.map(entry => entry.code)],
    ['the wizard presets', WIZARD_REASON_PRESETS.map(entry => entry.code).filter(code => code !== 'custom')],
    ['the evidence requirements', Object.keys(EVIDENCE_REQUIREMENTS)],
    ['the high-risk claim types', [...HIGH_RISK_CLAIM_TYPES]],
    ['the recipient-safe descriptions', Object.keys(NON_BUREAU_REASON_DESCRIPTIONS)],
  ])('has every code of %s in the registry', (_label, codes) => {
    expect(missingFromRegistry(codes)).toEqual([]);
  });

  it('describes every registered code in a letter, so a letter never prints a raw code', () => {
    expect(Object.keys(REASON_CODE_DESCRIPTIONS).sort()).toEqual([...registryCodes].sort());
    for (const text of Object.values(REASON_CODE_DESCRIPTIONS)) expect(text.trim()).not.toBe('');
  });

  it('offers the same wizard presets everywhere the wizard reads them', () => {
    expect(WIZARD_UTILS_PRESETS.map(preset => preset.code)).toEqual(WIZARD_REASON_PRESETS.map(preset => preset.code));
    expect(WIZARD_TYPES_PRESETS.map(preset => preset.code)).toEqual(WIZARD_REASON_PRESETS.map(preset => preset.code));
  });

  it('keeps verification_required available for staff to choose by hand', () => {
    expect(WIZARD_REASON_PRESETS.map(preset => preset.code)).toContain('verification_required');
    expect(DISPUTE_REASON_CODES.map(entry => entry.code)).toContain('verification_required');
  });
});
