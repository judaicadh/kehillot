import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import '../assets/js/connections-core.js';
import { mergeSpans, spansText } from '../scripts/connections.mjs';
const C = globalThis.KehillotConnections;
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));

assert.deepEqual(mergeSpans([[1854, 1900], [1874, 1874], [1846, 1850]]), [[1846, 1850], [1854, 1900]]);
assert.equal(spansText([[1878, 1878], [1879, 1879], [1861, 1861]]), '1861, 1878–1879');

const raw = await json('dist/data/connections.json'), ix = C.createIndex(raw);
const people = await json('data/people.json'), readers = Object.fromEntries(await Promise.all(['occident', 'israelite', 'jewish-messenger', 'weekly-gleaner'].map(async (p) => [p, await json(`data/readership/${p}.json`)])));
assert.equal(ix.byKey.size, ix.nodes.length, 'Record keys must be unique');

// Every recorded role is represented once per person and organization, and every sourced link is cited.
const roles = new Set(people.flatMap((p) => p.roles.map((r) => `${p.id}|${r.org}`)));
assert.equal(ix.edges.filter((e) => ['office', 'editor'].includes(e.k)).length, roles.size);
for (const e of ix.edges) {
  assert(C.KINDS[e.k], `Unknown kind ${e.k}`);
  assert(e.fwd && e.rev && e.s !== e.t);
  if (e.k !== 'served') assert(e.cites.length, `Uncited ${e.k}: ${ix.nodes[e.s].key} → ${ix.nodes[e.t].key}`);
  if (e.k === 'match') assert(e.status === 'unverified' && /identity not confirmed/.test(e.note));
  if (e.k === 'served') assert.equal(e.status, 'inferred');
}

// Each possible match must be an exact name and entry in the source list.
const { matches } = await json('dist/data/possible-subscriber-matches.json');
const fold = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
for (const m of matches) {
  const row = readers[m.newspaper].subs.find((s) => s[4] === m.entry);
  assert(row && row[3] === 'I' && fold(row[0]) === fold(m.name), `Unsupported match ${m.person}/${m.entry}`);
}
assert.equal(new Set(matches.map((m) => m.person + m.newspaper)).size, ix.edges.filter((e) => e.k === 'match').length);

// Links resolve.
const files = new Set([...raw.nodes.map((n) => n[4]), ...raw.cites.map((c) => c[1])].filter((h) => !/^https?:/.test(h)));
const list = [...files];
for (let i = 0; i < list.length; i += 200) await Promise.all(list.slice(i, i + 200).map((h) => stat(`dist/${h}index.html`)));

// Filters: a decade keeps overlapping spans, and undated links only on request.
const wise = ix.byKey.get('person/isaac-mayer-wise'), all = new Set(Object.keys(C.KINDS));
const near = (f) => [...C.neighbours(ix, wise, { kinds: all, ...f }).keys()].map((i) => ix.nodes[i].key);
assert(near({ from: 1840, to: 1840, undated: false }).includes('congregation/beth-el-alb'));
assert(!near({ from: 1870, to: 1870, undated: false }).includes('congregation/beth-el-alb'));
assert(!near({ from: 1870, to: 1870, undated: false }).includes('place/albany') && near({ from: 1870, to: 1870, undated: true }).includes('place/albany'));

// The graph never exceeds its limit, and lookups are fast.
const start = performance.now();
for (const n of ix.nodes) assert(C.subgraph(ix, [n.i], { hops: 2, limit: 60 }).nodes.length <= 60);
const mean = (performance.now() - start) / ix.nodes.length;
assert(mean < 10, `Two-step lookups average ${mean.toFixed(2)} ms`);

// Pages print the whole list, and the network page draws nothing until asked.
for (const [page, key] of [['person/isaac-mayer-wise', 'person/isaac-mayer-wise'], ['city/sonora', 'place/sonora'], ['place/new-york', 'place/new-york'], ['periodical/occident', 'periodical/occident']]) {
  const html = await readFile(`dist/${page}/index.html`, 'utf8'), printed = html.slice(html.indexOf('id="connections"'));
  for (const i of C.neighbours(ix, ix.byKey.get(key)).keys()) assert(printed.includes(`data-key="${C.esc(ix.nodes[i].key)}"`), `${page} omits ${ix.nodes[i].key}`);
  assert.equal(html.match(/id="connections"/g).length, 1);
}
const network = await readFile('dist/network/index.html', 'utf8');
assert.match(network, /<div id="net-work" hidden>/);
for (const p of raw.presets) assert(network.includes(`data-view="${p.id}"`) && p.seeds.length > 1);
const entry = matches[0], profile = await readFile(`dist/person/subscriber-${entry.newspaper}-${entry.entry}/index.html`, 'utf8');
assert.match(profile, /id="connections"[\s\S]*Subscriber to/);
console.log(`Verified ${ix.edges.length} connections between ${ix.nodes.length} records, their sources, filters and lists (two-step lookup ${mean.toFixed(2)} ms).`);
