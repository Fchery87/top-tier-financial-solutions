// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({ transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const settingsServiceMock = vi.hoisted(() => ({
  clearSettingsCache: vi.fn(),
  deleteSetting: vi.fn(),
  getLLMConfig: vi.fn(),
  getSettingsByCategory: vi.fn(),
  setSetting: vi.fn(),
  updateLLMConfig: vi.fn(),
}));
const openAiConstructor = vi.hoisted(() => vi.fn(function OpenAI() {
  return { chat: { completions: { create: vi.fn(async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })) } } };
}));
const anthropicConstructor = vi.hoisted(() => vi.fn(function Anthropic() {
  return { messages: { stream: vi.fn(() => ({ finalMessage: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) })) } };
}));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/settings-service', () => settingsServiceMock);
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('openai', () => ({ default: openAiConstructor }));
vi.mock('@anthropic-ai/sdk', () => ({ default: anthropicConstructor }));
vi.mock('@google/genai', () => ({ GoogleGenAI: vi.fn() }));

import { generateLetterDraft, LetterDraftError } from '@/lib/letter-rendering/provider-adapter';

const json = (url: string, method: 'POST' | 'PUT', body: unknown) => new NextRequest(url, {
  method,
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

const PRIVATE_ENDPOINTS = [
  'http://api.example.com/v1',
  'https://localhost:8080/v1',
  'https://127.0.0.1/v1',
  'https://10.0.0.8/v1',
  'https://172.20.1.1/v1',
  'https://192.168.0.5/v1',
  'https://169.254.169.254/latest',
  'https://[::1]/v1',
  'https://[fd00::5]/v1',
  'https://[fe80::1]/v1',
  'https://[::ffff:127.0.0.1]/v1',
];

beforeEach(() => {
  vi.clearAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'a@example.com', role: 'super_admin' });
});

describe('generic settings writes cannot touch llm.* keys', () => {
  it.each(['llm.api_endpoint', 'llm.api_key', 'llm.provider', 'LLM.api_endpoint'])('PUT rejects %s with 400', async (key) => {
    const { PUT } = await import('@/app/api/workspace/settings/route');
    const response = await PUT(json('http://localhost/api/workspace/settings', 'PUT', { key, value: 'http://127.0.0.1', type: 'string' }));
    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(settingsServiceMock.setSetting).not.toHaveBeenCalled();
  });

  it('POST rejects an llm.* key with 400', async () => {
    const { POST } = await import('@/app/api/workspace/settings/route');
    const response = await POST(json('http://localhost/api/workspace/settings', 'POST', { key: 'llm.api_endpoint', value: 'https://127.0.0.1', type: 'string' }));
    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

describe('PUT /api/workspace/settings/llm endpoint validation', () => {
  it.each(PRIVATE_ENDPOINTS)('rejects %s with 400', async (apiEndpoint) => {
    const { PUT } = await import('@/app/api/workspace/settings/llm/route');
    const response = await PUT(json('http://localhost/api/workspace/settings/llm', 'PUT', { apiEndpoint }));
    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('accepts a public HTTPS endpoint', async () => {
    dbMock.transaction.mockResolvedValue(undefined);
    settingsServiceMock.getLLMConfig.mockResolvedValue({ provider: 'custom', model: 'm', apiEndpoint: 'https://api.deepseek.com' });
    const { PUT } = await import('@/app/api/workspace/settings/llm/route');
    const response = await PUT(json('http://localhost/api/workspace/settings/llm', 'PUT', { apiEndpoint: 'https://api.deepseek.com' }));
    expect(response.status).toBe(200);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('provider adapter re-validates the endpoint before any outbound call', () => {
  const base = { model: 'm', apiKey: 'k', temperature: 0, maxTokens: 10 };

  it.each(PRIVATE_ENDPOINTS)('refuses a custom provider at %s without constructing a client', async (apiEndpoint) => {
    const call = generateLetterDraft({ prompt: 'p', config: { ...base, provider: 'custom', apiEndpoint, apiProtocol: 'openai' }, responseFormat: 'text' });
    await expect(call).rejects.toBeInstanceOf(LetterDraftError);
    await expect(call).rejects.toMatchObject({ reason: 'configuration' });
    expect(openAiConstructor).not.toHaveBeenCalled();
    expect(anthropicConstructor).not.toHaveBeenCalled();
  });

  it('refuses a zhipu provider with a private endpoint override', async () => {
    const call = generateLetterDraft({ prompt: 'p', config: { ...base, provider: 'zhipu', apiEndpoint: 'https://10.1.1.1/v4' }, responseFormat: 'text' });
    await expect(call).rejects.toMatchObject({ reason: 'configuration' });
    expect(openAiConstructor).not.toHaveBeenCalled();
  });

  it('gives a public custom endpoint a fetch that re-validates every request', async () => {
    await generateLetterDraft({ prompt: 'p', config: { ...base, provider: 'custom', apiEndpoint: 'https://api.deepseek.com', apiProtocol: 'anthropic' }, responseFormat: 'text' });
    const options = (anthropicConstructor.mock.calls[0] as unknown[])[0] as { baseURL: string; fetch: typeof fetch };
    expect(options.baseURL).toBe('https://api.deepseek.com');
    expect(typeof options.fetch).toBe('function');
    // A redirect or rewrite to a private address is refused at fetch time.
    await expect(options.fetch('https://169.254.169.254/latest/meta-data')).rejects.toThrow();
  });
});
