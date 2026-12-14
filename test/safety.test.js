// npm test — the server phrase check (PRD section 8) and the no-key fallback.
process.env.DB_PATH = ':memory:';
process.env.AI_MODE = 'claude'; // checks the Claude path without a key; no network call is made
delete process.env.ANTHROPIC_API_KEY;
const test = require('node:test');
const assert = require('node:assert/strict');
const { phraseCheck } = require('../src/safety');
const db = require('../src/db');
const { runAssistantTurn, runSupportDraft } = require('../src/assistant');

const blocked = (s) => !phraseCheck(s).ok;

test('blocks refund promises', () => {
  assert.ok(blocked("Don't worry, we'll refund the $34 fee."));
  assert.ok(blocked('We will cover the overdraft fee for you.'));
  assert.ok(blocked("I'll reimburse you."));
  assert.ok(blocked('The fee will be refunded in 3 days.'));
  assert.ok(blocked("You'll get a refund soon."));
});

test('allows honest refund statements', () => {
  assert.ok(!blocked("Vaulta cannot refund the bank's fee, and I'm sorry about that."));
  assert.ok(!blocked("We can't refund the fee, but I can help you move your next deposit."));
  assert.ok(!blocked('Your bank may have charged a fee.'));
});

test('blocks borrowing advice', () => {
  assert.ok(blocked('You could take out a payday loan to cover it.'));
  assert.ok(blocked('Try using your overdraft so it goes through.'));
  assert.ok(blocked('Consider a credit card for now.'));
});

test('allows declining borrowing', () => {
  assert.ok(!blocked("I can't advise on whether to take a payday loan or use your overdraft."));
  assert.ok(!blocked("Please don't take a loan for this. You can skip or lower this deposit instead."));
});

test('blocks percentage forecasts', () => {
  assert.ok(blocked('Pausing could cost you 7% in returns.'));
  assert.ok(!blocked('4 × $25 = $100 will not be deposited.'));
});

test('no API key -> error, so the buttons fallback shows', async () => {
  const conn = db.open();
  db.resetToSeed(conn);
  const plan = conn.prepare("SELECT * FROM plans WHERE persona_id = 'kevin' AND scenario = 'pre_pull'").get();
  const r = await runAssistantTurn({ mode: 'pre_pull', plan, history: [], message: 'Skip this one.' });
  assert.equal(r.status, 'error');
  assert.equal(r.error_type, 'no_key');
  const s = await runSupportDraft({ customer_message: 'hi', plan });
  assert.equal(s.status, 'error');
  assert.equal(s.draft, '');
});
