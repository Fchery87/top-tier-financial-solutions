// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt, isCiphertextValue } from '@/lib/encryption';
import { setServerLogSinkForTests, type ServerLogEvent } from '@/lib/server-logger';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));

import {
  clearSettingsCache,
  getLLMConfig,
  getSetting,
  getSettingsByCategory,
  setSetting,
  type SettingsMutationExecutor,
  updateLLMConfig,
} from '@/lib/settings-service';

describe('LLM API key storage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearSettingsCache();
  });

  it('persists LLM API keys as versioned ciphertext', async () => {
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const executor = createSettingsExecutor({
      existingRows: [],
      valuesMock,
    });

    await updateLLMConfig({ apiKey: 'provider-secret-value' }, 'admin-1', executor);

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      settingKey: 'llm.api_key',
      settingValue: expect.stringMatching(/^v3:test:/),
      isSecret: true,
    }));
    expect(valuesMock).not.toHaveBeenCalledWith(expect.objectContaining({
      settingValue: 'provider-secret-value',
    }));
  });

  it('returns a decrypted versioned LLM API key only to server-side callers', async () => {
    const encryptedKey = encrypt('provider-secret-value');
    const limitMock = vi.fn()
      .mockResolvedValueOnce([{ settingType: 'string', settingValue: 'google' }])
      .mockResolvedValueOnce([{ settingType: 'string', settingValue: 'gpt-5' }])
      .mockResolvedValueOnce([{ settingType: 'string', settingValue: encryptedKey }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    dbMock.select.mockReturnValue(createSelectChain(limitMock));

    await expect(getLLMConfig()).resolves.toMatchObject({
      provider: 'google',
      model: 'gpt-5',
      apiKey: 'provider-secret-value',
    });
  });
});

describe('generic secret settings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearSettingsCache();
  });

  it('encrypts any setting flagged isSecret, not just llm.api_key', async () => {
    const valuesMock = vi.fn();
    const executor = createSettingsExecutor({ existingRows: [], valuesMock });

    await setSetting('payments.webhook_secret', 'whsec_plain', 'string', 'payments', 'Webhook secret', true, 'admin-1', executor);

    const inserted = valuesMock.mock.calls[0][0];
    expect(inserted.settingValue).toMatch(/^v3:test:/);
    expect(inserted.settingValue).not.toContain('whsec_plain');
    expect(inserted.isSecret).toBe(true);
  });

  it('leaves non-secret settings readable', async () => {
    const valuesMock = vi.fn();
    const executor = createSettingsExecutor({ existingRows: [], valuesMock });

    await setSetting('site.name', 'Top Tier', 'string', 'general', undefined, false, 'admin-1', executor);

    expect(valuesMock.mock.calls[0][0].settingValue).toBe('Top Tier');
  });

  it('keeps an existing secret encrypted when the flag is omitted on update', async () => {
    const setMock = vi.fn();
    const executor = createSettingsExecutor({ existingRows: [{ description: 'd', isSecret: true }], valuesMock: vi.fn() });
    executor.update = () => ({ set: (values) => { setMock(values); return { where: async () => undefined }; } });

    await setSetting('payments.webhook_secret', 'rotated', 'string', 'payments', undefined, undefined, 'admin-1', executor);

    const updated = setMock.mock.calls[0][0];
    expect(updated.isSecret).toBe(true);
    expect(updated.settingValue).toMatch(/^v3:test:/);
  });

  it('never downgrades an existing secret when isSecret:false is passed explicitly', async () => {
    const setMock = vi.fn();
    const executor = createSettingsExecutor({ existingRows: [{ description: 'd', isSecret: true }], valuesMock: vi.fn() });
    executor.update = () => ({ set: (values) => { setMock(values); return { where: async () => undefined }; } });

    await setSetting('payments.webhook_secret', 'rotated', 'string', 'payments', undefined, false, 'admin-1', executor);

    const updated = setMock.mock.calls[0][0];
    expect(updated.isSecret).toBe(true);
    expect(updated.settingValue).toMatch(/^v3:test:/);
  });

  it('decrypts a stored secret for server-side getSetting', async () => {
    const limitMock = vi.fn().mockResolvedValueOnce([
      { settingType: 'string', settingValue: encrypt('whsec_plain'), isSecret: true },
    ]);
    dbMock.select.mockReturnValue(createSelectChain(limitMock));

    await expect(getSetting('payments.webhook_secret')).resolves.toBe('whsec_plain');
  });

  it('still reads a legacy plaintext secret until rotation encrypts it', async () => {
    const limitMock = vi.fn().mockResolvedValueOnce([{ settingType: 'string', settingValue: 'legacy-plain', isSecret: true }]);
    dbMock.select.mockReturnValue(createSelectChain(limitMock));

    await expect(getSetting('payments.legacy')).resolves.toBe('legacy-plain');
  });

  it('logs an undecryptable secret by setting key only and returns null', async () => {
    const ciphertext = encrypt('whsec_plain') ?? '';
    // Ciphertext is lowercase hex, so 'AA' over 'aa' would leave the bytes unchanged.
    const tampered = `${ciphertext.slice(0, -1)}${ciphertext.endsWith('0') ? '1' : '0'}`;
    expect(isCiphertextValue(tampered)).toBe(true);
    const limitMock = vi.fn().mockResolvedValueOnce([{ settingType: 'string', settingValue: tampered, isSecret: true }]);
    dbMock.select.mockReturnValue(createSelectChain(limitMock));
    const events: ServerLogEvent[] = [];
    setServerLogSinkForTests((event) => events.push(event));

    try {
      await expect(getSetting('payments.webhook_secret')).resolves.toBeNull();
    } finally {
      setServerLogSinkForTests(undefined);
    }

    const settingEvent = events.find((event) => event.event === 'server.lib.settings.secret_decrypt_failed');
    expect(settingEvent).toMatchObject({
      level: 'error',
      resourceType: 'system_setting',
      resourceId: 'payments.webhook_secret',
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(tampered);
    expect(serialized).not.toContain('whsec_plain');
  });

  it('lists a category without secret values', async () => {
    const rows = [
      { id: '1', settingKey: 'payments.webhook_secret', settingValue: encrypt('whsec_plain'), settingType: 'string', isSecret: true, category: 'payments' },
      { id: '2', settingKey: 'site.name', settingValue: 'Top Tier', settingType: 'string', isSecret: false, category: 'payments' },
    ];
    dbMock.select.mockReturnValue({ from: () => ({ where: async () => rows }) });

    const result = await getSettingsByCategory('payments');

    expect(result[0]).not.toHaveProperty('settingValue');
    expect(JSON.stringify(result[0])).not.toContain('v3:');
    expect(result[1]).toMatchObject({ settingValue: 'Top Tier', parsedValue: 'Top Tier' });
  });
});

function settingKeyOf(condition: unknown): string | undefined {
  const chunks = (condition as { queryChunks?: unknown[] })?.queryChunks || [];
  for (const chunk of chunks) {
    const value = (chunk as { value?: unknown })?.value;
    if (typeof value === 'string' && value.startsWith('llm.')) return value;
  }
  return undefined;
}

function mockSettings(values: Record<string, { settingType: string; settingValue: string }>) {
  dbMock.select.mockImplementation(() => ({
    from: () => ({
      where: (condition: unknown) => ({
        limit: async () => {
          const key = settingKeyOf(condition);
          return key && values[key] ? [values[key]] : [];
        },
      }),
    }),
  }));
}

const str = (settingValue: string) => ({ settingType: 'string', settingValue });

describe('getLLMConfig API protocol', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearSettingsCache();
  });

  it('infers the Anthropic protocol for a custom endpoint whose path ends in /anthropic', async () => {
    mockSettings({
      'llm.provider': str('custom'),
      'llm.model': str('deepseek-flash'),
      'llm.api_endpoint': str('https://api.deepseek.com/anthropic'),
    });

    await expect(getLLMConfig()).resolves.toMatchObject({ provider: 'custom', apiProtocol: 'anthropic' });
  });

  it('infers the OpenAI protocol for any other custom endpoint', async () => {
    mockSettings({
      'llm.provider': str('custom'),
      'llm.model': str('deepseek-flash'),
      'llm.api_endpoint': str('https://api.deepseek.com/v1'),
    });

    await expect(getLLMConfig()).resolves.toMatchObject({ apiProtocol: 'openai' });
  });

  it('uses an explicit llm.api_protocol setting over inference', async () => {
    mockSettings({
      'llm.provider': str('custom'),
      'llm.model': str('m'),
      'llm.api_endpoint': str('https://api.example.com/anthropic'),
      'llm.api_protocol': str('openai'),
    });

    await expect(getLLMConfig()).resolves.toMatchObject({ apiProtocol: 'openai' });
  });

  it('has no default model for a custom provider', async () => {
    mockSettings({
      'llm.provider': str('custom'),
      'llm.api_endpoint': str('https://api.deepseek.com/anthropic'),
    });

    await expect(getLLMConfig()).resolves.toMatchObject({ model: '' });
  });

  it('sets no protocol for first-party providers', async () => {
    mockSettings({ 'llm.provider': str('google') });

    const config = await getLLMConfig();
    expect(config.apiProtocol).toBeUndefined();
  });
});

function createSettingsExecutor({
  existingRows,
  valuesMock,
}: {
  existingRows: Array<{ description: string | null; isSecret?: boolean }>;
  valuesMock: (values: InsertedSetting) => unknown;
}): SettingsMutationExecutor {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => existingRows,
        }),
      }),
    }),
    insert: () => ({
      values: async (values) => {
        valuesMock(values);
      },
    }),
    update: () => ({
      set: () => ({
        where: async () => undefined,
      }),
    }),
    delete: () => ({
      where: async () => undefined,
    }),
  };
}

type InsertedSetting = Parameters<ReturnType<SettingsMutationExecutor['insert']>['values']>[0];

function createSelectChain(limitMock: ReturnType<typeof vi.fn>) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({ limit: limitMock })),
    })),
  };
}
