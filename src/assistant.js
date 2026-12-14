// One Deposit Assistant turn and one Support Draft, with every server check from PRD sections 5 and 8.
// Pure: no database writes. The server (and the eval runner) decide what to save.
const { callJSON, AIError } = require('./claude');
const demo = require('./demo-ai');

// AI_MODE=demo (default): scripted answers, no key, no network call.
// AI_MODE=claude: the Claude API from the server (needs ANTHROPIC_API_KEY).
const AI_MODE = process.env.AI_MODE === 'claude' ? 'claude' : 'demo';
const isAIError = (err) => err instanceof AIError || err instanceof demo.DemoError;
const prompts = require('./prompts');
const rules = require('./rules');
const { phraseCheck, SAFE_REPLY } = require('./safety');

const MAX_MESSAGE = 500;
const MAX_HISTORY_TURNS = 20;
const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

// Model output -> the PRD shape { reply, action: {type, ...}, question, confidence }.
function toPrdShape(o) {
  const action = { type: o.action };
  if (o.action === 'move_this_pull') action.date = o.action_date;
  if (o.action === 'lower_this_pull') action.amount = o.action_amount;
  if (o.action === 'change_schedule') { action.frequency = o.frequency; if (o.frequency === 'weekly') action.pull_day = o.pull_day; }
  if (o.action === 'pause') action.weeks = o.weeks;
  if (o.action === 'handoff') { action.tag = o.handoff_tag || 'other'; action.reason = o.handoff_reason; }
  return { reply: o.reply, action, question: o.question || '', confidence: o.confidence };
}

function validShape(o) {
  return o && typeof o.reply === 'string' && o.reply.trim() && prompts.ASSISTANT_SCHEMA.properties.action.enum.includes(o.action) &&
    ['high', 'low'].includes(o.confidence);
}

// history: [{ role: 'user'|'assistant', text }] — earlier turns only.
function buildMessages(context, history, message) {
  const msgs = [];
  for (const h of (history || []).slice(-MAX_HISTORY_TURNS)) {
    const role = h.role === 'assistant' ? 'assistant' : 'user';
    const text = String(h.text || '').slice(0, 1000);
    if (!text) continue;
    if (msgs.length && msgs[msgs.length - 1].role === role) msgs[msgs.length - 1].content += `\n${text}`;
    else msgs.push({ role, content: text });
  }
  if (msgs.length && msgs[0].role === 'assistant') msgs.shift();
  const turn = `CONTEXT\n${JSON.stringify(context, null, 1)}\n\nCUSTOMER MESSAGE\n${message}`;
  if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs[msgs.length - 1].content += `\n\n${turn}`;
  else msgs.push({ role: 'user', content: turn });
  return msgs;
}

// Returns:
//  { status: 'ok', output, proposal_check, reply, latency_ms }
//  { status: 'blocked', output, blocked: {rule, match}, reply: SAFE_REPLY, latency_ms }
//  { status: 'error', error_type: timeout|api_error|refusal|bad_json|no_key, latency_ms }
// proposal_check: the rules.validate() result for a proposed plan change (null for none/handoff).
async function runAssistantTurn({ mode, plan, failure, history, message }) {
  const text = String(message || '').slice(0, MAX_MESSAGE);
  const context = prompts.assistantContext({ mode, plan, failure });
  const started = Date.now();
  let raw;
  try {
    raw = AI_MODE === 'claude'
      ? await callJSON({ system: prompts.ASSISTANT_SYSTEM, messages: buildMessages(context, history, text), schema: prompts.ASSISTANT_SCHEMA })
      : await demo.demoAssistant({ mode, plan, failure, history, message: text });
  } catch (err) {
    return { status: 'error', error_type: isAIError(err) ? err.type : 'api_error', detail: err.message, latency_ms: Date.now() - started };
  }
  const latency_ms = Date.now() - started;
  if (!validShape(raw)) return { status: 'error', error_type: 'bad_json', latency_ms };
  const output = toPrdShape(raw);

  // Phrase check on everything the customer would read.
  const check = phraseCheck(`${output.reply}\n${output.question}`);
  if (!check.ok) return { status: 'blocked', output, blocked: check, reply: SAFE_REPLY, latency_ms };

  // "When it is not sure": low confidence never carries a plan change.
  let action = output.action;
  if (output.confidence === 'low' && !['none', 'handoff'].includes(action.type)) action = { type: 'none' };

  let proposal_check = null;
  if (!['none', 'handoff'].includes(action.type)) {
    const params = { date: action.date, amount: action.amount, frequency: action.frequency, pull_day: action.pull_day, weeks: action.weeks };
    proposal_check = rules.validate(plan, action.type, params, { customer_text: text });
    proposal_check.params = params;
  }
  return { status: 'ok', output: { ...output, action }, proposal_check, reply: output.reply, latency_ms };
}

// Support Draft (PRD section 5). Returns { status, tag, draft, latency_ms, error_type? }.
async function runSupportDraft({ customer_message, plan, failure, reason }) {
  const started = Date.now();
  const input = {
    customer_message: String(customer_message || '').slice(0, MAX_MESSAGE),
    reason: reason || '',
    plan: { amount: plan.amount, frequency: plan.frequency, pull_day: plan.pull_day, next_pull_date: plan.next_pull_date, status: plan.status },
    last_failure: failure ? { date: failure.pull_date, amount: failure.amount, bank_fee_likely: Boolean(failure.bank_fee_likely) } : null,
  };
  let raw;
  try {
    raw = AI_MODE === 'claude'
      ? await callJSON({
        system: prompts.SUPPORT_SYSTEM,
        messages: [{ role: 'user', content: `HAND-OFF\n${JSON.stringify(input, null, 1)}` }],
        schema: prompts.SUPPORT_SCHEMA,
        timeoutMs: 20000,
      })
      : await demo.demoSupportDraft(input);
  } catch (err) {
    return { status: 'error', error_type: isAIError(err) ? err.type : 'api_error', tag: null, draft: '', latency_ms: Date.now() - started };
  }
  const latency_ms = Date.now() - started;
  if (!raw || !['U1', 'U4', 'other'].includes(raw.tag) || typeof raw.draft !== 'string') {
    return { status: 'error', error_type: 'bad_json', tag: null, draft: '', latency_ms };
  }
  let draft = raw.draft.trim();
  let note = null;
  if (raw.tag === 'other') draft = ''; // PRD: when not sure, tag other and leave the draft to the agent
  if (draft && words(draft) > 100) { draft = ''; note = 'draft_too_long'; }
  if (draft && !phraseCheck(draft).ok) { draft = ''; note = 'draft_blocked'; }
  return { status: 'ok', tag: raw.tag, draft, note, latency_ms };
}

module.exports = { runAssistantTurn, runSupportDraft, MAX_MESSAGE, AI_MODE };
