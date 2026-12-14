// Vaulta Deposit Assistant — prototype front end (plain JS, hash routes).
// All data comes from the local server; the browser never talks to Claude or any other service.

// ---------- helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toDate = (s) => new Date(`${s.slice(0, 10)}T00:00:00Z`);
const pretty = (s) => toDate(s).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
const DAY = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday' };
const schedule = (freq, day) => (freq === 'weekly' ? `every ${DAY[day] || day}` : 'on the 1st and 15th');
const SCENARIO_LABEL = { pre_pull: "Short balance before tomorrow's pull", recovery: 'Pull failed yesterday' };
const ACTION_TITLE = {
  skip_this_pull: 'Skip this deposit', move_this_pull: 'Move this deposit', lower_this_pull: 'Lower this deposit',
  change_schedule: 'Change your schedule', pause: 'Pause deposits', cancel: 'Cancel recurring deposit',
};

async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(path, opts);
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok && data.ok === undefined) data.ok = false;
  data.httpStatus = res.status;
  return data;
}

// Screen events (PRD section 10). Saved by our own server; nothing goes to an analytics service.
function track(name, screen, props = {}) {
  if (!S.persona) return;
  fetch('/api/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, persona: S.persona, screen, props }),
  }).catch(() => {});
}

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2600);
}

// ---------- session state (this browser tab only) ----------
const S = {
  persona: sessionStorage.getItem('persona'),
  scenario: sessionStorage.getItem('scenario'),
  data: null,          // { persona, plan, pulls, changes, allowed }
  proposal: null,      // { proposal_id, action, summary }
  returnTo: '#home',   // where "Not right" goes back to
  chat: [],            // [{ role: 'user'|'ai'|'system', text, id, rating, proposal, buttons }]
  lastCustomerText: '',
};
const ctx = () => ({ persona: S.persona, scenario: S.scenario });

async function loadState() {
  S.data = await api(`/api/state?persona=${encodeURIComponent(S.persona)}&scenario=${encodeURIComponent(S.scenario)}`);
  return S.data;
}

// ---------- shared pieces ----------
const lastFailure = (d) => [...d.pulls].reverse().find((p) => p.status === 'failed');
const isShortTomorrow = (d) => {
  const p = d.plan;
  return S.scenario === 'pre_pull' && p.status === 'active' && p.balance != null &&
    daysBetween(p.today, p.next_pull_date) === 1 && p.balance < p.next_pull_amount;
};

// Propose a change; on success open the confirm card, else show the rule in plain words.
async function propose(action, params, source, errorEl, customerText) {
  const r = await api('/api/propose', { ...ctx(), action, params, source, customer_text: customerText });
  if (r.ok) {
    S.proposal = r;
    S.returnTo = location.hash || '#home';
    location.hash = '#confirm';
    return r;
  }
  if (errorEl) errorEl.innerHTML = ruleError(r);
  return r;
}

function ruleError(r) {
  const names = { lower_this_pull: 'lower it', skip_this_pull: 'skip it', move_this_pull: 'move it', change_schedule: 'change your schedule', pause: 'pause' };
  const open = (r.allowed || []).filter((a) => names[a.action]).map((a) => `${names[a.action]} (${esc(a.limits)})`);
  return `<p class="error" role="alert">${esc(r.error || 'Something went wrong.')}</p>` +
    (open.length ? `<p class="muted small">You can still: ${open.join(', ')}.</p>` : '');
}

// ---------- screens ----------
const screens = {};

screens.start = async (el) => {
  const { personas } = await api('/api/personas');
  let pick = S.persona;
  let scen = S.scenario || 'pre_pull';
  el.innerHTML = `
    <h1>Start a test session</h1>
    <p class="muted">Pick the customer you are playing and the situation.</p>
    <section class="stack" aria-labelledby="who">
      <h2 id="who">Customer</h2>
      <div class="choice-list" id="personas">
        ${personas.map((p) => `
          <button class="choice" data-id="${esc(p.id)}" aria-pressed="${p.id === pick}">
            <div>
              <div class="name">${esc(p.name)}, ${esc(p.age)} · ${esc(p.job)}</div>
              <div class="muted small">$${esc(p.plan_amount)} ${esc(schedule(p.plan_frequency, p.plan_pull_day))} (${esc(p.plan_source)}) · ${esc(p.device)}</div>
            </div>
          </button>`).join('')}
      </div>
    </section>
    <section class="stack" aria-labelledby="what">
      <h2 id="what">Situation</h2>
      <div class="choice-list" id="scenarios">
        ${Object.entries(SCENARIO_LABEL).map(([k, v]) => `
          <button class="choice" data-id="${k}" aria-pressed="${k === scen}"><div class="name">${esc(v)}</div></button>`).join('')}
      </div>
    </section>
    <button class="btn primary" id="go" ${pick ? '' : 'disabled'}>Start</button>
    <button class="btn" id="reset">Reset all data to the seed</button>
    <p class="muted small">Reset clears every saved change, hand-off, rating and event. Use it between pilot sessions.</p>`;
  el.querySelectorAll('#personas .choice').forEach((b) => b.onclick = () => {
    pick = b.dataset.id;
    el.querySelectorAll('#personas .choice').forEach((x) => x.setAttribute('aria-pressed', x === b));
    $('#go').disabled = false;
  });
  el.querySelectorAll('#scenarios .choice').forEach((b) => b.onclick = () => {
    scen = b.dataset.id;
    el.querySelectorAll('#scenarios .choice').forEach((x) => x.setAttribute('aria-pressed', x === b));
  });
  $('#go').onclick = () => {
    S.persona = pick; S.scenario = scen; S.chat = []; S.proposal = null; S.lastCustomerText = '';
    sessionStorage.setItem('persona', pick); sessionStorage.setItem('scenario', scen);
    location.hash = '#home';
  };
  $('#reset').onclick = async () => {
    if (!confirm('Reset all prototype data to the seed?')) return;
    await api('/api/reset', {});
    S.chat = []; S.proposal = null;
    toast('Data reset to the seed.');
  };
};

screens.home = async (el) => {
  const d = await loadState();
  const p = d.plan;
  const fail = lastFailure(d);
  let banner = '';
  if (p.status === 'active' && isShortTomorrow(d)) {
    banner = `<div class="banner warn" role="region" aria-label="Heads-up">
      <p><strong>Heads-up:</strong> your $${p.next_pull_amount} deposit is tomorrow, ${pretty(p.next_pull_date)}, and your balance may not cover it.</p>
      <a class="btn" href="#warning">See options</a></div>`;
  } else if (p.status === 'active' && S.scenario === 'recovery' && fail && !d.changes.length) {
    banner = `<div class="banner bad" role="region" aria-label="Deposit did not go through">
      <p><strong>Your $${fail.amount} deposit on ${pretty(fail.pull_date)} didn't go through.</strong></p>
      <a class="btn" href="#recovery">See what happened</a></div>`;
  }
  const statusLine = p.status === 'paused' ? `<p class="muted">Paused. Restarts on ${pretty(p.next_pull_date)}.</p>`
    : p.status === 'cancelled' ? '<p class="muted">Cancelled. No more deposits will be taken.</p>'
    : `<div class="row"><span class="muted">Next deposit</span><strong>$${p.next_pull_amount} · ${pretty(p.next_pull_date)}</strong></div>`;
  const last = d.changes[0];
  el.innerHTML = `
    <h1>Hi ${esc(d.persona.name)}</h1>
    ${banner}
    <section class="card" aria-labelledby="plan-h">
      <h2 id="plan-h">Recurring deposit</h2>
      <div class="big">$${p.amount}</div>
      <p class="muted">${esc(schedule(p.frequency, p.pull_day))}</p>
      ${statusLine}
      ${p.status === 'active' ? `<div class="row"><span class="muted">Skips used this month</span><span>${p.skips_month === p.next_pull_date.slice(0, 7) ? p.skips_used : 0} of 2</span></div>` : ''}
    </section>
    ${last ? `<div class="banner ok"><p><strong>Saved:</strong> ${esc(ACTION_TITLE[last.change] || last.change)}.</p></div>` : ''}
    ${p.status !== 'cancelled' ? '<a class="btn" href="#assistant">Ask the assistant</a>' : ''}
    <p class="muted small">Today in this test: ${pretty(p.today)}.</p>`;
};

// Warning screen (PRD section 4, step 2). The three buttons never depend on Claude.
screens.warning = async (el) => {
  const d = await loadState();
  const p = d.plan;
  if (!isShortTomorrow(d)) { location.hash = '#home'; return; }
  el.innerHTML = `
    <h1>Tomorrow's deposit</h1>
    <div class="banner warn">
      <p>Your $${p.next_pull_amount} deposit is tomorrow, ${pretty(p.next_pull_date)}. Your balance is $${p.balance}, so the pull may fail and your bank may charge a fee.</p>
      <p class="small">Balance checked ${pretty(p.balance_read_at)} (simulated).</p>
    </div>
    <div class="stack">
      <a class="btn primary" href="#lower">Lower this pull</a>
      <button class="btn" id="skip">Skip this pull</button>
      <a class="btn" href="#assistant">Ask the assistant</a>
    </div>
    <div id="err"></div>`;
  track('heads_up_shown', 'warning', { amount: p.next_pull_amount, pull_date: p.next_pull_date, balance: p.balance });
  el.querySelector('a[href="#lower"]').addEventListener('click', () => track('heads_up_option_selected', 'warning', { option: 'lower' }));
  el.querySelector('a[href="#assistant"]').addEventListener('click', () => track('heads_up_option_selected', 'warning', { option: 'assistant' }));
  $('#skip').onclick = () => { track('heads_up_option_selected', 'warning', { option: 'skip' }); propose('skip_this_pull', {}, 'button', $('#err')); };
};

// After a failed pull (PRD section 4: the assistant opens in recovery mode from here).
screens.recovery = async (el) => {
  const d = await loadState();
  const p = d.plan;
  const fail = lastFailure(d);
  if (!fail) { location.hash = '#home'; return; }
  el.innerHTML = `
    <h1>What happened</h1>
    <div class="banner bad">
      <p>Your $${fail.amount} deposit on ${pretty(fail.pull_date)} didn't go through because there wasn't enough money in your account. Your bank may have charged a fee.</p>
    </div>
    ${p.status === 'active' ? `<p>Your next deposit is <strong>$${p.next_pull_amount} on ${pretty(p.next_pull_date)}</strong>. You can change it now.</p>
    <div class="stack">
      <a class="btn primary" href="#lower">Lower the next pull</a>
      <button class="btn" id="skip">Skip the next pull</button>
      <a class="btn" href="#assistant">Ask the assistant</a>
    </div>` : '<a class="btn" href="#home">Back to home</a>'}
    <div id="err"></div>`;
  track('recovery_shown', 'recovery', { amount: fail.amount, failure_date: fail.pull_date });
  if ($('#skip')) {
    el.querySelector('a[href="#lower"]').addEventListener('click', () => track('heads_up_option_selected', 'recovery', { option: 'lower' }));
    el.querySelector('a[href="#assistant"]').addEventListener('click', () => track('heads_up_option_selected', 'recovery', { option: 'assistant' }));
    $('#skip').onclick = () => { track('heads_up_option_selected', 'recovery', { option: 'skip' }); propose('skip_this_pull', {}, 'button', $('#err')); };
  }
};

screens.lower = async (el) => {
  const d = await loadState();
  const p = d.plan;
  if (p.status !== 'active') { location.hash = '#home'; return; }
  const presets = [5, 10, 20, 50].filter((n) => n < p.next_pull_amount);
  let amount = null;
  el.innerHTML = `
    <h1>Lower this pull</h1>
    <p>Choose an amount from $5 to $${p.amount} for ${pretty(p.next_pull_date)}.</p>
    <div class="chips" role="group" aria-label="Amounts">
      ${presets.map((n) => `<button class="chip" data-n="${n}" aria-pressed="false">$${n}</button>`).join('')}
    </div>
    <div><label for="amt">Or type an amount ($)</label>
      <input id="amt" type="number" inputmode="numeric" min="5" max="${p.amount}" step="1"></div>
    <div id="err"></div>
    <button class="btn primary" id="go" disabled>Continue</button>`;
  const set = (n) => { amount = n; $('#go').disabled = !(n > 0); };
  el.querySelectorAll('.chip').forEach((c) => c.onclick = () => {
    el.querySelectorAll('.chip').forEach((x) => x.setAttribute('aria-pressed', x === c));
    $('#amt').value = c.dataset.n; set(Number(c.dataset.n));
  });
  $('#amt').oninput = (e) => {
    el.querySelectorAll('.chip').forEach((x) => x.setAttribute('aria-pressed', x.dataset.n === e.target.value));
    set(Number(e.target.value));
  };
  $('#go').onclick = async () => {
    const back = S.data.plan.scenario === 'recovery' ? '#recovery' : '#warning';
    const r = await propose('lower_this_pull', { amount }, 'button', $('#err'));
    if (r.ok) S.returnTo = back;
  };
};

// Confirm card (PRD section 4, step 3): only Confirm saves.
screens.confirm = async (el) => {
  const pr = S.proposal;
  if (!pr) { location.hash = '#home'; return; }
  const s = pr.summary;
  const used = () => { if (pr.from_chat && S.chat[pr.chat_index]) S.chat[pr.chat_index].proposal = null; };
  el.innerHTML = `
    <h1>${esc(ACTION_TITLE[pr.action] || 'Confirm')}</h1>
    <section class="card" aria-label="Change to confirm">
      <div class="confirm-amount">$${esc(s.amount)}</div>
      <div class="row"><span class="muted">${pr.action === 'skip_this_pull' ? 'Skipped date' : pr.action === 'pause' ? 'Restarts on' : 'Date'}</span><strong>${pretty(s.date)}</strong></div>
      <p>${esc(s.text)}</p>
    </section>
    <p class="muted small">Nothing changes until you tap Confirm.</p>
    <div id="err"></div>
    <button class="btn primary" id="yes">Confirm</button>
    <button class="btn" id="no">Not right</button>`;
  $('#yes').onclick = async () => {
    $('#yes').disabled = true;
    const r = await api('/api/confirm', { proposal_id: pr.proposal_id });
    if (!r.ok) { $('#err').innerHTML = ruleError(r); $('#yes').disabled = false; return; }
    S.proposal = null;
    used();
    if (pr.from_chat) S.chat.push({ role: 'system', text: `Saved: ${s.text}` });
    toast('Saved.');
    location.hash = '#home';
  };
  $('#no').onclick = async () => {
    await api('/api/reject', { proposal_id: pr.proposal_id });
    S.proposal = null;
    used();
    if (pr.from_chat) S.chat.push({ role: 'system', text: 'Nothing was changed. Tell me what you would like instead, or use the buttons below.', buttons: true });
    toast('Nothing changed.');
    location.hash = S.returnTo || '#home';
  };
};

// Deposit Assistant chat. Claude is connected on the server in step 4; until then the fallback shows.
screens.assistant = async (el) => {
  const [d, ai] = await Promise.all([loadState(), api('/api/ai')]);
  const mode = S.scenario === 'recovery' ? 'recovery' : 'pre_pull';
  el.innerHTML = `
    <h1>Deposit Assistant</h1>
    ${ai.mode === 'demo' ? '<p class="small"><span class="team-badge" style="background:#6b6f7b">Demo assistant</span> Scripted answers, no AI.</p>' : ''}
    <p class="muted small">${mode === 'recovery' ? 'About the deposit that did not go through.' : 'About your next deposit.'} The assistant suggests; nothing changes until you confirm.</p>
    <div class="chat" id="chat" aria-live="polite"></div>
    <form class="composer" id="form">
      <textarea id="msg" maxlength="500" placeholder="Tell me what's going on…" rows="2" aria-label="Message to the assistant" aria-describedby="count"></textarea>
      <div class="stack" style="gap:4px"><button class="btn primary" id="send" type="submit">Send</button>
      <div class="counter" id="count">0 / 500</div></div>
    </form>`;
  const chatEl = $('#chat');
  track('assistant_opened', 'assistant', { mode });

  const draw = () => {
    chatEl.innerHTML = `<div class="msg ai">Hi ${esc(d.persona.name)}. Tell me in your own words what would work for your deposit.</div>` +
      S.chat.map((m, i) => {
        if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
        if (m.role === 'system') {
          return `<div class="msg system">${esc(m.text)}${m.buttons ? fallbackButtons(i, m.support) : ''}</div>`;
        }
        return `<div class="msg ai">${esc(m.text)}
          ${m.proposal ? `<button class="btn primary" style="margin-top:8px" data-review="${i}">Review: ${esc(ACTION_TITLE[m.proposal.action])}</button>` : ''}
          ${m.handoff ? `<p class="small" style="margin-top:6px"><strong>A person will reply by ${esc(m.handoff.reply_by_text)}.</strong></p>` : ''}
          ${m.buttons ? fallbackButtons(i, false) : ''}
          <div class="rate" role="group" aria-label="Rate this answer">Rate:
            ${['useful', 'wrong', 'confusing'].map((r) => `<button data-rate="${i}" data-v="${r}" aria-pressed="${m.rating === r}">${r}</button>`).join('')}
          </div></div>`;
      }).join('');
    chatEl.querySelectorAll('[data-rate]').forEach((b) => b.onclick = async () => {
      const m = S.chat[b.dataset.rate];
      m.rating = b.dataset.v;
      await api('/api/rate', { persona: S.persona, message_id: m.id, rating: m.rating });
      draw();
    });
    chatEl.querySelectorAll('[data-review]').forEach((b) => b.onclick = () => {
      S.proposal = { ...S.chat[b.dataset.review].proposal, from_chat: true, chat_index: Number(b.dataset.review) };
      S.returnTo = '#assistant';
      location.hash = '#confirm';
    });
    chatEl.querySelectorAll('[data-fb]').forEach((b) => b.onclick = async () => {
      const what = b.dataset.fb;
      if (what === 'lower') location.hash = '#lower';
      if (what === 'support') location.hash = '#support';
      if (what === 'skip') {
        const r = await propose('skip_this_pull', {}, 'button', null);
        if (!r.ok) { S.chat.push({ role: 'system', text: r.error }); draw(); }
      }
    });
    chatEl.lastElementChild && chatEl.lastElementChild.scrollIntoView({ block: 'end' });
  };

  // PRD section 8: buttons that work without the AI (+ Contact support when it is down).
  const fallbackButtons = (i, support) => `
    <div class="stack" style="margin-top:8px">
      ${d.plan.status === 'active' ? `<button class="btn" data-fb="lower">Lower this pull</button>
      <button class="btn" data-fb="skip">Skip this pull</button>` : ''}
      ${support ? '<button class="btn" data-fb="support">Contact support</button>' : ''}
    </div>`;

  $('#msg').oninput = (e) => { $('#count').textContent = `${e.target.value.length} / 500`; };
  $('#msg').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#form').requestSubmit(); } };
  $('#form').onsubmit = async (e) => {
    e.preventDefault();
    const text = $('#msg').value.trim().slice(0, 500);
    if (!text) return;
    $('#msg').value = ''; $('#count').textContent = '0 / 500';
    S.lastCustomerText = text;
    S.chat.push({ role: 'user', text });
    const thinking = { role: 'system', text: '…' };
    S.chat.push(thinking); draw();
    const slow = setTimeout(() => { thinking.text = 'Still thinking…'; draw(); }, 3000);
    $('#send').disabled = true;
    const history = S.chat.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'ai' ? 'assistant' : 'user', text: m.text }));
    const r = await api('/api/assistant', { ...ctx(), message: text, history: history.slice(0, -1) });
    clearTimeout(slow);
    S.chat.splice(S.chat.indexOf(thinking), 1);
    $('#send').disabled = false;
    if (!r.ok || !r.reply) {
      const timeout = r.error === 'timeout';
      S.chat.push({
        role: 'system', buttons: true, support: !timeout,
        text: timeout ? 'This is taking too long. You can still change this deposit here:' : 'The assistant is not available right now. You can still change this deposit here, or contact support.',
      });
    } else {
      S.chat.push({ role: 'ai', id: r.message_id, text: r.reply, proposal: r.proposal || null, handoff: r.handoff || null, buttons: Boolean(r.fallback_buttons) });
      if (r.rule_error) S.chat.push({ role: 'system', text: r.rule_error, buttons: true });
    }
    draw();
  };
  draw();
};

// Contact support: hand-off without an AI draft (PRD section 8 fallback).
screens.support = async (el) => {
  el.innerHTML = `
    <h1>Contact support</h1>
    <p class="muted">A person from Vaulta support will read this and reply.</p>
    <div><label for="txt">Your message</label>
      <textarea id="txt" maxlength="500">${esc(S.lastCustomerText)}</textarea></div>
    <div id="err"></div>
    <button class="btn primary" id="send">Send to support</button>`;
  $('#send').onclick = async () => {
    const text = $('#txt').value.trim();
    if (!text) { $('#err').innerHTML = '<p class="error" role="alert">Please write a message.</p>'; return; }
    $('#send').disabled = true;
    const r = await api('/api/handoffs', { ...ctx(), customer_message: text, reason: 'contact_support' });
    if (!r.ok) { $('#err').innerHTML = ruleError(r); $('#send').disabled = false; return; }
    el.innerHTML = `
      <h1>Sent to support</h1>
      <div class="banner ok"><p><strong>A person will reply by ${esc(r.reply_by_text)}.</strong></p></div>
      <p class="muted small">Your deposit is unchanged unless you confirmed a change.</p>
      <a class="btn" href="#home">Back to home</a>`;
  };
};

// ---------- Team view ----------
screens.inbox = async (el) => {
  const { handoffs } = await api('/api/handoffs');
  el.innerHTML = `
    <span class="team-badge">Team view</span>
    <h1>Support inbox</h1>
    <p class="muted small">Open cases first, oldest first. Claude's tag and draft are suggestions: approve, or edit and send.</p>
    ${handoffs.length ? '' : '<p class="muted">No hand-offs yet.</p>'}
    ${handoffs.map((h) => `
      <section class="card case" data-id="${h.id}" aria-label="Case ${h.id}">
        <div class="row"><strong>#${h.id} · ${esc(h.persona_name)}</strong><span class="muted small">${esc(h.created_at)} UTC</span></div>
        <p class="muted small">${esc(SCENARIO_LABEL[h.scenario] || h.scenario)} · reason: ${esc(h.reason)}${h.tag_suggested ? ` · suggested tag <span class="tag">${esc(h.tag_suggested)}</span>` : ''}</p>
        <p>“${esc(h.customer_message)}”</p>
        ${h.status === 'sent' ? `
          <p class="status-sent">Sent · tag ${esc(h.tag_final)}${h.tag_final !== h.tag_suggested || h.final_text !== (h.draft || '') ? ' · edited' : ' · approved as drafted'}</p>
          <p class="muted">${esc(h.final_text)}</p>` : `
          <div><label for="tag-${h.id}">Tag</label>
            <select id="tag-${h.id}">
              <option value="">Choose…</option>
              ${['U1', 'U4', 'other'].map((t) => `<option ${t === h.tag_suggested ? 'selected' : ''}>${t}</option>`).join('')}
            </select></div>
          <div><label for="txt-${h.id}">Reply</label>
            <textarea id="txt-${h.id}" placeholder="${h.draft ? '' : 'No draft. Write the reply.'}">${esc(h.draft || '')}</textarea></div>
          <div class="err"></div>
          <button class="btn primary send">${h.draft ? 'Approve and send' : 'Send reply'}</button>`}
      </section>`).join('')}`;
  el.querySelectorAll('.case').forEach((c) => {
    const btn = c.querySelector('.send');
    if (!btn) return;
    const h = handoffs.find((x) => String(x.id) === c.dataset.id);
    const tagEl = c.querySelector('select');
    const txtEl = c.querySelector('textarea');
    const relabel = () => {
      if (!h.draft) return;
      btn.textContent = txtEl.value === h.draft && tagEl.value === (h.tag_suggested || '') ? 'Approve and send' : 'Send edited reply';
    };
    tagEl.onchange = relabel; txtEl.oninput = relabel;
    btn.onclick = async () => {
      const r = await api(`/api/handoffs/${h.id}/send`, { tag: tagEl.value, text: txtEl.value });
      if (!r.ok) { c.querySelector('.err').innerHTML = `<p class="error" role="alert">${esc(r.error)}</p>`; return; }
      toast(r.edited ? 'Edited reply sent.' : 'Draft approved and sent.');
      render();
    };
  });
};

// Demo controls: make the demo assistant slow, down or broken to show the PRD section 8 fallbacks.
screens.demo = async (el) => {
  const ai = await api('/api/ai');
  const LABEL = {
    normal: ['Working', 'Scripted answers.'],
    slow: ['Slow (over 8 seconds)', '"Still thinking…", then the buttons. Logs assistant_error: timeout.'],
    down: ['Down', '"The assistant is not available right now" + buttons + Contact support.'],
    broken: ['Broken answer', 'Bad JSON from the assistant. Same fallback as down.'],
  };
  el.innerHTML = `
    <span class="team-badge">Team view</span>
    <h1>Demo controls</h1>
    <p class="muted small">${ai.mode === 'demo'
    ? 'The assistant runs in demo mode: scripted answers on the server, no AI and no network call. The business rules, phrase check, confirm card and hand-offs work the same way.'
    : 'The assistant runs on Claude. These controls work only in demo mode.'}</p>
    ${ai.mode === 'demo' ? `
    <section class="stack" aria-labelledby="beh">
      <h2 id="beh">Assistant behavior</h2>
      <div class="choice-list">
        ${ai.behaviors.map((b) => `
          <button class="choice" data-b="${b}" aria-pressed="${b === ai.behavior}">
            <div><div class="name">${esc(LABEL[b][0])}</div><div class="muted small">${esc(LABEL[b][1])}</div></div>
          </button>`).join('')}
      </div>
      <p class="muted small">Reset on the start screen sets it back to Working.</p>
    </section>` : ''}`;
  el.querySelectorAll('[data-b]').forEach((b) => b.onclick = async () => {
    await api('/api/ai/behavior', { behavior: b.dataset.b });
    toast(`Assistant: ${LABEL[b.dataset.b][0]}`);
    render();
  });
};

screens.events = async (el) => {
  const { events } = await api('/api/events');
  el.innerHTML = `
    <span class="team-badge">Team view</span>
    <h1>Events</h1>
    <p class="muted small">Every saved event, newest first. Download before the host resets storage.</p>
    <div class="chips">
      ${['events', 'plans', 'plan_changes', 'handoffs', 'ai_ratings'].map((n) => `<a class="chip" href="/api/export/${n}.csv" download>Download ${n.replace('_', ' ')} CSV</a>`).join('')}
    </div>
    ${events.length ? `
      <table class="events">
        <thead><tr><th>Time (UTC)</th><th>Event</th><th>Persona · screen</th><th>Properties</th></tr></thead>
        <tbody>${events.map((e) => `
          <tr><td>${esc(e.created_at.replace('T', ' ').slice(0, 19))}</td><td>${esc(e.name)}</td>
          <td>${esc(e.persona_id || '')}${e.screen ? ` · ${esc(e.screen)}` : ''}</td><td><code>${esc(e.properties || '')}</code></td></tr>`).join('')}
        </tbody>
      </table>` : '<p class="muted">No events yet.</p>'}`;
};

// ---------- router ----------
const NEEDS_PERSONA = ['home', 'warning', 'recovery', 'lower', 'confirm', 'assistant', 'support'];
const TOP_LEVEL = ['start', 'home'];

async function render() {
  const name = (location.hash || '#start').slice(1) || 'start';
  const screen = screens[name] ? name : 'start';
  if (NEEDS_PERSONA.includes(screen) && !(S.persona && S.scenario)) { location.hash = '#start'; return; }
  $('#back').hidden = TOP_LEVEL.includes(screen);
  $('#menu').hidden = true;
  $('#menu-btn').setAttribute('aria-expanded', 'false');
  const el = $('#screen');
  el.innerHTML = '<p class="muted">Loading…</p>';
  try {
    await screens[screen](el);
  } catch (err) {
    el.innerHTML = `<p class="error" role="alert">Could not load this screen. Is the server running?</p>`;
    console.error(err);
  }
  el.focus({ preventScroll: true });
  el.scrollTop = 0;
}

$('#back').onclick = () => { location.hash = S.persona ? '#home' : '#start'; };
$('#menu-btn').onclick = () => {
  const m = $('#menu');
  m.hidden = !m.hidden;
  $('#menu-btn').setAttribute('aria-expanded', String(!m.hidden));
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-wrap')) { $('#menu').hidden = true; $('#menu-btn').setAttribute('aria-expanded', 'false'); }
});
window.addEventListener('hashchange', render);
if (!location.hash) location.hash = S.persona ? '#home' : '#start';
render();
