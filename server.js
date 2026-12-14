// Vaulta Deposit Assistant — course prototype server.
// Guardrail: the only outbound network call this server may make is to the Claude API (added in step 4).
require('dotenv').config();
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const db = require('./src/db');
const rules = require('./src/rules');
const { runAssistantTurn, runSupportDraft, MAX_MESSAGE, AI_MODE } = require('./src/assistant');
const demoAI = require('./src/demo-ai');
const { logEvent } = require('./src/events');
const claude = require('./src/claude');

const conn = db.open();
if (db.isEmpty(conn)) db.resetToSeed(conn);

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Start screen: list personas and the two scenarios.
app.get('/api/personas', (req, res) => {
  const personas = conn.prepare(`SELECT p.*, s.amount AS plan_amount, s.frequency AS plan_frequency, s.pull_day AS plan_pull_day
    FROM personas p JOIN plans s ON s.persona_id = p.id AND s.scenario = 'pre_pull' ORDER BY p.rowid`).all();
  res.json({ personas, scenarios: db.SCENARIOS });
});

// The plan, pulls and balance for one persona in one scenario.
app.get('/api/state', (req, res) => {
  const { persona, scenario } = req.query;
  if (!db.SCENARIOS.includes(scenario)) return res.status(400).json({ error: 'Unknown scenario' });
  const p = conn.prepare('SELECT * FROM personas WHERE id = ?').get(persona);
  if (!p) return res.status(404).json({ error: 'Unknown persona' });
  const plan = conn.prepare('SELECT * FROM plans WHERE persona_id = ? AND scenario = ?').get(persona, scenario);
  const pulls = conn.prepare('SELECT * FROM pulls WHERE plan_id = ? ORDER BY pull_date').all(plan.id);
  const changes = conn.prepare('SELECT * FROM plan_changes WHERE plan_id = ? ORDER BY id DESC LIMIT 5').all(plan.id);
  res.json({ persona: p, plan, pulls, changes, allowed: rules.allowedActions(plan) });
});

// Reset button: restore the seed data between pilot sessions.
app.post('/api/reset', (req, res) => {
  db.resetToSeed(conn);
  proposals.clear();
  demoAI.setBehavior('normal');
  res.json({ ok: true });
});

// ---------- Business rules: propose -> confirm card -> confirm / reject ----------
// A proposal lives only in memory until the customer taps Confirm. Nothing is written before that.
const proposals = new Map();
const PROPOSAL_TTL_MS = 30 * 60 * 1000;

function getPlan(persona, scenario) {
  return conn.prepare('SELECT * FROM plans WHERE persona_id = ? AND scenario = ?').get(persona, scenario);
}

// Body: { persona, scenario, action, params, source: 'button'|'assistant', customer_text }
app.post('/api/propose', (req, res) => {
  const { persona, scenario, action, params, source, customer_text } = req.body || {};
  const plan = getPlan(persona, scenario);
  if (!plan) return res.status(404).json({ ok: false, error: 'Unknown persona or scenario' });
  const result = rules.validate(plan, action, params, { customer_text });
  if (!result.ok) return res.json(result);
  const id = crypto.randomUUID();
  proposals.set(id, { persona, scenario, action, params, source, customer_text, created: Date.now() });
  res.json({ ok: true, proposal_id: id, action, summary: result.summary });
});

// Confirm: re-check the rules against the current plan, then save in one transaction.
app.post('/api/confirm', (req, res) => {
  const p = proposals.get(req.body && req.body.proposal_id);
  if (!p || Date.now() - p.created > PROPOSAL_TTL_MS) return res.status(404).json({ ok: false, error: 'This proposal has expired. Please choose again.' });
  proposals.delete(req.body.proposal_id);
  const plan = getPlan(p.persona, p.scenario);
  const result = rules.validate(plan, p.action, p.params, { customer_text: p.customer_text });
  if (!result.ok) return res.json(result);
  conn.transaction(() => rules.apply(conn, plan, result.change, p.source))();
  res.json({ ok: true, action: p.action, summary: result.summary, plan: getPlan(p.persona, p.scenario) });
});

// "Not right": discard the proposal. Nothing changes.
app.post('/api/reject', (req, res) => {
  const existed = proposals.delete(req.body && req.body.proposal_id);
  res.json({ ok: true, discarded: existed });
});

// The choices still open to this customer (used by the screens and, in step 4, by Claude).
app.get('/api/allowed', (req, res) => {
  const plan = getPlan(req.query.persona, req.query.scenario);
  if (!plan) return res.status(404).json({ error: 'Unknown persona or scenario' });
  res.json({ allowed: rules.allowedActions(plan) });
});

// ---------- Deposit Assistant (Claude, server only) ----------
function lastFailure(planId) {
  return conn.prepare("SELECT * FROM pulls WHERE plan_id = ? AND status = 'failed' ORDER BY pull_date DESC LIMIT 1").get(planId);
}

function createHandoff({ persona, scenario, plan, customer_message, reason, tag_suggested = null, draft = null }) {
  const { lastInsertRowid } = conn.prepare(`INSERT INTO handoffs (persona_id, scenario, customer_message, reason, tag_suggested, draft)
    VALUES (?, ?, ?, ?, ?, ?)`).run(persona, scenario, String(customer_message || '').slice(0, 500), reason, tag_suggested, draft);
  const by = replyBy(plan.today);
  return { id: Number(lastInsertRowid), reply_by: by, reply_by_text: rules.prettyDate(by) };
}

// Support Draft runs in the background after a hand-off; the inbox shows it when ready.
function draftHandoff(id, plan, failure) {
  const h = conn.prepare('SELECT * FROM handoffs WHERE id = ?').get(id);
  runSupportDraft({ customer_message: h.customer_message, plan, failure, reason: h.reason }).then((r) => {
    if (r.status !== 'ok') {
      logEvent(conn, 'assistant_error', { persona: h.persona_id, screen: 'support_inbox', props: { error_type: r.error_type, feature: 'support_draft' } });
      return;
    }
    conn.prepare("UPDATE handoffs SET tag_suggested = ?, draft = ? WHERE id = ? AND status = 'open'").run(r.tag, r.draft || null, id);
  });
}

// Body: { persona, scenario, message, history: [{ role: 'user'|'assistant', text }] }
app.post('/api/assistant', async (req, res) => {
  const { persona, scenario, message, history } = req.body || {};
  const plan = getPlan(persona, scenario);
  if (!plan) return res.status(404).json({ ok: false, error: 'Unknown persona or scenario' });
  const text = String(message || '').trim().slice(0, MAX_MESSAGE);
  if (!text) return res.status(400).json({ ok: false, error: 'Empty message' });
  const mode = scenario === 'recovery' ? 'recovery' : 'pre_pull';
  const failure = mode === 'recovery' ? lastFailure(plan.id) : null;

  const r = await runAssistantTurn({ mode, plan, failure, history: Array.isArray(history) ? history : [], message: text });
  const message_id = crypto.randomUUID();

  // Claude slow, down, refused or broken JSON -> the buttons still work (PRD section 8).
  if (r.status === 'error') {
    logEvent(conn, 'assistant_error', { persona, screen: 'assistant', props: { error_type: r.error_type, latency_ms: r.latency_ms } });
    if (r.error_type === 'no_key') console.warn('AI_MODE=claude but ANTHROPIC_API_KEY is not set: the assistant shows the fallback.');
    return res.json({ ok: false, error: r.error_type === 'timeout' ? 'timeout' : 'unavailable' });
  }

  // Reply failed the phrase check: safe fixed reply + hand-off.
  if (r.status === 'blocked') {
    logEvent(conn, 'assistant_error', { persona, screen: 'assistant', props: { error_type: 'blocked_reply', rule: r.blocked.rule } });
    const h = createHandoff({ persona, scenario, plan, customer_message: text, reason: `blocked_reply:${r.blocked.rule}` });
    draftHandoff(h.id, plan, failure);
    return res.json({ ok: true, message_id, reply: r.reply, handoff: h, fallback_buttons: true });
  }

  const { output, proposal_check } = r;
  logEvent(conn, 'assistant_action_proposed', {
    persona, screen: 'assistant', props: { action: output.action.type, confidence: output.confidence, latency_ms: r.latency_ms },
  });
  const out = { ok: true, message_id, reply: output.reply, question: output.question, action: output.action.type };

  if (output.action.type === 'handoff') {
    out.handoff = createHandoff({ persona, scenario, plan, customer_message: text, reason: output.action.reason || output.action.tag });
    draftHandoff(out.handoff.id, plan, failure);
  } else if (proposal_check && proposal_check.ok) {
    const id = crypto.randomUUID();
    proposals.set(id, { persona, scenario, action: output.action.type, params: proposal_check.params, source: 'assistant', customer_text: text, created: Date.now() });
    out.proposal = { proposal_id: id, action: output.action.type, summary: proposal_check.summary };
  } else if (proposal_check) {
    // Action breaks a business rule: the rule in plain words and the allowed choices; nothing is proposed.
    out.rule_error = proposal_check.error;
  }
  res.json(out);
});

// Which assistant runs, and (demo only) the Team-view switch to show the PRD section 8 fallbacks.
app.get('/api/ai', (req, res) => {
  res.json({ mode: AI_MODE, behavior: AI_MODE === 'demo' ? demoAI.getBehavior() : null, behaviors: demoAI.BEHAVIORS });
});
app.post('/api/ai/behavior', (req, res) => {
  if (AI_MODE !== 'demo') return res.status(400).json({ ok: false, error: 'Only in demo mode' });
  res.json({ ok: true, behavior: demoAI.setBehavior(req.body && req.body.behavior) });
});

// Customer rates an AI answer: useful / wrong / confusing.
app.post('/api/rate', (req, res) => {
  const { persona, message_id, rating } = req.body || {};
  if (!['useful', 'wrong', 'confusing'].includes(rating)) return res.status(400).json({ ok: false, error: 'Bad rating' });
  conn.prepare('INSERT INTO ai_ratings (persona_id, message_id, rating) VALUES (?, ?, ?)').run(persona, message_id || null, rating);
  res.json({ ok: true });
});

// ---------- Hand-offs and the Support inbox ----------
// "A person will reply by …": one business day after the scenario's simulated today.
function replyBy(today) {
  let d = rules.addDays(today, 1);
  while ([0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) d = rules.addDays(d, 1);
  return d;
}

app.post('/api/handoffs', (req, res) => {
  const { persona, scenario, customer_message, reason, tag_suggested, draft } = req.body || {};
  const plan = getPlan(persona, scenario);
  if (!plan) return res.status(404).json({ ok: false, error: 'Unknown persona or scenario' });
  const text = String(customer_message || '').slice(0, 500);
  const { lastInsertRowid } = conn.prepare(`INSERT INTO handoffs (persona_id, scenario, customer_message, reason, tag_suggested, draft)
    VALUES (?, ?, ?, ?, ?, ?)`).run(persona, scenario, text, reason || 'contact_support', tag_suggested || null, draft || null);
  const by = replyBy(plan.today);
  res.json({ ok: true, id: lastInsertRowid, reply_by: by, reply_by_text: rules.prettyDate(by) });
});

// Oldest first (PRD section 8: unanswered hand-offs are shown oldest first).
app.get('/api/handoffs', (req, res) => {
  const rows = conn.prepare(`SELECT h.*, p.name AS persona_name FROM handoffs h JOIN personas p ON p.id = h.persona_id
    ORDER BY (h.status = 'sent'), h.id`).all();
  res.json({ handoffs: rows });
});

// The agent approves the draft as is, or edits it (text and/or tag), then sends.
app.post('/api/handoffs/:id/send', (req, res) => {
  const h = conn.prepare('SELECT * FROM handoffs WHERE id = ?').get(req.params.id);
  if (!h) return res.status(404).json({ ok: false, error: 'Unknown case' });
  if (h.status === 'sent') return res.status(409).json({ ok: false, error: 'Already sent' });
  const tag = ['U1', 'U4', 'other'].includes(req.body.tag) ? req.body.tag : null;
  const text = String(req.body.text || '').trim();
  if (!tag) return res.status(400).json({ ok: false, error: 'Choose a tag' });
  if (!text) return res.status(400).json({ ok: false, error: 'Write a reply' });
  const edited = text !== (h.draft || '') || tag !== h.tag_suggested;
  conn.prepare("UPDATE handoffs SET tag_final = ?, final_text = ?, status = 'sent', sent_at = datetime('now') WHERE id = ?").run(tag, text, h.id);
  res.json({ ok: true, edited });
});

// ---------- Events screen and CSV downloads ----------
app.get('/api/events', (req, res) => {
  res.json({ events: conn.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 500').all() });
});

function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v) => (v == null ? '' : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
const CSV_EXPORTS = {
  events: 'SELECT * FROM events ORDER BY id DESC',
  plans: 'SELECT * FROM plans ORDER BY id',
  plan_changes: 'SELECT * FROM plan_changes ORDER BY id',
  handoffs: 'SELECT * FROM handoffs ORDER BY id',
  ai_ratings: 'SELECT * FROM ai_ratings ORDER BY id',
};
app.get('/api/export/:name.csv', (req, res) => {
  const sql = CSV_EXPORTS[req.params.name];
  if (!sql) return res.status(404).send('Unknown export');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="vaulta-${req.params.name}.csv"`);
  res.send('﻿' + toCsv(conn.prepare(sql).all()));
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log(`Vaulta prototype on http://localhost:${PORT}`);
  if (AI_MODE === 'demo') console.log('Assistant: DEMO mode (scripted answers, no AI, no network calls).');
  else console.log(claude.hasKey() ? `Assistant: Claude (${claude.MODEL})` : 'AI_MODE=claude but no ANTHROPIC_API_KEY: the assistant will show its fallback.');
});
