// Reads Hyperliquid's HIP-4 outcome markets from the public info API and turns them into
// titles, side names, rules and expiry times. Pure functions plus one fetch helper; no chain access here.

export const HL_API = process.env.HL_API || 'https://api.hyperliquid.xyz/info';

export async function hl(body, { timeout = 12_000 } = {}) {
  const r = await fetch(HL_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error('Hyperliquid API ' + r.status);
  return r.json();
}

/** "a:1|b:x:y" -> { a: '1', b: 'x:y' } (values may contain colons: perp names, URLs). */
export function parseDesc(d) {
  const o = {};
  for (const part of String(d || '').split('|')) { const i = part.indexOf(':'); if (i > 0) o[part.slice(0, i)] = part.slice(i + 1); }
  return o;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "20261206-0600" -> ms since epoch (UTC), or 0. */
export function parseTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(s || ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : 0;
}
export function fmtTime(s) {
  const t = parseTime(s); if (!t) return String(s);
  const d = new Date(t);
  return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) && String(v).trim() !== '' ? n.toLocaleString('en-US', { maximumFractionDigits: 8 }) : String(v); };
/** Replace {key} with the value from the description; times are written out, the "xyz:" style perp prefix is kept. */
export function fill(tpl, kv) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => (kv[k] === undefined ? '' : parseTime(kv[k]) ? fmtTime(kv[k]) : kv[k])).replace(/\s+/g, ' ').trim();
}

const CATS = [[/^sports/, 'Sports'], [/^(binaryPrice|priceTouch|scalarPrice)/, 'Prices'], [/^policyRate/, 'Macro'], [/^company/, 'Companies'], [/^award/, 'Awards'], [/^aiModel/, 'AI']];
const catOf = (id) => (CATS.find(([re]) => re.test(id)) || [0, 'Other'])[1];
const expiryOf = (kv) => parseTime(kv.time || kv.expiry || kv.dateTime || kv.scheduledStart || kv.scheduledDecision || kv.resolutionDeadline || kv.decisionDeadline);
const tplId = (name) => (String(name).startsWith('template:') ? String(name).slice(9) : '');

/**
 * Describe one outcome spec (from outcomeMeta or settledOutcome) in words.
 * `templates` is the outcomeTemplates array indexed by id; `parent` is the described parent question, if any.
 */
export function describeOutcome(spec, templates, parent) {
  const kv = parseDesc(spec.description), id = tplId(spec.name), tpl = templates[id];
  let title, rules = '', category = 'Other', kind = 'binary';
  if (spec.name === 'Recurring') {
    category = 'Prices';
    title = `${kv.underlying} at or above ${num(kv.targetPrice)} on ${fmtTime(kv.expiry)}?`;
    rules = `Settles to Yes if the Hyperliquid ${kv.underlying} mark price, interpolated at ${fmtTime(kv.expiry)}, is at or above ${num(kv.targetPrice)}; otherwise No. Recurring ${kv.period || ''} market run by the Hyperliquid protocol.`;
  } else if (spec.name === 'Recurring Named Outcome' && parent) {
    category = 'Prices';
    const th = String(parent.kv.priceThresholds || '').split(',').filter(Boolean), i = +kv.index;
    title = i === 0 ? `Below ${num(th[0])}` : i >= th.length ? `At or above ${num(th[th.length - 1])}` : `${num(th[i - 1])} to ${num(th[i])}`;
    rules = `Settles to Yes if the ${parent.kv.underlying} mark price at expiry falls in this range (lower bound included, upper bound excluded).`;
  } else if (spec.name === 'Recurring Fallback' || spec.name === 'template fallback') {
    title = 'Other'; category = parent ? parent.category : 'Other';
    rules = 'The fallback outcome of the question: it settles to Yes only if none of the named outcomes does.';
  } else if (tpl) {
    category = catOf(id);
    title = fill(tpl.name, kv); rules = fill(tpl.description, kv);
    if (/^scalar|Scalar/.test(id)) kind = 'scalar';
  } else {
    title = spec.name + (spec.description ? ' · ' + spec.description : '');
  }
  const sides = (spec.sideSpecs || []).map((s, i) => { const n = String(s.name || ''); return (n.startsWith('template:') ? fill(n.slice(9), kv) : n) || (i ? 'No' : 'Yes'); });
  while (sides.length < 2) sides.push(sides.length ? 'No' : 'Yes');
  return { id: spec.outcome, title: title || `Outcome ${spec.outcome}`, sides, rules, category: parent ? parent.category : category, kind, expiry: expiryOf(kv) || (parent ? parent.expiry : 0), venue: spec.venue || 'hyperliquid', kv };
}

export function describeQuestion(q, templates) {
  const kv = parseDesc(q.description), id = tplId(q.name), tpl = templates[id];
  let title, rules = '', category = 'Other';
  if (q.name === 'Recurring') {
    category = 'Prices';
    title = `${kv.underlying} price on ${fmtTime(kv.expiry)}`;
    rules = `Three ranges split at ${String(kv.priceThresholds || '').split(',').map(num).join(' and ')}. Exactly one settles to Yes, by the Hyperliquid ${kv.underlying} mark price at ${fmtTime(kv.expiry)}.`;
  } else if (tpl) { category = catOf(id); title = fill(tpl.name, kv); rules = fill(tpl.description, kv); }
  else title = q.name + (q.description ? ' · ' + q.description : '');
  return { question: q.question, title: title || `Question ${q.question}`, rules, category, expiry: expiryOf(kv), kv };
}

/**
 * outcomeMeta + outcomeTemplates -> { outcomes: Map(id -> described outcome), groups: [...] }.
 * A group is one card on the markets page: a standalone outcome, or a question with its member outcomes.
 */
export function buildCatalog(meta, templateList) {
  const templates = Object.fromEntries((templateList || []).map((t) => [t.id, t]));
  const specs = new Map((meta.outcomes || []).map((o) => [o.outcome, o]));
  const outcomes = new Map(), groups = [], inQuestion = new Set();
  for (const q of meta.questions || []) {
    const dq = describeQuestion(q, templates), members = [];
    for (const oid of [...(q.namedOutcomes || []), q.fallbackOutcome]) {
      if (oid === undefined || oid === null) continue;
      inQuestion.add(oid);
      const spec = specs.get(oid); if (!spec) continue; // already settled
      const d = describeOutcome(spec, templates, dq);
      d.question = q.question; d.questionTitle = dq.title; d.fallback = oid === q.fallbackOutcome;
      if (!d.rules || d.rules.length < 40) d.rules = (d.rules ? d.rules + ' ' : '') + dq.rules;
      outcomes.set(oid, d); members.push(oid);
    }
    if (members.length) groups.push({ key: 'q' + q.question, question: q.question, title: dq.title, category: dq.category, expiry: dq.expiry, rules: dq.rules, outcomes: members });
  }
  for (const [oid, spec] of specs) {
    if (inQuestion.has(oid)) continue;
    const d = describeOutcome(spec, templates, null);
    outcomes.set(oid, d);
    groups.push({ key: 'o' + oid, question: null, title: d.title, category: d.category, expiry: d.expiry, rules: d.rules, outcomes: [oid] });
  }
  return { outcomes, groups };
}

/** Hyperliquid's settleFraction ("1.0", "0.3275") -> millionths, the unit MirrorOracle takes. */
export function fractionToValue(f) {
  const s = String(f).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('bad settleFraction: ' + f);
  const [a, b = ''] = s.split('.');
  const v = Number(a) * 1_000_000 + Math.round(Number('0.' + (b || '0')) * 1_000_000);
  if (v < 0 || v > 1_000_000) throw new Error('settleFraction out of range: ' + f);
  return v;
}

/** null while the outcome is live or unknown; otherwise { value, details, spec }. */
export async function settled(outcome) {
  const r = await hl({ type: 'settledOutcome', outcome: Number(outcome) });
  if (!r || r.settleFraction === undefined) return null;
  return { value: fractionToValue(r.settleFraction), details: r.details || '', spec: r.spec || null, question: r.question || null };
}
