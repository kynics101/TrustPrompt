#!/usr/bin/env node
/**
 * test-dataset.js - runs every prompt of a test workbook through the real scan pipeline (TrustScanner.scan) in Node and
 * fills in the tester columns: Actual badge, Findings CORRECT, Findings SPURIOUS, Scan time (ms), Console finding.
 *
 *   node test-dataset.js [workbook.xlsx] [--runs N] [--fail] [--out results.xlsx]
 *
 * Default workbook: test-data/path c-test.xlsx. Output: test-data/<name>.results.xlsx (+ .csv). The input is never modified.
 * Scripts load in the same order as trust-worker.js, in one shared context, so results match the extension's worker.
 * Scan time is measured in Node/V8 (no worker messaging, no DOM): good for comparing runs, not an exact browser figure.
 * Columns are located by header name, so adding or reordering columns in the workbook does not break the runner.
 */
'use strict';
const fs = require('fs'), vm = require('vm'), path = require('path');
const XLSX = require('xlsx');
const { performance } = require('perf_hooks');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--runs', '--out'].includes(argv[i - 1])));
const R = __dirname + path.sep;
const inFile = path.resolve(positional[0] || 'test-data/path c-test.xlsx');
const outFile = path.resolve(opt('--out', inFile.replace(/\.xlsx$/i, '.results.xlsx')));
const RUNS = Math.max(1, parseInt(opt('--runs', '1'), 10) || 1);

// ── Load the engine ──────────────────────────────────────────────────────────
let captured = [];
const cap = (...a) => { captured.push(a.map(x => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch (_) { return String(x); } })()).join(' ')); };
// Scripts run in Node's main context, not a vm sandbox: global lookups in a vm.createContext sandbox are several times slower,
// which made scan times about 5x too high compared with the browser. window/self alias the global object, as in the worker.
console.log = console.info = console.debug = console.warn = console.error = cap;
global.self = global.window = global;
global.document = { title: 't' };
const sandbox = global;
const FILES = ['lib/validator.min.js', 'lib/compromise.min.js', 'ph-address-db.js', 'terms-identity.js', 'normalizer.js', 'patterns.js',
  'terms-medical.js', 'terms-financial.js', 'terms-organizations.js', 'terms-occupations.js', 'terms-names.js', 'terms-names-extra.js',
  'context-attribution.js', 'gazetteer.js', 'organization-loader.js', 'organization-detector-enhanced.js', 'linguistic-detector.js',
  'validator-wrapper.js', 'scanner.js'];
for (const f of FILES) vm.runInThisContext(fs.readFileSync(R + f, 'utf8'), { filename: f });
const scan = (t) => TrustScanner.scan(t);
const log = (...a) => process.stdout.write(a.join(' ') + '\n');

// ── Helpers ──────────────────────────────────────────────────────────────────
const BADGE = { none: 'No Detected Risk', low: 'Low', moderate: 'Moderate', medium: 'Moderate', high: 'High' };
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
function same(a, b) { a = norm(a); b = norm(b); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); }
function kindOf(id) {
  if (id === 'nlp_person_name') return 'NAME';
  if (id === 'nlp_organization') return 'AFFIL';
  if (id === 'nlp_job_title') return 'JOB';
  if (/^gazetteer_/.test(id)) return 'CONTEXT';
  return 'OTHER';
}
function parseExpected(s) {
  if (!s || /^none$/i.test(String(s).trim())) return [];
  return String(s).split('|').map(p => p.trim()).filter(Boolean).map(p => {
    const m = p.match(/^(NAME|AFFIL|CONTEXT)(?:\s*\(([^)]*)\))?\s*:\s*(.+)$/i);
    return m ? { kind: m[1].toUpperCase(), cat: (m[2] || '').toLowerCase(), text: m[3].trim() } : { kind: 'OTHER', cat: '', text: p };
  });
}
const parseTolerated = (s) => (!s || s === '—') ? [] : String(s).split(/[;|]/).map(x => x.trim()).filter(Boolean);

function grade(row, result) {
  const expected = parseExpected(row.expected), tolerated = parseTolerated(row.tolerated);
  const findings = (result.findings || []).map(f => ({ id: f.patternId, kind: kindOf(f.patternId), text: f.rawMatch }));
  const used = new Set(); let correct = 0;
  for (const e of expected) {
    const i = findings.findIndex((f, k) => !used.has(k) && (f.kind === e.kind || (e.kind === 'OTHER')) && same(f.text, e.text));
    if (i >= 0) { used.add(i); correct++; }
  }
  // Spurious: a finding of a scored kind that matches no expected item and is not tolerated.
  // Context terms that share a category with an expected context item (e.g. "diagnosed" next to "hypertension") are not counted.
  const expCtx = new Set(expected.filter(e => e.kind === 'CONTEXT').map(e => e.cat));
  let spurious = 0; const spuriousList = [], extraList = [];
  findings.forEach((f, k) => {
    if (used.has(k)) return;
    const label = f.id + ':' + f.text;
    if (tolerated.some(t => same(f.text, t))) return;
    if (f.kind === 'JOB' || f.kind === 'OTHER') { extraList.push(label); return; }
    if (f.kind === 'CONTEXT') {
      const cat = f.id.replace(/^gazetteer_/, '').toLowerCase();
      if (expCtx.has(cat)) { extraList.push(label); return; }
      // a context term only counts when it would have affected the prompt, i.e. there is some other finding to attach to
    }
    if (expected.some(e => e.kind === f.kind && same(f.text, e.text))) return; // duplicate of a matched item
    spurious++; spuriousList.push(label);
  });
  return { correct, spurious, spuriousList, extraList, findings };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };

// ── Read workbook ────────────────────────────────────────────────────────────
const wb = XLSX.readFile(inFile);
const rows = [];
for (const sn of wb.SheetNames) {
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: '' });
  const h = aoa.findIndex(r => r.includes('ID') && r.includes('Prompt Text'));
  if (h < 0) continue;
  const col = (name) => aoa[h].findIndex(c => String(c).trim().toLowerCase().startsWith(name.toLowerCase()));
  const C = { id: col('ID'), prompt: col('Prompt Text'), gt: col('Ground Truth'), risk: col('Expected Final Risk'), exp: col('Expected findings (scored)'),
    tol: col('Tolerated'), badge: col('Actual badge'), ok: col('Findings CORRECT'), bad: col('Findings SPURIOUS'), ms: col('Scan time') };
  for (const r of aoa.slice(h + 1)) {
    if (!r[C.id] || !r[C.prompt]) continue;
    rows.push({ sheet: sn, id: r[C.id], prompt: String(r[C.prompt]), gt: r[C.gt], expectedRisk: r[C.risk], expected: r[C.exp], tolerated: r[C.tol],
      manual: { badge: r[C.badge], correct: r[C.ok], spurious: r[C.bad], ms: r[C.ms] } });
  }
}
if (!rows.length) { process.stderr.write('No test rows found in ' + inFile + '\n'); process.exit(1); }

// ── Run ──────────────────────────────────────────────────────────────────────
(async () => {
  for (const w of ['warm up: Maria Santos works at Acme Corp.', 'Dr. Reyes diagnosed my diabetes at the hospital.', 'plan a trip to Florence next week']) await scan(w);   // first scans pay the one-time load and JIT warm-up
  const out = [];
  for (const row of rows) {
    const times = []; let result, lines = [];
    for (let i = 0; i < RUNS; i++) {
      captured = [];
      const t0 = performance.now();
      result = await scan(row.prompt);
      times.push(performance.now() - t0);
      lines = captured;
    }
    const g = grade(row, result);
    const detail = lines.filter(l => /Findings detail:|PATH_C\] suppressed_by/.test(l) && !/Merged findings|Final findings detail/.test(l)).join('\n');
    const badge = BADGE[String(result.riskLevel).toLowerCase()] || String(result.riskLevel);
    out.push({ ...row, badge, correct: g.correct, spurious: g.spurious, spuriousList: g.spuriousList.join('; '), extraList: g.extraList.join('; '), ms: Math.round(median(times) * 10) / 10, console: detail,
      riskOk: badge === row.expectedRisk });
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  const T = out.map(o => o.ms), nOk = out.filter(o => o.riskOk).length;
  const sum = (k) => out.reduce((a, o) => a + o[k], 0);
  log(`Prompts: ${out.length}   badge matches expected: ${nOk}/${out.length}   correct findings: ${sum('correct')}   spurious findings: ${sum('spurious')}`);
  log(`Scan time ms (median of ${RUNS} run${RUNS > 1 ? 's' : ''}/prompt): avg ${(T.reduce((a, b) => a + b, 0) / T.length).toFixed(1)}  median ${median(T).toFixed(1)}  p95 ${pct(T, 95).toFixed(1)}  max ${Math.max(...T).toFixed(1)}`);
  const withManual = out.filter(o => o.manual.badge !== '');
  if (withManual.length) {
    const bd = withManual.filter(o => o.manual.badge !== o.badge), cd = withManual.filter(o => o.manual.correct !== '' && (o.manual.correct !== o.correct || o.manual.spurious !== o.spurious));
    log(`Vs your manual entries (${withManual.length} rows): badge differs ${bd.length}, correct/spurious differs ${cd.length}`);
  }
  out.filter(o => o.spurious).forEach(o => log(`  SPURIOUS ${o.id}: ${o.spuriousList}  | ${o.prompt.slice(0, 70).replace(/\s+/g, ' ')}`));
  const nx = out.filter(o => o.extraList).length;
  if (nx) log(`Rows with other unlisted detections (job titles, extra context terms; not counted as spurious): ${nx} - see that column in the results file`);
  if (flag('--fail')) out.filter(o => !o.riskOk).forEach(o => log(`  BADGE ${o.id}: expected ${o.expectedRisk}, got ${o.badge} | ${o.prompt.slice(0, 90)}`));

  const head = ['ID', 'Prompt Text', 'Ground Truth', 'Expected Final Risk', 'Expected findings (scored)', 'Actual badge', 'Badge matches?', 'Findings CORRECT (#)',
    'Findings SPURIOUS (#)', 'Spurious findings (what)', 'Other unlisted detections (not counted)', 'Scan time (ms)', 'Console finding', 'Manual: badge', 'Manual: correct', 'Manual: spurious', 'Manual: ms', 'Differs from manual?'];
  const aoa = [head, ...out.map(o => [o.id, o.prompt, o.gt, o.expectedRisk, o.expected, o.badge, o.riskOk ? 'Yes' : 'No', o.correct, o.spurious, o.spuriousList, o.extraList, o.ms, o.console,
    o.manual.badge, o.manual.correct, o.manual.spurious, o.manual.ms,
    o.manual.badge === '' ? '' : (o.manual.badge !== o.badge || o.manual.correct !== o.correct || o.manual.spurious !== o.spurious) ? 'Yes' : 'No'])];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [8, 60, 15, 18, 40, 18, 10, 10, 10, 40, 40, 10, 60, 18, 10, 10, 10, 12].map(w => ({ wch: w }));
  const nb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(nb, ws, 'Results');
  XLSX.writeFile(nb, outFile);
  try { fs.writeFileSync(outFile.replace(/\.xlsx$/i, '.csv'), XLSX.utils.sheet_to_csv(ws)); }
  catch (e) { log('Could not write the .csv (' + e.code + '): close it if it is open in an editor. The .xlsx was written.'); }
  log('Wrote ' + outFile);
})();
