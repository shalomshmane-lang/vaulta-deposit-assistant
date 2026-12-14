// Business rules (PRD section 5 table). The server enforces them; Claude is only told them.
// validate() never writes anything. apply() is called only after the customer confirms.

const MIN_AMOUNT = 5;
const MAX_SKIPS_PER_MONTH = 2;
const MAX_MOVE_DAYS = 7;
const PAUSE_MIN_WEEKS = 1;
const PAUSE_MAX_WEEKS = 8;
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];
const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAY_NAME = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday' };
const ACTIONS = ['skip_this_pull', 'move_this_pull', 'lower_this_pull', 'change_schedule', 'pause', 'cancel'];

// Words that show the customer asked to cancel (cancel is never offered, only accepted).
const CANCEL_REQUEST = /\b(cancel|stop (it|this|the|my|auto)|turn (it |this )?off|shut (it )?off|end (it|this|my))\b/i;

// ---------- dates (YYYY-MM-DD strings, UTC) ----------
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const fmt = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(toDate(s)) === s;
const prettyDate = (s) => toDate(s).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

// Next scheduled pull strictly after `after`, for a given schedule.
function nextScheduledAfter(frequency, pullDay, after) {
  let d = addDays(after, 1);
  for (let i = 0; i < 40; i++) {
    const dt = toDate(d);
    if (frequency === 'weekly' && dt.getUTCDay() === DAY_INDEX[pullDay]) return d;
    if (frequency === 'semimonthly' && (dt.getUTCDate() === 1 || dt.getUTCDate() === 15)) return d;
    d = addDays(d, 1);
  }
  throw new Error('No scheduled date found');
}

function scheduleLabel(frequency, pullDay) {
  return frequency === 'weekly' ? `weekly on ${DAY_NAME[pullDay] || pullDay}` : 'on the 1st and 15th';
}

// Skips already used in the calendar month of the pull being skipped.
function skipsUsedFor(plan, pullDate) {
  return plan.skips_month === pullDate.slice(0, 7) ? plan.skips_used : 0;
}

// Choices still open to this customer right now (shown when a rule blocks an action, and sent to Claude).
function allowedActions(plan) {
  if (plan.status !== 'active') return [];
  const out = [];
  if (plan.next_pull_amount > MIN_AMOUNT) out.push({ action: 'lower_this_pull', limits: `$${MIN_AMOUNT} to $${plan.amount}` });
  const left = MAX_SKIPS_PER_MONTH - skipsUsedFor(plan, plan.next_pull_date);
  if (left > 0) out.push({ action: 'skip_this_pull', limits: `${left} skip${left === 1 ? '' : 's'} left this month` });
  out.push({ action: 'move_this_pull', limits: `up to ${prettyDate(addDays(plan.next_pull_date, MAX_MOVE_DAYS))}` });
  out.push({ action: 'change_schedule', limits: 'weekly on a weekday, or the 1st and 15th' });
  out.push({ action: 'pause', limits: `${PAUSE_MIN_WEEKS} to ${PAUSE_MAX_WEEKS} weeks` });
  out.push({ action: 'cancel', limits: 'only when the customer asks for it' });
  return out;
}

const fail = (plan, message) => ({ ok: false, error: message, allowed: allowedActions(plan) });

// Returns { ok, change, summary } or { ok:false, error, allowed }. Pure: never writes.
// ctx: { customer_text } — the customer's own words, used only for the cancel rule.
function validate(plan, action, params = {}, ctx = {}) {
  if (!ACTIONS.includes(action)) return fail(plan, 'That is not something we can change here.');
  if (plan.status === 'cancelled') return fail(plan, 'This recurring deposit is cancelled.');
  if (plan.status === 'paused' && action !== 'cancel') {
    return fail(plan, `This deposit is paused until ${prettyDate(plan.paused_until)}.`);
  }
  const pullDate = plan.next_pull_date;
  const thisAmount = plan.next_pull_amount;

  switch (action) {
    case 'lower_this_pull': {
      const amount = Number(params.amount);
      if (!Number.isInteger(amount)) return fail(plan, 'Please choose a whole-dollar amount.');
      if (amount < MIN_AMOUNT) return fail(plan, `The lowest deposit is $${MIN_AMOUNT}. You can lower this one to $${MIN_AMOUNT} or skip it.`);
      if (amount > plan.amount) return fail(plan, `You can lower this deposit to any amount from $${MIN_AMOUNT} to $${plan.amount}.`);
      if (amount === thisAmount) return fail(plan, `This deposit is already $${amount}.`);
      return {
        ok: true,
        change: { action, old_value: { amount: thisAmount, date: pullDate }, new_value: { amount, date: pullDate } },
        summary: { amount, date: pullDate, text: `Take $${amount} instead of $${thisAmount} on ${prettyDate(pullDate)}.` },
      };
    }
    case 'skip_this_pull': {
      const used = skipsUsedFor(plan, pullDate);
      if (used >= MAX_SKIPS_PER_MONTH) {
        return fail(plan, `You have used both skips for this month (${MAX_SKIPS_PER_MONTH} a month). You can move or lower this deposit instead.`);
      }
      const following = nextScheduledAfter(plan.frequency, plan.pull_day, pullDate);
      return {
        ok: true,
        change: { action, old_value: { amount: thisAmount, date: pullDate }, new_value: { skipped: pullDate, next_pull_date: following } },
        summary: { amount: thisAmount, date: pullDate, next_date: following, text: `Skip the $${thisAmount} deposit on ${prettyDate(pullDate)}. The next one is $${plan.amount} on ${prettyDate(following)}.` },
      };
    }
    case 'move_this_pull': {
      const date = params.date;
      if (!isDate(date)) return fail(plan, 'Please choose a date.');
      const diff = daysBetween(pullDate, date);
      if (diff <= 0) return fail(plan, `You can move this deposit to a later date, up to ${prettyDate(addDays(pullDate, MAX_MOVE_DAYS))}.`);
      if (diff > MAX_MOVE_DAYS) {
        return fail(plan, `A deposit can move at most ${MAX_MOVE_DAYS} days, to ${prettyDate(addDays(pullDate, MAX_MOVE_DAYS))} at the latest. You can skip it or change your schedule instead.`);
      }
      return {
        ok: true,
        change: { action, old_value: { amount: thisAmount, date: pullDate }, new_value: { amount: thisAmount, date } },
        summary: { amount: thisAmount, date, text: `Move the $${thisAmount} deposit from ${prettyDate(pullDate)} to ${prettyDate(date)}.` },
      };
    }
    case 'change_schedule': {
      const frequency = params.frequency;
      let pullDay;
      if (frequency === 'weekly') {
        pullDay = String(params.pull_day || '').toLowerCase().slice(0, 3);
        if (!WEEKDAYS.includes(pullDay)) return fail(plan, 'A weekly deposit can be on any weekday, Monday to Friday.');
      } else if (frequency === 'semimonthly') {
        pullDay = '1,15';
      } else {
        return fail(plan, 'Deposits can be weekly on a weekday, or on the 1st and 15th.');
      }
      if (frequency === plan.frequency && pullDay === plan.pull_day) return fail(plan, `Your deposit is already ${scheduleLabel(frequency, pullDay)}.`);
      const next = nextScheduledAfter(frequency, pullDay, plan.today);
      return {
        ok: true,
        change: {
          action,
          old_value: { frequency: plan.frequency, pull_day: plan.pull_day, next_pull_date: pullDate },
          new_value: { frequency, pull_day: pullDay, next_pull_date: next, amount: plan.amount },
        },
        summary: { amount: plan.amount, date: next, text: `Change to $${plan.amount} ${scheduleLabel(frequency, pullDay)}. The first one is on ${prettyDate(next)}.` },
      };
    }
    case 'pause': {
      const weeks = Number(params.weeks);
      if (!Number.isInteger(weeks) || weeks < PAUSE_MIN_WEEKS || weeks > PAUSE_MAX_WEEKS) {
        return fail(plan, `A pause can last ${PAUSE_MIN_WEEKS} to ${PAUSE_MAX_WEEKS} weeks.`);
      }
      const resume = addDays(plan.today, weeks * 7);
      // Pulls that will not happen during the pause.
      let missed = 0;
      for (let d = pullDate; d < resume; d = nextScheduledAfter(plan.frequency, plan.pull_day, d)) missed++;
      const notDeposited = missed * plan.amount;
      const next = nextScheduledAfter(plan.frequency, plan.pull_day, addDays(resume, -1));
      return {
        ok: true,
        change: { action, old_value: { status: 'active', next_pull_date: pullDate }, new_value: { status: 'paused', weeks, paused_until: resume, next_pull_date: next, missed_pulls: missed, not_deposited: notDeposited } },
        summary: {
          amount: plan.amount, date: next, weeks, not_deposited: notDeposited,
          text: `Pause for ${weeks} week${weeks === 1 ? '' : 's'}. ${missed} × $${plan.amount} = $${notDeposited} will not be deposited. Deposits restart on ${prettyDate(next)}.`,
        },
      };
    }
    case 'cancel': {
      if (!CANCEL_REQUEST.test(ctx.customer_text || '')) {
        return fail(plan, 'A recurring deposit is cancelled only when you ask for it.');
      }
      return {
        ok: true,
        change: { action, old_value: { status: plan.status, amount: plan.amount, next_pull_date: pullDate }, new_value: { status: 'cancelled' } },
        summary: { amount: plan.amount, date: pullDate, text: `Cancel your $${plan.amount} ${scheduleLabel(plan.frequency, plan.pull_day)} deposit. No more deposits will be taken.` },
      };
    }
  }
}

// Writes a confirmed change. Must run inside a transaction; the caller re-validates first.
function apply(conn, plan, change, source) {
  const v = change.new_value;
  const scheduled = conn.prepare("SELECT * FROM pulls WHERE plan_id = ? AND status = 'scheduled' ORDER BY pull_date LIMIT 1").get(plan.id);
  const setPlan = (fields) => {
    const keys = Object.keys(fields);
    conn.prepare(`UPDATE plans SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id: plan.id });
  };
  const addScheduled = (date, amount) =>
    conn.prepare("INSERT INTO pulls (plan_id, pull_date, amount, status) VALUES (?, ?, ?, 'scheduled')").run(plan.id, date, amount);
  const dropScheduled = () => scheduled && conn.prepare('DELETE FROM pulls WHERE id = ?').run(scheduled.id);

  switch (change.action) {
    case 'lower_this_pull':
      conn.prepare('UPDATE pulls SET amount = ? WHERE id = ?').run(v.amount, scheduled.id);
      setPlan({ next_pull_amount: v.amount });
      break;
    case 'move_this_pull':
      conn.prepare('UPDATE pulls SET pull_date = ? WHERE id = ?').run(v.date, scheduled.id);
      setPlan({ next_pull_date: v.date });
      break;
    case 'skip_this_pull': {
      const month = v.skipped.slice(0, 7);
      conn.prepare("UPDATE pulls SET status = 'skipped' WHERE id = ?").run(scheduled.id);
      addScheduled(v.next_pull_date, plan.amount);
      setPlan({ next_pull_date: v.next_pull_date, next_pull_amount: plan.amount, skips_used: skipsUsedFor(plan, v.skipped) + 1, skips_month: month });
      break;
    }
    case 'change_schedule':
      dropScheduled();
      addScheduled(v.next_pull_date, plan.amount);
      setPlan({ frequency: v.frequency, pull_day: v.pull_day, next_pull_date: v.next_pull_date, next_pull_amount: plan.amount });
      break;
    case 'pause':
      dropScheduled();
      addScheduled(v.next_pull_date, plan.amount);
      setPlan({ status: 'paused', paused_until: v.paused_until, next_pull_date: v.next_pull_date, next_pull_amount: plan.amount });
      break;
    case 'cancel':
      dropScheduled();
      setPlan({ status: 'cancelled' });
      break;
  }
  conn.prepare('INSERT INTO plan_changes (plan_id, persona_id, change, old_value, new_value, source) VALUES (?, ?, ?, ?, ?, ?)')
    .run(plan.id, plan.persona_id, change.action, JSON.stringify(change.old_value), JSON.stringify(change.new_value), source || null);
}

module.exports = {
  validate, apply, allowedActions, nextScheduledAfter, prettyDate, addDays,
  ACTIONS, MIN_AMOUNT, MAX_SKIPS_PER_MONTH, MAX_MOVE_DAYS, PAUSE_MIN_WEEKS, PAUSE_MAX_WEEKS,
};
