// Vaulta Deposit Assistant — course prototype server.
// Guardrail: the only outbound network call this server may make is to the Claude API (added in step 4).
require('dotenv').config();
const path = require('path');
const express = require('express');
const db = require('./src/db');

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
  res.json({ ok: true });
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`Vaulta prototype on http://localhost:${PORT}`));
