// The relationship index behind every "Connections" section and the Knowledge Network.
// One edge per pair of records and kind of link; repeated observations are merged and all cited.
import { createHash } from 'node:crypto';
import '../assets/js/connections-core.js';

const { TYPES, KINDS, createIndex, listHTML, countText, neighbours, esc } = globalThis.KehillotConnections;
const CLERGY = /rabbi|minister|hazan|cha[sz]+an|reader|lecturer|shochet|shamas|preacher/i;
const yearOf = (v) => Number(String(v ?? '').slice(0, 4)) || null;

/** [[1846,1850],[1850,1854],[1870,1870]] → [[1846,1854],[1870,1870]] */
export function mergeSpans(spans) {
  const out = [];
  for (const [a, b] of spans.filter(([a]) => a).map(([a, b]) => [a, b || a]).sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
export const spansText = (spans) => mergeSpans(spans).map(([a, b]) => (a === b ? a : `${a}–${b}`)).join(', ');

export function buildConnections({ data, index, typeOfOrg, readers, readPlaces, datasetFor, surveysById, isNamedIndividual, subscriberPath, docPath, atlasEnd }) {
  const nodes = [], nodeAt = new Map(), cites = [], citeAt = new Map(), edges = new Map();
  const typeLabel = { congregation: 'Congregation', education: 'School or educational society', philanthropy: 'Benevolent society', cultural: 'Cultural society', fraternal: 'Fraternal order', hospital: 'Hospital', communal: 'Communal organization' };
  const placeName = (id) => { const p = index.place.get(id); return [p.name, p.state].filter(Boolean).join(', '); };
  const addNode = (key, type, name, sub, href, summary = '') => { nodeAt.set(key, nodes.length); nodes.push([key, type, name, sub, href, summary]); };
  const cite = (label, href) => {
    const k = label + '|' + href;
    if (!citeAt.has(k)) { citeAt.set(k, cites.length); cites.push([label, href]); }
    return citeAt.get(k);
  };
  const citeSources = (ids) => (ids || []).map((id) => cite(index.source.get(id).title.split(/[:(]/)[0].trim(), docPath('source', id)));
  const edge = (kind, s, t, extra = {}) => {
    if (!nodeAt.has(s) || !nodeAt.has(t)) throw new Error(`Connection ${kind} points to an unknown record: ${s} → ${t}`);
    const k = `${kind}|${s}|${t}`;
    if (!edges.has(k)) edges.set(k, { kind, s, t, roles: [], spans: [], cites: new Set(), notes: new Set(), open: null, weight: 1 });
    const e = edges.get(k);
    if (extra.role && !e.roles.some((r) => r.toLowerCase() === extra.role.toLowerCase())) e.roles.push(extra.role);
    e.spans.push(...(extra.spans || []));
    for (const c of extra.cites || []) e.cites.add(c);
    if (extra.note) e.notes.add(extra.note);
    if (extra.when) e.when = extra.when;
    if (extra.open) e.open = extra.open;
    if (extra.weight) e.weight = extra.weight;
    return e;
  };

  // ── records ──
  for (const p of data.person) addNode(`person/${p.id}`, 'person', p.name, p.places.map((id) => index.place.get(id).name).slice(0, 3).join(', '), docPath('person', p.id), p.description);
  for (const p of data.place) addNode(`place/${p.id}`, 'place', p.name, p.state, `city/${p.id}/`);
  for (const p of readPlaces) if (!p.own) addNode(`place/${p.cityId}`, 'place', p.name, p.state || p.country || '', `city/${p.cityId}/`, 'Locality recorded in newspaper subscriber lists.');
  for (const o of data.congregation) addNode(`congregation/${o.id}`, 'institution', o.name, `Congregation, ${index.place.get(o.place).name}`, docPath('congregation', o.id), o.note);
  for (const o of data.institution) addNode(`institution/${o.id}`, 'institution', o.name, `${typeLabel[o.category] || 'Institution'}, ${index.place.get(o.place).name}`, docPath('institution', o.id), o.description);
  for (const o of data.periodical) addNode(`periodical/${o.id}`, 'periodical', o.name, index.place.get(o.place).name, docPath('periodical', o.id), o.description);
  const org = (id) => `${typeOfOrg(id)}/${id}`;

  // ── people: offices, editorships, communities ──
  const serving = new Map();
  for (const p of data.person) {
    const me = `person/${p.id}`;
    for (const r of p.roles) {
      const paper = typeOfOrg(r.org) === 'periodical';
      const from = yearOf(r.start) || yearOf(r.documented), to = yearOf(r.end) || from;
      edge(paper ? 'editor' : 'office', me, org(r.org), {
        role: r.role, spans: from ? [[from, to]] : [], open: r.start && !r.end ? from : null,
        cites: r.survey ? [cite(`${index.source.get(r.source).title.split(/[:(]/)[0].trim()}, ${r.locator}`, `surveys/${r.survey}/`)] : r.source ? citeSources([r.source]) : citeSources(p.sources),
      });
      if (from) for (let d = Math.floor(from / 10) * 10; d <= to; d += 10) {
        const k = `${org(r.org)}|${d}`;
        serving.set(k, (serving.get(k) || new Set()).add(me));
      }
    }
    for (const id of p.places) edge('assoc', me, `place/${id}`, { cites: citeSources(p.sources) });
  }
  for (const [k, people] of serving) {
    const [where, decade] = k.split('|'), list = [...people].sort();
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++)
      edge('served', list[i], list[j], { spans: [[+decade, +decade + 9]], note: `at ${nodes[nodeAt.get(where)][2]}` });
  }

  // ── institutions and newspapers ──
  for (const [type, rows] of [['congregation', data.congregation], ['institution', data.institution], ['periodical', data.periodical]]) for (const o of rows) {
    const documented = (o.documentedYears || []).map(Number), start = o.founded ?? null, end = o.dissolved || o.ceased || null;
    // As elsewhere in the atlas, a founded institution counts as present until a recorded end.
    const spans = start != null ? [[start, end || Math.max(atlasEnd, ...documented)]] : documented.map((y) => [y, y]);
    edge('located', `${type}/${o.id}`, `place/${o.place}`, { spans, cites: citeSources(o.sources),
      when: start != null ? `founded ${start}${end ? `, ended ${end}` : ''}` : documented.length ? `documented ${spansText(spans)}` : '' });
  }
  for (const c of data.congregation) if (c.splitFrom) edge('formed', `congregation/${c.id}`, `congregation/${c.splitFrom}`, { spans: [[c.founded, c.founded]], cites: citeSources(c.sources) });
  for (const o of data.institution) if (o.congregation) edge('affil', `institution/${o.id}`, `congregation/${o.congregation}`, { cites: citeSources(o.sources) });

  // ── events and advertisements ──
  for (const ev of data.event) for (const p of ev.people || []) for (const o of ev.orgs || [])
    edge('event', `person/${p}`, org(o), { spans: [[yearOf(ev.date), yearOf(ev.date)]], note: ev.name, cites: [cite(ev.name, docPath('event', ev.id))] });
  const paperByName = new Map(data.periodical.map((p) => [p.name.replace(/^The /, '').split(' and ')[0].toLowerCase(), p.id]));
  for (const ad of data.advertisement) {
    const r = ad.relatedRecord;
    if (!r || !['congregation', 'institution'].includes(r.type)) continue;
    const paper = paperByName.get(ad.publication.replace(/^The /, '').toLowerCase());
    if (!paper) throw new Error(`Advertisement ${ad.id}: no newspaper record for ${ad.publication}`);
    const years = (ad.documentedYears?.length ? ad.documentedYears : [yearOf(ad.date)]).filter(Boolean).map(Number);
    edge('ad', `${r.type}/${r.id}`, `periodical/${paper}`, { spans: years.map((y) => [y, y]), cites: [cite(`${ad.publication}: ${ad.name}`, docPath('advertisement', ad.id))] });
  }

  // ── subscriber lists ──
  // Entries are never merged into a person. An exact match of name and community is shown as "possible".
  const wanted = new Map();
  for (const p of data.person) for (const pl of p.places) {
    const k = `${norm(p.name)}|${pl}`;
    wanted.set(k, [...(wanted.get(k) || []), p]);
  }
  const matches = [];
  for (const [paper, R] of Object.entries(readers)) {
    const d = datasetFor(paper), byLocalKey = new Map(readPlaces.filter((p) => p.keys[paper]).map((p) => [p.keys[paper], p]));
    const source = d ? [cite(`${d.title} (dataset)`, d.doiUrl)] : [];
    for (const x of R.places) {
      const pl = byLocalKey.get(x.k);
      if (!pl) continue;
      edge('subs', `place/${pl.own || pl.cityId}`, `periodical/${paper}`, { spans: Object.keys(x.y).filter((y) => +y).map((y) => [+y, +y]), note: `${x.n.toLocaleString('en-US')} recorded subscription${x.n === 1 ? '' : 's'}`, weight: x.n, cites: source });
    }
    for (const row of R.subs) {
      const own = isNamedIndividual(row) && byLocalKey.get(row[1])?.own;
      if (!own) continue;
      const people = wanted.get(`${norm(row[0])}|${own}`) || [];
      for (const p of people) {
        const year = yearOf(row[2]), caution = [];
        if (/^(\S\.\s*)+\S+$/.test(p.name)) caution.push('initials only');
        if (people.length > 1) caution.push('name shared by more than one record');
        if (p.died && year > p.died) caution.push(`one or more entries date from after ${p.died}, the recorded year of death`);
        edge('match', `person/${p.id}`, `periodical/${paper}`, { spans: year ? [[year, year]] : [], cites: [cite(`${row[0]}, ${index.place.get(own).name}, ${year || 'undated'}`, subscriberPath(paper, row[4]))] })
          .notes.add(['same name and community, identity not confirmed', ...caution].join('; '));
        matches.push({ person: p.id, name: p.name, newspaper: paper, place: own, year, entry: row[4], caution: caution.join('; ') });
      }
    }
  }

  const label = (e) => {
    if (!e.roles.length) return [null, null];
    // "Founder and editor" already says "Editor".
    if (e.kind === 'editor') e.roles = e.roles.filter((r, _, all) => !all.some((o) => o !== r && o.toLowerCase().includes(r.toLowerCase())));
    const shown = e.roles.slice(0, 3).join(', ') + (e.roles.length > 3 ? ` and ${e.roles.length - 3} more` : '');
    if (/[,(;:]/.test(e.roles[0])) return [`${shown} (recorded with)`, shown];
    return [`${shown} ${e.kind === 'office' && CLERGY.test(e.roles.at(Math.min(2, e.roles.length - 1))) ? 'at' : 'of'}`, shown];
  };
  const rawEdges = [...edges.values()].map((e) => {
    const [fwd, rev] = label(e), spans = mergeSpans(e.spans);
    const when = e.when ?? (e.kind === 'served' ? [...new Set(e.spans.map(([a]) => `${a}s`))].sort().join(', ')
      : e.open && spans.length === 1 && spans[0][0] === spans[0][1] ? `from ${e.open}` : spansText(spans) || 'undated');
    // Keep the most cautious wording once, rather than repeating the base note.
    const notes = [...e.notes].filter((n, _, all) => !all.some((m) => m !== n && m.startsWith(n)));
    return [e.kind, nodeAt.get(e.s), nodeAt.get(e.t), fwd, rev, spans, when, [...e.cites], notes.join('; '), e.weight];
  });

  // ── guided starting points ──
  const at = (keys) => keys.map((k) => nodeAt.get(k)).filter((i) => i != null);
  const california = rawEdges.filter((e) => e[0] === 'subs' && nodes[e[1]][3] === 'California' && e[5].some(([a, b]) => a <= 1859 && b >= 1850))
    .reduce((m, e) => m.set(e[1], (m.get(e[1]) || 0) + e[9]), new Map());
  for (const p of data.place) if (p.state === 'California') california.set(nodeAt.get(`place/${p.id}`), (california.get(nodeAt.get(`place/${p.id}`)) || 0) + 1000);
  const pulpits = data.person.filter((p) => new Set(p.roles.filter((r) => typeOfOrg(r.org) === 'congregation' && CLERGY.test(r.role)).map((r) => r.org)).size > 1);
  const formed = [...new Set(rawEdges.filter((e) => e[0] === 'formed').flatMap((e) => [e[1], e[2]]))];
  const presets = [
    { id: 'gold-rush', title: 'California communities in the 1850s', text: 'Gold Rush towns, their congregations, and the newspapers their residents took.', seeds: [...california].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([i]) => i), from: 1850, to: 1850, undated: false },
    { id: 'clergy', title: 'Clergy across congregations', text: `The ${pulpits.length} clergy recorded at more than one congregation, and where they served.`, seeds: at(pulpits.map((p) => `person/${p.id}`)), types: ['person', 'institution'], kinds: ['office'] },
    { id: 'editors', title: 'Editors and their newspapers', text: 'Who ran the Jewish press, and the congregations and cities behind it.', seeds: at([...new Set(rawEdges.filter((e) => e[0] === 'editor').map((e) => nodes[e[1]][0]))]), kinds: ['editor', 'office', 'assoc'] },
    { id: 'formed', title: 'Congregations formed from others', text: 'Where one congregation grew out of another.', seeds: formed, types: ['institution', 'place'], kinds: ['formed', 'located'] },
  ];

  const body = { nodes, cites, edges: rawEdges, presets };
  const raw = { version: createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16), ...body };
  const ix = createIndex(raw);

  /** The printed Connections section. `local` holds links kept out of the shared index (single subscriber entries). */
  function section(key, rel, { local, exploreKey = key } = {}) {
    const view = local ? createIndex(local) : ix, i = view.byKey.get(key);
    if (i == null) return '';
    const count = countText(view, i);
    if (!count) return '';
    return `<section class="cx" id="connections" data-key="${esc(key)}" aria-labelledby="connections-h"><div class="cx-head"><h2 id="connections-h">Connections</h2>
      <p class="cx-count-line">Linked to ${count}.</p></div>
      <div class="cx-live" hidden></div>
      <div class="cx-list">${listHTML(view, i, rel)}</div>
      ${exploreKey ? `<p class="cx-foot"><a href="${rel}network/#${esc(new URLSearchParams({ node: exploreKey }))}">Explore in the knowledge network</a></p>` : ''}
      ${local ? `<script type="application/json" class="cx-local">${JSON.stringify(local).replace(/</g, '\\u003c')}</script>` : ''}</section>`;
  }
  const count = (key) => (ix.byKey.has(key) ? neighbours(ix, ix.byKey.get(key)).size : 0);

  /** One subscriber-list entry: its newspaper, its locality, and any curated record it might match. */
  function entrySection({ key, name, href, paper, place, year, doi, title }, rel) {
    const pick = (k) => raw.nodes[nodeAt.get(k)];
    const local = { version: raw.version, nodes: [[key, 'person', name, 'Subscriber-list entry', href, 'Provisional profile based on one subscriber-list entry.'], pick(`periodical/${paper}`)], cites: [[`${title} (dataset)`, doi]], edges: [] };
    const spans = year ? [[year, year]] : [], when = year ? String(year) : 'undated';
    local.edges.push(['entry', 0, 1, null, null, spans, when, [0], '', 1]);
    if (place) { local.nodes.push(pick(`place/${place}`)); local.edges.push(['assoc', 0, 2, 'Recorded in', 'Recorded here', spans, when, [0], '', 1]); }
    return { local, html: section(key, rel, { local, exploreKey: `periodical/${paper}` }) };
  }

  return { raw, section, entrySection, count, matches, summary: (key) => countText(ix, ix.byKey.get(key)), types: TYPES, kinds: KINDS };
}

function norm(s) { return String(s).toLowerCase().replace(/\s+/g, ' ').trim(); }
