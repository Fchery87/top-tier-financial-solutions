import { beforeEach, describe, expect, it, vi } from 'vitest';

import { adminUser, superAdminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const getLLMConfigMock = vi.hoisted(() => vi.fn());
const generateLetterDraftMock = vi.hoisted(() => vi.fn());

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));

const DEEPSEEK = {
  provider: 'custom',
  model: 'deepseek-flash',
  apiKey: 'test-key',
  apiEndpoint: 'https://api.deepseek.com/anthropic',
  apiProtocol: 'anthropic',
  maxTokens: 384000,
};

describe('POST /api/workspace/settings/llm/test', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(superAdminUser);
    getLLMConfigMock.mockResolvedValue(DEEPSEEK);
  });

  it('tests the connection through the same adapter as letter generation', async () => {
    generateLetterDraftMock.mockResolvedValue('test successful');
    const { POST } = await import('@/app/api/workspace/settings/llm/test/route');

    const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      provider: 'Custom Provider',
      model: 'deepseek-flash',
      protocol: 'anthropic',
      response: 'test successful',
    });
    expect(generateLetterDraftMock).toHaveBeenCalledWith({ prompt: expect.any(String), config: DEEPSEEK, responseFormat: 'text' });
  });

  it('reports a configuration error as a 400', async () => {
    const { LetterDraftError } = await import('@/lib/letter-rendering/provider-adapter');
    generateLetterDraftMock.mockRejectedValue(new LetterDraftError('configuration', 'Custom LLM provider requires a model (llm.model)'));
    const { POST } = await import('@/app/api/workspace/settings/llm/test/route');

    const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'Custom LLM provider requires a model (llm.model)' });
  });

  it('returns a static message for an unexpected failure instead of the provider error text', async () => {
    generateLetterDraftMock.mockRejectedValue(new Error('401 invalid x-api-key sk-live-secret-value'));
    const { POST } = await import('@/app/api/workspace/settings/llm/test/route');

    const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('sk-live-secret-value');
    expect(JSON.parse(text)).toEqual({ success: false, error: 'Connection test failed' });
  });

  it('refuses an admin who is not a super admin', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    const { POST } = await import('@/app/api/workspace/settings/llm/test/route');
    const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(response.status).toBe(403);
    expect(getLLMConfigMock).not.toHaveBeenCalled();
  });

  it('refuses when requireCapability refuses', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/settings/llm/test/route');
    const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);
    expect([401, 403]).toContain(response.status);
    expect(getLLMConfigMock).not.toHaveBeenCalled();
  });
});
