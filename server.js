// Vaulta Deposit Assistant — course prototype server.
// Guardrail: the only outbound network call this server may make is to the Claude API (added in step 4).
require('dotenv').config();
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const db = require('./src/db');
const rules = require('./src/rules');

const conn = db.open();
if (db.isEmpty(conn)) db.resetToSeed(conn);

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Start screen: list personas and the two scenarios.
app.get('/api/personas', (req, res) => {
  const personas = conn.prepare('SELECT * FROM personas ORDER BY rowid').all();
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
  res.json({ persona: p, plan, pulls });
});

// Reset button: restore the seed data between pilot sessions.
app.post('/api/reset', (req, res) => {
  db.resetToSeed(conn);
  proposals.clear();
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

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`Vaulta prototype on http://localhost:${PORT}`));
