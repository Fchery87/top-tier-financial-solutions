import type { Breadcrumb, Event, init } from '@sentry/nextjs';

/**
 * Telemetry scrubbing for Sentry events, spans and breadcrumbs.
 *
 * Type-only imports and pure functions, so this module is safe to bundle into the browser
 * (`instrumentation-client.ts`) as well as the server (`sentry.server.config.ts`). Anything
 * that can carry client PII or credentials is removed or redacted before an event leaves.
 */

const REDACTED = '[REDACTED]';

/**
 * Key names whose values are dropped. Compound names are anchored (account number, api key, ...)
 * so identifiers such as settingKey, accountId, idempotencyKey and requestId stay readable.
 */
const SENSITIVE_KEY = /email|phone|address|ssn|social|dob|birth|routing|account[-_]?(?:number|num|no)|account[-_]?(?:number|num|no)|bank|password|passcode|passwd|secret|token|cookie|authorization|api[-_]?key|(?:private|encryption|signing|access|secret)[-_]?key|^key$|credential|content|prompt|letter|html|^params?$|parameter/i;
/** Epoch-millisecond timestamps (13 digits, years 2000-2100) are not account numbers. */
// Any other *Key / *_key name (webhookKey, stripe_key) is treated as a credential unless it is a known identifier.
const KEY_SUFFIX = /(?:[a-z0-9]Key|[-_]key)$/;
const SAFE_KEY_NAME = /^(?:setting|idempotency|cache|lock|storage|object|sort|partition|query|dedupe?|row|template|field|translation)[-_]?key$/i;

function matchesSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || (KEY_SUFFIX.test(key) && !SAFE_KEY_NAME.test(key));
}

const TIME_KEY = /(?:time|timestamp|date|_at|At|_ms|ms)$/;
const EPOCH_MS_VALUE = /^\d{13}$/;
/**
 * AI and MCP span attributes (`gen_ai.*`, Vercel `ai.*`, `mcp.*`) carry prompts, messages,
 * tool arguments and completions. Only structural metadata on this allowlist survives.
 */
const AI_ATTRIBUTE_KEY = /^(gen_ai|ai|mcp)\./i;
const AI_METADATA_KEY =
  /^(gen_ai|ai|mcp)\.(system|provider\.name|operation\.(name|type)|request\.(model|max_tokens|temperature|top_p|top_k|stream|frequency_penalty|presence_penalty)|response\.(model|id|finish_reasons|streaming)|usage\.[a-z_.]+|agent\.name|tool\.(name|type)|model\.(id|provider)|method\.name|session\.id|protocol\.version)$/i;
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-auth-token|x-csrf-token)$/i;

/** Bounded quantifiers (RFC 5321 limits) keep matching linear on long runs with no `@`. */
const EMAIL_VALUE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi;
/** Longer strings are truncated before scrubbing so regex cost stays bounded. */
const MAX_SCRUB_LENGTH = 8192;
/** How far back from the cut we look for whitespace before dropping a fixed-size tail. */
const TRUNCATION_TOKEN_WINDOW = 256;
const SSN_VALUE = /\b\d{3}-?\d{2}-?\d{4}\b/g;
const BANK_NUMBER_VALUE = /\b\d{8,17}\b/g;
const BEARER_VALUE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
/** Drizzle / pg errors append the bound parameters after `params:`; drop everything from there. */
const QUERY_PARAMS_VALUE = /\bparams:\s*[\s\S]*$/i;
const MAX_DEPTH = 8;

export function scrubString(value: string): string {
  if (value.length > MAX_SCRUB_LENGTH) {
    // Drop the trailing partial token so a PII value cut in half cannot leak as an unmatched
    // fragment. lastIndexOf (not a regex) keeps this linear.
    const head = value.slice(0, MAX_SCRUB_LENGTH);
    const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'), head.lastIndexOf('\t'));
    const keep = cut > MAX_SCRUB_LENGTH - TRUNCATION_TOKEN_WINDOW ? cut : MAX_SCRUB_LENGTH - TRUNCATION_TOKEN_WINDOW;
    value = head.slice(0, keep) + '…[truncated]';
  }
  return value
    .replace(QUERY_PARAMS_VALUE, `params: ${REDACTED}`)
    .replace(BEARER_VALUE, REDACTED)
    .replace(EMAIL_VALUE, REDACTED)
    .replace(SSN_VALUE, REDACTED)
    .replace(BANK_NUMBER_VALUE, REDACTED);
}

export function isSensitiveKeyName(key: string): boolean {
  return matchesSensitiveKey(key);
}

function isEpochMillis(key: string, value: string): boolean {
  if (!TIME_KEY.test(key) || !EPOCH_MS_VALUE.test(value)) return false;
  const ms = Number(value);
  return ms >= 946_684_800_000 && ms < 4_102_444_800_000;
}

export function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return REDACTED;

  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));

  const scrubbed: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) scrubbed[key] = REDACTED;
    else if (typeof nested === 'string' && isEpochMillis(key, nested)) scrubbed[key] = nested;
    else scrubbed[key] = scrubValue(nested, depth + 1);
  }
  return scrubbed;
}

function isSensitiveKey(key: string): boolean {
  if (AI_ATTRIBUTE_KEY.test(key)) {
    // usage.* token counts contain "token"; keep allowlisted AI metadata despite SENSITIVE_KEY.
    return !AI_METADATA_KEY.test(key);
  }
  return matchesSensitiveKey(key);
}

type SentrySpan = NonNullable<Event['spans']>[number];

function scrubSpan(span: SentrySpan): SentrySpan {
  if (typeof span.description === 'string') span.description = scrubString(span.description);
  if (span.data) span.data = scrubValue(span.data) as SentrySpan['data'];
  return span;
}

/** Use as Sentry `beforeSend`. Mutates and returns the event; never returns null. */
export function scrubSentryEvent<T extends Event>(event: T): T {
  if (event.request) {
    const request = event.request;
    delete request.cookies;
    delete request.data;
    delete request.query_string;
    if (request.headers) {
      const headers: Record<string, string> = { ...request.headers };
      for (const header of Object.keys(headers)) {
        if (SENSITIVE_HEADER.test(header)) delete headers[header];
      }
      request.headers = scrubValue(headers) as Record<string, string>;
    }
    if (typeof request.url === 'string') request.url = scrubString(request.url.split('?')[0]);
  }

  if (event.user) {
    event.user = event.user.id === undefined ? {} : { id: event.user.id };
  }

  if (typeof event.message === 'string') event.message = scrubString(event.message);
  if (typeof event.transaction === 'string') event.transaction = scrubString(event.transaction);
  if (event.spans) event.spans = event.spans.map((span) => scrubSpan(span));

  for (const exception of event.exception?.values ?? []) {
    if (typeof exception.value === 'string') exception.value = scrubString(exception.value);
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((crumb) => scrubSentryBreadcrumb(crumb));
  }
  if (event.tags) event.tags = scrubValue(event.tags) as typeof event.tags;
  if (event.extra) event.extra = scrubValue(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = scrubValue(event.contexts) as typeof event.contexts;

  return event;
}

type SentryInitOptions = NonNullable<Parameters<typeof init>[0]>;
type StreamedSpan = Parameters<NonNullable<SentryInitOptions['beforeSendSpan']>>[0];

/**
 * Use as Sentry `beforeSendSpan`. @sentry/nextjs 11 defaults to `traceLifecycle: 'stream'`,
 * where spans are sent individually. The static lifecycle is unsupported unless this hook is
 * wrapped with `Sentry.withStaticSpan`.
 */
export function scrubStreamedSpan(span: StreamedSpan): StreamedSpan {
  if (typeof span.name === 'string') span.name = scrubString(span.name);
  if (span.attributes) span.attributes = scrubValue(span.attributes) as StreamedSpan['attributes'];
  if (span.links) span.links = scrubValue(span.links) as StreamedSpan['links'];
  return span;
}

/**
 * Privacy options shared by `sentry.server.config.ts` and `instrumentation-client.ts`; spread
 * into `Sentry.init` and do not override afterwards.
 *
 * @sentry/nextjs 11 has no `sendDefaultPii` option; `dataCollection` replaces it and defaults
 * most categories to ON. Everything that can carry client PII or credentials is turned off:
 * user/IP, cookies, headers, request/response bodies, query strings, GraphQL documents and
 * variables, AI prompts and completions, MCP payloads, DB bound parameters and results, queue
 * arguments, and stack-frame local variables. The hooks then scrub whatever still gets through.
 */
export const SENTRY_PRIVACY_OPTIONS = {
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  },
  beforeSend: scrubSentryEvent,
  // Spans are scrubbed through beforeSendSpan (scrubStreamedSpan) under the streamed lifecycle
  // (the 11.x default). beforeSendTransaction is deprecated and ignored there, so it is not set;
  // the static lifecycle is unsupported unless the span hook is wrapped with Sentry.withStaticSpan.
  beforeSendSpan: scrubStreamedSpan,
  traceLifecycle: 'stream',
  beforeBreadcrumb: scrubSentryBreadcrumb,
} satisfies Pick<
  SentryInitOptions,
  'dataCollection' | 'beforeSend' | 'beforeSendSpan' | 'traceLifecycle' | 'beforeBreadcrumb'
>;

/** Use as Sentry `beforeBreadcrumb`. Drops request bodies and database parameter payloads. */
export function scrubSentryBreadcrumb<T extends Breadcrumb>(breadcrumb: T): T {
  if (typeof breadcrumb.message === 'string') breadcrumb.message = scrubString(breadcrumb.message);
  if (breadcrumb.data) {
    const data: Record<string, unknown> = { ...breadcrumb.data };
    delete data.body;
    delete data.request_body;
    delete data.params;
    delete data.parameters;
    delete data.query_params;
    breadcrumb.data = scrubValue(data) as Record<string, unknown>;
  }
  return breadcrumb;
}
