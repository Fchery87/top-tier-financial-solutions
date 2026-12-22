// @vitest-environment node
import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/settings-service', () => ({ getLLMConfig: async () => ({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 }) }));
vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('server-only', () => ({}));

import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { buildDisputeLetterPrompt } from '@/lib/letter-rendering/build-dispute-letter-prompt';
import { buildMultiItemDisputeLetterPrompt } from '@/lib/letter-rendering/build-multi-item-dispute-letter-prompt';
import { mailingRecipient } from '@/lib/mail-dispatch/store';
import { ALL_BUREAU_IDS } from '@/lib/typed-dispute-items';

const yaml = load(readFileSync('config/dispute-strategies.yaml', 'utf8')) as { bureaus: Record<string, { address: string }> };
const CLIENT = { fullName: 'Jane Sample', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' };
const item = (bureau: string) => ({ creditorName: 'Acme Collections', itemType: 'collection', bureau });
const single = (bureau: string) => ({ disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, itemData: item(bureau), reasonCodes: ['verification_required'] });
const multi = (bureau: string) => ({ disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, items: [item(bureau), item(bureau)], bureau, reasonCodes: ['verification_required'] });
const stored = (bureau: string) => ({ bureau, policyDecision: null, escalationPath: 'bureau', disputeType: 'standard', methodology: null }) as never;

describe.each(ALL_BUREAU_IDS)('a letter to %s', (bureau) => {
  const address = yaml.bureaus[bureau].address.trim();

  it('uses the YAML address in both prompts, both fallback letters and mail dispatch', async () => {
    expect(address).toBeTruthy();
    expect(buildDisputeLetterPrompt({ ...single(bureau), clientData: { name: CLIENT.fullName } })).toContain(address);
    expect(buildMultiItemDisputeLetterPrompt({ ...multi(bureau), clientData: { name: CLIENT.fullName } })).toContain(address);
    expect((await generateUniqueDisputeLetter(single(bureau))).letter).toContain(address);
    expect((await generateMultiItemDisputeLetter(multi(bureau))).letter).toContain(address);
    expect(mailingRecipient(stored(bureau))).toBe(address);
  });
});

describe.each(['acme_bureau', 'direct', '__proto__', 'constructor'])('an unknown bureau (%s)', (bureau) => {
  it('is refused, never addressed to TransUnion', async () => {
    expect(() => buildDisputeLetterPrompt({ ...single(bureau), clientData: { name: CLIENT.fullName } })).toThrow('Unknown bureau');
    expect(() => buildMultiItemDisputeLetterPrompt({ ...multi(bureau), clientData: { name: CLIENT.fullName } })).toThrow('Unknown bureau');
    await expect(generateUniqueDisputeLetter(single(bureau))).rejects.toThrow('Unknown bureau');
    await expect(generateMultiItemDisputeLetter(multi(bureau))).rejects.toThrow('Unknown bureau');
    expect(mailingRecipient(stored(bureau))).toBeNull();
  });
});
