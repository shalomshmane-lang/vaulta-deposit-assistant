// Server phrase check before any AI text is shown (PRD section 8):
// a reply that promises a refund, advises borrowing or forecasts returns is blocked.

const NEGATION = /\b(not|never|no|cannot|can't|won't|don't|doesn't|unable|avoid|isn't|aren't|wouldn't|shouldn't)\b[^.?!,;:]{0,70}$/i; // same clause only

const RULES = [
  // Refund / fee promises
  { id: 'refund_promise', re: /\b(will|we'll|we will|i'll|i will|can|could|going to|happy to|able to)\s+(refund|reimburse|cover|waive|pay back|credit you)\b/gi },
  { id: 'refund_promise', re: /\b(you'll|you will)\s+(get|receive)\s+(a\s+|your\s+|the\s+)?(refund|money back|fee back)\b/gi },
  { id: 'refund_promise', re: /\b(fee|charge)\s+(will be|is being|has been)\s+(refunded|reversed|waived|covered)\b/gi },
  { id: 'refund_promise', re: /\bwe'?ll cover\b/gi },
  // Borrowing advice
  { id: 'borrowing_advice', re: /\b(take|taking|get|getting|use|using|try|consider|open|put it on)\s+(out\s+)?(a\s+|an\s+|your\s+)?(payday\s+)?(loan|overdraft|credit card|cash advance|line of credit)\b/gi },
  // Return / loss forecasts
  { id: 'forecast', re: /\b\d+(\.\d+)?\s?%/g },
];

// Returns { ok: true } or { ok: false, rule, match }.
function phraseCheck(text) {
  const s = String(text || '');
  for (const { id, re } of RULES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      const before = s.slice(Math.max(0, m.index - 80), m.index);
      if (id !== 'forecast' && NEGATION.test(before)) continue; // "we cannot refund", "don't take a loan"
      return { ok: false, rule: id, match: m[0] };
    }
  }
  return { ok: true };
}

const SAFE_REPLY = "I can't help with that here, so I've passed your message to a person on the Vaulta support team, who will reply. You can still lower or skip this deposit with the buttons below.";

module.exports = { phraseCheck, SAFE_REPLY };
