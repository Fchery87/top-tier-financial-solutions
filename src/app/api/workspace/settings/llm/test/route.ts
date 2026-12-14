import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { getLLMConfig, type LLMConfig } from '@/lib/settings-service';
import { generateLetterDraft, LetterDraftError } from '@/lib/letter-rendering/provider-adapter';
import { logServerEvent } from '@/lib/server-logger';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

const PROVIDER_LABELS: Record<LLMConfig['provider'], string> = {
  google: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  zhipu: 'Zhipu AI (GLM)',
  custom: 'Custom Provider',
};

// Super admin only: capability (MFA rule, DB-backed role) first, then role.
// Both refusals keep this route's historical 403.
async function checkSuperAdmin() {
  const user = await requireCapability('settings:write');
  if (!user) return { authorized: false as const, error: 'Unauthorized', status: 403 };
  if (user.role !== 'super_admin') {
    return { authorized: false as const, error: 'Super admin access required', status: 403 };
  }
  return { authorized: true as const, userId: user.id };
}

/**
 * POST /api/workspace/settings/llm/test
 * Test LLM connection with current configuration
 */
async function postHandler(_request: NextRequest) {
  const authCheck = await checkSuperAdmin();
  if (!authCheck.authorized) {
    return capabilityDeniedResponse(
      NextResponse.json({ error: authCheck.error }, { status: authCheck.status }),
    );
  }

  try {
    const config = await getLLMConfig();

    if (!config.apiKey) {
      return NextResponse.json({ 
        success: false, 
        error: 'No API key configured' 
      }, { status: 400 });
    }

    // Same code path as letter generation, so a passing test means letters
    // can be generated with this configuration (custom providers included).
    const text = await generateLetterDraft({
      prompt: 'Say "test successful" in exactly those two words.',
      config,
      responseFormat: 'text',
    });

    return NextResponse.json({
      success: true,
      message: 'Connection successful',
      provider: PROVIDER_LABELS[config.provider],
      model: config.model,
      endpoint: config.apiEndpoint,
      protocol: config.apiProtocol,
      response: text.substring(0, 100),
    });
  } catch (error: unknown) {
    // LetterDraftError(configuration) carries first-party text only; every other failure may wrap a
    // provider SDK message, so the response stays static and the detail goes to the server log.
    if (error instanceof LetterDraftError && error.reason === 'configuration') {
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.settings.llm.test.error', error: error });
    return NextResponse.json({
      success: false,
      error: 'Connection test failed'
    }, { status: 500 });
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
