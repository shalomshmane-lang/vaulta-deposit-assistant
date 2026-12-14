// Local SQLite database for the prototype. One file on the server, no cloud database.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'vaulta.db');
const SEED_PATH = path.join(__dirname, '..', 'data', 'seed.json');

const SCENARIOS = ['pre_pull', 'recovery'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS personas (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  age           INTEGER,
  job           TEXT,
  interview_ref TEXT,
  device        TEXT,
  plan_source   TEXT,
  frustration   TEXT
);

-- One plan per persona per scenario, so the two scenarios never affect each other.
CREATE TABLE IF NOT EXISTS plans (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id       TEXT NOT NULL REFERENCES personas(id),
  scenario         TEXT NOT NULL CHECK (scenario IN ('pre_pull','recovery')),
  today            TEXT NOT NULL,           -- simulated "today" for this scenario (YYYY-MM-DD)
  amount           INTEGER NOT NULL,        -- planned amount in whole dollars
  frequency        TEXT NOT NULL CHECK (frequency IN ('weekly','semimonthly')),
  pull_day         TEXT NOT NULL,           -- 'mon'..'fri' for weekly, '1,15' for semimonthly
  next_pull_date   TEXT NOT NULL,
  next_pull_amount INTEGER NOT NULL,        -- amount for the next pull only (lower this pull)
  skips_used       INTEGER NOT NULL DEFAULT 0,
  skips_month      TEXT NOT NULL,           -- YYYY-MM the skip count belongs to
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','cancelled')),
  paused_until     TEXT,
  balance          INTEGER,                 -- simulated balance (pre_pull only)
  balance_read_at  TEXT,
  UNIQUE (persona_id, scenario)
);

CREATE TABLE IF NOT EXISTS pulls (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id         INTEGER NOT NULL REFERENCES plans(id),
  pull_date       TEXT NOT NULL,
  amount          INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('scheduled','succeeded','failed','skipped')),
  failure_reason  TEXT,
  bank_fee_likely INTEGER,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS plan_changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id     INTEGER NOT NULL REFERENCES plans(id),
  persona_id  TEXT NOT NULL,
  change      TEXT NOT NULL,       -- skip_this_pull, move_this_pull, lower_this_pull, change_schedule, pause, cancel
  old_value   TEXT,
  new_value   TEXT,
  source      TEXT,                -- button or assistant
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS handoffs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id       TEXT NOT NULL,
  scenario         TEXT,
  customer_message TEXT,
  reason           TEXT,
  tag_suggested    TEXT,            -- U1, U4, other (from Support Draft)
  tag_final        TEXT,
  draft            TEXT,
  final_text       TEXT,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent')),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at          TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  persona_id  TEXT,
  screen      TEXT,
  properties  TEXT,                 -- JSON
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS ai_ratings (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id  TEXT NOT NULL,
  message_id  TEXT,
  rating      TEXT NOT NULL CHECK (rating IN ('useful','wrong','confusing')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

function open() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

function loadSeed() {
  return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
}

// Wipes every table and loads seed.json. Used at first start and by the Reset button.
function resetToSeed(db) {
  const seed = loadSeed();
  const tx = db.transaction(() => {
    for (const t of ['ai_ratings', 'events', 'handoffs', 'plan_changes', 'pulls', 'plans', 'personas']) {
      db.prepare(`DELETE FROM ${t}`).run();
    }
    db.prepare("DELETE FROM sqlite_sequence").run();

    const insPersona = db.prepare(`INSERT INTO personas (id, name, age, job, interview_ref, device, plan_source, frustration)
      VALUES (@id, @name, @age, @job, @interview_ref, @device, @plan_source, @frustration)`);
    const insPlan = db.prepare(`INSERT INTO plans (persona_id, scenario, today, amount, frequency, pull_day,
      next_pull_date, next_pull_amount, skips_used, skips_month, balance, balance_read_at)
      VALUES (@persona_id, @scenario, @today, @amount, @frequency, @pull_day,
      @next_pull_date, @amount, 0, @skips_month, @balance, @balance_read_at)`);
    const insPull = db.prepare(`INSERT INTO pulls (plan_id, pull_date, amount, status, failure_reason, bank_fee_likely)
      VALUES (?, ?, ?, ?, ?, ?)`);

    for (const p of seed.personas) {
      insPersona.run(p);
      for (const scenario of SCENARIOS) {
        const s = p.scenarios[scenario];
        const { lastInsertRowid: planId } = insPlan.run({
          persona_id: p.id,
          scenario,
          today: s.today,
          amount: p.plan.amount,
          frequency: p.plan.frequency,
          pull_day: p.plan.pull_day,
          next_pull_date: s.next_pull_date,
          skips_month: s.today.slice(0, 7),
          balance: s.balance ?? null,
          balance_read_at: s.balance_read_at ?? null,
        });
        if (s.failure) {
          insPull.run(planId, s.failure.date, s.failure.amount, 'failed', s.failure.reason, s.failure.bank_fee_likely ? 1 : 0);
        }
        insPull.run(planId, s.next_pull_date, p.plan.amount, 'scheduled', null, null);
      }
    }
  });
  tx();
}

function isEmpty(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM personas').get().n === 0;
}

module.exports = { open, resetToSeed, isEmpty, SCENARIOS, DB_PATH };
