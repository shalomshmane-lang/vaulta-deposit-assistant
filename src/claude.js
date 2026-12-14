// The ONLY outbound network call in the prototype: the Claude API, from the server.
// The key is read from ANTHROPIC_API_KEY (.env) and never sent to the browser.
const Anthropic = require('@anthropic-ai/sdk');

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const TIMEOUT_MS = Number(process.env.ASSISTANT_TIMEOUT_MS) || 8000; // PRD section 8: over 8 seconds = slow
// Server-side refusal fallback (re-runs a declined request on a fallback model). Only on models that accept it.
const FALLBACK_MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-fable-5-2'];

let client = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  return client;
}

class AIError extends Error {
  constructor(type, message) { super(message || type); this.type = type; }
}

// Calls Claude and returns the parsed JSON object that matches `schema`.
// Throws AIError with type: no_key | timeout | api_error | refusal | bad_json.
async function callJSON({ system, messages, schema, maxTokens = 1500, timeoutMs = TIMEOUT_MS }) {
  const c = getClient();
  if (!c) throw new AIError('no_key', 'ANTHROPIC_API_KEY is not set');
  const params = {
    model: MODEL,
    max_tokens: maxTokens,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages,
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
  };
  let response;
  try {
    if (FALLBACK_MODELS.includes(MODEL)) {
      response = await c.beta.messages.create(
        { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
        { timeout: timeoutMs },
      );
    } else {
      response = await c.messages.create(params, { timeout: timeoutMs });
    }
  } catch (err) {
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw new AIError('timeout');
    if (err instanceof Anthropic.APIError) throw new AIError('api_error', `${err.status || ''} ${err.message}`.trim());
    throw new AIError('api_error', err.message);
  }
  if (response.stop_reason === 'refusal') throw new AIError('refusal');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return JSON.parse(text);
  } catch {
    throw new AIError('bad_json', text.slice(0, 200));
  }
}

module.exports = { callJSON, AIError, MODEL, TIMEOUT_MS, hasKey: () => Boolean(process.env.ANTHROPIC_API_KEY) };
