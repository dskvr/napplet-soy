import { DiagnosticError, redactDiagnostic } from '../../../packages/diagnostics/src';

export type BrowserLlmProviderId = 'openrouter' | 'openai-compatible' | 'gemini' | 'anthropic';
export type LlmKeyStorageMode = 'memory' | 'localStorage';

export type BrowserLlmConfig = {
  provider: BrowserLlmProviderId;
  endpoint: string;
  model: string;
  apiKey: string;
  storageMode: LlmKeyStorageMode;
};

export type BrowserLlmPreset = {
  id: BrowserLlmProviderId;
  label: string;
  defaultEndpoint: string;
  defaultModel: string;
  requiresKey: boolean;
  note: string;
};

export const BROWSER_LLM_PRESETS: Readonly<Record<BrowserLlmProviderId, BrowserLlmPreset>> =
  Object.freeze({
    openrouter: {
      id: 'openrouter',
      label: 'OpenRouter',
      defaultEndpoint: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-sonnet-4',
      requiresKey: true,
      note: 'Direct browser CORS access to many models via one OpenRouter key.',
    },
    'openai-compatible': {
      id: 'openai-compatible',
      label: 'OpenAI-compatible / Ollama / LM Studio',
      defaultEndpoint: 'http://127.0.0.1:11434/v1',
      defaultModel: 'qwen2.5-coder:14b',
      requiresKey: false,
      note: 'Works with local Ollama/LM Studio (CORS enabled) or HTTPS OpenAI-compatible APIs.',
    },
    gemini: {
      id: 'gemini',
      label: 'Google Gemini',
      defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      requiresKey: true,
      note: 'Direct browser CORS access using x-goog-api-key header (never in URL query).',
    },
    anthropic: {
      id: 'anthropic',
      label: 'Anthropic',
      defaultEndpoint: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-sonnet-4-20250514',
      requiresKey: true,
      note: 'Direct browser CORS access with anthropic-dangerous-direct-browser-access header.',
    },
  });

export type LlmToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type LlmToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; toolName: string; content: string; isError?: boolean };

export type LlmTurnResponse = {
  text: string;
  toolCalls: LlmToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'other';
  usage?: { inputTokens?: number; outputTokens?: number };
};

export type LlmClient = {
  complete(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
    maxTokens?: number;
  }): Promise<LlmTurnResponse>;
};

const MAX_LLM_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const LOCAL_STORAGE_KEY = 'napplet.browserStudio.llm.v1';

export function scrubSecret(value: string, secret?: string, limit = 2000): string {
  const cleaned =
    secret && secret.trim().length >= 6
      ? value.split(secret.trim()).join('[api key redacted]')
      : value;
  return redactDiagnostic(cleaned, limit);
}

function normalizedOriginTuple(url: URL) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '');
  return `${url.protocol}//${host}:${port}`;
}

/**
 * Validate a browser BYOK LLM endpoint.
 * Keys must never be transmitted to napplet.soy or the hosting web shell origin.
 */
export function validateLlmEndpoint(
  endpoint: string,
  provider: BrowserLlmProviderId,
  currentSiteOrigin: string | undefined = typeof globalThis.location === 'object'
    ? globalThis.location?.origin
    : undefined,
): string {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new DiagnosticError('LLM_ENDPOINT', 'Enter a valid LLM API endpoint URL.', {
      operation: 'validate LLM endpoint',
      recovery: 'Use an HTTPS provider URL or a local loopback URL for Ollama/LM Studio.',
    });
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new DiagnosticError(
      'LLM_ENDPOINT',
      'LLM endpoint URL must not contain embedded credentials, query strings or fragments.',
      {
        operation: 'validate LLM endpoint',
        recovery: 'Enter only the base API URL and put your API key in the separate API key field.',
      },
    );
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'napplet.soy' || host.endsWith('.napplet.soy')) {
    throw new DiagnosticError(
      'LLM_KEY_ISOLATION',
      'Browser Studio never sends your LLM API key to napplet.soy servers.',
      {
        operation: 'validate LLM endpoint',
        recovery: 'Choose a direct browser LLM provider endpoint (OpenRouter, Gemini, Anthropic, or local Ollama/LM Studio).',
      },
    );
  }
  if (currentSiteOrigin) {
    try {
      const siteUrl = new URL(currentSiteOrigin);
      if (normalizedOriginTuple(url) === normalizedOriginTuple(siteUrl)) {
        throw new DiagnosticError(
          'LLM_KEY_ISOLATION',
          'Browser Studio refuses to send your LLM API key to the hosting website origin.',
          {
            operation: 'validate LLM endpoint',
            recovery: 'Point the endpoint to your external provider or a separate local LLM port (e.g. http://127.0.0.1:11434/v1).',
          },
        );
      }
    } catch (error) {
      if (error instanceof DiagnosticError) throw error;
    }
  }
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (url.protocol === 'https:') {
    return url.href.replace(/\/+$/, '');
  }
  if (url.protocol === 'http:' && isLoopback && provider === 'openai-compatible') {
    return url.href.replace(/\/+$/, '');
  }
  throw new DiagnosticError(
    'LLM_ENDPOINT',
    provider === 'openai-compatible'
      ? 'Use an HTTPS endpoint, or a local loopback HTTP endpoint (127.0.0.1 / localhost) for Ollama or LM Studio.'
      : `Provider "${provider}" requires an HTTPS endpoint.`,
    {
      operation: 'validate LLM endpoint',
      recovery: 'Update the endpoint URL to HTTPS or switch to OpenAI-compatible for local loopback servers.',
    },
  );
}

/** Browser-local key store: defaults to memory-only; opt-in localStorage stays strictly on-device. */
export class BrowserLlmKeyStore {
  private memory: BrowserLlmConfig;

  constructor(private storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
    const resolved =
      storage ??
      (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
    this.storage = resolved;
    this.memory = this.loadInitial();
  }

  private loadInitial(): BrowserLlmConfig {
    const fallback: BrowserLlmConfig = {
      provider: 'openrouter',
      endpoint: BROWSER_LLM_PRESETS.openrouter.defaultEndpoint,
      model: BROWSER_LLM_PRESETS.openrouter.defaultModel,
      apiKey: '',
      storageMode: 'memory',
    };
    if (!this.storage) return fallback;
    try {
      const raw = this.storage.getItem(LOCAL_STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw) as Partial<BrowserLlmConfig>;
      const provider: BrowserLlmProviderId =
        parsed.provider && parsed.provider in BROWSER_LLM_PRESETS
          ? parsed.provider
          : 'openrouter';
      const preset = BROWSER_LLM_PRESETS[provider];
      const rawEndpoint =
        typeof parsed.endpoint === 'string' && parsed.endpoint.trim()
          ? parsed.endpoint.trim()
          : preset.defaultEndpoint;
      const safeEndpoint = validateLlmEndpoint(rawEndpoint, provider);
      return {
        provider,
        endpoint: safeEndpoint,
        model: typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model.trim()
          : preset.defaultModel,
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
        storageMode: 'localStorage',
      };
    } catch {
      return fallback;
    }
  }

  get(): BrowserLlmConfig {
    return { ...this.memory };
  }

  save(next: BrowserLlmConfig, currentSiteOrigin?: string): BrowserLlmConfig {
    const endpoint = validateLlmEndpoint(next.endpoint, next.provider, currentSiteOrigin);
    this.memory = {
      provider: next.provider,
      endpoint,
      model: next.model.trim(),
      apiKey: next.apiKey.trim(),
      storageMode: next.storageMode,
    };
    if (this.storage) {
      try {
        if (this.memory.storageMode === 'localStorage') {
          this.storage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(this.memory));
        } else {
          this.storage.removeItem(LOCAL_STORAGE_KEY);
        }
      } catch {
        // Storage quota or private browsing restriction; keep in memory.
      }
    }
    return this.get();
  }

  clear(): BrowserLlmConfig {
    this.memory = { ...this.memory, apiKey: '', storageMode: 'memory' };
    try {
      this.storage?.removeItem(LOCAL_STORAGE_KEY);
    } catch {
      // Ignore storage errors on clear.
    }
    return this.get();
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = Number(response.headers.get('content-length'));
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('LLM provider response exceeded the 4 MiB safety limit.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        throw new Error('LLM provider response exceeded the 4 MiB safety limit.');
      }
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  throw new Error('Tool call arguments must be a JSON object.');
}

function buildOpenAiRequest(
  config: BrowserLlmConfig,
  endpoint: string,
  messages: LlmMessage[],
  tools: LlmToolDefinition[],
  maxTokens: number,
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  if (config.provider === 'openrouter') {
    headers['X-Title'] = 'Napplet Browser Studio';
  }
  const formattedMessages = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.isError ? `Error: ${m.content}` : m.content,
      };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
  return {
    url: `${endpoint}/chat/completions`,
    headers,
    body: {
      model: config.model,
      stream: false,
      max_tokens: maxTokens,
      messages: formattedMessages,
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
            tool_choice: 'auto',
          }
        : {}),
    },
  };
}

function parseOpenAiResponse(payload: any): LlmTurnResponse {
  const choice = payload?.choices?.[0];
  const message = choice?.message;
  if (!choice || !message || typeof message !== 'object') {
    throw new Error('Provider returned an invalid chat completion response.');
  }
  const toolCalls: LlmToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls) {
      const name = rawCall?.function?.name;
      if (typeof name !== 'string' || !name) {
        throw new Error('Provider returned a malformed tool call.');
      }
      toolCalls.push({
        id: typeof rawCall.id === 'string' && rawCall.id ? rawCall.id : `call_${crypto.randomUUID()}`,
        name,
        arguments: parseJsonObject(rawCall.function.arguments),
      });
    }
  }
  const reason = choice.finish_reason;
  const finishReason: LlmTurnResponse['finishReason'] =
    toolCalls.length > 0 || reason === 'tool_calls'
      ? 'tool_calls'
      : reason === 'stop'
        ? 'stop'
        : reason === 'length'
          ? 'length'
          : 'other';
  return {
    text: typeof message.content === 'string' ? message.content : '',
    toolCalls,
    finishReason,
    usage:
      typeof payload.usage?.prompt_tokens === 'number' ||
      typeof payload.usage?.completion_tokens === 'number'
        ? {
            inputTokens: payload.usage?.prompt_tokens,
            outputTokens: payload.usage?.completion_tokens,
          }
        : undefined,
  };
}

function buildAnthropicRequest(
  config: BrowserLlmConfig,
  endpoint: string,
  messages: LlmMessage[],
  tools: LlmToolDefinition[],
  maxTokens: number,
) {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const converted: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
    let blocks: any[];
    if (m.role === 'tool') {
      blocks = [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          is_error: Boolean(m.isError),
          content: m.content,
        },
      ];
    } else if (m.role === 'assistant') {
      blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments,
        });
      }
      if (!blocks.length) blocks.push({ type: 'text', text: '' });
    } else {
      blocks = [{ type: 'text', text: m.content }];
    }
    const prev = converted.at(-1);
    if (prev && prev.role === role) prev.content.push(...blocks);
    else converted.push({ role, content: blocks });
  }
  return {
    url: `${endpoint}/messages`,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: {
      model: config.model,
      max_tokens: maxTokens,
      ...(systemText ? { system: systemText } : {}),
      messages: converted,
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
            tool_choice: { type: 'auto' },
          }
        : {}),
    },
  };
}

function parseAnthropicResponse(payload: any): LlmTurnResponse {
  if (!payload || !Array.isArray(payload.content)) {
    throw new Error('Anthropic returned an invalid messages response.');
  }
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const block of payload.content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block?.type === 'tool_use') {
      if (typeof block.name !== 'string' || !block.name) {
        throw new Error('Anthropic returned a malformed tool_use block.');
      }
      toolCalls.push({
        id: typeof block.id === 'string' && block.id ? block.id : `call_${crypto.randomUUID()}`,
        name: block.name,
        arguments: parseJsonObject(block.input ?? {}),
      });
    }
  }
  const reason = payload.stop_reason;
  const finishReason: LlmTurnResponse['finishReason'] =
    toolCalls.length > 0 || reason === 'tool_use'
      ? 'tool_calls'
      : reason === 'end_turn' || reason === 'stop_sequence'
        ? 'stop'
        : reason === 'max_tokens'
          ? 'length'
          : 'other';
  return {
    text: textParts.join(''),
    toolCalls,
    finishReason,
    usage:
      typeof payload.usage?.input_tokens === 'number' ||
      typeof payload.usage?.output_tokens === 'number'
        ? {
            inputTokens: payload.usage?.input_tokens,
            outputTokens: payload.usage?.output_tokens,
          }
        : undefined,
  };
}

function buildGeminiRequest(
  config: BrowserLlmConfig,
  endpoint: string,
  messages: LlmMessage[],
  tools: LlmToolDefinition[],
  maxTokens: number,
) {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const role: 'user' | 'model' = m.role === 'assistant' ? 'model' : 'user';
    let parts: any[];
    if (m.role === 'tool') {
      parts = [
        {
          functionResponse: {
            id: m.toolCallId,
            name: m.toolName,
            response: m.isError ? { error: m.content } : { output: m.content },
          },
        },
      ];
    } else if (m.role === 'assistant') {
      parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const call of m.toolCalls ?? []) {
        parts.push({
          functionCall: {
            id: call.id,
            name: call.name,
            args: call.arguments,
          },
        });
      }
      if (!parts.length) parts.push({ text: '' });
    } else {
      parts = [{ text: m.content }];
    }
    const prev = contents.at(-1);
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return {
    url: `${endpoint}/models/${encodeURIComponent(config.model)}:generateContent`,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey,
    },
    body: {
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      generationConfig: { maxOutputTokens: maxTokens },
      ...(tools.length
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                })),
              },
            ],
            toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
          }
        : {}),
    },
  };
}

function parseGeminiResponse(payload: any): LlmTurnResponse {
  const candidate = payload?.candidates?.[0];
  if (!candidate || typeof candidate !== 'object') {
    throw new Error('Gemini returned an invalid generateContent response.');
  }
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const part of candidate.content?.parts ?? []) {
    if (typeof part?.text === 'string' && !part.thought) {
      textParts.push(part.text);
    }
    if (part?.functionCall) {
      const name = part.functionCall.name;
      if (typeof name !== 'string' || !name) {
        throw new Error('Gemini returned a malformed functionCall part.');
      }
      toolCalls.push({
        id:
          typeof part.functionCall.id === 'string' && part.functionCall.id
            ? part.functionCall.id
            : `call_${crypto.randomUUID()}`,
        name,
        arguments: parseJsonObject(part.functionCall.args ?? {}),
      });
    }
  }
  const reason = candidate.finishReason;
  const finishReason: LlmTurnResponse['finishReason'] =
    toolCalls.length > 0
      ? 'tool_calls'
      : reason === 'STOP'
        ? 'stop'
        : reason === 'MAX_TOKENS'
          ? 'length'
          : 'other';
  return {
    text: textParts.join(''),
    toolCalls,
    finishReason,
    usage:
      typeof payload.usageMetadata?.promptTokenCount === 'number' ||
      typeof payload.usageMetadata?.candidatesTokenCount === 'number'
        ? {
            inputTokens: payload.usageMetadata?.promptTokenCount,
            outputTokens: payload.usageMetadata?.candidatesTokenCount,
          }
        : undefined,
  };
}

/**
 * Create a direct browser-fetch LLM client. Keys stay strictly in browser memory/storage
 * and are sent only to the validated external/loopback provider endpoint.
 */
export function createBrowserLlmClient(
  config: BrowserLlmConfig,
  options: {
    fetcher?: typeof fetch;
    timeoutMs?: number;
    currentSiteOrigin?: string;
  } = {},
): LlmClient {
  const preset = BROWSER_LLM_PRESETS[config.provider];
  if (!preset) {
    throw new DiagnosticError('LLM_PROVIDER', `Unsupported browser LLM provider: ${config.provider}`, {
      operation: 'configure browser LLM',
    });
  }
  const endpoint = validateLlmEndpoint(config.endpoint, config.provider, options.currentSiteOrigin);
  const model = config.model.trim();
  if (!model || model.length > 200) {
    throw new DiagnosticError('LLM_MODEL', 'Choose a model name before running the browser agent.', {
      operation: 'configure browser LLM',
      recovery: 'Open AI Settings and enter a model supported by your selected provider.',
    });
  }
  const apiKey = config.apiKey.trim();
  if (preset.requiresKey && !apiKey) {
    throw new DiagnosticError(
      'LLM_API_KEY_MISSING',
      `${preset.label} requires an API key in browser storage.`,
      {
        operation: 'configure browser LLM',
        recovery: 'Open AI Settings and paste your API key. It stays in your browser and is never sent to napplet.soy.',
      },
    );
  }
  const normalizedConfig: BrowserLlmConfig = { ...config, endpoint, model, apiKey };
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return {
    async complete({ messages, tools, signal, maxTokens = 4096 }) {
      signal?.throwIfAborted();
      const built =
        normalizedConfig.provider === 'anthropic'
          ? buildAnthropicRequest(normalizedConfig, endpoint, messages, tools, maxTokens)
          : normalizedConfig.provider === 'gemini'
            ? buildGeminiRequest(normalizedConfig, endpoint, messages, tools, maxTokens)
            : buildOpenAiRequest(normalizedConfig, endpoint, messages, tools, maxTokens);

      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

      let response: Response;
      try {
        response = await fetcher(built.url, {
          method: 'POST',
          headers: built.headers,
          body: JSON.stringify(built.body),
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: requestSignal,
        });
      } catch (cause) {
        if (signal?.aborted) {
          throw new DiagnosticError('CANCELLED', 'Agent request cancelled.', {
            operation: 'call browser LLM',
            cause,
          });
        }
        if (requestSignal.aborted) {
          throw new DiagnosticError('ETIMEDOUT', 'LLM provider request timed out.', {
            operation: 'call browser LLM',
            target: endpoint,
            cause,
            recovery: 'Retry or choose a faster model/endpoint.',
          });
        }
        throw new DiagnosticError(
          'LLM_CORS_OR_NETWORK',
          'Could not reach the LLM provider directly from this browser (CORS or network error).',
          {
            operation: 'call browser LLM',
            target: endpoint,
            detail: scrubSecret(cause instanceof Error ? cause.message : String(cause), apiKey, 500),
            recovery:
              normalizedConfig.provider === 'openai-compatible'
                ? 'Ensure your local server allows browser CORS (for Ollama set OLLAMA_ORIGINS) and is listening on the configured URL.'
                : 'Check your network connection and provider endpoint URL, or switch to OpenRouter / Gemini / Anthropic.',
          },
        );
      }

      const rawText = await readBoundedText(response, MAX_LLM_RESPONSE_BYTES);
      if (!response.ok) {
        throw new DiagnosticError(
          'LLM_HTTP_ERROR',
          `LLM provider returned HTTP ${response.status}.`,
          {
            operation: 'call browser LLM',
            target: endpoint,
            status: response.status,
            detail: scrubSecret(rawText, apiKey, 600),
            recovery:
              response.status === 401 || response.status === 403
                ? 'Check your API key permissions and account balance in AI Settings.'
                : response.status === 429
                  ? 'Rate limit reached. Wait briefly and retry, or switch models.'
                  : 'Inspect the provider error details and model name before retrying.',
          },
        );
      }

      if (apiKey.length >= 8 && rawText.includes(apiKey)) {
        throw new DiagnosticError(
          'LLM_CREDENTIAL_ECHO',
          'Provider response echoed your API key and was withheld.',
          {
            operation: 'call browser LLM',
            target: endpoint,
            recovery: 'Inspect your provider endpoint configuration before retrying.',
          },
        );
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new DiagnosticError('LLM_INVALID_JSON', 'LLM provider returned malformed JSON.', {
          operation: 'parse browser LLM response',
          target: endpoint,
          recovery: 'Verify the endpoint URL points to a compatible API.',
        });
      }

      try {
        return normalizedConfig.provider === 'anthropic'
          ? parseAnthropicResponse(payload)
          : normalizedConfig.provider === 'gemini'
            ? parseGeminiResponse(payload)
            : parseOpenAiResponse(payload);
      } catch (cause) {
        throw new DiagnosticError(
          'LLM_INVALID_RESPONSE',
          scrubSecret(cause instanceof Error ? cause.message : 'Invalid LLM response.', apiKey, 600),
          {
            operation: 'parse browser LLM response',
            target: endpoint,
            recovery: 'Verify the selected model supports tool calling with this provider.',
          },
        );
      }
    },
  };
}
