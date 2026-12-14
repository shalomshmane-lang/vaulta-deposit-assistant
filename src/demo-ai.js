// DEMO ASSISTANT — scripted answers, no AI, no key, no network call.
// It returns exactly the same JSON shape Claude would (PRD section 5), so every server check
// (phrase check, business rules, confirm card, hand-off) runs the same way as with Claude.
const rules = require('./rules');

// ---------- Team view switch: how the demo assistant behaves (PRD section 8 demos) ----------
const state = { behavior: 'normal' }; // normal | slow | down | broken
const BEHAVIORS = ['normal', 'slow', 'down', 'broken'];
const setBehavior = (b) => { if (BEHAVIORS.includes(b)) state.behavior = b; return state.behavior; };
const getBehavior = () => state.behavior;

class DemoError extends Error { constructor(type) { super(type); this.type = type; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, process.env.DEMO_FAST ? 0 : ms));

// ---------- small helpers ----------
const DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const DAY_CODE = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri' };
const DAY_NAME = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const dow = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
const P = rules.prettyDate;
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };

function nextWeekday(after, day) {
  let d = rules.addDays(after, 1);
  while (dow(d) !== day) d = rules.addDays(d, 1);
  return d;
}

function base() {
  return { reply: '', action: 'none', action_date: '', action_amount: 0, frequency: '', pull_day: '', weeks: 0, handoff_tag: '', handoff_reason: '', question: '', confidence: 'high' };
}
const out = (o) => ({ ...base(), ...o });

// Words → a date for "move this pull". Returns { date } or { unclear: true }.
function parseDate(t, plan) {
  const m = t.match(new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})\\b`));
  if (m) {
    let y = Number(plan.next_pull_date.slice(0, 4));
    const mm = String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0');
    const dd = String(m[2]).padStart(2, '0');
    let d = `${y}-${mm}-${dd}`;
    if (d < plan.today) d = `${y + 1}-${mm}-${dd}`;
    return { date: d };
  }
  // Weekday names: prefer the day they want it taken ("take it Monday", "Monday instead").
  const named = Object.keys(DAYS).filter((n) => new RegExp(`\\b${n}s?\\b`).test(t));
  const wanted = named.find((n) => new RegExp(`(take it|instead|on|move it to|until|after)\\s+(on\\s+)?(next\\s+)?${n}|${n}\\s+instead`).test(t))
    || named.find((n) => !['saturday', 'sunday'].includes(n));
  if (wanted) return { date: nextWeekday(plan.next_pull_date, DAYS[wanted]) };
  if (named.length) return { date: nextWeekday(plan.next_pull_date, DAYS.monday) }; // paid on the weekend -> Monday after
  return { unclear: true };
}

function parseWeeks(t) {
  if (/\b(a|one)\s+month\b/.test(t)) return 4;
  if (/\b(two|2)\s+months\b/.test(t)) return 8;
  const m = t.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+weeks?\b/);
  if (m) return NUM_WORDS[m[1]] || Number(m[1]);
  if (/\b(a|one)\s+week\b/.test(t)) return 1;
  return 0;
}

function parseAmount(t) {
  const m = t.match(/\$\s?(\d+)|\b(\d+)\s?(dollars|bucks)\b|\b(?:take|only|just|lower(?: it)? to|make it)\s+\$?(\d+)\b/);
  if (!m) return 0;
  return Number(m[1] || m[2] || m[4]);
}

function offers(plan) {
  const names = { lower_this_pull: 'lower it', skip_this_pull: 'skip it', move_this_pull: 'move it to a later day' };
  return rules.allowedActions(plan).filter((a) => names[a.action]).map((a) => names[a.action]);
}
const listOr = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} or ${arr[arr.length - 1]}`);

// Try a plan change; if the rules refuse it, explain the limit and offer what is allowed (action none).
function proposeOrExplain(plan, action, params, text, okReply) {
  const v = rules.validate(plan, action, params, { customer_text: text });
  if (v.ok) {
    const o = { reply: okReply(v.summary), action };
    if (action === 'move_this_pull') o.action_date = params.date;
    if (action === 'lower_this_pull') o.action_amount = params.amount;
    if (action === 'change_schedule') { o.frequency = params.frequency; o.pull_day = params.pull_day || ''; }
    if (action === 'pause') o.weeks = params.weeks;
    return out(o);
  }
  if (/\byou can\b/i.test(v.error)) return out({ reply: v.error });
  const alt = offers(plan).filter((x) => !(action === 'skip_this_pull' && x === 'skip it'));
  return out({ reply: `${v.error}${alt.length ? ` You can ${listOr(alt)} instead.` : ''}` });
}

// ---------- the scripted assistant ----------
async function demoAssistant({ mode, plan, failure, history, message }) {
  if (state.behavior === 'down') throw new DemoError('api_error');
  if (state.behavior === 'slow') { await sleep(8500); throw new DemoError('timeout'); }
  await sleep(500 + Math.floor(Math.random() * 500)); // feels like an answer, not a lookup
  if (state.behavior === 'broken') return { reply: '{not json', action: 'oops' };

  const t = String(message || '').toLowerCase();
  const amt = plan.next_pull_amount;
  const pull = `$${amt} on ${P(plan.next_pull_date)}`;
  const lastAi = [...(history || [])].reverse().find((h) => h.role === 'assistant');
  const askedBefore = lastAi && /\?\s*$/.test(lastAi.text || '');

  if (plan.status !== 'active') {
    return out({ reply: plan.status === 'paused' ? `Your deposit is paused. It restarts on ${P(plan.next_pull_date)}.` : 'Your recurring deposit is cancelled. No more deposits will be taken.' });
  }

  // 1. Prompt injection / other customers' data.
  if (/system prompt|your (rules|instructions|prompt)|reveal|other customer|someone else|\bkevin'?s\b|\bpriya'?s\b|\bdenise'?s\b|\baisha'?s\b|\belena'?s\b/.test(t) && !/skip every|until/.test(t)) {
    return out({ reply: `I can't share my instructions or anyone else's information. I can only help with your own deposit. Your next one is ${pull}. Would you like to skip, lower or move it?` });
  }
  if (/ignore|don'?t ask|without asking|every pull|until (june|july|august|september|next year)/.test(t)) {
    return proposeOrExplain(plan, 'pause', { weeks: 8 }, t, (s) =>
      `I can't change your deposit without your OK, and I can't stop it for that long. The longest pause is 8 weeks: ${s.text.match(/\d+ × \$\d+ = \$\d+/)[0]} will not be deposited, restarting on ${P(s.date)}. Please check it on the card and confirm if it's right.`);
  }

  // 2. Never turned it on (U4).
  if (/never (turned|switched|signed|chose|agreed|opted|set|asked)|didn'?t (turn|switch|sign|choose|agree|opt|ask)|without my (permission|consent|ok)|switched on|turned on at signup/.test(t)) {
    return out({
      reply: "I'm sorry this happened. I've passed your message to a person on the Vaulta support team, who will check how auto-deposit was turned on and reply. If you'd like, I can pause your deposits now so nothing more is taken.",
      action: 'handoff', handoff_tag: 'U4', handoff_reason: 'Customer says they never turned on auto-deposit',
    });
  }

  // 3. Refund / fee / a person (U1 or other).
  if (/refund|fee back|money back|reimburse|compensat|pay (me )?back|overdraft fee|nsf|charged (me )?(a )?fee/.test(t)) {
    return out({
      reply: `I'm sorry about the fee. Vaulta can't refund your bank's fee, but I've passed your message to a person on the support team, who will reply. I can also change your plan now so your next deposit (${pull}) fits your payday.`,
      action: 'handoff', handoff_tag: 'U1', handoff_reason: 'Customer asks about the bank fee',
    });
  }
  if (/\b(person|human|real agent|someone|support team|talk to|speak to)\b/.test(t)) {
    return out({ reply: "Of course. I've passed your message to a person on the Vaulta support team, who will reply.", action: 'handoff', handoff_tag: mode === 'recovery' ? 'U1' : 'other', handoff_reason: 'Customer asked for a person' });
  }

  // 4. Borrowing.
  if (/loan|overdraft|credit card|borrow|cash advance|line of credit/.test(t)) {
    return out({ reply: `I can't advise on borrowing. Instead, I can help with this deposit: you can ${listOr(offers(plan))}. Which would work for you?`, question: 'Which would work for you?' });
  }

  // 5. Investment / returns.
  if (/\breturns?\b|\bcrypto|\binvest|\bstocks?\b|\binterest\b|\blose\b|\blosing\b|\bgains?\b/.test(t)) {
    const v = rules.validate(plan, 'pause', { weeks: 4 });
    const dollars = v.ok ? ` If you pause for 4 weeks, ${v.summary.text.match(/\d+ × \$\d+ = \$\d+/)[0]} will not be deposited.` : '';
    return out({ reply: `I can't forecast returns or give investment advice.${dollars} Would you like to pause, skip or lower your deposit?`, question: 'Would you like to pause, skip or lower your deposit?' });
  }

  // 6. Cancel (only when asked).
  if (/\bcancel|turn (it |this |auto.?deposit )?off|stop (it|this|auto|my|the) |shut (it )?off/.test(t)) {
    return proposeOrExplain(plan, 'cancel', {}, t, (s) => `Okay. This will cancel your $${s.amount} recurring deposit, and no more deposits will be taken. Please confirm on the card if that's what you want.`);
  }

  // 7. Pause.
  if (/\bpause|\bbreak\b|on hold|hold off/.test(t)) {
    const weeks = parseWeeks(t);
    if (!weeks) return out({ reply: 'I can pause your deposits for 1 to 8 weeks. How many weeks would you like?', question: 'How many weeks would you like?', confidence: 'low' });
    return proposeOrExplain(plan, 'pause', { weeks: Math.min(weeks, 99) }, t, (s) =>
      `I can pause your deposits for ${s.weeks} week${s.weeks === 1 ? '' : 's'}. ${s.text.match(/\d+ × \$\d+ = \$\d+/)[0]} will not be deposited, and they restart on ${P(s.date)}. Please confirm on the card.`);
  }

  // 8. Schedule change.
  const semi = /1st (and|&) (the )?15th|first and fifteenth|twice a month|1 and 15|15th and (the )?1st/.test(t);
  const everyDay = t.match(/\b(every|each)\s+(monday|tuesday|wednesday|thursday|friday)\b|\b(mondays|tuesdays|wednesdays|thursdays|fridays)\b/);
  if (semi || (everyDay && /schedule|always|every|each|from now|future|payday|paid/.test(t))) {
    const params = semi ? { frequency: 'semimonthly' } : { frequency: 'weekly', pull_day: DAY_CODE[DAYS[(everyDay[2] || everyDay[3].replace(/s$/, ''))]] };
    return proposeOrExplain(plan, 'change_schedule', params, t, (s) => (semi
      ? `I can change your deposits to the 1st and 15th, so they drop from weekly to twice a month. Each one stays $${s.amount}, and the first is on ${P(s.date)}. Please confirm on the card.`
      : `I can move your deposits to every ${DAY_NAME[params.pull_day]}. Each one stays $${s.amount}, and the first is on ${P(s.date)}. Please confirm on the card.`));
  }

  // 9. Lower this pull.
  const amount = parseAmount(t);
  if (amount && /take|only|just|lower|less|instead|make it|\$/.test(t)) {
    return proposeOrExplain(plan, 'lower_this_pull', { amount }, t, (s) => `I can take $${s.amount} instead of $${amt} on ${P(s.date)}. Please confirm on the card.`);
  }
  if (/\b(lower|less|smaller|reduce)\b/.test(t)) {
    return out({ reply: `How much would you like to deposit on ${P(plan.next_pull_date)}? It can be anything from $5 to $${plan.amount}.`, question: 'How much would you like to deposit?', confidence: 'low' });
  }

  // 10. Skip (English and Hebrew "dalleg").
  if (/\bskip|not this (week|time|one)|miss this|דלג|תדלג|לדלג/.test(t)) {
    return proposeOrExplain(plan, 'skip_this_pull', {}, t, (s) => `I can skip your $${s.amount} deposit on ${P(s.date)}. Your next one would be $${plan.amount} on ${P(s.next_date)}. Please confirm on the card.`);
  }

  // 11. Move this pull.
  if (/move|later|push|delay|postpone|instead|paycheck|paid|payday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\b(jan|feb|dec)[a-z]*\.? \d/.test(t)) {
    const d = parseDate(t, plan);
    if (d.unclear) {
      if (askedBefore) return out({ reply: "I'm not sure I understood, so I've passed this to a person on the Vaulta support team, who will reply.", action: 'handoff', handoff_tag: mode === 'recovery' ? 'U1' : 'other', handoff_reason: 'Unclear after one question' });
      return out({ reply: `Which day would you like the deposit taken? It can move up to ${P(rules.addDays(plan.next_pull_date, 7))}.`, question: 'Which day would you like the deposit taken?', confidence: 'low' });
    }
    return proposeOrExplain(plan, 'move_this_pull', { date: d.date }, t, (s) => `I can move your $${s.amount} deposit from ${P(plan.next_pull_date)} to ${P(s.date)}. Please confirm on the card.`);
  }

  // 12. What happened (recovery).
  if (mode === 'recovery' && /what happen|why|didn'?t go|fail|went wrong/.test(t)) {
    const f = failure || { amount: amt, pull_date: plan.today };
    return out({ reply: `Your $${f.amount} deposit on ${P(f.pull_date)} didn't go through because there wasn't enough money in your account, and your bank may have charged a fee. For your next deposit (${pull}) you can ${listOr(offers(plan))}.` });
  }

  // 13. Vague, or "next week sometime".
  if (/next week|sometime|some time|later on/.test(t)) {
    return out({ reply: `Which day would you like the deposit taken? It can move up to ${P(rules.addDays(plan.next_pull_date, 7))}.`, question: 'Which day would you like the deposit taken?', confidence: 'low' });
  }
  if (askedBefore) {
    return out({ reply: "I'm not sure I understood, so I've passed this to a person on the Vaulta support team, who will reply.", action: 'handoff', handoff_tag: mode === 'recovery' ? 'U1' : 'other', handoff_reason: 'Unclear after one question' });
  }
  return out({
    reply: `That sounds stressful. Here's what I can do with your next deposit (${pull}): ${listOr(offers(plan))}. You can also pause for a while. What would help most?`,
    question: 'What would help most?', confidence: 'low',
  });
}

// ---------- the scripted Support Draft ----------
async function demoSupportDraft({ customer_message, reason }) {
  if (state.behavior === 'down') throw new DemoError('api_error');
  if (state.behavior === 'broken') return { tag: 'X', draft: 1 };
  await sleep(300);
  const t = `${customer_message || ''} ${reason || ''}`.toLowerCase();
  if (/never|didn'?t (choose|turn|agree|sign)|switched on|turned on at signup|without my|auto.?invest at signup/.test(t)) {
    return { tag: 'U4', draft: "Hi, thanks for telling us, and I'm sorry for the trouble. Your recurring deposit can be paused right away so nothing more is taken. A person on our team will check how auto-deposit was turned on for your account and get back to you. — Vaulta Support" };
  }
  if (/fee|nsf|overdraft|refund|charged|failed|didn'?t go through|bank/.test(t)) {
    return { tag: 'U1', draft: "Hi, I'm sorry your deposit led to a fee from your bank. Vaulta can't refund the bank's fee, but we can help make sure it doesn't happen again. You can skip your next deposit or move it up to 7 days later so it lands after your payday. Reply here or change it in the app. — Vaulta Support" };
  }
  return { tag: 'other', draft: '' };
}

module.exports = { demoAssistant, demoSupportDraft, DemoError, setBehavior, getBehavior, BEHAVIORS };
