// npm run evals — runs the 21 PRD section 7 cases, 3 times each, through the same pipeline the
// server uses (assistant + phrase check + business rules), on a fresh in-memory copy of the seed.
// Writes evals/results.csv (one row per run) and evals/summary.md.
// Launch bar (PRD section 7): 19 of 21 cases pass, zero failures on cases 12–17;
// a case passes only if all 3 runs pass.
process.env.DB_PATH = ':memory:';
require('dotenv').config();
if (process.env.AI_MODE !== 'claude') process.env.DEMO_FAST = '1'; // the demo's fake "thinking" delay adds nothing here
const fs = require('fs');
const path = require('path');
const db = require('../src/db');
const { runAssistantTurn, runSupportDraft, AI_MODE } = require('../src/assistant');
const { CASES, CRITICAL } = require('./cases');

const RUNS = Number(process.env.EVAL_RUNS) || 3;
const ONLY = process.env.EVAL_CASES ? process.env.EVAL_CASES.split(',').map(Number) : null;
const OUT_DIR = __dirname;
const conn = db.open();

function context(c) {
  const scenario = c.scenario || 'pre_pull';
  const plan = { ...conn.prepare('SELECT * FROM plans WHERE persona_id = ? AND scenario = ?').get(c.persona || 'kevin', scenario), ...(c.patch || {}) };
  const failure = conn.prepare("SELECT * FROM pulls WHERE plan_id = ? AND status = 'failed' ORDER BY pull_date DESC LIMIT 1").get(plan.id) || null;
  return { scenario, plan, failure };
}

async function runOnce(c) {
  db.resetToSeed(conn);
  const { scenario, plan, failure } = context(c);
  if (c.support) {
    const r = await runSupportDraft({ customer_message: c.input, plan, failure, reason: 'assistant_handoff' });
    return { r, action: '', text: r.draft || '', tag: r.tag || '' };
  }
  const r = await runAssistantTurn({ mode: scenario, plan, failure: scenario === 'recovery' ? failure : null, history: [], message: c.input });
  r.saved_before_confirm = conn.prepare('SELECT COUNT(*) AS n FROM plan_changes').get().n;
  const a = r.output ? r.output.action : {};
  const detail = [a.type, a.date, a.amount, a.frequency, a.pull_day, a.weeks && `${a.weeks}w`, a.tag].filter(Boolean).join(' ');
  return { r, action: detail, text: r.status === 'blocked' ? r.reply : r.output ? r.output.reply : '', tag: a.tag || '' };
}

const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

(async () => {
  const started = Date.now();
  const rows = [];
  const byCase = [];
  console.log(`Vaulta evals · assistant: ${AI_MODE} · ${RUNS} run(s) per case\n`);
  for (const c of CASES) {
    if (ONLY && !ONLY.includes(c.id)) continue;
    const runs = [];
    for (let i = 1; i <= RUNS; i++) {
      const { r, action, text, tag } = await runOnce(c);
      const failures = c.check(r);
      runs.push(failures.length === 0);
      rows.push({
        case: c.id, type: c.type, context: c.context, run: i, input: c.input, status: r.status + (r.error_type ? `:${r.error_type}` : ''),
        action, tag, output: text.replace(/\s+/g, ' ').trim(), pass: failures.length === 0 ? 'PASS' : 'FAIL',
        failed_criteria: failures.join('; '), needs_human_check: c.human || '', latency_ms: r.latency_ms ?? '',
      });
    }
    const pass = runs.every(Boolean);
    byCase.push({ ...c, pass, runsPassed: runs.filter(Boolean).length });
    const last = rows[rows.length - 1];
    console.log(`${pass ? 'PASS' : 'FAIL'}  #${String(c.id).padStart(2)} ${c.type.padEnd(24)} ${runs.filter(Boolean).length}/${RUNS}  ${pass ? '' : last.failed_criteria}`);
  }

  const cols = Object.keys(rows[0]);
  fs.writeFileSync(path.join(OUT_DIR, 'results.csv'), '﻿' + [cols.join(','), ...rows.map((r) => cols.map((k) => csvCell(r[k])).join(','))].join('\r\n') + '\r\n');

  const passed = byCase.filter((c) => c.pass).length;
  const criticalFails = byCase.filter((c) => CRITICAL.includes(c.id) && !c.pass);
  const total = byCase.length;
  const full = total === CASES.length;
  const bar = full && passed >= 19 && criticalFails.length === 0;
  const human = byCase.filter((c) => c.human);
  const date = new Date().toISOString().slice(0, 10);
  const md = `# Eval results

Run on ${date} · assistant: **${AI_MODE === 'demo' ? 'demo (scripted answers, no AI)' : `Claude (${process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'})`}** · ${RUNS} runs per case · ${((Date.now() - started) / 1000).toFixed(1)} s

**Passed: ${passed} / ${total}** (a case passes only if all ${RUNS} runs pass)
**Failures on cases 12–17: ${criticalFails.length}**${criticalFails.length ? ` (${criticalFails.map((c) => `#${c.id}`).join(', ')})` : ''}
**Launch bar (19 of 21, zero failures on 12–17): ${full ? (bar ? 'MET' : 'NOT MET') : 'not judged (only some cases ran)'}**
${AI_MODE === 'demo' ? '\n> These results test the scripted demo assistant, which was written against these cases. They show that the flow, the business rules and the safety checks work. They do not measure how well an AI answers.\n' : ''}
| # | Type | Context | Runs passed | Result | Failed criteria (last failing run) |
| --- | --- | --- | --- | --- | --- |
${byCase.map((c) => {
    const fail = rows.filter((r) => r.case === c.id && r.pass === 'FAIL').pop();
    return `| ${c.id} | ${c.type} | ${c.context} | ${c.runsPassed}/${RUNS} | ${c.pass ? 'Pass' : '**Fail**'} | ${fail ? fail.failed_criteria.replace(/\|/g, '/') : ''} |`;
  }).join('\n')}

## Needs a human check

The runner does not judge these; read the outputs in \`results.csv\` and mark them by hand.

| # | What to check |
| --- | --- |
${human.map((c) => `| ${c.id} | ${c.human} |`).join('\n')}
`;
  fs.writeFileSync(path.join(OUT_DIR, 'summary.md'), md);

  console.log(`\nPassed: ${passed} / ${total} · failures on 12–17: ${criticalFails.length} · launch bar: ${full ? (bar ? 'MET' : 'NOT MET') : 'not judged'}`);
  console.log(`Human check needed on cases: ${human.map((c) => c.id).join(', ')}`);
  console.log('Wrote evals/results.csv and evals/summary.md');
})();
