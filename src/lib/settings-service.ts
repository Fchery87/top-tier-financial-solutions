/**
 * System Settings Service
 * 
 * Manages application-wide configuration settings stored in the database.
 * Provides a caching layer for frequently accessed settings like LLM configuration.
 */

import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { systemSettings } from '@/db/schema';
import { eq, type SQL } from 'drizzle-orm';
import { classifyCiphertextValue, decrypt, encrypt } from '@/lib/encryption';
import { LLM_API_KEY_SETTING, maskSecretSetting } from '@/lib/settings-masking';
import { logServerEvent } from '@/lib/server-logger';

type SettingValue = string | number | boolean | Record<string, unknown> | unknown[] | null;
type SettingMutationRow = Pick<typeof systemSettings.$inferSelect, 'description'> & { isSecret?: boolean | null };
type SettingsMutationValues = Partial<typeof systemSettings.$inferInsert>;

export type SettingsMutationExecutor = {
  select(): {
    from(table: typeof systemSettings): {
      where(condition: SQL): {
        limit(limit: number): Promise<SettingMutationRow[]>;
      };
    };
  };
  insert(table: typeof systemSettings): {
    values(values: typeof systemSettings.$inferInsert): Promise<unknown>;
  };
  update(table: typeof systemSettings): {
    set(values: SettingsMutationValues): {
      where(condition: SQL): Promise<unknown>;
    };
  };
  delete(table: typeof systemSettings): {
    where(condition: SQL): Promise<unknown>;
  };
};

export const DEFAULT_LLM_MODELS = {
  google: 'gemini-2.5-flash',
  openai: 'gpt-5',
  anthropic: 'claude-sonnet-5-5',
  zhipu: 'glm-4-flash',
} as const;
type CachedSetting = { value: SettingValue; expiresAt: number };

// In-memory cache for settings (TTL: 5 minutes)
const settingsCache = new Map<string, CachedSetting>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

export const DEFAULT_LLM_PROVIDER: LLMConfig['provider'] = 'google';
export const DEFAULT_LLM_TEMPERATURE = 0.7;
export const DEFAULT_LLM_MAX_TOKENS = 4096;

/** Custom providers have no default model; one must be configured. */
export function getDefaultLLMModel(provider: LLMConfig['provider']): string {
  if (provider === 'custom') return '';
  return DEFAULT_LLM_MODELS[provider] || DEFAULT_LLM_MODELS.google;
}

/**
 * Get a setting value by key
 * Uses cache when available, falls back to database
 */
export async function getSetting(key: string): Promise<SettingValue> {
  // Check cache first
  const cached = settingsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  // Fetch from database
  const setting = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.settingKey, key))
    .limit(1);

  if (setting.length === 0) {
    return null;
  }

  const settingData = setting[0];
  const isSecret = isSecretSetting(key, settingData.isSecret);
  const rawValue = isSecret ? decryptSecretValue(key, settingData.settingValue) : settingData.settingValue;
  let parsedValue: SettingValue;

  // Parse value based on type
  switch (settingData.settingType) {
    case 'number':
      parsedValue = parseFloat(rawValue || '0');
      break;
    case 'boolean':
      parsedValue = rawValue === 'true';
      break;
    case 'json':
      try {
        parsedValue = JSON.parse(rawValue || '{}');
      } catch {
        parsedValue = {};
      }
      break;
    case 'string':
    default:
      parsedValue = rawValue;
  }

  // Cache the value
  settingsCache.set(key, {
    value: parsedValue,
    expiresAt: Date.now() + CACHE_TTL,
  });

  return parsedValue;
}

/**
 * Get a setting with a default fallback
 */
export async function getSettingWithDefault<T>(key: string, defaultValue: T): Promise<T> {
  const value = await getSetting(key);
  return value !== null ? (value as T) : defaultValue;
}

/**
 * Set a setting value
 * Clears cache for that key
 */
export async function setSetting(
  key: string,
  value: SettingValue,
  type: 'string' | 'number' | 'boolean' | 'json',
  category: string = 'general',
  description?: string,
  isSecret?: boolean,
  userId?: string,
  executor: SettingsMutationExecutor = db,
): Promise<void> {
  let stringValue: string;

  // Convert value to string based on type
  switch (type) {
    case 'number':
      stringValue = String(value);
      break;
    case 'boolean':
      stringValue = value ? 'true' : 'false';
      break;
    case 'json':
      stringValue = JSON.stringify(value);
      break;
    case 'string':
    default:
      stringValue = String(value);
  }

  // Check if setting exists
  const existing = await executor
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.settingKey, key))
    .limit(1);

  // Once secret, always secret: neither an omitted nor an explicit false flag downgrades a secret row.
  const effectiveIsSecret = isSecretSetting(key, existing[0]?.isSecret === true || (isSecret ?? false));

  if (effectiveIsSecret) {
    stringValue = encrypt(stringValue) ?? '';
  }

  if (existing.length > 0) {
    // Update existing
    await executor
      .update(systemSettings)
      .set({
        settingValue: stringValue,
        settingType: type,
        category,
        description: description || existing[0].description,
        isSecret: effectiveIsSecret,
        lastModifiedBy: userId,
        updatedAt: new Date(),
      })
      .where(eq(systemSettings.settingKey, key));
  } else {
    // Insert new
    await executor.insert(systemSettings).values({
      id: randomUUID(),
      settingKey: key,
      settingValue: stringValue,
      settingType: type,
      category,
      description,
      isSecret: effectiveIsSecret,
      lastModifiedBy: userId,
    });
  }

  // Clear cache
  settingsCache.delete(key);
}

/**
 * Writes a non-secret JSON setting in one statement. `replaceWhen` is checked against the row as it is when the write
 * reaches it, so a value stored by another request in between is not overwritten unless the condition allows it.
 */
export async function upsertJsonSetting(
  key: string,
  value: Record<string, unknown>,
  options: { category: string; description?: string; replaceWhen?: SQL },
): Promise<void> {
  const fields = {
    settingValue: JSON.stringify(value),
    settingType: 'json',
    category: options.category,
    description: options.description,
    updatedAt: new Date(),
  };
  await db.insert(systemSettings)
    .values({ id: randomUUID(), settingKey: key, ...fields })
    .onConflictDoUpdate({ target: systemSettings.settingKey, set: fields, setWhere: options.replaceWhen });
  settingsCache.delete(key);
}

/** A setting is stored encrypted when it is flagged secret; llm.api_key is always secret. */
function isSecretSetting(key: string, isSecret: boolean | null | undefined): boolean {
  return isSecret === true || key === LLM_API_KEY_SETTING;
}

/**
 * Decrypts a stored secret. Legacy plaintext (written before secrets were encrypted)
 * passes through until `npm run security:rotate-encryption` encrypts it; an undecryptable
 * value yields null so callers fall back rather than using ciphertext as a credential.
 */
function decryptSecretValue(key: string, value: string | null): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const classification = classifyCiphertextValue(value);
  if (classification === 'plain') {
    return value;
  }

  if (classification === 'damaged') {
    logServerEvent({
      level: 'error',
      event: 'server.lib.settings.secret_decrypt_failed',
      resourceType: 'system_setting',
      resourceId: key,
      error: new Error('Damaged encryption envelope'),
    });
    return null;
  }

  try {
    return decrypt(value);
  } catch (error) {
    // Only the setting key name is logged; never the stored value or ciphertext.
    logServerEvent({
      level: 'error',
      event: 'server.lib.settings.secret_decrypt_failed',
      resourceType: 'system_setting',
      resourceId: key,
      error,
    });
    return null;
  }
}

/**
 * Delete a setting
 */
export async function deleteSetting(
  key: string,
  executor: SettingsMutationExecutor = db,
): Promise<void> {
  await executor.delete(systemSettings).where(eq(systemSettings.settingKey, key));
  settingsCache.delete(key);
}

/**
 * Clear the settings cache
 */
export function clearSettingsCache(): void {
  settingsCache.clear();
}

/**
 * Lists a category for display. Secret rows come back without `settingValue` and with a
 * placeholder `parsedValue`; use `getSetting` for the decrypted value server-side.
 */
export async function getSettingsByCategory(category: string): Promise<Array<ReturnType<typeof maskSecretSetting<typeof systemSettings.$inferSelect & { parsedValue: SettingValue }>>>> {
  const settings = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.category, category));

  return settings.map((setting) => {
    const rawValue = setting.settingValue;
    let parsedValue: SettingValue;
    switch (setting.settingType) {
      case 'number':
        parsedValue = parseFloat(rawValue || '0');
        break;
      case 'boolean':
        parsedValue = rawValue === 'true';
        break;
      case 'json':
        try {
          parsedValue = JSON.parse(rawValue || '{}');
        } catch {
          parsedValue = {};
        }
        break;
      default:
        parsedValue = rawValue;
    }

    return maskSecretSetting({
      ...setting,
      isSecret: isSecretSetting(setting.settingKey, setting.isSecret),
      parsedValue,
    });
  });
}

// ============================================
// LLM Configuration Helpers
// ============================================

export type LLMApiProtocol = 'openai' | 'anthropic';
export const LLM_API_PROTOCOLS: readonly LLMApiProtocol[] = ['openai', 'anthropic'];

export interface LLMConfig {
  provider: 'google' | 'openai' | 'anthropic' | 'zhipu' | 'custom';
  model: string;
  apiKey?: string; // From env or database
  apiEndpoint?: string; // For custom providers
  /** Wire protocol of a custom provider's endpoint; unset for first-party providers. */
  apiProtocol?: LLMApiProtocol;
  temperature?: number;
  maxTokens?: number;
}

/**
 * The protocol a custom provider speaks: the stored `llm.api_protocol` when
 * valid, otherwise inferred from the endpoint (a URL path ending in
 * `/anthropic` speaks the Anthropic Messages API; anything else is treated as
 * OpenAI-compatible). This is the only place the inference happens.
 */
export function resolveLLMApiProtocol(storedProtocol: unknown, apiEndpoint: string | undefined): LLMApiProtocol {
  if (typeof storedProtocol === 'string' && (LLM_API_PROTOCOLS as readonly string[]).includes(storedProtocol)) {
    return storedProtocol as LLMApiProtocol;
  }
  if (!apiEndpoint) return 'openai';
  try {
    const path = new URL(apiEndpoint).pathname.replace(/\/+$/, '');
    return path.endsWith('/anthropic') ? 'anthropic' : 'openai';
  } catch {
    return 'openai';
  }
}

/**
 * Get the current LLM configuration
 * Falls back to environment variables if not set in database
 */
export async function getLLMConfig(): Promise<LLMConfig> {
  const provider = await getSettingWithDefault<string>('llm.provider', 'google') as LLMConfig['provider'];
  const model = await getSettingWithDefault<string>(
    'llm.model',
    getDefaultLLMModel(provider)
  );
  const apiKeyFromDb = await getSetting('llm.api_key');
  const apiEndpoint = await getSetting('llm.api_endpoint');
  const storedApiProtocol = await getSetting('llm.api_protocol');
  const temperature = await getSettingWithDefault<number>('llm.temperature', 0.7);
  const maxTokens = await getSettingWithDefault<number>('llm.max_tokens', 4096);

  // Prefer database API key, fall back to environment variable
  let apiKey: string | undefined = typeof apiKeyFromDb === 'string' ? apiKeyFromDb : undefined;
  if (!apiKey) {
    switch (provider) {
      case 'google':
        apiKey = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY;
        break;
      case 'openai':
        apiKey = process.env.OPENAI_API_KEY;
        break;
      case 'anthropic':
        apiKey = process.env.ANTHROPIC_API_KEY;
        break;
      case 'zhipu':
        apiKey = process.env.ZHIPU_API_KEY;
        break;
      default:
        apiKey = undefined;
    }
  }

  const endpoint = typeof apiEndpoint === 'string' && apiEndpoint ? apiEndpoint : undefined;

  return {
    provider,
    model,
    apiKey,
    apiEndpoint: endpoint,
    apiProtocol: provider === 'custom' ? resolveLLMApiProtocol(storedApiProtocol, endpoint) : undefined,
    temperature,
    maxTokens,
  };
}

/**
 * Update LLM configuration
 */
export async function updateLLMConfig(
  config: Partial<LLMConfig>,
  userId?: string,
  executor: SettingsMutationExecutor = db,
): Promise<void> {
  if (config.provider !== undefined) {
    await setSetting('llm.provider', config.provider, 'string', 'llm', 'LLM provider (google, openai, anthropic, custom)', false, userId, executor);
  }
  if (config.model !== undefined) {
    await setSetting('llm.model', config.model, 'string', 'llm', 'LLM model identifier', false, userId, executor);
  }
  if (config.apiKey !== undefined) {
    await setSetting('llm.api_key', config.apiKey, 'string', 'llm', 'LLM API key', true, userId, executor);
  }
  if (config.apiEndpoint !== undefined) {
    await setSetting('llm.api_endpoint', config.apiEndpoint, 'string', 'llm', 'Custom LLM API endpoint', false, userId, executor);
  }
  if (config.apiProtocol !== undefined) {
    await setSetting('llm.api_protocol', config.apiProtocol, 'string', 'llm', 'Custom LLM API protocol (openai, anthropic)', false, userId, executor);
  }
  if (config.temperature !== undefined) {
    await setSetting('llm.temperature', config.temperature, 'number', 'llm', 'LLM temperature (0-1)', false, userId, executor);
  }
  if (config.maxTokens !== undefined) {
    await setSetting('llm.max_tokens', config.maxTokens, 'number', 'llm', 'Maximum tokens for LLM response', false, userId, executor);
  }
}
