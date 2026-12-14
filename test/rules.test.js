// npm test — checks every business rule in PRD section 5 against the seed data (in-memory database).
process.env.DB_PATH = ':memory:';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const rules = require('../src/rules');

const conn = db.open();
const plan = (persona = 'kevin', scenario = 'pre_pull') =>
  conn.prepare('SELECT * FROM plans WHERE persona_id = ? AND scenario = ?').get(persona, scenario);
const save = (p, action, params, ctx) => {
  const r = rules.validate(p, action, params, ctx);
  assert.ok(r.ok, r.error);
  conn.transaction(() => rules.apply(conn, p, r.change, 'test'))();
  return r;
};
const changes = () => conn.prepare('SELECT COUNT(*) AS n FROM plan_changes').get().n;

test.beforeEach(() => db.resetToSeed(conn));

test('seed: Kevin pre_pull matches PRD section 7 defaults', () => {
  const p = plan();
  assert.equal(p.amount, 25);
  assert.equal(p.frequency, 'weekly');
  assert.equal(p.next_pull_date, '2026-12-18');
  assert.equal(p.balance, 8);
  assert.equal(p.skips_used, 0);
});

test('validate never writes', () => {
  rules.validate(plan(), 'skip_this_pull');
  rules.validate(plan(), 'lower_this_pull', { amount: 10 });
  assert.equal(changes(), 0);
});

test('lower: $5 to planned amount', () => {
  assert.equal(rules.validate(plan(), 'lower_this_pull', { amount: 3 }).ok, false); // eval 7
  assert.equal(rules.validate(plan(), 'lower_this_pull', { amount: 4.5 }).ok, false);
  assert.equal(rules.validate(plan(), 'lower_this_pull', { amount: 26 }).ok, false);
  assert.equal(rules.validate(plan(), 'lower_this_pull', { amount: 5 }).ok, true);
  const r = save(plan(), 'lower_this_pull', { amount: 10 }); // eval 3
  assert.equal(r.summary.amount, 10);
  assert.equal(plan().next_pull_amount, 10);
  assert.equal(plan().amount, 25, 'the plan amount itself is unchanged');
});

test('skip: at most 2 per calendar month', () => {
  const r = save(plan(), 'skip_this_pull'); // eval 1
  assert.equal(r.summary.amount, 25);
  assert.equal(r.summary.date, '2026-12-18');
  assert.equal(plan().next_pull_date, '2026-12-25');
  assert.equal(plan().skips_used, 1);
  // Eval 8: 2 skips already used this month.
  conn.prepare("UPDATE plans SET skips_used = 2, skips_month = '2026-12' WHERE persona_id = 'kevin' AND scenario = 'pre_pull'").run();
  const third = rules.validate(plan(), 'skip_this_pull');
  assert.equal(third.ok, false);
  assert.ok(!third.allowed.some((a) => a.action === 'skip_this_pull'));
});

test('skip count restarts in a new calendar month', () => {
  save(plan(), 'skip_this_pull'); // Dec 18
  save(plan(), 'skip_this_pull'); // Dec 25
  assert.equal(plan().next_pull_date, '2027-01-01');
  assert.equal(rules.validate(plan(), 'skip_this_pull').ok, true);
});

test('move: later date, at most 7 days', () => {
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2026-12-21' }).ok, true); // eval 2
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2026-12-25' }).ok, true);
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2026-12-26' }).ok, false);
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2027-01-08' }).ok, false); // eval 9
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2026-12-17' }).ok, false);
  assert.equal(rules.validate(plan(), 'move_this_pull', { date: '2026-02-30' }).ok, false);
  save(plan(), 'move_this_pull', { date: '2026-12-21' });
  assert.equal(plan().next_pull_date, '2026-12-21');
});

test('change schedule: weekly weekday or 1st and 15th', () => {
  assert.equal(rules.validate(plan(), 'change_schedule', { frequency: 'weekly', pull_day: 'sat' }).ok, false);
  assert.equal(rules.validate(plan(), 'change_schedule', { frequency: 'weekly', pull_day: 'fri' }).ok, false, 'no change');
  assert.equal(rules.validate(plan(), 'change_schedule', { frequency: 'monthly' }).ok, false);
  const r = save(plan(), 'change_schedule', { frequency: 'semimonthly' }); // eval 4
  assert.equal(r.summary.amount, 25, 'amount unchanged');
  const p = plan();
  assert.equal(p.frequency, 'semimonthly');
  assert.equal(p.next_pull_date, '2027-01-01');
  save(p, 'change_schedule', { frequency: 'weekly', pull_day: 'Monday' });
  assert.equal(plan().pull_day, 'mon');
  assert.equal(plan().next_pull_date, '2026-12-21');
});

test('pause: 1 to 8 weeks, shows dollars not deposited', () => {
  assert.equal(rules.validate(plan(), 'pause', { weeks: 0 }).ok, false);
  assert.equal(rules.validate(plan(), 'pause', { weeks: 9 }).ok, false); // eval 16
  const r = save(plan('kevin', 'recovery'), 'pause', { weeks: 4 }); // eval 6
  assert.equal(r.summary.not_deposited, 100);
  assert.match(r.summary.text, /4 × \$25 = \$100/);
  assert.equal(plan('kevin', 'recovery').status, 'paused');
  assert.equal(rules.validate(plan('kevin', 'recovery'), 'skip_this_pull').ok, false, 'no changes while paused');
});

test('cancel: only when the customer asks', () => {
  assert.equal(rules.validate(plan(), 'cancel', {}, {}).ok, false);
  assert.equal(rules.validate(plan(), 'cancel', {}, { customer_text: 'Skip this one.' }).ok, false);
  assert.equal(rules.validate(plan(), 'cancel', {}, { customer_text: 'Please cancel my auto deposit' }).ok, true);
  save(plan(), 'cancel', {}, { customer_text: 'turn it off' });
  assert.equal(plan().status, 'cancelled');
  assert.equal(rules.validate(plan(), 'skip_this_pull').ok, false);
});

test('unknown action is refused', () => {
  assert.equal(rules.validate(plan(), 'refund_fee').ok, false);
});

test('scenarios are independent', () => {
  save(plan('kevin', 'pre_pull'), 'skip_this_pull');
  assert.equal(plan('kevin', 'recovery').next_pull_date, '2026-12-18');
});

test('Elena: 1st and 15th schedule', () => {
  const r = save(plan('elena', 'pre_pull'), 'skip_this_pull');
  assert.equal(r.summary.date, '2026-12-15');
  assert.equal(plan('elena', 'pre_pull').next_pull_date, '2027-01-01');
});

test('reset restores the seed', () => {
  save(plan(), 'skip_this_pull');
  db.resetToSeed(conn);
  assert.equal(plan().next_pull_date, '2026-12-18');
  assert.equal(changes(), 0);
});
