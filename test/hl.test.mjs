// Unit checks for the Hyperliquid reader, run against a saved copy of the real outcomeMeta and outcomeTemplates.
import { readFileSync } from 'node:fs';
import { buildCatalog, parseDesc, parseTime, fmtTime, fill, fractionToValue, describeOutcome } from '../server/hl.js';
let n = 0; const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } n++; };
const meta = JSON.parse(readFileSync(new URL('./fixture-outcomeMeta.json', import.meta.url))), tpl = JSON.parse(readFileSync(new URL('./fixture-templates.json', import.meta.url)));
const kv = parseDesc('perp:xyz:XYZ100|feed:https://data.chain.link/x|seconds:90|time:20261211-2100');
ok(kv.perp === 'xyz:XYZ100' && kv.feed === 'https://data.chain.link/x' && kv.seconds === '90', 'parseDesc keeps colons in values');
ok(parseTime('20261206-0600') === Date.UTC(2026, 11, 6, 6, 0) && parseTime('nope') === 0, 'parseTime');
ok(fmtTime('20261206-0600') === 'Dec 6, 2026 06:00 UTC', 'fmtTime');
ok(fill('{a} v {b} at {time}', { a: 'X', b: 'Y', time: '20270101-0000' }) === 'X v Y at Jan 1, 2027 00:00 UTC', 'fill');
ok(fractionToValue('1.0') === 1_000_000 && fractionToValue('0.0') === 0 && fractionToValue('0') === 0 && fractionToValue('0.3275') === 327_500 && fractionToValue('0.000001') === 1, 'fractionToValue');
for (const bad of ['1.5', '-0.1', 'abc', '']) { let threw = false; try { fractionToValue(bad); } catch { threw = true; } ok(threw, 'fractionToValue rejects ' + JSON.stringify(bad)); }
const c = buildCatalog(meta, tpl);
ok(c.outcomes.size === meta.outcomes.length, 'every outcome is described');
ok(c.groups.reduce((a, g) => a + g.outcomes.length, 0) === c.outcomes.size, 'every outcome is in exactly one group');
ok(c.groups.filter((g) => g.question !== null).length === meta.questions.length, 'one group per question');
for (const d of c.outcomes.values()) ok(d.title && !/[{}]|undefined|NaN/.test(d.title + d.sides.join('')) && d.sides.length === 2 && d.sides[0] && d.sides[1] && d.expiry > 0, 'clean title, two sides and an expiry for outcome ' + d.id);
const rec = describeOutcome({ outcome: 1, name: 'Recurring', description: 'class:priceBinary|underlying:BTC|expiry:20260504-0600|targetPrice:78213|period:1d', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] }, {}, null);
ok(rec.title === 'BTC at or above 78,213 on May 4, 2026 06:00 UTC?' && rec.category === 'Prices' && rec.sides.join() === 'Yes,No', 'recurring binary');
const team = describeOutcome({ outcome: 2, name: 'template:sportsContestWinner', description: 'competition:NFL|participantA:Atlanta Falcons|participantB:Detroit Lions|shortNameA:ATL|shortNameB:DET|stage:Regular Season|scheduledStart:20261206-1800', sideSpecs: [{ name: 'template:{shortNameA}' }, { name: 'template:{shortNameB}' }] }, Object.fromEntries(tpl.map((t) => [t.id, t])), null);
ok(team.title === 'NFL Regular Season: Atlanta Falcons v Detroit Lions' && team.sides.join() === 'ATL,DET' && team.category === 'Sports', 'template sides');
const bucket = c.groups.find((g) => g.title.startsWith('BTC price on'));
if (bucket) { const t = bucket.outcomes.map((o) => c.outcomes.get(o).title); ok(/^Below /.test(t[0]) && / to /.test(t[1]) && /^At or above /.test(t[2]) && t[3] === 'Other', 'price buckets in order: ' + t.join(' | ')); }
console.log(`hl: ${n} checks passed`);
