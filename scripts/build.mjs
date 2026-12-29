// Kehillot static site + linked-data build. No dependencies; Node 18+.
//
//   node scripts/build.mjs                 # builds into dist/
//   BASE_URL=https://you.github.io/kehillot/ node scripts/build.mjs
//
// 1. Loads the curated source data in data/*.json
// 2. Validates it (references, required fields, value vocabularies) — fails on error
// 3. Emits one HTML page per entity (with embedded JSON-LD) + a .jsonld file
// 4. Emits dataset downloads: JSON-LD, N-Triples, CSV + CSVW, GeoJSON, Linked Places
// 5. Emits DCAT/VoID catalog, a SKOS vocabulary, sitemap and robots.txt

import { readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {buildNetwork} from './network.mjs';
import {buildConnections} from './connections.mjs';
import { loadListsExplorer, SITE as LISTS_EXPLORER_SITE } from './lists-explorer.mjs';
import { createHash } from 'node:crypto';
import { getChangelog } from './changelog.mjs';
// assets/js/symbols.js is a browser script; evaluate it in a sandbox so the build draws the same symbols as the maps.
const SYM = await (async () => { const sb = { module: { exports: {} } }; vm.runInNewContext(await readFile(new URL('../assets/js/symbols.js', import.meta.url), 'utf8'), sb); return sb.module.exports; })();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const readJSON = async (p) => JSON.parse(await readFile(path.join(ROOT, p), 'utf8'));

const cfg = await readJSON('site.config.json');
const BASE = (process.env.BASE_URL || cfg.baseUrl).replace(/\/?$/, '/');
const BUILD_DATE = new Date().toISOString().slice(0, 10);
const sourceRevision = /^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA || '')
  ? process.env.GITHUB_SHA : undefined;
const [Y0, Y1] = cfg.yearRange;
const ATLAS_END = 1880; // Includes 1878 observations published in 1880; core period remains unchanged.

const data = {
  place: await readJSON('data/places.json'),
  congregation: await readJSON('data/congregations.json'),
  person: await readJSON('data/people.json'),
  institution: await readJSON('data/organizations.json'),
  periodical: await readJSON('data/periodicals.json'),
  cemetery: await readJSON('data/cemeteries.json'),
  site: await readJSON('data/sites.json'),
  event: await readJSON('data/events.json'),
  source: await readJSON('data/sources.json'),
  advertisement: await readJSON('data/advertisements.json'),
  advertisedLocation: await readJSON('data/advertised-locations.json'),
};
const TILES = JSON.stringify({ relief: cfg.basemap, street: cfg.streetmap, terrain: cfg.terrain });
const LOCATED = ['cemetery', 'site', 'advertisedLocation']; // types with their own coordinates inside a city
const population = await readJSON('data/population.json');
const wikidata = existsSync(path.join(ROOT, 'data/wikidata.json')) ? await readJSON('data/wikidata.json') : {};
const mediaConfig = existsSync(path.join(ROOT, 'data/media.json')) ? await readJSON('data/media.json') : { collections: [], items: [] };
const mediaCache = existsSync(path.join(ROOT, 'data/media-cache.json')) ? await readJSON('data/media-cache.json') : { items: {}, collections: {} };
const claimEvidence = await readJSON('data/evidence.json');
const communityMentions = await readJSON('data/community-mentions.json');
const surveys = existsSync(path.join(ROOT, 'data/congregation-surveys.json')) ? await readJSON('data/congregation-surveys.json') : [];
// Page images are either full URLs or files in this repository; exports always carry a full URL.
for (const sv of surveys) if (sv.image?.startsWith('assets/')) {
  if (!existsSync(path.join(ROOT, sv.image))) throw new Error(`congregation-surveys/${sv.id}: missing page image ${sv.image}`);
  sv.image = BASE + sv.image;
}
// Survey observations remain dated evidence, separate from the atlas's adopted chronology.
for (const c of data.congregation) {
  const returns = surveys.filter(sv => sv.congregation === c.id);
  c.surveyIds = returns.map(sv => sv.id);
  c.surveyDates = returns.map(sv => sv.date);
  c.reportedOrganization = returns.flatMap(sv => sv.answers.filter(a => /organized|^Organization$/i.test(a.question) && a.answer).map(a => ({survey:sv.id,date:sv.date,answer:a.answer,source:sv.source,locator:sv.locator})));
  if (returns.length) c.sources = [...new Set([...c.sources, ...returns.map(sv => sv.source)])];
}

const occidentArchive = await readJSON('data/occident-articles.json');
const cityConfig = existsSync(path.join(ROOT, 'data/cities.json')) ? await readJSON('data/cities.json') : {};
const readership = {};
if (existsSync(path.join(ROOT, 'data/readership'))) {
  const { readdir } = await import('node:fs/promises');
  for (const f of await readdir(path.join(ROOT, 'data/readership'))) if (f.endsWith('.json')) readership[f.replace(/\.json$/, '')] = await readJSON(`data/readership/${f}`);
}

// ───────────────────────── controlled vocabularies ─────────────────────────
const VOCAB = {
  rite: {
    label: 'Rite (minhag) at founding',
    concepts: {
      unknown: ['Not established', 'The source does not establish a founding rite.'],
      sephardic: ['Sephardic', 'Western Sephardic ("Portuguese") rite of the colonial-era congregations.'],
      ashkenazic: ['Ashkenazic', 'Central and Eastern European rites (German, Polish, Dutch, English).'],
      reform: ['Reform', 'Founded explicitly as a Reform society or congregation.'],
      unrecorded: ['Not yet established', 'The rite at founding is not stated in the sources entered so far.'],
    },
  },
  orientation: {
    label: 'Religious orientation by c. 1870',
    concepts: {
      unknown: ['Not established', 'Religious orientation by 1870 is not established.'],
      traditional: ['Traditional', 'Retained the traditional liturgy and practice.'],
      moderate: ['Moderate reform', 'Adopted selected reforms (e.g. sermons, choir, decorum) while keeping much of the traditional liturgy.'],
      reform: ['Reform', 'Adopted a Reform prayer book, mixed seating, organ or similar changes.'],
      unrecorded: ['Not yet established', 'The orientation by c. 1870 is not stated in the sources entered so far.'],
    },
  },
  certainty: {
    label: 'Certainty of dating',
    concepts: {
      high: ['High', 'Date agrees across the standard secondary sources.'],
      medium: ['Medium', 'Date reported in one source or varies by a few years between sources; verify before citing.'],
      low: ['Low', 'Date is an estimate.'],
    },
  },
  category: {
    label: 'Institution or event category',
    concepts: {
      unclassified: ['Type under review', 'Named institution whose type has not been established.'],
      cultural: ['Cultural association', 'Literary, musical, library and social associations.'],
      periodical: ['Periodical', 'Newspapers and journals.'],
      fraternal: ['Fraternal order', 'Lodges and mutual-aid orders.'],
      philanthropy: ['Philanthropy', 'Benevolent societies, orphanages, relief.'],
      education: ['Education', 'Schools, seminaries, educational societies.'],
      hospital: ['Hospital', 'Medical institutions.'],
      communal: ['Communal representation', 'National or civic representative bodies.'],
      civic: ['Civic action', 'Protests, petitions and public appearances.'],
      religious: ['Religious life', 'Conflicts, reforms and conferences.'],
      institutional: ['Institution founding', 'The creation of an institution.'],
      publication: ['Publication', 'Landmark books and prayer books.'],
      migration: ['Migration', 'Arrivals and settlement.'],
      philanthropyEvent: ['Philanthropy', 'Gifts and bequests.'],
      'civil-war': ['Civil War', 'Events of the war years, 1861–1865.'],
      family: ['Family', 'Marriages and other family events.'],
    },
  },
  siteKind: {
    label: 'Kind of site',
    concepts: {
      synagogue: ['Synagogue building', 'A building used for worship by a congregation.'],
      'matzah-bakery': ['Matzah bakery', 'A bakery producing matzah for Passover, often under rabbinic supervision.'],
      lodging: ['Hotel or boarding house', 'Lodging kept by or advertised to Jews, including kosher boarding houses.'],
      'kosher-restaurant': ['Kosher restaurant', 'An eating house advertised as kosher.'],
      bookstore: ['Bookstore', 'A seller of Hebrew and Jewish books, prayer books and religious goods.'],
      hospital: ['Hospital building', 'A building used by a Jewish hospital.'],
      school: ['School or educational institution', 'A day school, Sunday school, seminary or educational society, or the building it used.'],
      'meeting-place': ['Meeting place', 'A café, hall or house where an organization met or was founded.'],
      business: ['Jewish-owned business', 'A shop, market or firm owned by Jews.'],
      residence: ['Residence', 'A family home.'],
    },
  },
  precision: {
    label: 'Precision of location',
    concepts: {
      exact: ['Exact', 'The building or grounds survive or the address is documented; the point is on the site.'],
      approximate: ['Approximate', 'Placed on the right street or block from a documented description; may be off by up to a few hundred metres.'],
      city: ['City only', 'Placed at the city centre because the address has not yet been located.'],
    },
  },
  clergyTitle: {
    label: 'Clergy and religious functionaries',
    concepts: {
      'religious-functionary': ['Religious officer (title unspecified)', 'Listed as a religious officer without a specific title.'],
      rabbi: ['Rabbi', 'Ordained or so-styled rabbi.'],
      hazan: ['Hazan', 'Cantor and reader; often the congregation\'s chief religious officer in this period.'],
      minister: ['Minister', 'Title used by many American congregations for their hazan or preacher (often "Reverend").'],
      preacher: ['Preacher', 'Engaged to deliver sermons.'],
      chaplain: ['Chaplain', 'Military or hospital chaplain.'],
      shochet: ['Shochet', 'Ritual slaughterer.'],
      mohel: ['Mohel', 'Performs circumcisions.'],
      shammash: ['Shammash', 'Sexton.'],
    },
  },
  frequency: {
    label: 'Publication frequency',
    concepts: { weekly: ['Weekly', 'Published every week.'], monthly: ['Monthly', 'Published every month.'] },
  },
};
const LANGS = { en: 'English', de: 'German', he: 'Hebrew', yi: 'Yiddish', fr: 'French' };
const conceptUri = (scheme, key) => `${BASE}vocab/#${scheme}-${key}`;
const conceptLabel = (scheme, key) => VOCAB[scheme].concepts[key]?.[0] ?? key;

// ───────────────────────── validation ─────────────────────────
const errors = [];
const index = Object.fromEntries(Object.entries(data).map(([t, rows]) => [t, new Map(rows.map((r) => [r.id, r]))]));
const orgLike = (id) => index.congregation.get(id) || index.institution.get(id) || index.periodical.get(id);
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

for (const [type, rows] of Object.entries(data)) {
  const seen = new Set();
  for (const r of rows) {
    const at = `${type}/${r.id}`;
    if (!r.id || !ID_RE.test(r.id)) errors.push(`${at}: id must be lower-case kebab-case`);
    if (seen.has(r.id)) errors.push(`${at}: duplicate id`);
    seen.add(r.id);
    if (type !== 'source' && !r.name) errors.push(`${at}: missing name`);
    if (type !== 'source' && r.place && !index.place.has(r.place)) errors.push(`${at}: unknown place "${r.place}"`);
    for (const p of r.places || []) if (!index.place.has(p)) errors.push(`${at}: unknown place "${p}"`);
    for (const p of r.alsoAt || []) if (!index.place.has(p)) errors.push(`${at}: unknown place "${p}"`);
    if(type === 'institution' || type === 'congregation') {
      if(!Number.isInteger(r.founded) && !Number.isInteger(r.documented)) errors.push(`${at}: needs a founding year or a documented year`);
      for(const field of ['founded','documented']) if(r[field]!=null && !Number.isInteger(r[field])) errors.push(`${at}: ${field} must be a year`);
      if(r.documentedYears && (!Array.isArray(r.documentedYears) || r.documentedYears.some(y=>!Number.isInteger(y)))) errors.push(`${at}: documentary years must be integers`);
      if(r.founded!=null && r.documented!=null && r.documented<r.founded) errors.push(`${at}: documented before founding`);
    }
    if(type === 'advertisedLocation') {if(!index.advertisement.has(r.advertisement))errors.push(`${at}: unknown advertisement`);if(!r.noticeIndices?.length || r.noticeIndices.some(i=>!index.advertisement.get(r.advertisement)?.attestations[i]))errors.push(`${at}: invalid source mention index`);if(!['building','block','intersection','street'].includes(r.extent) || !['premises','service-address','meeting-venue'].includes(r.role))errors.push(`${at}: address extent and premises role required`);if(!r.geometrySources?.length)errors.push(`${at}: missing geometry evidence`);}
    if(type === 'advertisement') {
      const dateOK = v => /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(v);
      if(!['lodging','education','business','matzah-bakery','kosher-restaurant','bookstore','institution','congregation'].includes(r.adKind)) errors.push(`${at}: invalid advertised type`);
      if(r.date != null && !dateOK(r.date)) errors.push(`${at}: invalid notice date`);
      if(!r.verificationStatus || !r.attestations?.length) errors.push(`${at}: needs review status and source notices`);
      for(const a of r.attestations || []) if(!r.sources.includes(a.source) || !a.locator || (a.date != null && !dateOK(a.date))) errors.push(`${at}: invalid source notice`);
      if((r.knownSites || []).some(id=>!index.site.has(id)))errors.push(`${at}: unknown mapped site`);
      if(r.relatedRecord && !index[r.relatedRecord.type]?.has(r.relatedRecord.id)) errors.push(`${at}: unknown linked core record`);
    }
    for (const s of r.sources || []) if (!index.source.has(s)) errors.push(`${at}: unknown source "${s}"`);
    for (const p of r.people || []) if (!index.person.has(p)) errors.push(`${at}: unknown person "${p}"`);
    for (const o of r.orgs || []) if (!orgLike(o)) errors.push(`${at}: unknown organization "${o}"`);
    for (const role of r.roles || []) if (!orgLike(role.org)) errors.push(`${at}: role points to unknown organization "${role.org}"`);
    for (const role of r.roles || []) if (role.survey) {
      const sv = surveys.find(sv => sv.id === role.survey);
      if (!sv || role.source !== sv.source || !role.locator || !role.documented || !r.sources.includes(role.source)) errors.push(`${at}: invalid survey role evidence`);
      if (role.start != null || role.end != null) errors.push(`${at}: survey observations must not imply tenure boundaries`);
    }

    if (r.splitFrom && !index.congregation.has(r.splitFrom)) errors.push(`${at}: unknown splitFrom "${r.splitFrom}"`);
    if (r.rite && !VOCAB.rite.concepts[r.rite]) errors.push(`${at}: rite "${r.rite}" not in vocabulary`);
    if (type === 'congregation' && (!r.rite || !r.orientation)) errors.push(`${at}: congregations need a rite and an orientation`);
    for (const c of r.contributors || []) { if (!c.name && !c.github) errors.push(`${at}: contributor needs a name or GitHub username`); if (c.orcid && !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(c.orcid)) errors.push(`${at}: ORCID "${c.orcid}" is not in 0000-0000-0000-0000 form`); }
    if (r.orientation && !VOCAB.orientation.concepts[r.orientation]) errors.push(`${at}: orientation "${r.orientation}" not in vocabulary`);
    if (r.certainty && !VOCAB.certainty.concepts[r.certainty]) errors.push(`${at}: certainty "${r.certainty}" not in vocabulary`);
    if (r.category && !VOCAB.category.concepts[r.category]) errors.push(`${at}: category "${r.category}" not in vocabulary`);
    if (['congregation', 'institution', 'periodical', 'cemetery', 'site', 'event'].includes(type) && !r.place) errors.push(`${at}: missing place`);
    if (!['place', 'source'].includes(type) && !(r.sources || []).length) errors.push(`${at}: at least one source is required`);
    if (['place', ...LOCATED].includes(type) && (typeof r.lat !== 'number' || typeof r.lon !== 'number')) errors.push(`${at}: lat/lon required`);
    if (LOCATED.includes(type)) {
      if (!VOCAB.precision.concepts[r.precision]) errors.push(`${at}: precision must be one of ${Object.keys(VOCAB.precision.concepts).join(', ')}`);
      const city = index.place.get(r.place);
      if (city && Math.hypot(city.lat - r.lat, city.lon - r.lon) > 0.35) errors.push(`${at}: coordinates are more than ~35 km from ${city.name}; check lat/lon`);
    }
    for (const o of r.owners || []) if (!index.congregation.has(o)) errors.push(`${at}: unknown owner congregation "${o}"`);
    for (const occ of r.occupants || []) if (!orgLike(occ.org)) errors.push(`${at}: unknown occupant "${occ.org}"`);
    if (r.site && !index.site.has(r.site)) errors.push(`${at}: unknown site "${r.site}"`);
    if (r.kind && !VOCAB.siteKind.concepts[r.kind]) errors.push(`${at}: kind "${r.kind}" not in vocabulary`);
    for (const k of ['opened', 'closed', 'built']) if (r[k] != null && type === 'site' && !Number.isInteger(r[k])) errors.push(`${at}: ${k} must be a year`);
    for (const p of r.proprietors || []) if (!index.person.has(p)) errors.push(`${at}: unknown proprietor "${p}"`);
    for (const x of r.supervisedBy || []) if (!(x.type === 'person' ? index.person.has(x.id) : index.congregation.has(x.id))) errors.push(`${at}: unknown supervisor ${x.type}/${x.id}`);
    for (const x of r.advertisedIn || []) { if (!index.periodical.has(x.periodical)) errors.push(`${at}: unknown periodical "${x.periodical}" in advertisedIn`); if (x.date && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(x.date)) errors.push(`${at}: advertisedIn date must be YYYY, YYYY-MM or YYYY-MM-DD`); }
    if (type === 'person') for (const t of r.clergyTitles || []) if (!VOCAB.clergyTitle.concepts[t]) errors.push(`${at}: clergy title "${t}" not in vocabulary`);
    if (r.frequency && !VOCAB.frequency.concepts[r.frequency]) errors.push(`${at}: frequency "${r.frequency}" not in vocabulary`);
    for (const l of r.language || []) if (!LANGS[l]) errors.push(`${at}: language "${l}" unknown`);
    if (type === 'person' && r.born && r.died && r.born > r.died) errors.push(`${at}: born after died`);
    if (r.date && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(r.date)) errors.push(`${at}: date must be YYYY, YYYY-MM or YYYY-MM-DD`);
  }
}
for (const [type, map] of Object.entries(wikidata)) {
  for (const [id, qid] of Object.entries(map)) {
    if (!index[type]?.has(id)) errors.push(`wikidata.json: ${type}/${id} does not exist`);
    if (!/^Q\d+$/.test(qid)) errors.push(`wikidata.json: ${type}/${id} has malformed QID "${qid}"`);
  }
}
for (const [key, fields] of Object.entries(claimEvidence)) {
  const [type, id] = key.split('/'), record = index[type]?.get(id);
  if (!record) { errors.push(`Evidence: unknown record ${key}`); continue; }
  for (const [field, entries] of Object.entries(fields)) {
    if (!['founded','dissolved','established','built','opened','closed','ceased','date','documented','documentedYears','location'].includes(field) || (field !== 'location' && record[field] == null)) errors.push(`Evidence: invalid field ${key}/${field}`);
    if (!Array.isArray(entries) || !entries.length) { errors.push(`Evidence: no passages for ${key}/${field}`); continue; }
    for (const e of entries) if (!record.sources?.includes(e.source) || !index.source.has(e.source) || !e.locator?.trim()) errors.push(`Evidence: source and precise locator required for ${key}/${field}`);
  }
}
const SURVEY_FORMS = new Set(['schedule-1872', 'schedule-1860', 'return-1860', 'letter', 'statistics-1880', 'uahc-abstract']);
{ const seen = new Set();
  for (const sv of surveys) {
    const at = `congregation-surveys/${sv.id}`;
    if (!sv.id || !ID_RE.test(sv.id) || seen.has(sv.id)) errors.push(`${at}: id must be unique kebab-case`);
    seen.add(sv.id);
    if (sv.institution && !index.institution.has(sv.institution)) errors.push(`${at}: unknown institution`);
    if (sv.congregation && !index.congregation.has(sv.congregation)) errors.push(`${at}: unknown congregation "${sv.congregation}"`);
    if (!index.place.has(sv.place)) errors.push(`${at}: unknown place "${sv.place}"`);
    if (!index.source.has(sv.source) || !sv.locator) errors.push(`${at}: source and locator required`);
    if (!SURVEY_FORMS.has(sv.form)) errors.push(`${at}: unknown form "${sv.form}"`);
    if (!/^\d{4}(-\d{2}(-\d{2})?)?$/.test(sv.date || '')) errors.push(`${at}: date must be YYYY, YYYY-MM or YYYY-MM-DD`);
    if (!(sv.answers || []).length) errors.push(`${at}: no answers`);
  }
}
for (const o of data.institution) {
  for (const id of o.surveyIds || []) if (!surveys.some(sv => sv.id === id && sv.place === o.place && o.sources.includes(sv.source))) errors.push(`Institution ${o.id}: invalid survey reference ${id}`);
  if (o.congregation && !index.congregation.has(o.congregation)) errors.push(`Institution ${o.id}: unknown congregation`);
}
const archiveIds = new Set();
for (const a of occidentArchive.articles) {
  if (!a.id || archiveIds.has(a.id) || !a.title || !/^http:\/\/www\.theoccident\.com\/Occident\/volume\d+\//.test(a.url) || !/^\d{4}-\d{2}$/.test(a.date)) errors.push(`Invalid Occident catalogue entry: ${a.id}`);
  archiveIds.add(a.id);
}
if (errors.length) {
  console.error(`✗ ${errors.length} validation error(s):\n  ` + errors.join('\n  '));
  process.exit(1);
}

const listsExplorer = process.env.LISTS_EXPLORER_CHECKOUT
  ? loadListsExplorer(process.env.LISTS_EXPLORER_CHECKOUT, index, wikidata,
    await readJSON('data/lists-explorer-crosswalk.json'), [Y0, Y1])
  : null;
const externalLists = new Map(listsExplorer?.lists.map(list => [list.id, list]));
const listsExplorerRecords = new Map(listsExplorer?.records.map(record => [record.type + '/' + record.id, record]));

// ───────────────────────── derived relationships ─────────────────────────
const by = (rows, key) => {
  const m = new Map();
  for (const r of rows) for (const k of [].concat(r[key] ?? [])) m.set(k, [...(m.get(k) || []), r]);
  return m;
};
const congByPlace = by(data.congregation, 'place');
const instByPlace = by(data.institution, 'place');
const schoolsByCong = by(data.institution, 'congregation');
const eventByPlace = by(data.event, 'place');
const eventAlsoByPlace = by(data.event, 'alsoAt');
const peopleByPlace = by(data.person, 'places');
const eventsByPerson = by(data.event, 'people');
const eventsByOrg = by(data.event, 'orgs');
const splits = by(data.congregation, 'splitFrom');
const perByPlace = by(data.periodical, 'place');
const cemByPlace = by(data.cemetery, 'place');
const siteByPlace = by(data.site, 'place');
const cemByOwner = by(data.cemetery, 'owners');
const eventsBySite = by(data.event, 'site');
const sitesByOrg = new Map();
for (const s of data.site) for (const o of s.occupants || []) sitesByOrg.set(o.org, [...(sitesByOrg.get(o.org) || []), { site: s, ...o }]);
const rolesByOrg = new Map();
for (const p of data.person) for (const r of p.roles) rolesByOrg.set(r.org, [...(rolesByOrg.get(r.org) || []), { person: p, ...r }]);
const citedBy = new Map();
for (const t of ['congregation', 'institution', 'periodical', 'cemetery', 'site', 'event', 'person'])
  for (const r of data[t]) for (const s of r.sources) citedBy.set(s, [...(citedBy.get(s) || []), { type: t, r }]);

const yearOf = (d) => Number(String(d).slice(0, 4));
const clergyTitles = (p) => [...new Set([...(p.clergyTitles || []), ...(p.occupation || []).filter((o) => VOCAB.clergyTitle.concepts[o])])];
const institutionReports = r => r.documentedYears || (r.documented != null ? [r.documented] : []);
const institutionYear = r => r.founded ?? r.documented;
const institutionDateLabel = r => r.founded != null ? `Founded ${r.founded}` : `Documented ${institutionReports(r).join(", ")}`;
const activeIn = (c, y) => (c.founded != null ? c.founded <= y : institutionReports(c).includes(y)) && !(c.dissolved && c.dissolved <= y);
const dormantIn = (c, y) => !!c.dormant && y >= c.dormant[0] && y < c.dormant[1];

// ───────────────────────── URIs ─────────────────────────
const TYPE_INFO = {
  place: { path: 'place', label: 'Place', plural: 'Places' },
  congregation: { path: 'congregation', label: 'Congregation', plural: 'Congregations' },
  person: { path: 'person', label: 'Person', plural: 'People' },
  institution: { path: 'institution', label: 'Institution', plural: 'Institutions' },
  periodical: { path: 'periodical', label: 'Periodical', plural: 'Periodicals' },
  cemetery: { path: 'cemetery', label: 'Cemetery', plural: 'Cemeteries' },
  site: { path: 'site', label: 'Site', plural: 'Sites within cities' },
  event: { path: 'event', label: 'Event', plural: 'Events' },
  source: { path: 'source', label: 'Source', plural: 'Sources' },
  advertisedLocation: { path:'advertised-location', label:'Advertised address', plural:'Mapped advertised addresses' },
  advertisement: { path: 'advertisement', label: 'Advertisement', plural: 'Advertised places and institutions' },
  media: { path: 'media', label: 'Picture or document', plural: 'Pictures and documents' },
};
const typeOfOrg = (id) => (index.congregation.has(id) ? 'congregation' : index.periodical.has(id) ? 'periodical' : 'institution');
const docPath = (type, id) => `${TYPE_INFO[type].path}/${id}/`;
const docUri = (type, id) => BASE + docPath(type, id);
const uri = (type, id) => docUri(type, id) + '#this'; // legacy hash URI, preserved
const ID_BASE = cfg.baseUrl.replace(/\/?$/, '/');
const registry = await readJSON('data/identifier-registry.json');
const idPath = (type, id) => registry.entities[type]?.[id] ? `id/${TYPE_INFO[type].path}/${registry.entities[type][id].id}/` : null;
const opaqueUri = (type, id) => idPath(type,id) ? ID_BASE + idPath(type,id) : undefined;
for (const [type, rows] of Object.entries(data)) {
  const allocated = registry.entities[type] || {};
  const ids = Object.values(allocated).map(entry => entry.id);
  if (new Set(ids).size !== ids.length || ids.some(id => !/^\d{6,}$/.test(id))) throw new Error(`Invalid persistent identifier registry: ${type}`);
  for (const row of rows) if (!allocated[row.id] || !['active','provisional'].includes(allocated[row.id].status)) throw new Error(`Allocate or review a permanent identifier for ${type}/${row.id} before building`);
  for (const [slug, entry] of Object.entries(allocated)) if (!rows.some(row=>row.id===slug) && !['retired','merged','split'].includes(entry.status)) throw new Error(`Missing record requires a documented retirement: ${type}/${slug}`);
}
const wd = (type, id) => (wikidata[type]?.[id] ? `http://www.wikidata.org/entity/${wikidata[type][id]}` : null);

// ───────────────────────── media (linked pictures and documents) ─────────────────────────
// media.json says what to link and what each item is about; media-cache.json (written by
// scripts/fetch-media.mjs) holds the holder's metadata. Images stay on the holder's server.
const placeOfRecord = (type, id) => {
  const r = index[type]?.get(id);
  if (!r) return [];
  if (type === 'place') return [id];
  if (type === 'person') return r.places;
  return r.place ? [r.place] : [];
};
const nearestPlace = (lat, lon) => {
  let best = null, bestD = 0.35;
  for (const p of data.place) { const d = Math.hypot(p.lat - lat, p.lon - lon); if (d < bestD) { best = p.id; bestD = d; } }
  return best;
};
const MEDIA = [];
{
  const mErrors = [];
  for (const [key, m] of Object.entries(mediaCache.items || {})) {
    const col = (mediaConfig.collections || []).find((c) => (mediaCache.collections?.[c.id]?.photos || []).includes(m.requestedUrl));
    const own = (mediaConfig.items || []).find((i) => i.url === m.requestedUrl);
    if (!col && !own) continue; // no longer listed in media.json
    const about = [...(col?.about || []), ...(own?.about || [])].filter((a, i, all) => all.findIndex((b) => b.type === a.type && b.id === a.id) === i);
    for (const a of about) if (!index[a.type]?.has(a.id)) mErrors.push(`media ${key}: about points to unknown ${a.type}/${a.id}`);
    if (!m.license) mErrors.push(`media ${key}: no license or rights statement`);
    const untitled = /\.(tiff?|jpe?g|png)$/i.test(m.title || '');
    const geoPlace = m.geo ? nearestPlace(m.geo.lat, m.geo.lon) : null;
    const nonPerson = about.filter((a) => a.type !== 'person').flatMap((a) => placeOfRecord(a.type, a.id));
    const places = geoPlace ? [geoPlace] : nonPerson.length ? [...new Set(nonPerson)] : [...new Set(about.flatMap((a) => placeOfRecord(a.type, a.id)))];
    const colMeta = col ? mediaCache.collections[col.id] : null;
    MEDIA.push({
      ...m, id: key,
      title: untitled ? (col?.captionPrefix ? `${col.captionPrefix} ${(m.title.match(/[-_](\d+(?:_\d+)?)\.\w+$/)||[])[1] || ''}`.trim() : col?.untitled || 'Untitled item') : m.title,
      displayDate: col?.displayDate || null,
      photographer: col?.photographer || null,
      contextLabel: col?.contextLabel || null,
      identifier: untitled ? m.title.replace(/\.\w+$/, '') : (m.description.match(/\[([^\]]+)\]\s*$/) || [])[1] || m.identifier || null,
      description: (m.description || '').replace(/\s*\[[^\]]+\]\s*$/, ''),
      about, places, feature: !!own?.feature,
      holder: own?.holder || col?.holder || m.creator, holderUrl: own?.holderUrl || col?.holderUrl || m.creatorUrl,
      collection: col ? { id: col.id, title: colMeta.title, url: col.url, description: colMeta.description, identifier: col.identifier, cityGuides:col.cityGuides || [] } : null,
      dateNote: col?.dateNote || null,
      licenseLabel: /rightsstatements\.org\/vocab\/NoC-US/.test(m.license) ? 'No Copyright – United States' : /rightsstatements\.org\/vocab\/InC/.test(m.license) ? 'In Copyright' : m.license,
    });
  }
  if (mErrors.length) { console.error(`✗ ${mErrors.length} media error(s):\n  ` + mErrors.join('\n  ')); process.exit(1); }
  MEDIA.sort((a, b) => Number(b.feature) - Number(a.feature) || (a.collection?.id || '').localeCompare(b.collection?.id || '') || a.id.localeCompare(b.id));
}
const mediaByRecord = new Map();
const mediaByPlace = new Map();
for (const m of MEDIA) {
  for (const a of m.about) mediaByRecord.set(`${a.type}/${a.id}`, [...(mediaByRecord.get(`${a.type}/${a.id}`) || []), m]);
  for (const p of m.places) mediaByPlace.set(p, [...(mediaByPlace.get(p) || []), m]);
}

// ───────────────────────── readership (subscriber lists from deposited datasets) ─────────────────────────
// data/readership/{periodical}.json is derived by scripts/fetch-media.mjs from subscriber lists
// deposited on Zenodo; places are joined to Kehillot places through their Wikidata QIDs.
const PAPER_ORDER = ['occident', 'israelite', 'jewish-messenger', 'weekly-gleaner'];
const PAPER_TINT = { occident: 'var(--paper-occident)', israelite: 'var(--paper-israelite)', 'jewish-messenger': 'var(--paper-messenger)', 'weekly-gleaner': 'var(--paper-gleaner)' };
const DATASETS = Object.values(mediaCache.datasets || {}).map((d) => {
  const cfgD = (mediaConfig.datasets || []).find((x) => x.url === d.requestedUrl) || {};
  return { ...d, about: cfgD.about || [], use: cfgD.use || null };
}).filter((d) => d.about.length);
for (const d of DATASETS) for (const a of d.about) if (!index[a.type]?.has(a.id)) { console.error(`✗ dataset ${d.key}: about points to unknown ${a.type}/${a.id}`); process.exit(1); }
const READERS = Object.fromEntries(Object.entries(readership).filter(([p]) => index.periodical.has(p)).sort((a, b) => PAPER_ORDER.indexOf(a[0]) - PAPER_ORDER.indexOf(b[0])));
const datasetFor = (paper) => DATASETS.find((d) => d.key === READERS[paper]?.dataset);
const qidOfPlace = (placeId) => wikidata.place?.[placeId] || null;
const placeIdByQid = new Map(Object.entries(wikidata.place || {}).map(([id, q]) => [q, id]));
function readersFor(placeId) {
  const q = qidOfPlace(placeId), locality = index.place.get(placeId)?.subscriberLocality;
  if (!q && !locality) return [];
  return Object.entries(READERS).map(([paper, R]) => {
    const pl = R.places.find((x) => (q && x.qid === q) || (locality && x.k === locality));
    if (!pl) return null;
    const ys = Object.keys(pl.y).map(Number);
    return { paper, R, place: pl, n: pl.n, from: ys.length ? Math.min(...ys) : null, to: ys.length ? Math.max(...ys) : null,
      subs: R.subs.filter((s) => s[1] === pl.k) };
  }).filter(Boolean);
}
const READ_TOTAL = Object.values(READERS).reduce((a, R) => a + R.total, 0);
// Keep subscriber localities discoverable without promoting them to curated congregation records.
const READ_PLACE_MAP = new Map();
for (const paper of Object.keys(READERS)) for (const x of READERS[paper].places) {
  const k = x.qid || x.k;
  if (!READ_PLACE_MAP.has(k)) {
    const own = x.qid ? placeIdByQid.get(x.qid) || null : null;
    READ_PLACE_MAP.set(k, { k, name: x.name, state: x.state, country: x.country, qid: x.qid, lat: x.lat, lon: x.lon, own,
      cityId: own || `subscriber-${x.qid ? x.qid.toLowerCase() : createHash('sha256').update(String(k)).digest('hex').slice(0, 16)}`, keys: {}, y: {} });
  }
  const place = READ_PLACE_MAP.get(k);
  place.keys[paper] = x.k;
  const undated = x.n - Object.values(x.y).reduce((a,b)=>a+b,0);
  place.y[paper] = undated > 0 ? { ...x.y, 0: undated } : x.y;
}
const READ_PLACES = [...READ_PLACE_MAP.values()];
const advertisedLocationsFor = id => data.advertisedLocation.filter(p=>p.advertisement===id || p.advertisements?.includes(id));
const advertisedMapTargets = id => [...advertisedLocationsFor(id).map(r=>({type:'advertisedLocation',r})),...(index.advertisement.get(id)?.knownSites || []).map(id=>({type:'site',r:index.site.get(id)})).filter(t=>t.r)];
const advertisementLocality = r => r.locality ? READ_PLACES.find(p=>p.k===r.locality) : null;
const advertisementPoint = r => {const p=r.place ? index.place.get(r.place) : advertisementLocality(r);return p ? {lat:p.lat,lon:p.lon,precision:'city',place:r.place || p.cityId} : null;};
const subscriptionCount = p => Object.values(p.y).reduce((n, years) => n + Object.values(years).reduce((a,b)=>a+b,0),0);

const dsCitation = (d) => `${d.creators.map((c) => esc(c.name)).join('; ')} (${esc(String(d.published).slice(0, 4))}). <cite>${esc(d.title)}</cite> [Data set]. Zenodo. <a href="${esc(d.doiUrl)}">${esc(d.doiUrl)}</a>`;
function datasetNode(d) {
  return strip({ '@id': d.doiUrl || d.page, '@type': 'schema:Dataset', name: d.title, author: d.creators.map((c) => c.name).join('; '),
    published: { '@value': d.published, '@type': 'xsd:date' }, license: d.license ? `https://creativecommons.org/licenses/${d.license.replace(/^cc-/, '').replace(/-(\d)/, '/$1')}/` : undefined,
    identifier: d.doi, url: d.page, about: d.about.map((a) => uri(a.type, a.id)) });
}
const subscriberPath = (paper, id) => `person/subscriber-${paper}-${id}/`;
const isNamedIndividual = ([name, , , kind]) => kind === 'I' && typeof name === 'string' && Boolean(name.trim());
function subscriberName(rel, paper, row) {
  const name = esc(row[0] || 'Unnamed');
  return isNamedIndividual(row) ? `<a href="${rel}${subscriberPath(paper, row[4])}">${name}</a>` : name;
}
const TYPE_LABEL = { I: 'individual', B: 'business', S: 'synagogue', O: 'organization' };
function readersSection(rel, placeId, { names = false } = {}) {
  const rs = readersFor(placeId);
  if (!rs.length) return '';
  const p = index.place.get(placeId);
  const qid = qidOfPlace(placeId);
  const mapKey = rs[0].place.qid || rs[0].place.k;
  return `<section class="readers" aria-labelledby="h-readers"><h2 id="h-readers">Subscribers in ${esc(p.name)}</h2>
  <p class="section-note">Subscriptions recorded in the papers' own subscriber lists. ${qid ? `Matched by Wikidata identifier (${esc(qid)}).` : 'Matched to the locality recorded in the source.'}</p>
  <ul class="readers-list">${rs.map((x) => `<li><span class="paper-swatch" style="background:${PAPER_TINT[x.paper]}" aria-hidden="true"></span>
    <i>${link(rel, 'periodical', x.paper, nameOf('periodical', x.paper))}</i>: <strong>${x.n.toLocaleString('en-US')}</strong> subscription${x.n === 1 ? '' : 's'}${x.from ? ` <span class="muted">${x.from === x.to ? x.from : `${x.from}–${x.to}`}</span>` : ''}
    ${names ? `<details class="subs"><summary>List the subscribers</summary><ol class="subs-list">${x.subs.slice().sort((a, b) => (a[2] || 0) - (b[2] || 0) || String(a[0]).localeCompare(String(b[0]))).map((s) => `<li>${subscriberName(rel, x.paper, s)} <span class="muted">${s[2] || ''}${s[3] && s[3] !== 'I' ? ` · ${TYPE_LABEL[s[3]]}` : ''}</span></li>`).join('')}</ol></details>` : ''}</li>`).join('')}</ul>
  <p class="small"><a href="${rel}subscribers/#place=${encodeURIComponent(mapKey)}">See ${esc(p.name)} on the subscriber map →</a></p></section>`;
}
function periodicalReadership(rel, paper) {
  const R = READERS[paper];
  if (!R) return '';
  const d = datasetFor(paper);
  const us = R.places.filter((x) => /United States/.test(x.country || '') || !x.country);
  const abroad = R.places.filter((x) => x.country && !/United States/.test(x.country));
  const states = new Set(us.map((x) => x.state).filter(Boolean));
  const byYear = {};
  for (const s of R.subs) if (s[2]) byYear[s[2]] = (byYear[s[2]] || 0) + 1;
  const ys = Object.keys(byYear).map(Number).sort((a, b) => a - b);
  const maxY = Math.max(...Object.values(byYear));
  const bars = ys.length ? `<figure class="spark"><svg viewBox="0 0 ${ys.length * 14} 60" role="img" aria-labelledby="sp-t-${paper}"><title id="sp-t-${paper}">Subscriptions recorded per year, ${ys[0]}–${ys.at(-1)}</title>${ys.map((y, i) => `<rect x="${i * 14 + 2}" y="${60 - (byYear[y] / maxY) * 56}" width="10" height="${(byYear[y] / maxY) * 56}" class="spark-bar" style="fill:${PAPER_TINT[paper]}"><title>${y}: ${byYear[y]}</title></rect>`).join('')}</svg>
    <figcaption><span>${ys[0]}</span><span>Subscriptions recorded per year</span><span>${ys.at(-1)}</span></figcaption></figure>` : '';
  return `<section class="readers" aria-labelledby="h-read-${paper}"><h2 id="h-read-${paper}">Subscribers</h2>
  <p class="lede">${R.total.toLocaleString('en-US')} subscriptions recorded between ${R.years[0]} and ${R.years[1]}, in ${R.places.length.toLocaleString('en-US')} places across ${states.size} states and territories${abroad.length ? ` and ${abroad.length} places abroad` : ''}.</p>
  ${bars}
  <table class="mini readers-top"><caption>Recorded subscriber locations (top 12)</caption><thead><tr><th scope="col">Place</th><th scope="col">Subscriptions</th></tr></thead><tbody>${R.places.slice(0, 12).map((x) => {
    const guide = READ_PLACE_MAP.get(x.qid || x.k);
    const label = esc([x.name, x.state || x.country].filter(Boolean).join(', '));
    return `<tr><th scope="row">${guide ? `<a href="${rel}city/${guide.cityId}/${guide.own ? '#city-subscribers' : ''}">${label}</a>` : label}</th><td>${x.n.toLocaleString('en-US')}</td></tr>`;
  }).join('')}</tbody></table>
  <p><a class="btn btn-small" href="${rel}subscribers/#papers=${paper}">Map this paper's subscribers →</a></p>
  ${d ? `<p class="small">Source: ${dsCitation(d)}. ${R.unlocated ? `${R.unlocated.toLocaleString('en-US')} subscriptions have no recorded place and are not mapped.` : ''}</p>` : ''}</section>`;
}

// Every curated place has a guide, even before street locations or images are added.
const CITY_IDS = data.place.map(p => p.id);

const ALL_GUIDES = new Map([...data.place.map(p=>[p.id,p.name]),...READ_PLACES.filter(p=>!p.own).map(p=>[p.cityId,p.name])]);
for (const col of mediaConfig.collections || []) for(const id of col.cityGuides || []) if(!ALL_GUIDES.has(id)) throw new Error(`Unknown collection city guide: ${col.id}/${id}`);
const collectionUri = id => `${BASE}collections/${id}/#this`;
function cityCollections(id,rel) {
  const cols=(mediaConfig.collections || []).filter(c=>(c.cityGuides || []).includes(id));
  if(!cols.length)return '';
  return `<section class="city-collections"><h2>Pictures &amp; archival collections</h2><p class="small muted">Related source collections may contain later documentation. Collection dates do not establish dates for every item.</p><ul class="related">${cols.map(c=>`<li><a href="${rel}collections/${c.id}/">${esc(mediaCache.collections[c.id].title)}</a><br><span class="small muted">${esc(c.contextLabel || '')}</span></li>`).join('')}</ul></section>`;
}
const sourceName = (m) => (m.source === 'iiif' ? (m.holder || 'the holder') : 'Flickr');
const rightsLink = (m) => (m.licenseUrl ? `<a href="${esc(m.licenseUrl)}" rel="license">${esc(m.licenseLabel)}</a>` : esc(m.licenseLabel));
const thumbFig = (m, rel, cls = '') => `<li class="thumb ${cls}"><a href="${rel}media/${m.id}/"><img src="${esc(m.image.thumb)}" alt="${esc(m.title)}" loading="lazy" decoding="async"${m.image.width && m.image.height ? ` width="${Math.min(320, m.image.width)}" height="${Math.round(Math.min(320, m.image.width) * m.image.height / m.image.width)}"` : ''}><span class="thumb-cap">${esc(m.title)}${m.date || m.displayDate ? ` <span class="muted">${m.displayDate ? `Photographed ${esc(m.displayDate)}` : `Holder date: ${esc(String(m.date).slice(0, 4))}`}</span>` : ''}</span></a></li>`;
function gallery(rel, items, { heading = 'Pictures and documents', limit = 24, more = '' } = {}) {
  if (!items.length) return '';
  const holders = [...new Set(items.map((m) => m.holder))];
  return `<section class="gallery" aria-labelledby="h-gal-${items[0].id}"><h2 id="h-gal-${items[0].id}">${heading} <span class="muted">(${items.length})</span></h2>
  <ul class="thumbs">${items.slice(0, limit).map((m) => thumbFig(m, rel)).join('')}</ul>
  ${items.length > limit ? `<p class="small">${items.length - limit} more ${more}</p>` : ''}
  <p class="credit-note">Images courtesy of ${holders.map(esc).join(' and ')}. Each is shown from its holder's server and keeps its own license, which this site's CC BY license does not cover.</p></section>`;
}


// ───────────────────────── JSON-LD ─────────────────────────
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const CONTEXT = {
  '@version': 1.1,
  schema: 'https://schema.org/',
  kh: `${BASE}vocab/#`,
  xsd: XSD,
  skos: 'http://www.w3.org/2004/02/skos/core#',
  dcterms: 'http://purl.org/dc/terms/',
  dcat: 'http://www.w3.org/ns/dcat#',
  void: 'http://rdfs.org/ns/void#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  recordedDate: { '@id':'kh:recordedDate' },
  temporalCoverage: 'schema:temporalCoverage',
  spatialCoverage: { '@id':'schema:spatialCoverage', '@type':'@id' },
  name: 'schema:name',
  alternateName: 'schema:alternateName',
  description: 'schema:description',
  disambiguatingDescription: 'schema:disambiguatingDescription',
  address: 'schema:address',
  addressLocality: 'schema:addressLocality',
  addressRegion: 'schema:addressRegion',
  addressCountry: 'schema:addressCountry',
  geo: 'schema:geo',
  latitude: { '@id': 'schema:latitude', '@type': 'xsd:decimal' },
  longitude: { '@id': 'schema:longitude', '@type': 'xsd:decimal' },
  location: { '@id': 'schema:location', '@type': '@id' },
  documented: { '@id':'kh:documentedYear', '@type':'xsd:gYear' },
  foundingDate: { '@id': 'schema:foundingDate', '@type': 'xsd:gYear' },
  dissolutionDate: { '@id': 'schema:dissolutionDate', '@type': 'xsd:gYear' },
  birthDate: { '@id': 'schema:birthDate', '@type': 'xsd:gYear' },
  deathDate: { '@id': 'schema:deathDate', '@type': 'xsd:gYear' },
  startDate: { '@id': 'schema:startDate' },
  endDate: { '@id': 'schema:endDate' },
  homeLocation: { '@id': 'schema:homeLocation', '@type': '@id', '@container': '@set' },
  memberOf: { '@id': 'schema:memberOf' },
  roleName: 'schema:roleName',
  sourceLocator: 'schema:pagination',
  nameAsWritten: 'kh:nameAsWritten',
  readingCertainty: 'kh:readingCertainty',
  derivedFrom: { '@id': 'http://www.w3.org/ns/prov#wasDerivedFrom', '@type': '@id' },
  citation: { '@id': 'schema:citation', '@type': '@id', '@container': '@set' },
  sameAs: { '@id': 'schema:sameAs', '@type': '@id' },
  mainEntityOfPage: { '@id': 'schema:mainEntityOfPage', '@type': '@id' },
  author: 'schema:author',
  publisher: 'schema:publisher',
  datePublished: { '@id': 'schema:datePublished', '@type': 'xsd:gYear' },
  url: { '@id': 'schema:url', '@type': '@id' },
  additionalType: { '@id': 'schema:additionalType', '@type': '@id' },
  rite: { '@id': 'kh:rite', '@type': '@id' },
  orientation: { '@id': 'kh:orientation', '@type': '@id' },
  certainty: { '@id': 'kh:certainty', '@type': '@id' },
  splitFrom: { '@id': 'kh:splitFrom', '@type': '@id' },
  dormantFrom: { '@id': 'kh:dormantFrom', '@type': 'xsd:gYear' },
  dormantUntil: { '@id': 'kh:dormantUntil', '@type': 'xsd:gYear' },
  translation: { '@id': 'kh:nameTranslation', '@language': 'en' },
  birthPlaceLabel: 'kh:birthPlaceLabel',
  occupation: { '@id': 'kh:occupation', '@container': '@set' },
  involves: { '@id': 'kh:involves', '@type': '@id', '@container': '@set' },
  alsoAt: { '@id': 'kh:alsoAt', '@type': '@id', '@container': '@set' },
  containedInPlace: { '@id': 'schema:containedInPlace', '@type': '@id' },
  locationCreated: { '@id': 'schema:locationCreated', '@type': '@id' },
  inLanguage: { '@id': 'schema:inLanguage', '@container': '@set' },
  streetAddress: 'schema:streetAddress',
  frequency: { '@id': 'kh:frequency', '@type': '@id' },
  established: { '@id': 'kh:established', '@type': 'xsd:gYear' },
  closed: { '@id': 'kh:closed', '@type': 'xsd:gYear' },
  built: { '@id': 'kh:built', '@type': 'xsd:gYear' },
  maintainedBy: { '@id': 'kh:maintainedBy', '@type': '@id', '@container': '@set' },
  occupancy: { '@id': 'kh:occupancy', '@container': '@set' },
  occupant: { '@id': 'kh:occupant', '@type': '@id' },
  precision: { '@id': 'kh:locationPrecision', '@type': '@id' },
  atSite: { '@id': 'kh:atSite', '@type': '@id' },
  subjectOf: { '@id': 'schema:subjectOf', '@type': '@id', '@container': '@set' },
  contributor: { '@id': 'schema:contributor', '@container': '@set' },
  proprietor: { '@id': 'kh:proprietor', '@type': '@id', '@container': '@set' },
  supervisedBy: { '@id': 'kh:supervisedBy', '@type': '@id', '@container': '@set' },
  advertisedIn: { '@id': 'kh:advertisedIn', '@type': '@id', '@container': '@set' },
  clergyTitle: { '@id': 'kh:clergyTitle', '@type': '@id', '@container': '@set' },
  published: { '@id': 'schema:datePublished' },
  contentUrl: { '@id': 'schema:contentUrl', '@type': '@id' },
  thumbnailUrl: { '@id': 'schema:thumbnailUrl', '@type': '@id' },
  license: { '@id': 'schema:license', '@type': '@id' },
  creditText: 'schema:creditText',
  identifier: 'schema:identifier',
  isBasedOn: { '@id':'schema:isBasedOn', '@type':'@id' },
  text: 'schema:text',
  about: { '@id': 'schema:about', '@type': '@id', '@container': '@set' },
  isPartOf: { '@id': 'schema:isPartOf', '@type': '@id' },
  contentLocation: 'schema:contentLocation',
  holderDate: 'kh:holderDate',
  photographDate: {'@id':'schema:dateCreated','@type':'xsd:gYear'},
  photographer: 'schema:creator',
  iiifManifest: { '@id': 'kh:iiifManifest', '@type': '@id' },
  iiifService: { '@id': 'kh:iiifImageService', '@type': '@id' },
};
const dateValue = (d) => {
  const s = String(d);
  const t = s.length === 4 ? 'xsd:gYear' : s.length === 7 ? 'xsd:gYearMonth' : 'xsd:date';
  return { '@value': s, '@type': t };
};
const strip = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)));

const SITE_TYPES = { synagogue: 'schema:Synagogue', hospital: 'schema:Hospital', school: 'schema:School', 'matzah-bakery': 'schema:Bakery', lodging: 'schema:LodgingBusiness', 'kosher-restaurant': 'schema:Restaurant', business: 'schema:LocalBusiness', bookstore: 'schema:BookStore', residence: 'schema:House', 'meeting-place': 'schema:Place' };
const INST_TYPES = { periodical: 'schema:Periodical', education: 'schema:EducationalOrganization', hospital: 'schema:Hospital' };

// Contributors (from accepted suggestions) are credited as schema:contributor on every record.
const contributorNodes = (r) => (r.contributors || []).map((c) => strip({ '@type': 'schema:Person', name: c.name || `@${c.github}`,
  sameAs: c.orcid ? `https://orcid.org/${c.orcid}` : undefined, url: c.github ? `https://github.com/${c.github}` : undefined }));
const roleFragment = (id, role) => 'role-' + createHash('sha256')
  .update(JSON.stringify([id, role.org, role.survey, role.role, role.locator])).digest('hex').slice(0, 24);
function node(type, r) {
  const n = nodeBase(type, r);
  if (r.contributors?.length) n.contributor = contributorNodes(r);
  return n;
}
function nodeBase(type, r) {
  const base = { '@id': uri(type, r.id), mainEntityOfPage: docUri(type, r.id), sameAs: [wd(type,r.id), opaqueUri(type,r.id)].filter(Boolean) };
  switch (type) {
    case 'place':
      return strip({ ...base, '@type': ['schema:City'], name: r.name,
        address: { '@type': 'schema:PostalAddress', addressLocality: r.name, addressRegion: r.state, addressCountry: 'US' },
        geo: { '@type': 'schema:GeoCoordinates', latitude: String(r.lat), longitude: String(r.lon) },
        additionalType: undefined, disambiguatingDescription: `${r.region} region` });
    case 'congregation':
      return strip({ ...base, '@type': ['schema:Organization', 'kh:Congregation'], name: r.name, translation: r.translation,
        description: r.note, location: uri('place', r.place), foundingDate: r.founded != null ? String(r.founded) : undefined, documented: institutionReports(r).map(String),
        subjectOf: (r.surveyIds || []).map(id => `${BASE}surveys/${id}/`),
        dissolutionDate: r.dissolved ? String(r.dissolved) : undefined,
        dormantFrom: r.dormant ? String(r.dormant[0]) : undefined, dormantUntil: r.dormant ? String(r.dormant[1]) : undefined,
        rite: conceptUri('rite', r.rite), orientation: conceptUri('orientation', r.orientation), certainty: conceptUri('certainty', r.certainty),
        splitFrom: r.splitFrom ? uri('congregation', r.splitFrom) : undefined,
        citation: r.sources.map((s) => uri('source', s)) });
    case 'institution':
      return strip({ ...base, '@type': [INST_TYPES[r.category] || 'schema:NGO'], name: r.name, description: r.description,
        subjectOf: (r.surveyIds || []).map(id => `${BASE}surveys/${id}/`),
        isPartOf: r.congregation ? uri('congregation', r.congregation) : undefined,
        location: uri('place', r.place), foundingDate: r.founded != null ? String(r.founded) : undefined, documented:institutionReports(r).length ? institutionReports(r).map(String) : undefined, dissolutionDate: r.dissolved ? String(r.dissolved) : undefined,
        additionalType: conceptUri('category', r.category), certainty: conceptUri('certainty', r.certainty),
        citation: r.sources.map((s) => uri('source', s)) });
    case 'periodical':
      return strip({ ...base, '@type': 'schema:Periodical', name: r.name, description: r.description,
        locationCreated: uri('place', r.place), startDate: dateValue(r.founded), endDate: r.ceased ? dateValue(r.ceased) : undefined,
        inLanguage: r.language, frequency: conceptUri('frequency', r.frequency), orientation: conceptUri('orientation', r.orientation),
        certainty: conceptUri('certainty', r.certainty), citation: r.sources.map((s) => uri('source', s)),
        subjectOf: DATASETS.filter((d) => d.about.some((a) => a.type === 'periodical' && a.id === r.id)).map((d) => d.doiUrl || d.page) });
    case 'cemetery':
      return strip({ ...base, '@type': 'schema:Cemetery', name: r.name, description: r.note,
        containedInPlace: uri('place', r.place),
        address: { '@type': 'schema:PostalAddress', streetAddress: r.address, addressLocality: index.place.get(r.place).name, addressRegion: index.place.get(r.place).state, addressCountry: 'US' },
        geo: { '@type': 'schema:GeoCoordinates', latitude: String(r.lat), longitude: String(r.lon) }, precision: conceptUri('precision', r.precision),
        established: String(r.established), closed: r.closed ? String(r.closed) : undefined,
        maintainedBy: (r.owners || []).map((o) => uri('congregation', o)),
        certainty: conceptUri('certainty', r.certainty), citation: r.sources.map((s) => uri('source', s)) });
    case 'site':
      return strip({ ...base, '@type': SITE_TYPES[r.kind] || 'schema:Place', name: r.name, description: r.note,
        foundingDate: r.opened ? String(r.opened) : undefined, dissolutionDate: r.closed ? String(r.closed) : undefined,
        proprietor: (r.proprietors || r.people || []).length && !['synagogue', 'school', 'hospital'].includes(r.kind) ? (r.proprietors || r.people).map((p) => uri('person', p)) : undefined,
        supervisedBy: (r.supervisedBy || []).map((x) => uri(x.type, x.id)), advertisedIn: [...new Set((r.advertisedIn || []).map((x) => uri('periodical', x.periodical)))],
        additionalType: conceptUri('siteKind', r.kind), containedInPlace: uri('place', r.place),
        address: { '@type': 'schema:PostalAddress', streetAddress: r.address, addressLocality: index.place.get(r.place).name, addressRegion: index.place.get(r.place).state, addressCountry: 'US' },
        geo: { '@type': 'schema:GeoCoordinates', latitude: String(r.lat), longitude: String(r.lon) }, precision: conceptUri('precision', r.precision),
        built: r.built ? String(r.built) : undefined,
        occupancy: (r.occupants || []).map((o) => strip({ '@type': 'kh:Occupancy', occupant: uri(typeOfOrg(o.org), o.org),
          startDate: o.from ? dateValue(o.from) : undefined, endDate: o.to ? dateValue(o.to) : undefined })),
        certainty: conceptUri('certainty', r.certainty), citation: r.sources.map((s) => uri('source', s)) });
    case 'person':
      return strip({ ...base, '@type': 'schema:Person', name: r.name, description: r.description,
        birthDate: r.born ? String(r.born) : undefined, deathDate: r.died ? String(r.died) : undefined, clergyTitle: clergyTitles(r).map((t) => conceptUri('clergyTitle', t)), birthPlaceLabel: r.birthPlace, occupation: r.occupation,
        homeLocation: r.places.map((p) => uri('place', p)),
        memberOf: r.roles.map((role) => strip({ '@type': 'schema:Role', roleName: role.role,
          '@id': role.survey ? `${docUri('person', r.id)}#${roleFragment(r.id, role)}` : undefined,
          recordedDate: role.documented ? dateValue(role.documented) : undefined,
          derivedFrom: role.survey ? `${BASE}surveys/${role.survey}/` : undefined,
          citation: role.source ? uri('source', role.source) : undefined,
          sourceLocator: role.locator, nameAsWritten: role.nameAsWritten, readingCertainty: role.readingCertainty,
          subjectOf: role.survey ? [`${BASE}surveys/${role.survey}/`] : undefined, description: role.survey ? `Reported ${role.documented}; ${role.locator}; reading ${role.readingCertainty}; not tenure boundaries.` : undefined,
          startDate: role.start ? dateValue(role.start) : undefined, endDate: role.end ? dateValue(role.end) : undefined,
          memberOf: { '@id': uri(typeOfOrg(role.org), role.org) } })),
        citation: r.sources.map((s) => uri('source', s)) });
    case 'event':
      return strip({ ...base, '@type': 'schema:Event', name: r.name, description: r.description, startDate: dateValue(r.date),
        location: uri('place', r.place), atSite: r.site ? uri('site', r.site) : undefined, alsoAt: (r.alsoAt || []).map((p) => uri('place', p)),
        additionalType: conceptUri('category', r.category), certainty: conceptUri('certainty', r.certainty),
        involves: [...(r.people || []).map((p) => uri('person', p)), ...(r.orgs || []).map((o) => uri(typeOfOrg(o), o))],
        citation: r.sources.map((s) => uri('source', s)) });
    case 'advertisedLocation':
      return strip({...base,'@type':'schema:Place',name:r.name,description:r.note,containedInPlace:uri('place',r.place),address:{'@type':'schema:PostalAddress',streetAddress:r.address,addressLocality:index.place.get(r.place).name},geo:{'@type':'schema:GeoCoordinates',latitude:String(r.lat),longitude:String(r.lon)},precision:conceptUri('precision',r.precision),subjectOf:[...new Set([r.advertisement,...(r.advertisements || [])])].map(id=>uri('advertisement',id)),recordedDate:(r.dates || []).map(dateValue),citation:r.sources.map(id=>uri('source',id))});
    case 'advertisement':
      return strip({ ...base, '@type':'schema:CreativeWork', name:r.name, description:`${r.verificationStatus}. ${r.description} ${r.evidenceCategory || ''}`, disambiguatingDescription:r.nameStatus, recordedDate:r.date ? dateValue(r.date) : undefined, spatialCoverage:r.place ? uri('place',r.place) : advertisementLocality(r) ? `${BASE}city/${advertisementLocality(r).cityId}/#locality` : undefined, about:[...(r.relatedRecord ? [uri(r.relatedRecord.type,r.relatedRecord.id)] : []),...advertisedMapTargets(r.id).map(t=>uri(t.type,t.r.id))], citation:r.sources.map(id=>uri('source',id)) });
    case 'source':
      return strip({ ...base, '@type': `schema:${r.type === 'Article' ? 'Article' : r.type === 'WebSite' ? 'WebSite' : r.type === 'Periodical' ? 'Periodical' : r.type === 'Dataset' ? 'Dataset' : r.type === 'Collection' ? 'Collection' : r.type === 'CreativeWork' ? 'CreativeWork' : 'Book'}`,
        name: r.title, author: r.author, publisher: r.publisher, datePublished: r.year ? String(r.year) : undefined,
        url: r.url, description: r.note });
  }
}
const surveyNode = sv => ({'@id':`${BASE}surveys/${sv.id}/`, '@type':'schema:CreativeWork', name:sv.name, datePublished:sv.form==='statistics-1880'?'1880':sv.date.slice(0,4), temporalCoverage:sv.date, spatialCoverage:{'@id':uri('place',sv.place)}, about:[{ '@id':uri('place',sv.place)}, ...(sv.congregation?[{'@id':uri('congregation',sv.congregation)}]:[]), ...data.institution.filter(o=>(o.surveyIds||[]).includes(sv.id)).map(o=>({'@id':uri('institution',o.id)}))], citation:[{'@id':uri('source',sv.source)}], description:[sv.locator,sv.integrationNote,sv.note].filter(Boolean).join(' ')});
const graph = [...surveys.map(surveyNode), ...Object.entries(data).flatMap(([t, rows]) => rows.map((r) => node(t, r))), ...MEDIA.map(mediaNode), ...DATASETS.map(datasetNode)];

// ───────────── N-Triples (minimal JSON-LD → RDF for our own context) ─────────────
function expandTerm(t) {
  if (/^https?:\/\//.test(t)) return t;
  const [pfx, local] = t.split(':');
  const ns = typeof CONTEXT[pfx] === 'string' ? CONTEXT[pfx] : null;
  if (ns && local !== undefined) return ns + local;
  throw new Error(`Cannot expand term ${t}`);
}
const ntEsc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
let bnodeCount = 0;
function toTriples(n, out) {
  const subj = n['@id'] ? `<${n['@id']}>` : `_:b${++bnodeCount}`;
  for (const [k, v] of Object.entries(n)) {
    if (k === '@id') continue;
    if (k === '@type') {
      for (const t of [].concat(v)) out.push(`${subj} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${expandTerm(t)}> .`);
      continue;
    }
    const def = CONTEXT[k];
    const pred = expandTerm(typeof def === 'string' ? def : def['@id']);
    for (const val of [].concat(v)) {
      if (val && typeof val === 'object' && '@value' in val) {
        out.push(`${subj} <${pred}> "${ntEsc(val['@value'])}"^^<${expandTerm(val['@type'])}> .`);
      } else if (val && typeof val === 'object') {
        if (val['@id'] && Object.keys(val).length === 1) out.push(`${subj} <${pred}> <${val['@id']}> .`);
        else { const o = toTriples(val, out); out.push(`${subj} <${pred}> ${o} .`); }
      } else if (def?.['@type'] === '@id') {
        out.push(`${subj} <${pred}> <${val}> .`);
      } else if (def?.['@type']) {
        out.push(`${subj} <${pred}> "${ntEsc(String(val))}"^^<${expandTerm(def['@type'])}> .`);
      } else if (def?.['@language']) {
        out.push(`${subj} <${pred}> "${ntEsc(String(val))}"@${def['@language']} .`);
      } else {
        out.push(`${subj} <${pred}> "${ntEsc(String(val))}" .`);
      }
    }
  }
  return subj;
}

// ───────────────────────── HTML helpers ─────────────────────────
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const jsonForScript = (o) => JSON.stringify(o, null, 2).replace(/</g, '\\u003c');
// One section model drives primary navigation, related tools and the footer.
const NAV = [
  { href: 'cities/', label: 'Communities', sections: ['cities/'], links: [
    ['cities/#all-places', 'Find a community'], ['maps/all/', 'Map communities and records'], ['subscribers/', 'Subscriber localities'],
  ] },
  { href: 'people/', label: 'People', sections: ['people/'], secondary: false, links: [
    ['database/#type=clergy', 'Clergy records'], ['people/#subscriber-profiles', 'People by newspaper'],
  ] },
  { href: 'institutions/', label: 'Institutions', sections: ['institutions/'], links: [
    ['institutions/#congregations', 'Congregations'], ['institutions/#other-institutions', 'Other institutions'], ['maps/education/', 'Education map'], ['maps/societies/', 'Societies map'],
  ] },
  { href: 'maps/', label: 'Maps', sections: ['maps/'], links: [
    ['maps/all/', 'All records map'], ['atlas/', 'Congregations over time'], ['subscribers/', 'Subscriber map'],
  ] },
  { href: 'sources/', label: 'Sources', sections: ['sources/', 'surveys/', 'newspapers/', 'subscribers/', 'collections/', 'lists-explorer/'], links: [
    ['surveys/', 'Board and UAHC collections'], ['newspapers/', 'Newspapers and subscriptions'],
    ['sources/occident/', 'Occident article index'], ['collections/', 'Pictures and archives'], ['database/#type=sources', 'Bibliography'],
  ] },
  { href: 'research-tools/', label: 'Research tools', sections: ['research-tools/', 'visualizations/'], primary: false, links: [
    ['surveys/#survey-compare', 'Compare historical reports'], ['visualizations/', 'Charts and timelines'], ['network/', 'Knowledge network'],
  ] },
  { href: 'datasets/', label: 'Open data', sections: ['datasets/'], primary: false, links: [
    ['datasets/#download-files', 'All downloads'], ['datasets/#data-documentation', 'Data documentation'], ['datasets/fair/', 'FAIR assessment'], ['vocab/', 'Vocabulary'], ['identifiers/', 'Persistent identifier policy'],
  ] },
];
// The header: four ways into the history, one place for evidence and data, and About.
// Every page belongs to exactly one of these, so the menu always shows where you are.
const PRIMARY_NAV = [
  { href: 'cities/', label: 'Communities', sections: ['cities/'] },
  { href: 'people/', label: 'People', sections: ['people/'] },
  { href: 'institutions/', label: 'Institutions', sections: ['institutions/'] },
  { href: 'maps/', label: 'Maps', sections: ['maps/'] },
  { href: 'sources/', label: 'Sources & data', sections: ['sources/', 'surveys/', 'newspapers/', 'subscribers/', 'collections/', 'lists-explorer/', 'datasets/', 'research-tools/', 'visualizations/', 'network/', 'browse/', 'resources/'] },
  { href: 'about/', label: 'About', sections: ['about/', 'contribute/'] },
];
const RESOURCE_GROUPS = [...NAV.filter(item => item.links.length), {href:'resources/',label:'Project resources',links:[
  ['database/', 'Global search'], ['browse/', 'Browse curated records'], ['people/#subscriber-profiles', 'Browse subscriptions by publication'],
  ['surveys/?collection=published#survey-compare', 'Compare reported figures'], ['maps/board-sources/', 'Board source map'],
  ['database/#type=advertisements', 'Advertisement records'], ['sources/occident/review/', 'Occident source coverage'],
  ['about/', 'About Kehillot'], ['about/#method', 'Methodology'], ['about/#cite', 'How to cite'],
  ['contribute/', 'Contribute or correct a record'], ['contributors/', 'Contributors'],
  ['changelog/', 'What’s New — project updates'],
  ...(listsExplorer ? [['lists-explorer/', 'Lists Explorer evidence']] : []),
]}];
const resourceItems = new Map();
for (const {href, label, links} of RESOURCE_GROUPS) {
  if (href !== 'resources/') resourceItems.set(href, {title:label,group:label});
  for (const [url,title] of links) if (!resourceItems.has(url)) resourceItems.set(url,{title,group:label});
}
const resourceDetails = {
  'database/': ['Search people, places, institutions, sources, and related records.', 'Nineteenth-century Jewish life, primarily in the United States'],
  'browse/': ['Browse the curated records by entity type.'],
  'changelog/': ['Automatically updated, dated history of changes to the site and research data.'],
  'cities/': ['Find local institutions, documented people, historical addresses, and source evidence.'],
  'people/': ['Explore biographies and people documented in subscriber lists.'],
  'institutions/': ['Find congregations, schools, associations, and other organizations.'],
  'atlas/': ['Change the year to see congregations, periodicals, events, and street sites.', '1840–1880 · United States'],
  'surveys/': ['Transcriptions of original returns, correspondence, and published statistics.', '1860–1880 · United States'],
  'subscribers/': ['Compare recorded subscription counts by newspaper, locality, and year.'],
  'sources/occident/': ['Search article titles and follow links to the published transcriptions.', '1843–1853 · Philadelphia-based periodical'],
  'collections/': ['Find photographs, family papers, synagogue records, and business documents.', 'Nineteenth-century records and later documentation'],
  'visualizations/': ['Explore charts on founding rites, congregational growth, clergy tenures, and subscription counts.'],
  'network/': ['Follow links between historical entities and inspect their sources.'],
  'datasets/': ['Get data files, dataset metadata, source citations, and checksums.'],
  'surveys/?collection=published#survey-compare': ['Compare reported figures for congregations and communities.', 'Published statistics and UAHC abstracts · United States'],
  'vocab/': ['Read definitions of controlled terms and download the linked-data context.'],
};
const exportButton = (id, label) => `<button type="button" id="${id}" class="btn btn-small btn-ghost" hidden>${label}</button>`;
const viewExport = 'assets/js/research-export.js';
const projectContact = 'https://www.library.upenn.edu/kislak/judaicadh/about-us';
function layout({ rel, title, description, canonical, body, jsonld, scripts = [], styles = [], current = '', alternate, headerSearch = true }) {
  if (scripts.includes('assets/vendor/leaflet/leaflet.js')) scripts = scripts.flatMap(s => s === 'assets/vendor/leaflet/leaflet.js' ? [s, 'assets/js/terrain.js'] : [s]);
  const section = PRIMARY_NAV.find(item => item.sections.includes(current));
  const pagePath = canonical.startsWith(BASE) ? canonical.slice(BASE.length) : '';
  const fullTitle = title ? `${title} · ${cfg.title}` : `${cfg.title}: ${cfg.subtitle}`;
  return `<!doctype html>
<html lang="${cfg.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
${alternate ? `<link rel="alternate" type="application/ld+json" href="${esc(alternate)}">` : ''}
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:type" content="website">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="${rel}assets/img/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${rel}assets/css/site.css">
${styles.map((s) => `<link rel="stylesheet" href="${rel}${s}">`).join('\n')}
${jsonld ? `<script type="application/ld+json">\n${jsonForScript(jsonld)}\n</script>` : ''}
</head>
<body data-root="${rel}" data-section="${esc(current)}" data-version="${esc(cfg.version)}" data-license="${esc(cfg.license.url)}" data-dataset="${BASE}datasets/#dataset" data-built="${BUILD_DATE}"${sourceRevision ? ` data-revision="${sourceRevision}"` : ''}>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="${rel || './'}"${pagePath === '' && canonical === BASE ? ' aria-current="page"' : ''}><span><strong>${esc(cfg.title)}</strong><small>${esc(cfg.subtitle)}</small></span></a>
    <div class="header-utilities">${headerSearch ? `<form class="header-search" role="search" action="${rel}database/"><label for="site-search" class="visually-hidden">Search records</label><input id="site-search" type="search" name="q" placeholder="Search people, places…" autocomplete="off"><button type="submit">Search</button></form>` : ''}<button id="nav-toggle" class="nav-toggle" type="button" aria-controls="primary-nav" aria-expanded="false" hidden>Menu</button></div><nav id="primary-nav" aria-label="Primary"><ul>
      ${PRIMARY_NAV.map(item => `<li><a href="${rel}${item.href}"${section === item ? ` aria-current="${pagePath === item.href ? 'page' : 'true'}"` : ''}>${esc(item.label)}</a></li>`).join('')}
    </ul></nav>
  </div>
</header>
<main id="main" tabindex="-1">
${body}
</main>
<footer class="site-footer">
  <div class="wrap footer-inner">
    <details class="footer-resource-directory"><summary>Complete site directory</summary><nav class="footer-directory" aria-label="Site directory">${RESOURCE_GROUPS.map(item => `<details class="footer-group"><summary>${esc(item.label)}</summary><ul><li><a href="${rel}${item.href}">${esc(item.label)} overview</a></li>${item.links.map(([href, label]) => `<li><a href="${rel}${href}">${esc(label)}</a></li>`).join('')}</ul></details>`).join('')}</nav></details>
    <p><strong>${esc(cfg.title)}</strong> v${esc(cfg.version)} · Data released under <a href="${cfg.license.url}" rel="license">${esc(cfg.license.name)}</a> · Built ${BUILD_DATE}</p>
    <p><a href="${rel}about/">About</a> · <a href="${rel}about/#cite">How to cite</a> · <a href="${rel}contribute/">Suggest a correction</a> · <a href="${rel}datasets/">Download the data</a> · <a href="${rel}changelog/">What’s new</a> · <a href="${rel}resources/">Site index</a></p>
  </div>
</footer>
${['assets/js/site.js',...scripts].map((s) => `<script src="${rel}${s}" defer></script>`).join('\n')}
</body>
</html>
`;
}
const link = (rel, type, id, label) => `<a href="${rel}${type === 'place' && CITY_IDS.includes(id) ? `city/${id}/` : docPath(type, id)}">${esc(label)}</a>`;
const nameOf = (type, id) => (type === 'source' ? index.source.get(id).title : index[type].get(id).name);
const placeLabel = (id) => { const p = index.place.get(id) || READ_PLACES.find(p=>p.cityId===id); return p ? [p.name,p.state || p.country].filter(Boolean).join(', ') : id; };
const badge = (scheme, key) => `<span class="badge badge-${scheme}-${esc(key)}" title="${esc(VOCAB[scheme].label)}">${esc(conceptLabel(scheme, key))}</span>`;
const formatDate = (d) => {
  const s = String(d); const [y, m, day] = s.split('-');
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return day ? `${Number(day)} ${months[m - 1]} ${y}` : m ? `${months[m - 1]} ${y}` : y;
};
const citationText = (s) => `${s.author ? `${esc(s.author)}, ` : ''}<cite>${esc(s.title)}</cite>${s.place || s.publisher ? ` (${[s.place, s.publisher].filter(Boolean).map(esc).join(': ')}${s.year ? `, ${s.year}` : ''})` : ''}`;

// ───────────────────────── Board of Delegates survey returns ─────────────────────────
const SURVEY_FIGS = [['members', 'Members'], ['males', 'Males'], ['females', 'Females'], ['propertyValue', 'Property ($)'], ['income', 'Income ($)'], ['pupils', 'Pupils'],
  ['instructors', 'Instructors'], ['sessionsPerWeek', 'Sessions/week'], ['attendance', 'Attendance'], ['jewishFamilies', 'Jewish families'], ['births', 'Births'], ['marriages', 'Marriages'], ['deaths', 'Deaths'], ['otherPropertyValue', 'Other property ($)'], ['jewishPopulation', 'Est. Jewish population']];
const surveysById = new Map(surveys.map(sv => [sv.id, sv]));
const surveysByCong = new Map(), surveysByPlace = new Map();
for (const sv of surveys) {
  if (sv.congregation) (surveysByCong.get(sv.congregation) || surveysByCong.set(sv.congregation, []).get(sv.congregation)).push(sv);
  (surveysByPlace.get(sv.place) || surveysByPlace.set(sv.place, []).get(sv.place)).push(sv);
}
for (const m of [surveysByCong, surveysByPlace]) for (const l of m.values()) l.sort((a, b) => a.date.localeCompare(b.date));
const PUBLISHED_FORMS = new Set(['statistics-1880', 'uahc-abstract']);
const surveyKind = sv => sv.form === 'statistics-1880' ? 'Published statistics' : sv.form === 'uahc-abstract' ? 'Published UAHC abstract' : sv.form === 'letter' ? 'Correspondence' : 'Manuscript return';
const surveyDateLabel = sv => sv.form === 'statistics-1880' ? `${sv.date} figures · published 1880` : formatDate(sv.date);
const surveyName = sv => sv.congregation ? nameOf('congregation', sv.congregation) : sv.nameAsWritten;
// `sourcePage` opens the holding library's page viewer, which is a link and never a picture.
const surveyScans = (rel, sv) => [sv.image, ...(sv.moreImages || [])].filter((u) => /\.(?:jpe?g|png)$/.test(u || ''))
  .map((u) => u.startsWith(BASE) ? rel + u.slice(BASE.length) : u);
const surveyScanFigure = (rel, sv) => surveyScans(rel, sv).map((u, i, all) => {
  const page = all.length > 1 ? `, page ${i + 1} of ${all.length}` : '';
  return `<figure class="survey-page"><a href="${esc(u)}"><img class="survey-scan" src="${esc(u)}" alt="Source page for ${esc(sv.nameAsWritten)}, ${esc(sv.date)}${page}" loading="lazy" decoding="async"></a><figcaption><a href="${esc(u)}">Open full-size image${page}</a>${sv.sourcePage ? `<p class="small">Original from the University of Michigan, digitized by Google, via HathiTrust. Public domain in the United States. ${surveyPageLink(sv)}</p>` : ''}</figcaption></figure>`;
}).join('');
const surveyPageLink = (sv) => sv.sourcePage ? `<a href="${esc(sv.sourcePage)}">View this page at HathiTrust ↗</a>` : '';
function surveyBlock(rel, sv, withCong) {
  const src = index.source.get(sv.source);
  const head = `${esc(sv.formLabel)} · ${formatDate(sv.date)}${withCong ? ` · ${sv.congregation ? link(rel, 'congregation', sv.congregation, nameOf('congregation', sv.congregation)) : esc(sv.nameAsWritten)}` : ''}`;
  const figs = SURVEY_FIGS.filter(([k]) => sv.figures?.[k] != null).map(([k, l]) => `${l}: ${esc(sv.figures[k])}`).join(' · ');
  return `<details class="survey" id="survey-${esc(sv.id)}"><summary>${head}</summary>
    <p><a href="${rel}surveys/${esc(sv.id)}/">Read this source record</a></p><p class="small muted">Name as written: ${esc(sv.nameAsWritten)}. ${figs ? `Figures: ${figs}.` : ''}</p>
    <dl class="facts survey-answers">${sv.answers.map((a) => `<div><dt>${esc(a.question)}</dt><dd>${a.answer ? esc(a.answer) : '<span class="muted">(blank)</span>'}</dd></div>`).join('')}</dl>
    ${sv.officers?.length ? `<p><strong>Officers named:</strong> ${sv.officers.map((o) => `${esc(o.name)} <span class="muted">(${esc(o.office)}${o.certainty !== 'certain' ? `, ${esc(o.certainty)} reading` : ''})</span>`).join('; ')}</p>` : ''}
    ${sv.signed ? `<p class="small">Signed: ${esc(sv.signed)}</p>` : ''}${sv.note ? `<p class="small">${esc(sv.note)}</p>` : ''}
    <p class="small">Source: <a href="${rel}${docPath('source', sv.source)}">${esc(src?.title || sv.source)}</a>, ${esc(sv.locator)}. Answers transcribed as written; [?] marks an uncertain reading.</p>${surveyScanFigure(rel, sv)}</details>`;
}
const surveySection = (rel, list, withCong = false) => list?.length ? `<section aria-labelledby="h-surveys"><h2 id="h-surveys">Board of Delegates source records</h2>
  <p class="small muted">Manuscript returns, correspondence, and published statistics. Check the source and date of each record; membership and seat-holder figures follow different source definitions.</p>${list.map((sv) => surveyBlock(rel, sv, withCong)).join('')}</section>` : '';

function surveyObservations(rel, list, {school = false} = {}) {
  if (!list.length) return '';
  const fields = school ? [['pupils','Pupils'],['instructors','Instructors'],['sessionsPerWeek','Sessions/week'],['attendance','Attendance']] : [['members','Reported members'],['propertyValue','Property ($)'],['income','Income ($)']];
  return `<section id="survey-observations"><h2>${school ? 'School reports' : 'Congregation reports'} over time</h2><p>Values are reported for each return, not a continuous series. — means no unambiguous numeric value was extracted, not zero. Read the original answers for definitions, approximations, and uncertain readings.</p><div class="table-wrap"><table><thead><tr><th scope="col">Return date</th>${fields.map(([,l])=>`<th scope="col">${l}</th>`).join('')}</tr></thead><tbody>${list.map(sv=>`<tr><th scope="row"><a href="${rel}surveys/${sv.id}/">${esc(sv.date)}</a></th>${fields.map(([k])=>`<td>${sv.figures?.[k] ?? '—'}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>`;
}
function organizationReports(rel, r) {
  if (!r.reportedOrganization?.length) return '';
  return `<section id="reported-organization"><h2>Organization dates reported in the surveys</h2><p>The atlas uses ${r.founded} as its adopted founding year. These answers may describe different events, including organization, chartering, or reorganization. Conflicting answers are retained rather than substituted for that year.</p><ul>${r.reportedOrganization.map(a=>`<li><a href="${rel}surveys/${a.survey}/">${esc(a.date)} return</a>: “${esc(a.answer)}” <span class="small muted">(${esc(a.locator)})</span></li>`).join('')}</ul></section>`;
}

function placeReferences(rel,guideId) {
  const mentions=communityMentions.filter(m=>m.guide===guideId);
  const local=READ_PLACES.find(p=>p.cityId===guideId);
  const ads=data.advertisement.filter(a=>a.place===guideId || (local && a.locality===local.k));
  if(!mentions.length && !ads.length)return '';
  return `<section id="place-references"><h2>References in other sources</h2>${mentions.map(m=>`<article><h3>${esc(m.placeAsWritten)} · ${esc(m.date)}</h3><blockquote>${esc(m.answer)}</blockquote><p>${esc(m.status)}.</p><p><a href="${rel}surveys/${m.survey}/">Read the survey</a> · ${esc(m.locator)}</p></article>`).join('')}${ads.length?`<ul>${ads.map(a=>`<li>${link(rel,'advertisement',a.id,a.name)} · ${esc(a.date || 'Undated')} · ${esc(a.placeAsRead || '')}</li>`).join('')}</ul>`:''}</section>`;
}
function sourcesSection(rel, ids) {
  if(!ids.length)return `<section><h2 id="h-sources">Sources</h2><p>No direct bibliography is recorded here yet. Follow the linked records for their source evidence.</p></section>`;
  return `<section aria-labelledby="h-sources"><h2 id="h-sources">Sources</h2><ol class="sources">${ids
    .map((id) => `<li>${citationText(index.source.get(id))} — <a href="${rel}${docPath('source', id)}">record</a></li>`).join('')}</ol></section>`;
}
// All suggestion links lead to the public contribution desk, preserving record context.
const suggestUrl = (template, params = {}) => {
  const u = new URL('contribute/', BASE);
  u.searchParams.set('type', template);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
};
// Location proposals stay in the public review workflow; coordinates are never applied directly.
function locateUrl(rel, type, record) {
  const place = type === 'place' ? record : index.place.get(record.place);
  const params = new URLSearchParams({ type: 'location', record: docUri(type, record.id), title: record.name,
    place: place ? `${place.name}, ${place.state}` : '' });
  if (Number.isFinite(record.lat) && Number.isFinite(record.lon)) { params.set('lat', record.lat); params.set('lon', record.lon); }
  return `${rel}contribute/?${esc(params.toString())}`;
}
const SITE_FORM = { synagogue: 'add-site', school: 'add-site', 'matzah-bakery': 'add-site', lodging: 'add-site', 'kosher-restaurant': 'add-site', business: 'add-site', bookstore: 'add-site', cemetery: 'add-cemetery' };
const contributedBy = (r) => (r.contributors?.length ? `<p class="contributed">Contributed by ${r.contributors.map((c) => `${c.github ? `<a href="https://github.com/${esc(c.github)}">` : ''}${esc(c.name || '@' + c.github)}${c.github ? '</a>' : ''}${c.orcid ? ` <a class="orcid" href="https://orcid.org/${esc(c.orcid)}" title="ORCID iD">iD</a>` : ''}`).join(', ')}.</p>` : '');
const LIST_RELATIONS = {
  publication: 'Published in this periodical',
  'list-place': 'Place associated with the list',
  organizer: 'Organizer',
  'named-entry': 'Named in the list',
  'entry-place': 'Place recorded for an entry',
  intermediary: 'Intermediary',
  'credited-role': 'Credited role',
};

const listsExplorerMark = '<span class="lists-explorer-mark"><span class="lists-explorer-mark-icon" aria-hidden="true"></span> Lists Explorer</span>';
const listsExplorerLabel = `<p class="linked-dataset-label">${listsExplorerMark}<span>Linked dataset</span></p>`;

function listsExplorerSection(type, id, rel) {
  const match = listsExplorerRecords.get(type + '/' + id);
  if (!match) return '';
  const byList = new Map();
  for (const item of match.evidence) {
    const items = byList.get(item.listId) || [];
    items.push(item);
    byList.set(item.listId, items);
  }
  const rows = [...byList].map(([id, items]) => {
    const list = externalLists.get(id);
    const printed = items.filter(item => item.entry);
    const relations = [...new Set(items.map(item => LIST_RELATIONS[item.relation]))].join(' · ');
    return `<li><a href="${esc(list.url)}">${esc(list.title)}</a> <span class="muted">${esc(list.date)} · ${esc(relations)}</span>
      ${printed.length ? `<details class="subs"><summary>${printed.length.toLocaleString('en-US')} linked observations</summary><ul>${printed.slice(0, 12).map(({ entry, relation }) => `<li><a href="${esc(entry.url)}">${esc(entry.nameAsPrinted || 'View source entry')}</a> <span class="muted">${esc([LIST_RELATIONS[relation], entry.role, entry.certainty].filter(Boolean).join(' · '))}</span></li>`).join('')}</ul>${printed.length > 12 ? `<p class="small"><a href="${rel}data/lists-explorer.json">Download all linked observations</a></p>` : ''}</details>` : ''}</li>`;
  }).join('');
  return `<section id="linked-lists-explorer" class="claim-evidence linked-dataset" aria-labelledby="h-linked-lists-explorer">
    ${listsExplorerLabel}
    <h2 id="h-linked-lists-explorer">Lists Explorer evidence</h2>
    <p><a href="${esc(match.url)}">Open ${esc(match.name)} in Lists Explorer</a>. Linked by ${match.method === 'wikidata' ? `shared Wikidata ID ${esc(match.wikidataId)}` : 'a reviewed crosswalk'}.</p>
    ${rows ? `<ul>${rows}</ul>` : ''}
    <p class="small"><a href="${rel}lists-explorer/">Browse linked lists and source details</a></p></section>`;
}

function citeBox(type, r) {
  const label = TYPE_INFO[type].label;
  return `<section class="cite" aria-labelledby="h-cite"><h2 id="h-cite">Cite this record</h2>
  <p class="cite-text">“${esc(type === 'source' ? r.title : r.name).replace(/&amp;/g, '&amp;')}.” ${label} record in <cite>${esc(cfg.title)}: ${esc(cfg.subtitle)}</cite>, version ${cfg.version}. <span class="uri">${esc(uri(type, r.id))}</span> (accessed ${BUILD_DATE}).</p>
  ${contributedBy(r)}
  ${['site', 'cemetery', 'place'].includes(type) ? `<p><a class="suggest" href="${locateUrl('../'.repeat(docPath(type,r.id).split('/').filter(Boolean).length), type, r)}">Help locate this place ↗</a> <span class="small muted">Propose a point with a source and location precision.</span></p>` : ''}
  <p class="data-links"><a class="suggest" href="${esc(suggestUrl('correction', { record: docUri(type, r.id), title: `[Correction] ${type === 'source' ? r.title : r.name}` }))}">Suggest a correction</a> · Machine-readable: <a href="index.jsonld" type="application/ld+json" download>JSON-LD profile</a>${type === 'person' ? ` · <a href="related.jsonld" download>Related records and evidence</a>` : ''}${wd(type, r.id) ? ` · Same as <a href="https://www.wikidata.org/wiki/${wikidata[type][r.id]}">Wikidata ${wikidata[type][r.id]}</a>` : ''}</p></section>`;
}
function evidenceSection(type, r, rel) {
  const fields = [['documentedYears','Documented years'],['documented','Documented in sources'],['founded','Founded'],['established','Established'],['built','Built or acquired'],['opened','Opened'],['closed','Closed'],['ceased','Ceased'],['dissolved','Dissolved'],['date','Date']].filter(([f])=>r[f] != null);
  if (Number.isFinite(r.lat) && Number.isFinite(r.lon)) fields.push(['location','Location']);
  if (!fields.length || ['source','advertisement','advertisedLocation'].includes(type)) return '';
  return `<section class="claim-evidence"><h2>Evidence for dates &amp; locations</h2><p class="small muted">A record citation and a passage linked to a particular claim are shown separately.</p>${fields.map(([field,label])=>{
    const entries=claimEvidence[`${type}/${r.id}`]?.[field] || [];
    const value=field==='location' ? `${r.lat}, ${r.lon}${r.precision ? ` · ${r.precision}` : ' · locality center'}` : Array.isArray(r[field]) ? r[field].join(", ") : String(r[field]);
    return `<details id="claim-${field}"><summary>${esc(label)}: ${esc(value)} <span class="small muted">· ${entries.length ? 'passage linked' : 'passage needed'}</span></summary>${entries.length ? entries.map(e=>{const s=index.source.get(e.source);return `<p>${link(rel,'source',s.id,s.title)} — ${esc(e.locator)}${s.url ? ` · <a href="${esc(s.url)}">Read original report ↗</a>` : ''}</p>${e.note ? `<p class="small">${esc(e.note)}</p>` : ''}`;}).join('') : `<p class="small">${(r.sources || []).length ? `Record-level references: ${(r.sources || []).map(id=>link(rel,'source',id,index.source.get(id).title)).join('; ')}. A specific page or passage has not yet been linked to this claim.` : 'No source passage is recorded for these locality coordinates.'}</p>`}<a class="small" href="${esc(suggestUrl('evidence',{record:docUri(type,r.id),title:r.name,claim:field,value}))}">Add or challenge the evidence →</a></details>`;
  }).join('')}</section>`;
}
const dl = (rows) => `<dl class="facts">${rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
const ul = (items, empty = '') => (items.length ? `<ul class="related">${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : empty);
const mapKey = (pts) => {
  const kinds = [...new Set(pts.map((p) => p.kind).filter((k) => k !== 'city'))];
  if (kinds.length) return `<p class="map-caption">${kinds.map((k) => `<span class="mk-sym">${SYM.svg(k, { size: 14 })}</span> ${esc(SYM.label(k).toLowerCase())}`).join(' · ')}${pts.some((p) => p.precision === 'approximate') ? ` · <span class="mk-sym">${SYM.svg('meeting-place', { size: 14, approx: true })}</span> dashed: approximate location` : ''}</p>`;
  return '';
};
const minimap = (pts) => `<figure class="minimap-fig"><div class="minimap" role="img" aria-label="Map showing ${esc(pts.map((p) => p.name).join(', '))}" data-points="${esc(JSON.stringify(pts))}" data-tiles="${esc(TILES)}"></div>${mapKey(pts)}</figure>`;
const ptFor = (placeId) => { const p = index.place.get(placeId); return { name: placeLabel(placeId), lat: p.lat, lon: p.lon, kind: 'city' }; };
const locPt = (type, s, rel) => ({ name: s.name, lat: s.lat, lon: s.lon, kind: type === 'cemetery' ? 'cemetery' : s.kind, precision: s.precision, href: rel + docPath(type, s.id) });
const lifespan = (r) => (r.born || r.died ? `${r.born || '?'}–${r.died || '?'}` : 'dates unknown');
const span = (a, b) => (a ? `${a}${b ? `–${b}` : '–'}` : '');
const precisionNote = (s) => (s.precision === 'approximate' ? ' <span class="muted">(approximate location)</span>' : '');
const coords = (s) => `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)} ${badge('precision', s.precision)}`;
const roleEvidence = (rel, role) => role.survey ? ` <span class="small muted">· <a href="${rel}surveys/${esc(role.survey)}/">Documented ${esc(role.documented)}</a>; ${esc(role.locator)}; name reading: ${esc(role.readingCertainty)}. Date records the report, not the tenure.</span>` : '';
const peopleList = (rel, roles, empty = 'None recorded yet.') => ul(roles.map((x) => `${link(rel, 'person', x.person.id, x.person.name)} — ${esc(x.role)}${roleEvidence(rel,x)}${x.start ? ` <span class="muted">${span(x.start, x.end)}</span>` : ''}`), `<p class="muted">${empty}</p>`);
const eventList = (rel, evs) => (evs.length ? `<section><h2>Events</h2>${ul(evs.map((e) => `${link(rel, 'event', e.id, e.name)} <span class="muted">${formatDate(e.date)}</span>`))}</section>` : '');
const buildingsList = (rel, rows) => ul(rows.map((x) => `${link(rel, 'site', x.site.id, x.site.name)} <span class="muted">${esc(x.site.address)}${x.from ? `, ${span(x.from, x.to)}` : ''}</span>${precisionNote(x.site)}`));
const cemList = (rel, rows) => ul(rows.map((c) => `${link(rel, 'cemetery', c.id, c.name)} <span class="muted">est. ${c.established}${c.closed ? `, closed ${c.closed}` : ''}</span>${precisionNote(c)}`));
const connectionsUrl = (rel, id) => `${rel}network/#${new URLSearchParams({node: id})}`;

// ───────────────────────── entity pages ─────────────────────────
function advertisementHistory(r) {
  if(r.attestations.length<2)return '';
  return `<section><h2>Addresses over time</h2><p class="small">Each row is a source mention, not a continuous period of operation. Contact addresses may differ from the advertised premises.</p><div class="table-wrap"><table><thead><tr><th>Dated mention</th><th>Address as read</th><th>Contact as read</th><th>Evidence</th></tr></thead><tbody>${r.attestations.map((a,i)=>`<tr><td>${esc(a.date || 'Uncertain')}</td><td>${esc(a.addressAsRead || 'Not supplied')}</td><td>${esc(a.contactAsRead || 'Not supplied')}</td><td><a href="#mention-${i+1}">Notice ${i+1}</a></td></tr>`).join('')}</tbody></table></div></section>`;
}
// Relationship index shared by the Connections sections and the Knowledge Network (scripts/connections.mjs).
const connections = buildConnections({ data, index, typeOfOrg, readers: READERS, readPlaces: READ_PLACES, datasetFor, isNamedIndividual, subscriberPath, docPath, atlasEnd: ATLAS_END });
const CONNECTED_TYPES = ['person', 'place', 'congregation', 'institution', 'periodical'];
const CONNECTION_SCRIPTS = ['assets/js/connections-core.js', 'assets/js/connections.js'];
function personSections(r, rel) {
  const section = (id, label, body) => ({id, label, body});
  const eventRows = eventsByPerson.get(r.id) || [];
  const timeline = [
    ...(r.born ? [[String(r.born), 'Born']] : []),
    ...(r.died ? [[String(r.died), 'Died']] : []),
    ...eventRows.map(e => [String(e.date), link(rel, 'event', e.id, e.name)]),
    ...r.roles.flatMap(role => {
      const date = role.documented || role.start;
      if (!date) return [];
      const type = typeOfOrg(role.org);
      const target = link(rel,type,role.org,nameOf(type,role.org));
      if (role.survey) return [[String(date), `<a href="#${roleFragment(r.id,role)}">${esc(role.role)} documented</a> · ${target}`]];
      const label = `${esc(role.role)} · ${target}`;
      return [[String(date), label + (role.end ? ` · through ${esc(role.end)}` : '')]];
    }),
  ].sort(([a],[b]) => a.localeCompare(b));
  const roles = list => ul(list.map(role => {
    const type = typeOfOrg(role.org), anchor = role.survey ? roleFragment(r.id, role) : null;
    return `${anchor ? `<a id="${anchor}" href="#${anchor}" aria-label="Permanent link to ${esc(role.role)} observation">${esc(role.role)}</a>` : esc(role.role)},
      ${link(rel,type,role.org,nameOf(type,role.org))}${roleEvidence(rel,role)}
      ${role.nameAsWritten ? `<span class="small">Recorded as “${esc(role.nameAsWritten)}”.</span>` : ''}
      ${role.start ? `<span class="muted">${span(role.start,role.end)}</span>` : ''}`;
  }));
  const publications = r.roles.filter(role => typeOfOrg(role.org) === 'periodical');
  const institutions = r.roles.filter(role => typeOfOrg(role.org) !== 'periodical');
  const pictures = mediaByRecord.get(`person/${r.id}`) || [];
  const sections = [
    section('overview', 'Overview', `${r.description ? `<p class="lede">${esc(r.description)}</p>` : ''}
      ${dl([['Lived', r.born || r.died ? lifespan(r) : ''], ['Clergy', clergyTitles(r).map(t => badge('clergyTitle',t)).join(' ')],
        ['Birthplace',esc(r.birthPlace)], ['Occupation',esc(r.occupation.join(', '))], ['Certainty',r.certainty ? badge('certainty',r.certainty) : '']])}`),
    timeline.length && section('timeline', 'Timeline', ul(timeline.map(([date,label]) => `<strong>${esc(date)}</strong> · ${label}`))),
    r.places.length && section('places', 'Places', ul(r.places.map(id => `<a href="${rel}city/${id}/">${esc(placeLabel(id))}</a> · ${link(rel,'place',id,'Place record')}`))),
    institutions.length && section('institutions', 'Institutions', roles(institutions)),
    publications.length && section('publications', 'Publications', roles(publications)),
    (eventRows.length || pictures.length) && section('events-pictures', 'Events and pictures',
      `${eventList(rel,eventRows)}${gallery(rel,pictures)}`),
  ].filter(item => item && item.body.trim());
  const sourceList = sourcesSection(rel,r.sources);
  const anchors = [...sections, ...(connections.count(`person/${r.id}`) ? [{id:'connections',label:'Connections'}] : []), ...(sourceList ? [{id:'h-sources',label:'Sources'}] : []), {id:'h-cite',label:'Data and citation'}];
  return `<nav class="section-nav" aria-label="Person profile sections">${anchors.map(({id,label}) => `<a href="#${id}">${label}</a>`).join('')}</nav>
    ${sections.map(({id,label,body}) => `<section class="person-section" id="${id}"><h2>${label}</h2>${body}</section>`).join('')}${sourceList}`;
}

function personGraph(r) {
  const roles = r.roles;
  const relatedSurveys = new Set(roles.map(role => role.survey).filter(Boolean));
  const sources = new Set([...r.sources, ...roles.map(role => role.source).filter(Boolean)]);
  const records = [
    node('person',r),
    ...r.places.map(id => node('place',index.place.get(id))),
    ...roles.map(role => node(typeOfOrg(role.org),orgLike(role.org))),
    ...(eventsByPerson.get(r.id) || []).map(event => node('event',event)),
    ...surveys.filter(sv => relatedSurveys.has(sv.id)).map(surveyNode),
    ...[...sources].map(id => node('source',index.source.get(id))),
    ...(mediaByRecord.get(`person/${r.id}`) || []).map(mediaNode),
  ];
  return { '@context':CONTEXT, '@graph':[...new Map(records.map(record => [record['@id'],record])).values()] };
}

function recordConnections(type, r, rel, notices) {
  const groups = [];
  const entry = (target, id, note = '') => `${link(rel, target, id, nameOf(target, id))}${note ? ` <span class="connection-note">${esc(note)}</span>` : ''}`;
  const group = (label, entries) => {
    const items = [...new Set(entries)];
    if (items.length) groups.push({ label, items });
  };
  const key = `${type}/${r.id}`, linked = CONNECTED_TYPES.includes(type) && connections.count(key);
  const surveyLinks = ids => [...new Set(ids)].map(id => {
    const survey = surveysById.get(id);
    return `<a href="${rel}surveys/${id}/">${esc(surveyName(survey))}</a> <span class="connection-note">${esc(surveyKind(survey))} · ${esc(surveyDateLabel(survey))}</span>`;
  });

  // People, places, institutions and newspapers are listed in the Connections section below the record.
  if (type === 'person') group('Reports naming this person', surveyLinks(r.roles.map(role => role.survey).filter(Boolean)));
  if (['congregation', 'institution', 'periodical'].includes(type)) {
    group('Buildings and burial grounds', [
      ...(sitesByOrg.get(r.id) || []).map(s => entry('site', s.site.id, span(s.from, s.to))),
      ...(cemByOwner.get(r.id) || []).map(c => entry('cemetery', c.id)),
    ]);
  }
  if (type === 'congregation') group('Historical reports', surveyLinks((surveysByCong.get(r.id) || []).map(survey => survey.id)));
  if (type === 'institution') group('Historical reports', surveyLinks(r.surveyIds || []));
  if (type === 'place') group('Historical reports', surveyLinks((surveysByPlace.get(r.id) || []).map(survey => survey.id)));
  if (type === 'periodical') {
    group('Explore this newspaper', [
      ...(r.id === 'occident' ? [`<a href="${rel}sources/occident/">Article index</a>`] : []),
      ...(READERS[r.id] ? [`<a href="#h-read-${r.id}">Recorded subscriptions</a>`] : []),
    ]);
  }
  if (type === 'site') group('Used by', (r.occupants || []).map(o => entry(typeOfOrg(o.org), o.org, span(o.from, o.to))));
  if (type === 'cemetery') group('Maintained by', (r.owners || []).map(id => entry('congregation', id)));
  if (type === 'event') {
    group('People', (r.people || []).map(id => entry('person', id)));
    group('Organizations', (r.orgs || []).map(id => entry(typeOfOrg(id), id)));
  }
  if (notices.length) group('Advertisement evidence', notices.map(a => entry('advertisement', a.id, a.date || 'Date uncertain')));

  return `<aside class="record-connections" aria-labelledby="record-connections"><h2 id="record-connections">Follow the connections</h2>
    ${linked ? `<p>Linked to ${connections.summary(key)}. <a href="#connections">See every connection</a></p>` : ''}
    ${groups.map(({label, items}) => `<h3>${label}</h3>${ul(items.slice(0, 2))}${items.length > 2 ? `<details><summary>${items.length - 2} more · ${label.toLowerCase()}</summary>${ul(items.slice(2))}</details>` : ''}`).join('')}
    ${linked ? `<p><a href="${connectionsUrl(rel, key)}">View this record in the network</a></p>` : ''}</aside>`;
}

function entityBody(type, r, rel) {
  const parent = { person: ['people/', 'People'], place: ['cities/', 'Communities'], congregation: ['institutions/', 'Institutions'], institution: ['institutions/', 'Institutions'] }[type]
    || [`browse/#${type}`, TYPE_INFO[type].plural];
  const crumbs = `<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="${rel}">Home</a></li><li><a href="${rel}${parent[0]}">${parent[1]}</a></li><li aria-current="page">${esc(type === 'source' ? r.title : r.name)}</li></ol></nav>`;
  const facts = rows => dl(rows.map(([label,value])=>{
    const field=({'Documented years':'documentedYears','Founded':'founded','Documented in sources':'documented','Established':'established','Built or acquired':'built','Date':'date','Dissolved / merged':'dissolved','Ceased':'dissolved','Closed to burials':'closed','Location':'location','Coordinates':'location','Address':'location'})[label];
    const available=field==='location' ? Number.isFinite(r.lat) && Number.isFinite(r.lon) : field && r[field]!=null;
    return [label,available && value!=null && value!=='' ? `${value} <a class="fact-evidence-link" href="#claim-${field}">Evidence</a>` : value];
  }));
  let main = '', aside = '';
  if (type === 'place') {
    const cs = (congByPlace.get(r.id) || []).sort((a, b) => a.founded - b.founded);
    const is = (instByPlace.get(r.id) || []).sort((a,b)=>institutionYear(a)-institutionYear(b));
    const pers = (perByPlace.get(r.id) || []).sort((a, b) => a.founded - b.founded);
    const sites = (siteByPlace.get(r.id) || []).sort((a, b) => (a.built || 0) - (b.built || 0));
    const cems = (cemByPlace.get(r.id) || []).sort((a, b) => a.established - b.established);
    const es = [...(eventByPlace.get(r.id) || []), ...(eventAlsoByPlace.get(r.id) || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const ps = peopleByPlace.get(r.id) || [];
    const count = (y) => cs.filter((c) => activeIn(c, y) && !dormantIn(c, y)).length;
    const none = '<p class="muted">None recorded.</p>';
    main = `<p class="lede">${cs.length} congregation${cs.length === 1 ? '' : 's'}, ${sites.length} site${sites.length === 1 ? '' : 's'} and ${cems.length} cemeter${cems.length === 1 ? 'y' : 'ies'} recorded in ${esc(r.name)}.</p>
    ${facts([['State', esc(r.state)], ['Region', esc(r.region)], ['Coordinates', `${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}`],
      ['Active congregations', `${Y0}: ${count(Y0)} · 1850: ${count(1850)} · 1860: ${count(1860)} · ${Y1}: ${count(Y1)}`]])}
    <section><h2>Congregations</h2>${ul(cs.map((c) => `${link(rel, 'congregation', c.id, c.name)} <span class="muted">${institutionDateLabel(c)}</span> ${badge('rite', c.rite)}`), none)}</section>
    ${readersSection(rel, r.id)}
    ${surveySection(rel, surveysByPlace.get(r.id), true)}
    <section><h2>Synagogues and other sites</h2>${ul(sites.map((s) => `${link(rel, 'site', s.id, s.name)} <span class="muted">${esc(s.address)}${s.built ? `, ${s.built}` : ''}</span>${precisionNote(s)}`), none)}</section>
    <section><h2>Cemeteries</h2>${cemList(rel, cems) || none}</section>
    <section><h2>Institutions</h2>${ul(is.map((o) => `${link(rel, 'institution', o.id, o.name)} <span class="muted">${institutionDateLabel(o)}</span>`), none)}</section>
    <section><h2>Advertisements and research leads</h2>${ul(data.advertisement.filter(a=>a.place===r.id).map(a=>`${link(rel,'advertisement',a.id,a.name)} · ${esc(a.date || 'Date uncertain')} · ${esc(a.verificationStatus)}`),none)}</section>
    <section><h2>Periodicals</h2>${ul(pers.map((o) => `${link(rel, 'periodical', o.id, o.name)} <span class="muted">${span(o.founded, o.ceased)}</span>`), none)}</section>
    <section><h2>Events</h2>${ul(es.map((e) => `${link(rel, 'event', e.id, e.name)} <span class="muted">${formatDate(e.date)}</span>`), none)}</section>
    <section><h2>People</h2>${ul(ps.map((p) => `${link(rel, 'person', p.id, p.name)} <span class="muted">${lifespan(p)}</span>`), none)}</section>`;
    const inner = [...sites.map((s) => locPt('site', s, rel)), ...cems.map((c) => locPt('cemetery', c, rel))];
    aside = `<p><a class="btn btn-ghost" href="${rel}atlas/#city=${r.id}">Zoom to ${esc(r.name)} streets ↗</a></p>` + (CITY_IDS.includes(r.id) ? `<p class="guide-link"><a class="btn" href="${rel}city/${r.id}/">Explore Jewish ${esc(r.name)} →</a></p>` : '') + minimap(inner.length ? inner : [ptFor(r.id)]);
  } else if (type === 'congregation') {
    const roles = rolesByOrg.get(r.id) || [];
    const kids = splits.get(r.id) || [];
    const evs = eventsByOrg.get(r.id) || [];
    const sites = (sitesByOrg.get(r.id) || []).sort((a, b) => (a.from || 0) - (b.from || 0));
    const cems = cemByOwner.get(r.id) || [];
    main = `${r.translation ? `<p class="translation">“${esc(r.translation)}”</p>` : ''}${r.note ? `<p class="lede">${esc(r.note)}</p>` : ''}
    ${facts([['Place', link(rel, 'place', r.place, placeLabel(r.place))], ['Founded', r.founded != null ? `${r.founded} ${badge('certainty', r.certainty)}` : 'Not established'], ['Documented years', r.documentedYears?.join(', ')],
      ['Dissolved / merged', r.dissolved], ['Without resident congregation', r.dormant ? `${r.dormant[0]}–${r.dormant[1]}` : ''],
      ['Rite at founding', badge('rite', r.rite)], ['Orientation by c. 1870', badge('orientation', r.orientation)],
      ['Formed from', r.splitFrom ? link(rel, 'congregation', r.splitFrom, nameOf('congregation', r.splitFrom)) : ''],
      ['Gave rise to', kids.map((k) => link(rel, 'congregation', k.id, k.name)).join(', ')]])}
    ${sites.length ? `<section><h2>Buildings</h2>${buildingsList(rel, sites)}</section>` : ''}
    ${cems.length ? `<section><h2>Cemeteries</h2>${cemList(rel, cems)}</section>` : ''}
    <section><h2>Clergy and members</h2>${peopleList(rel, roles)}</section>
    ${organizationReports(rel, r)}
    ${surveyObservations(rel, surveysByCong.get(r.id) || [])}
    ${schoolsByCong.has(r.id) ? `<section><h2>Associated schools</h2>${ul(schoolsByCong.get(r.id).map(o=>link(rel,'institution',o.id,o.name)))}</section>` : ''}
    ${surveySection(rel, surveysByCong.get(r.id))}
    ${eventList(rel, evs)}
    ${sourcesSection(rel, r.sources)}`;
    const inner = [...sites.map((x) => locPt('site', x.site, rel)), ...cems.map((c) => locPt('cemetery', c, rel))];
    aside = minimap(inner.length ? inner : [{ ...ptFor(r.place), name: `${r.name}, ${placeLabel(r.place)}` }]);
  } else if (type === 'institution') {
    const roles = rolesByOrg.get(r.id) || [];
    const sites = sitesByOrg.get(r.id) || [];
    main = `<p class="lede">${esc(r.description)}</p>
    ${facts([['Type', badge('category', r.category)], ['Place', link(rel, 'place', r.place, placeLabel(r.place))], ['Founded', r.founded != null ? `${r.founded} ${badge('certainty', r.certainty)}` : 'Not yet established from the sources'], ['Documented in sources', r.documented ? `${r.documented} ${badge('certainty', r.certainty)} <span class="small muted">This is a documentary date, not a founding date.</span>` : ''], ['Documented years', r.documentedYears?.join(', ')], ['Ceased', r.dissolved]])}
    ${sites.length ? `<section><h2>Buildings and meeting places</h2>${buildingsList(rel, sites)}</section>` : ''}
    ${r.congregation ? `<p>Congregation: ${link(rel,'congregation',r.congregation,nameOf('congregation',r.congregation))}</p>` : ''}
    ${r.category==='education' ? surveyObservations(rel, surveys.filter(sv=>(r.surveyIds || []).includes(sv.id)), {school:true}) : ''}
    ${surveySection(rel, surveys.filter(sv=>(r.surveyIds || []).includes(sv.id)))}
    <section><h2>People</h2>${peopleList(rel, roles)}</section>
    ${eventList(rel, eventsByOrg.get(r.id) || [])}
    ${sourcesSection(rel, r.sources)}`;
    aside = minimap(sites.length ? sites.map((x) => locPt('site', x.site, rel)) : [ptFor(r.place)]);
  } else if (type === 'periodical') {
    main = `<p class="lede">${esc(r.description)}</p>
    ${facts([['Published at', link(rel, 'place', r.place, placeLabel(r.place))], ['Years', `${span(r.founded, r.ceased)} ${badge('certainty', r.certainty)}`],
      ['Language', esc(r.language.map((l) => LANGS[l]).join(', '))], ['Frequency', badge('frequency', r.frequency)], ['Religious orientation', badge('orientation', r.orientation)]])}
    ${r.id === 'occident' ? `<p><a class="btn btn-small" href="${rel}database/#type=advertisements&amp;publication=The%20Occident">Places mentioned in advertisements →</a></p>` : ''}
    ${periodicalReadership(rel, r.id)}
    <section><h2>Editors and staff</h2>${peopleList(rel, rolesByOrg.get(r.id) || [])}</section>
    ${eventList(rel, eventsByOrg.get(r.id) || [])}
    ${sourcesSection(rel, r.sources)}`;
    aside = minimap([ptFor(r.place)]);
  } else if (type === 'cemetery') {
    main = `${r.note ? `<p class="lede">${esc(r.note)}</p>` : ''}
    ${facts([['City', link(rel, 'place', r.place, placeLabel(r.place))], ['Address', esc(r.address)], ['Established', `${r.established} ${badge('certainty', r.certainty)}`],
      ['Closed to burials', r.closed], ['Maintained by', (r.owners || []).map((o) => link(rel, 'congregation', o, nameOf('congregation', o))).join(' · ')],
      ['Location', coords(r)]])}
    ${sourcesSection(rel, r.sources)}`;
    aside = minimap([locPt('cemetery', r, rel)]);
  } else if (type === 'site') {
    const evs = eventsBySite.get(r.id) || [];
    main = `${r.note ? `<p class="lede">${esc(r.note)}</p>` : ''}
    ${facts([['Kind', badge('siteKind', r.kind)], ['City', link(rel, 'place', r.place, placeLabel(r.place))], ['Address', esc(r.address)],
      ['Built or acquired', r.built ? `${r.built} ${badge('certainty', r.certainty)}` : ''],
      ['In business', r.opened || r.closed ? span(r.opened || '?', r.closed) : ''],
      ['Proprietors', (r.proprietors || (!['synagogue', 'school', 'hospital'].includes(r.kind) ? r.people : null) || []).map((p) => link(rel, 'person', p, nameOf('person', p))).join(', ')],
      ['Kosher supervision', (r.supervisedBy || []).map((x) => link(rel, x.type, x.id, nameOf(x.type, x.id))).join(', ')],
      ['Advertised in', (r.advertisedIn || []).map((x) => `<i>${link(rel, 'periodical', x.periodical, nameOf('periodical', x.periodical))}</i>${x.date ? ` <span class="muted">${esc(x.date)}</span>` : ''}`).join('; ')],
      ['Location', coords(r)]])}
    <section><h2>Used by</h2>${ul((r.occupants || []).map((o) => `${link(rel, typeOfOrg(o.org), o.org, nameOf(typeOfOrg(o.org), o.org))}${o.from ? ` <span class="muted">${span(o.from, o.to)}</span>` : ''}`), '<p class="muted">None recorded.</p>')}</section>
    ${eventList(rel, evs)}
    ${sourcesSection(rel, r.sources)}`;
    aside = minimap([locPt('site', r, rel)]);
  } else if (type === 'person') {
    main = personSections(r, rel);
    aside = minimap(r.places.map(ptFor));
  } else if (type === 'event') {
    const site = r.site ? index.site.get(r.site) : null;
    main = `<p class="lede">${esc(r.description)}</p>
    ${facts([['Date', `<time datetime="${esc(r.date)}">${formatDate(r.date)}</time> ${badge('certainty', r.certainty)}`], ['Category', badge('category', r.category)],
      ['Place', link(rel, 'place', r.place, placeLabel(r.place))], ['Site', site ? `${link(rel, 'site', site.id, site.name)} <span class="muted">${esc(site.address)}</span>` : ''],
      ['Also at', (r.alsoAt || []).map((p) => link(rel, 'place', p, placeLabel(p))).join(' · ')],
      ['People', (r.people || []).map((p) => link(rel, 'person', p, nameOf('person', p))).join(' · ')],
      ['Organizations', (r.orgs || []).map((o) => link(rel, typeOfOrg(o), o, nameOf(typeOfOrg(o), o))).join(' · ')]])}
    ${sourcesSection(rel, r.sources)}`;
    aside = minimap(site ? [locPt('site', site, rel)] : [r.place, ...(r.alsoAt || [])].map(ptFor));
  } else if (type === 'advertisedLocation') {
    const ad=index.advertisement.get(r.advertisement);
    main=`<p class="lede">${esc(r.address)}</p>${facts([['Advertised place',[...new Set([r.advertisement,...(r.advertisements || [])])].map(id=>link(rel,'advertisement',id,index.advertisement.get(id).name)).join('; ')],['City',link(rel,'place',r.place,placeLabel(r.place))],['Location precision',esc(r.precision)+' · '+esc(r.extent)],['Recorded notices',esc(r.dates?.join(', ') || 'Date unresolved')],['Coordinates',`${r.lat}, ${r.lon}`]])}<p>${esc(r.note)}</p><p class="small">${esc(r.method)}</p><section id="claim-location"><h2>Location evidence</h2><p>The notice supplies the historical address; the map references below anchor its geography.</p>${ul((r.geometrySources||[]).map(g=>`<a href="${esc(g.url)}">${esc(g.title)}</a>`))}${sourcesSection(rel,r.sources)}</section><p><a class="btn" href="${rel}city/${r.place}/?when=all&amp;tour=1&amp;stop=${r.id}#journey">View this address on the city map →</a></p>`;
    aside=minimap([locPt('advertisedLocation',r,rel)]);
  } else if (type === 'advertisement') {
    const addresses = [...new Set(r.attestations.map(a=>a.addressAsRead).filter(Boolean))];
    main = `<p class="lede">${esc(r.description)}</p>
      <p class="small research-status">OCR reading · scan check pending${r.proposal ? ' · proposed institution' : ''}</p>
      ${facts([['Type',esc(r.adKind)],['Place',esc(r.placeAsRead)],['First dated mention',esc(r.date || 'Not established')],['Address as read',addresses.length>1 ? 'See address history below' : esc(r.addressAsRead || 'Not supplied')],['Proprietor or contact as read',esc(r.contactAsRead)],['Rate as printed',esc(r.rateAsPrinted)]])}
      ${r.date && !r.inAtlasPeriod ? `<p class="small">This notice is outside the atlas period of ${Y0}–${Y1}; it remains available for research.</p>` : ''}
      ${r.proposal ? '<p class="small">This is a proposal, not evidence of an operating institution.</p>' : ''}
      ${r.relatedRecord ? `<p>Related record: ${link(rel,r.relatedRecord.type,r.relatedRecord.id,nameOf(r.relatedRecord.type,r.relatedRecord.id))}</p>` : ''}
      ${advertisedMapTargets(r.id).length ? `<section><h2>On the city map</h2>${ul(advertisedMapTargets(r.id).map(({r:l})=>`<a href="${rel}city/${l.place}/?when=all&amp;tour=1&amp;stop=${l.id}#journey">${esc(l.address)}</a> <span class="small muted">· ${esc(l.precision)} ${esc(l.extent || 'site')}</span>`))}</section>` : ''}
      ${advertisementHistory(r)}
      <section><h2>Supporting notices</h2><p class="small">Notice dates describe the evidence, not an opening date or a complete lifespan.</p>
      ${r.attestations.map((a,i)=>`<details class="archive-volume" id="mention-${i+1}"><summary>${esc(a.date || 'Date uncertain')} · ${esc(r.publication)} · notice ${i+1}</summary>
        <p>${link(rel,'source',a.source,index.source.get(a.source).title)}<br><span class="small">${esc(a.locator)}</span></p>
        <p class="small">${esc(a.dateBasis || '')}${!a.date && a.fileDate ? ` File label: ${esc(a.fileDate)}; not accepted as a dated mention.` : ''}</p>
        ${a.addressAsRead ? `<p><strong>Address as read:</strong> ${esc(a.addressAsRead)}</p>` : ''}
        ${a.contactAsRead ? `<p><strong>Contact as read:</strong> ${esc(a.contactAsRead)}</p>` : ''}
        ${a.peopleAsRead?.length ? ul(a.peopleAsRead.map(p=>`${esc(p.name)} — ${esc(p.role)}`)) : ''}
        <blockquote>${esc(a.text)}</blockquote>${a.note ? `<p class="small">${esc(a.note)}</p>` : ''}</details>`).join('')}</section>
      <details class="research-profile"><summary>Verification notes</summary><div>${dl([['Name status',esc(r.nameStatus)],['Date basis',esc(r.dateBasis)],['Evidence category',esc(r.evidenceCategory)]])}<p>${advertisedMapTargets(r.id).length ? `${advertisedMapTargets(r.id).length} address locations are mapped, with precision and evidence recorded separately.` : advertisementPoint(r) ? 'The address is unresolved. The overview map identifies the city only.' : 'This address has not yet been located.'}</p></div></details>
      <details class="research-profile"><summary>Record bibliography</summary>${sourcesSection(rel,r.sources)}</details>
      <p><a href="${rel}database/#type=advertisements">Find another advertised place →</a></p>`;
    aside = advertisedMapTargets(r.id).length ? minimap(advertisedMapTargets(r.id).map(t=>locPt(t.type,t.r,rel))) : advertisementPoint(r) ? minimap([{...advertisementPoint(r),name:r.placeAsRead,kind:'city'}]) : '';
  } else if (type === 'source') {
    const cites = citedBy.get(r.id) || [];
    main = `${surveys.some(sv=>sv.source===r.id)?`<p><a class="btn" href="${rel}surveys/collections/${r.id}/">Explore this Board collection →</a></p>`:''}<p class="lede">${citationText(r)}</p>${r.note ? `<p>${esc(r.note)}</p>` : ''}${r.url ? `<p><a href="${esc(r.url)}">${esc(r.url)}</a></p>` : ''}
    ${r.transcriptionUrl ? r.transcriptionUrl.startsWith(LISTS_EXPLORER_SITE)
      ? `<div class="linked-dataset">${listsExplorerLabel}<p><a href="${esc(r.transcriptionUrl)}">View scans, statistical tables and CSVs in Lists Explorer</a></p></div>`
      : `<p><a class="btn" href="${esc(r.transcriptionUrl)}">View source scans, statistical tables and CSVs →</a></p>` : ''}
    <section><h2>Cited by ${cites.length} record${cites.length === 1 ? '' : 's'}</h2>${ul(cites.map(({ type: t, r: x }) => `${link(rel, t, x.id, x.name)} <span class="muted">${TYPE_INFO[t].label}</span>`))}</section>`;
  }
  const notices = ['source','advertisement'].includes(type) ? [] : data.advertisement.filter(a=>
    (a.relatedRecord?.type===type && a.relatedRecord.id===r.id) || (type==='site' && a.knownSites?.includes(r.id)));
  if (!main.includes('id="h-sources"') && type!=='source') main += sourcesSection(rel,type==='place' ? [...new Set([...(r.sources||[]),...surveys.filter(sv=>sv.place===r.id).map(sv=>sv.source)])] : r.sources || []);
  const roleYears=(r.roles||[]).map(role=>Number(String(role.documented || role.start || '').slice(0,4))).filter(Boolean);
  const recordYear = r.documentedYears?.at(-1) || r.documented || (roleYears.length?Math.max(...roleYears):null) || Number(String(r.date || r.founded || r.established || r.built || '').slice(0,4)) || null;
  const mapYear = recordYear || ATLAS_END;
  const recordPlaces = [...new Set([type==='place'?r.id:r.place,...(r.places||[]),...(r.roles||[]).map(role=>orgLike(role.org)?.place)].filter(id=>CITY_IDS.includes(id)))];
  const mapType = ({congregation:'congregations',institution:r.category==='education'?'education':'societies',person:clergyTitles(r).length?'clergy':'all'})[type] || 'all';
  const mapQuery = new URLSearchParams({from:String(recordYear || Y0),to:String(mapYear),...(recordPlaces[0]?{city:recordPlaces[0]}:{})});
  if(['congregation','institution'].includes(type)) mapQuery.set('record',r.id);
  else if(type==='person' && clergyTitles(r).length) mapQuery.set('q',r.name);
  const statuses = [];
  if (/provisional/i.test(r.note || r.description || '')) statuses.push('Provisional identification');
  if (/editorial label/i.test(r.description || '')) statuses.push('School reported; name supplied editorially');
  if (r.documentedYears?.length) statuses.push('Documented in '+r.documentedYears.join(', '));
  if (['congregation','institution'].includes(type)) statuses.push('City-level location');
  const recordActions = `<nav class="record-actions" aria-label="Record navigation">${recordPlaces.map(id=>`<a href="${rel}city/${id}/${recordYear?`?year=${recordYear}`:''}">${recordPlaces.length===1?'City guide':esc(index.place.get(id).name)+' guide'}</a>`).join('')}${recordPlaces.length?`<a href="${rel}maps/${mapType}/#${esc(mapQuery.toString())}">${type==='person' && !clergyTitles(r).length?'Map related places':'Show on map'}</a>`:''}<a href="${type==='source' ? esc(r.url || '#source-details') : '#h-sources'}">Original sources</a><a href="${rel}contribute/?${esc(new URLSearchParams({type:'correction',record:docUri(type,r.id),title:r.name || r.title}).toString())}">Suggest a correction</a></nav>`;
  const heading = esc(type === 'source' ? r.title : r.name);
  return `<div class="wrap">${crumbs}
  <article class="record record-${type}">
    <header class="record-head"><p class="kicker">${TYPE_INFO[type].label}</p><h1 id="this">${heading}</h1>${opaqueUri(type,r.id) ? `<p class="small">Persistent ID: <a href="${rel}${idPath(type,r.id)}">${esc(opaqueUri(type,r.id))}</a></p>` : ''}${type === 'person' ? `<p class="small"><a href="#this">Permanent identifier</a>${wd(type,r.id) ? ` · <a href="${esc(wd(type,r.id))}">Wikidata</a>` : ''}</p>` : ''}${statuses.length?`<ul class="record-status">${statuses.map(t=>`<li>${esc(t)}</li>`).join('')}</ul>`:''}${recordActions}</header>
    <div class="record-grid">${recordConnections(type, r, rel, notices)}<div class="record-main" id="source-details">${main}${evidenceSection(type,r,rel)}${type === 'person' ? '' : gallery(rel, type === 'place' ? (mediaByPlace.get(r.id) || []) : (mediaByRecord.get(`${type}/${r.id}`) || []))}${listsExplorerSection(type, r.id, rel)}${citeBox(type, r)}</div>${aside ? `<aside class="record-aside">${aside}</aside>` : ''}</div>
    ${CONNECTED_TYPES.includes(type) ? connections.section(`${type}/${r.id}`, rel) : ''}
  </article></div>`;
}

// ───────────────────────── write helpers ─────────────────────────
const written = [];
async function out(rel, content) {
  const p = path.join(DIST, rel);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, content);
  written.push(rel);
}

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });
await out('data/connections.json', JSON.stringify(connections.raw));
await out('data/possible-subscriber-matches.json', JSON.stringify({ note: 'Exact matches of name and community between curated people and subscriber-list entries. None is a confirmed identity.', matches: connections.matches }, null, 2));
await cp(path.join(ROOT, 'assets'), path.join(DIST, 'assets'), { recursive: true });
await out('.nojekyll', '');
if (listsExplorer) {
  const records = listsExplorer.records.map(record => ({
    ...record, kehillotUrl: docUri(record.type, record.id),
  }));
  await out('data/lists-explorer.json', JSON.stringify({ ...listsExplorer, records }));
  const recordsByList = new Map();
  for (const record of records) {
    for (const listId of new Set(record.evidence.map(item => item.listId))) {
      const related = recordsByList.get(listId) || [];
      related.push(record);
      recordsByList.set(listId, related);
    }
  }
  const source = listsExplorer.source;
  await out('lists-explorer/index.html', layout({ rel: '../', title: 'Lists Explorer evidence',
    canonical: BASE + 'lists-explorer/',
    description: 'Explore historical lists linked to Kehillot places, people, institutions and periodicals.',
    body: `<div class="wrap prose-wide"><header class="page-head linked-dataset">
      ${listsExplorerLabel}
      <h1>Lists Explorer evidence</h1>
      <p class="lede">Explore ${Y0}–${Y1} lists from the <a href="${esc(source.url)}">Lists Explorer catalogue</a> and the Kehillot records they document.</p></header>
      <p><a href="${esc(source.revisionUrl)}">Lists Explorer revision ${esc(source.revision.slice(0, 12))}</a> · <a href="../data/lists-explorer.json" download>Download the crosswalk and linked observations (JSON)</a></p>
      <p>Kehillot connects records through shared Wikidata IDs and reviewed mappings. List citations, printed names, and transcription status come from Lists Explorer. A list's place and an individual entry's recorded place describe different evidence.</p>
      <h2>Linked source lists</h2><div class="table-wrap"><table class="files"><thead><tr><th scope="col">Lists Explorer list</th><th scope="col">Date</th><th scope="col">Source and citation</th><th scope="col">Transcription status</th><th scope="col">Kehillot records</th></tr></thead>
      <tbody>${listsExplorer.lists.map(list => `<tr><th scope="row"><a href="${esc(list.url)}">${esc(list.title)}</a></th><td>${esc(list.date)}</td>
        <td><a href="${esc(list.source.url)}">${esc(list.source.title)}</a>${[list.citation, list.pages].filter(Boolean).map(detail => ' · ' + esc(detail)).join('')}</td><td>${esc(list.status)}</td>
        <td>${recordsByList.get(list.id).map(record => link('../', record.type, record.id, nameOf(record.type, record.id))).join(' · ')}</td></tr>`).join('')}</tbody></table></div></div>`,
  }));
}

await out('data/advertised-location-review.json',JSON.stringify(await readJSON('data/advertised-location-review.json'),null,2));
await out('data/advertised-locations.json',JSON.stringify(data.advertisedLocation,null,2));
await out('data/advertised-locations.geojson',JSON.stringify({type:'FeatureCollection',features:data.advertisedLocation.map(l=>({type:'Feature',id:uri('advertisedLocation',l.id),geometry:{type:'Point',coordinates:[l.lon,l.lat]},properties:{...l,uri:uri('advertisedLocation',l.id)}}))}));
await out('data/advertisements.json',JSON.stringify(data.advertisement,null,2));
await out('data/advertisement-import.json',JSON.stringify(await readJSON('data/advertisement-import.json'),null,2));
const advertisedGeo = new Map();
for(const ad of data.advertisement.filter(a=>a.inAtlasPeriod)) {
  const targets=advertisedMapTargets(ad.id);
  if(targets.length)for(const t of targets){const l=t.r,key=uri(t.type,l.id),existing=advertisedGeo.get(key);if(existing){existing.properties.advertisements.push(uri('advertisement',ad.id));continue;}advertisedGeo.set(key,{type:'Feature',id:key,geometry:{type:'Point',coordinates:[l.lon,l.lat]},properties:{name:l.name,address:l.address,place:l.place,precision:l.precision,extent:l.extent || 'site',advertisements:[uri('advertisement',ad.id)],uri:key,note:l.note || 'Location from the cited site record'}});}
  else if(advertisementPoint(ad)){const p=advertisementPoint(ad);advertisedGeo.set(uri('advertisement',ad.id),{type:'Feature',id:uri('advertisement',ad.id),geometry:{type:'Point',coordinates:[p.lon,p.lat]},properties:{name:ad.name,place:ad.place,date:ad.date,precision:'city',recordType:'unresolved-address-locality',warning:'City center only. The advertised premises have not been located.',uri:uri('advertisement',ad.id)}});}
}
await out('data/advertisements.geojson',JSON.stringify({type:'FeatureCollection',features:[...advertisedGeo.values()]}));

// JSON-LD context (published so others can reuse it)
await out('context.jsonld', JSON.stringify({ '@context': CONTEXT }, null, 2));

// entity pages
const SUMMARY = {
  advertisedLocation:r=>`${r.name}, ${r.address}. ${r.note}`,
  advertisement: r => `${r.name}. ${r.verificationStatus}. ${r.description}`,
  place: (r) => `${r.name}, ${r.state}: Jewish congregations, institutions, people and events, ${Y0}–${Y1}.`,
  congregation: (r) => `${r.name} (${index.place.get(r.place).name}, ${institutionDateLabel(r)}). ${r.note || ''}`.trim(),
  person: (r) => `${r.name} (${lifespan(r)}). ${r.description}`,
  periodical: (r) => `${r.name}, ${r.language.map((l) => LANGS[l]).join('/')} ${r.frequency} published in ${index.place.get(r.place).name}, ${span(r.founded, r.ceased)}. ${r.description}`,
  cemetery: (r) => `${r.name}, ${r.address}, ${index.place.get(r.place).name} (est. ${r.established}). ${r.note || ''}`.trim(),
  site: (r) => `${r.name}, ${r.address}, ${index.place.get(r.place).name}. ${r.note || ''}`.trim(),
  institution: (r) => `${r.name} (${index.place.get(r.place).name}, ${institutionDateLabel(r).toLowerCase()}). ${r.description}`,
  event: (r) => `${r.name}, ${formatDate(r.date)}. ${r.description}`,
  source: (r) => `${r.author ? r.author + ", " : ""}${r.title}.`,
};
for (const [type, rows] of Object.entries(data)) {
  for (const r of rows) {
    const rel = '../../';
    const n = node(type, r);
    const doc = { '@context': `${BASE}context.jsonld`, ...n };
    const inline = { '@context': CONTEXT, ...n };
    await out(`${docPath(type, r.id)}index.jsonld`, JSON.stringify(doc, null, 2));
    const permanent = opaqueUri(type,r.id);
    const alias = {'@context': CONTEXT, ...n, '@id': permanent, mainEntityOfPage: ID_BASE + docPath(type,r.id), sameAs: [ID_BASE + docPath(type,r.id) + '#this', wd(type,r.id)].filter(Boolean)};
    await out(idPath(type,r.id)+'index.jsonld', JSON.stringify(alias,null,2));
    await out(idPath(type,r.id)+'index.html', layout({rel:'../../../',title:type === 'source' ? r.title : r.name, canonical:permanent, description:'Persistent entity identifier in Kehillot.', alternate:'index.jsonld',jsonld:alias,current:'datasets/',body:`<article class="wrap prose-wide"><h1>${esc(type === 'source' ? r.title : r.name)}</h1><p>Permanent entity identifier: <code>${esc(permanent)}</code></p><p><a class="btn" href="../../../${docPath(type,r.id)}">Open historical profile</a> · <a href="index.jsonld" download>Download JSON-LD</a></p><p>Legacy entity URI: <a href="../../../${docPath(type,r.id)}#this">${esc(ID_BASE+docPath(type,r.id)+'#this')}</a></p></article>`}));
    if (type === 'person') await out(`${docPath(type,r.id)}related.jsonld`, JSON.stringify(personGraph(r)));
    await out(`${docPath(type, r.id)}index.html`, layout({
      rel, title: type === 'source' ? r.title : r.name, description: SUMMARY[type](r).slice(0, 300), canonical: docUri(type, r.id),
      alternate: 'index.jsonld', jsonld: inline, body: entityBody(type, r, rel),
      scripts: type === 'source' ? [] : ['assets/vendor/leaflet/leaflet.js', 'assets/js/symbols.js', 'assets/js/minimap.js', ...(CONNECTED_TYPES.includes(type) ? CONNECTION_SCRIPTS : [])],
      styles: type === 'source' ? [] : ['assets/vendor/leaflet/leaflet.css'], current: ({ person: 'people/', place: 'cities/', congregation: 'institutions/', institution: 'institutions/', periodical: 'newspapers/', source: 'sources/', advertisement: 'sources/', site: 'maps/', cemetery: 'maps/', advertisedLocation: 'maps/' })[type] || 'browse/',
    }));
  }
}

// A source UUID anchors a provisional person to its subscription evidence.
// Identity across entries requires editorial review.
const subscriberGraph = [];
const subscriberSearch = [];
const provisionalIdentifierRows = [];
const directoryRows = (type, records) => ul([...records].sort((a,b) => a.name.localeCompare(b.name))
  .map(r => `${link('../', type, r.id, r.name)}${r.place ? ` · ${link('../', 'place', r.place, placeLabel(r.place))}` : ''}`));
await out('sources/index.html', layout({rel:'../', title:'Sources & data', canonical:`${BASE}sources/`, current:'sources/',
  body:`<div class="wrap"><header class="page-head"><h1>Sources &amp; data</h1><p>The evidence behind every record, and tools for taking it into your own research.</p></header>
  <h2>Historical sources</h2>
  <div class="research-grid">
    <article class="research-card"><h3><a href="../surveys/">Communal surveys and reports</a></h3><p>Read manuscript returns, correspondence, and published statistics. Follow reported names and figures back to their sources.</p></article>
    <article class="research-card"><h3><a href="../newspapers/">Newspapers</a></h3><p>Explore <a href="occident/">Occident article indexes</a>, <a href="../subscribers/">subscription evidence</a>, and <a href="../database/#type=advertisements">advertisement records</a>.</p></article>
    <article class="research-card"><h3><a href="../collections/">Pictures and archives</a></h3><p>Find photographs, family papers, synagogue records, and business documents.</p></article>
    <article class="research-card"><h3><a href="../database/#type=sources">Cited sources and bibliography</a></h3><p>Find cited editions, archives, and reference works.</p></article>
    ${listsExplorer ? `<article class="research-card"><h3><a href="../lists-explorer/">Historical lists</a></h3><p>Follow source observations through the reviewed Lists Explorer links.</p></article>` : ''}
  </div>
  <h2>Work with the data</h2>
  <div class="research-grid">
    <article class="research-card"><h3><a href="../network/">Connections network</a></h3><p>See how people, congregations, places, and sources link to one another.</p></article>
    <article class="research-card"><h3><a href="../visualizations/">Charts and timelines</a></h3><p>Congregational growth, rites, clergy tenures, and newspaper subscriptions.</p></article>
    <article class="research-card"><h3><a href="../datasets/">Download the data</a></h3><p>CSV tables, GeoJSON, and linked data (JSON-LD), with citations.</p></article>
    <article class="research-card"><h3><a href="../resources/">Site index</a></h3><p>Every page, tool, and collection on the site in one list.</p></article>
  </div></div>`}));
await out('research-tools/index.html', layout({rel:'../', title:'Research tools', canonical:`${BASE}research-tools/`, current:'research-tools/',
  body:`<div class="wrap"><header class="page-head"><h1>Research tools</h1><p>Compare evidence, trace relationships, and take the data into your own research.</p></header>
  <div class="research-grid">
    <article class="research-card"><h2><a href="../surveys/#survey-compare">Compare reported figures</a></h2><p>Compare membership, schools, and other measures across Board and UAHC records.</p></article>
    <article class="research-card"><h2><a href="../visualizations/">Charts and timelines</a></h2><p>Explore congregational change, clergy tenures, and newspaper subscriptions.</p></article>
    <article class="research-card"><h2><a href="../network/">Knowledge network</a></h2><p>Trace documented connections between people, institutions, places, and sources.</p></article>
    <article class="research-card"><h2><a href="../datasets/">Open data</a></h2><p>Find complete downloads, source metadata, and file-level citations.</p></article>
  </div><p><a href="../about/#method">Methodology</a> · <a href="../contribute/">Contribute or propose a correction</a></p></div>`}));
await out('institutions/index.html', layout({rel:'../', title:'Institutions', canonical:`${BASE}institutions/`, current:'institutions/',
  body:`<div class="wrap"><header class="page-head"><h1>Institutions</h1><p>Explore congregations, schools, charities, and societies through their documented places, people, and sources.</p></header>
  <form class="home-search" role="search" aria-label="Find an institution" action="../database/"><input type="hidden" name="type" value="institutions"><label for="institution-query">Search other institutions</label><div><input id="institution-query" type="search" name="q" placeholder="Name or place"><button class="btn" type="submit">Search</button></div></form><nav class="record-actions" aria-label="Institution research options"><a href="../database/#type=congregations">Search congregations</a><a href="#congregations">Browse congregations A–Z</a><a href="#other-institutions">Browse other institutions A–Z</a><a href="../maps/education/">Education map</a><a href="../maps/societies/">Societies map</a></nav>
  <section id="congregations"><h2>Congregations</h2><p>${data.congregation.length} curated congregation records.</p><details><summary>Browse all congregations A–Z</summary>${directoryRows('congregation', data.congregation)}</details></section>
  <section id="other-institutions"><h2>Other institutions</h2><p>${data.institution.length} curated records of schools, societies and other organizations.</p><details><summary>Browse all other institutions A–Z</summary>${directoryRows('institution', data.institution)}</details></section>
  <p><a href="../data/congregations.csv" download>Download congregations (CSV)</a> · <a href="../data/institutions.csv" download>Download other institutions (CSV)</a></p></div>`}));
// The people index files each name under its surname, ignoring suffixes such as "Jr."
const surnameOf = (name) => name.replace(/,?\s+(?:Jr|Sr)\.?$/i, '').trim().split(/\s+/).pop();
const surnameKey = (name) => surnameOf(name).normalize('NFD').replace(/[^A-Za-z]/g, '').toUpperCase();
const nameWithSurname = (name) => { const s = surnameOf(name), at = name.lastIndexOf(s); return `${esc(name.slice(0, at))}<b>${esc(s)}</b>${esc(name.slice(at + s.length))}`; };
const personMeta = (r) => {
  const years = r.roles.flatMap((x) => [x.start, x.end, x.documented]).filter(Boolean).map(yearOf);
  const decades = [...new Set(years.length ? [Math.min(...years), Math.max(...years)].map((y) => `${Math.floor(y / 10) * 10}s`) : [])];
  const biography = r.born || r.died;
  return [biography ? 'Biography' : '', r.places.length ? placeLabel(r.places[0]) : '', biography ? lifespan(r) : decades.join('–')].filter(Boolean).join(' · ');
};
const PEOPLE_PREVIEW = 8;
const peopleByLetter = [...Map.groupBy([...data.person].sort((a, b) => surnameKey(a.name).localeCompare(surnameKey(b.name)) || a.name.localeCompare(b.name)), (r) => surnameKey(r.name)[0] || '#')];
const personEntries = (rows) => `<ul class="people-list">${rows.map((r) => `<li><a href="../${docPath('person', r.id)}">${nameWithSurname(r.name)}</a> <span>${esc(personMeta(r))}</span></li>`).join('')}</ul>`;
const letterSection = ([letter, rows]) => {
  const preview = rows.length > PEOPLE_PREVIEW + 4 ? PEOPLE_PREVIEW : rows.length;
  return `<section aria-labelledby="people-${letter}"><h3 id="people-${letter}">${letter} <span>${rows.length} ${rows.length === 1 ? 'name' : 'names'}</span></h3>
    ${personEntries(rows.slice(0, preview))}${preview < rows.length ? `<details class="people-more"><summary><span class="when-closed">Show all ${rows.length} ${letter} names</span><span class="when-open">Show fewer ${letter} names</span></summary>${personEntries(rows.slice(preview))}</details>` : ''}</section>`;
};
const newspaperRow = (paper) => {
  const entries = READERS[paper].subs.filter(isNamedIndividual), years = entries.map((x) => x[2]).filter(Boolean).map(Number);
  const covered = [...new Set([Math.min(...years), Math.max(...years)])].join('–');
  return `<li><a href="subscribers/${paper}/">${esc(nameOf('periodical', paper))}</a><span>${entries.length.toLocaleString('en-US')} entries${years.length ? ` · ${covered}` : ''}</span></li>`;
};
await out('people/index.html', layout({rel:'../', title:'People', canonical:`${BASE}people/`, current:'people/', headerSearch:false,
  body:`<div class="wrap people-page"><header class="page-head"><h1>People</h1><p>Biographies, communal records, and newspaper subscribers in one search.</p></header>
  <form class="home-search" role="search" aria-label="Find a person" action="../database/">
    <input type="hidden" name="type" value="people">
    <label for="people-query">Search people by name, place, occupation, or newspaper</label>
    <div><input id="people-query" type="search" name="q" autocomplete="off" enterkeyhint="search"><button class="btn" type="submit">Search</button></div>
  </form>
  <nav class="people-tools" aria-label="Data and specialized views"><ul>
    <li><a href="#subscriber-profiles">Browse by newspaper</a></li>
    <li><a href="../database/#type=clergy">Find clergy by title or place</a></li>
    <li><a href="../data/people.csv" download>Curated people (CSV)</a></li>
    <li><a href="../data/subscriber-profiles.jsonld" download>Subscriber profiles (JSON-LD)</a></li>
  </ul></nav>
  <section id="person-records" aria-labelledby="people-az"><h2 id="people-az">Browse by surname</h2>
    <p class="people-note">${data.person.length.toLocaleString('en-US')} curated records, most of them people named in communal reports. “Biography” marks those with known life dates.</p>
    <nav class="letter-bar" aria-label="Alphabetical index"><ul>${peopleByLetter.map(([letter]) => `<li><a href="#people-${letter}">${letter}</a></li>`).join('')}</ul></nav>
    ${peopleByLetter.map(letterSection).join('\n    ')}</section>
  <section id="subscriber-profiles" aria-labelledby="people-papers"><h2 id="people-papers">Browse people by newspaper</h2>
    <p class="people-note">Provisional subscriber profiles. Each source entry stays separate until an identity is reviewed.</p>
    <ul class="paper-list">${Object.keys(READERS).map(newspaperRow).join('')}</ul>
    <p class="people-note"><a href="../datasets/subscriptions/">Get the subscription data</a></p></section></div>`}));


for (const [paper, readershipData] of Object.entries(READERS)) {
  const paperName = nameOf('periodical',paper);
  const deposit = datasetFor(paper);
  const localities = new Map(READ_PLACES.filter(place => place.keys[paper]).map(place => [place.keys[paper], place]));
  const records = readershipData.subs.filter(isNamedIndividual).sort((a,b) => a[0].localeCompare(b[0]));
  const seen = new Set();
  if (records.length && !deposit?.doiUrl) throw new Error(`Missing subscriber dataset DOI for ${paper}`);
  for (const [name, key, year, , id] of records) {
    if (!/^[0-9a-f-]{36}$/i.test(id) || seen.has(id)) throw new Error(`Missing or duplicate subscriber row ID: ${paper}/${id}`);
    seen.add(id);
    const rel = '../../';
    const route = subscriberPath(paper,id);
    const page = BASE + route;
    const place = localities.get(key);
    const placeUri = place && (place.own ? uri('place',place.own) : `${BASE}city/${place.cityId}/#locality`);
    const subscription = { '@id':page+'#subscription', '@type':'CreativeWork',
      name, identifier:id, mainEntityOfPage:{'@id':page}, isPartOf:{'@id':uri('periodical',paper)},
      isBasedOn:{'@id':deposit.doiUrl}, license:{'@id':cfg.license.url},
      description:'Individual named in a subscriber-list entry. Identity across source entries has not been established.',
      ...(placeUri ? {spatialCoverage:{'@id':placeUri}} : {}),
      ...(year ? {temporalCoverage:String(year)} : {}) };
    const permanentRoute = `id/person/subscriber-${paper}-${id}/`;
    const permanent = ID_BASE + permanentRoute;
    provisionalIdentifierRows.push({type:'person',slug:route.split('/')[1],identifier:`subscriber-${paper}-${id}`,uri:permanent,legacyUri:ID_BASE+route+'#this',profile:ID_BASE+route,status:'provisional',label:name});
    const person = {'@id':page+'#this', '@type':'Person', name, identifier:permanent,
      description:'Provisional person profile based on one subscriber-list entry.',
      mainEntityOfPage:{'@id':page}, subjectOf:subscription};
    const ld = {'@context':'https://schema.org', ...person};
    subscriberGraph.push(person);
    subscriberSearch.push({id: route.split('/')[1], name, places: place?.own ? [place.own] : [],
      locality: place?.name, year, paper: paperName, doi: deposit.doiUrl, sourceRow: id,
      occupation: [], roles: [], provisional: true});
    await out(route+'index.jsonld', JSON.stringify(ld,null,2));
    const permanentLD = {...ld,'@id':permanent,mainEntityOfPage:{'@id':ID_BASE+route},sameAs:ID_BASE+route+'#this'};
    await out(permanentRoute+'index.jsonld',JSON.stringify(permanentLD,null,2));
    await out(permanentRoute+'index.html',layout({rel:'../../../',title:name,canonical:permanent,description:'Provisional source-based person identifier.',alternate:'index.jsonld',jsonld:permanentLD,current:'people/',body:`<article class="wrap prose-wide"><h1>${esc(name)}</h1><p>Provisional identity anchored to one subscriber-list entry; identity across entries has not been established.</p><p><a class="btn" href="../../../${route}">Open historical profile</a> · <a href="index.jsonld" download>Download JSON-LD</a></p><p>Source row: <code>${esc(id)}</code></p></article>` }));
    const links = connections.entrySection({ key: route.slice(0, -1), name, href: route, paper, place: place?.own || place?.cityId, year: Number(year) || null, doi: deposit.doiUrl, title: deposit.title }, rel).html;
    await out(route+'index.html', layout({rel, title:name, canonical:page, current:'people/', alternate:'index.jsonld', jsonld:ld, scripts:CONNECTION_SCRIPTS,
      body:`<article class="wrap prose-wide"><nav class="crumbs" aria-label="Breadcrumb"><a href="${rel}people/">People</a> / <a href="${rel}people/subscribers/${paper}/">${esc(paperName)} subscribers</a></nav>
      <header class="record-head"><p class="kicker">Person · Provisional</p><h1 id="this">${esc(name)}</h1><p>This profile is based on one subscriber-list entry. The identity across entries has yet to be established.</p></header>
      <nav class="record-actions" aria-label="Record navigation"><a href="#subscription">Subscriptions</a> · <a href="#source-citation">Original sources</a> · <a href="${rel}contribute/?${esc(new URLSearchParams({type:'correction',record:page,title:name}))}">Suggest a correction</a></nav>
      <section id="subscription"><h2>Subscriptions</h2>
      <dl><dt>Publication</dt><dd>${link(rel,'periodical',paper,paperName)}</dd><dt>Recorded year</dt><dd>${esc(year || 'Undated')}</dd><dt>Recorded locality</dt><dd>${place ? `<a href="${rel}city/${place.cityId}/">${esc([place.name, place.state || place.country].filter(Boolean).join(', '))}</a>` : esc(key || 'Unrecorded')}</dd></dl></section>
      ${links}
      <section id="source-citation"><h2>Source and citation</h2><p>${dsCitation(deposit)}</p><p>Source row <code>${esc(id)}</code></p><p>Persistent identifier <a href="${rel}${permanentRoute}">${esc(permanent)}</a> · <a href="#this">Legacy identifier</a></p>
      <p><a href="index.jsonld" download>Download this profile (JSON-LD)</a> · <a href="${rel}datasets/">Open data portal</a> · <a href="${rel}contribute/?${esc(new URLSearchParams({type:'correction',record:page,title:name}))}">Suggest a correction</a></p></section></article>`}));
  }
  await out(`people/subscribers/${paper}/index.html`, layout({rel:'../../../', title:`${paperName} subscriber profiles`, canonical:`${BASE}people/subscribers/${paper}/`, current:'people/', scripts:[viewExport, 'assets/js/profile-directory.js'],
    body:`<div class="wrap"><header class="page-head"><h1>${esc(paperName)} subscriber profiles</h1><p>${records.length.toLocaleString('en-US')} individual source entries. Display names follow the deposited transcription.</p></header>
    <div id="profile-filter" hidden><label for="profile-search">Filter by name, locality or year</label> <input id="profile-search" type="search"><p id="profile-count" role="status"></p>${exportButton('profile-selection', 'Download matching subscriber profiles (JSON)')}</div>
    <ul id="profile-entries" data-source="${esc(deposit.doiUrl)}">${records.map(([name, key, year,,id]) => `<li data-row="${esc(id)}" data-locality="${esc(localities.get(key)?.name || key || '')}" data-year="${esc(year || '')}" data-identifier="${ID_BASE}id/person/subscriber-${paper}-${id}/"><a href="../../../${subscriberPath(paper,id)}">${esc(name)}</a> · ${esc(localities.get(key)?.name || key || 'Locality unrecorded')} · ${esc(year || 'Undated')}</li>`).join('')}</ul></div>`}));
}
await out('data/subscriber-profiles.jsonld', JSON.stringify({'@context':'https://schema.org','@graph':subscriberGraph},null,2));

// Published identifier crosswalk: canonical namespace is independent of local preview.
const identifierRows = Object.entries(registry.entities).flatMap(([type, entries]) => Object.entries(entries).map(([slug, entry]) => ({type, slug, identifier:entry.id, uri:opaqueUri(type,slug), legacyUri:ID_BASE+docPath(type,slug)+'#this', profile:ID_BASE+docPath(type,slug), status:entry.status, replacement:entry.replacement || '', note:entry.note || '', label:index[type]?.get(slug)?.name || index[type]?.get(slug)?.title || entry.label || slug})));
identifierRows.push(...provisionalIdentifierRows);
for (const row of identifierRows.filter(r=>['retired','merged','split'].includes(r.status))) {
  const route = idPath(row.type,row.slug);
  if (!row.note) throw new Error(`Retired identifier needs a note: ${row.uri}`);
  const ld={'@context':'https://schema.org','@id':row.uri,name:row.label,description:`${row.status}: ${row.note}`};
  await out(route+'index.jsonld',JSON.stringify(ld,null,2));
  const body=`<article class="wrap prose-wide"><h1>${esc(row.label)}</h1><p>Identifier status: ${esc(row.status)}.</p><p>${esc(row.note)}</p>${row.replacement?`<p>Replacement: <a href="${esc(row.replacement)}">${esc(row.replacement)}</a></p>`:''}<p><a href="index.jsonld">JSON-LD</a></p></article>`;
  await out(route+'index.html',layout({rel:'../../../',title:row.label,canonical:row.uri,description:'Retired Kehillot identifier.',alternate:'index.jsonld',jsonld:ld,body}));
  await out(docPath(row.type,row.slug)+'index.html',layout({rel:'../../',title:row.label,canonical:row.profile,description:'Archived Kehillot record identifier.',body:`<article class="wrap prose-wide"><h1 id="this">${esc(row.label)}</h1><p>This record is no longer active. <a href="../../${route}">See identifier history</a>.</p></article>`}));
}
await out('data/identifier-registry.csv', ['type,slug,identifier,uri,legacyUri,profile,status,label,replacement,note',...identifierRows.map(r=>[r.type,r.slug,r.identifier,r.uri,r.legacyUri,r.profile,r.status,r.label,r.replacement,r.note].map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(','))].join('\r\n')+'\r\n');
await out('data/identifier-registry.jsonld', JSON.stringify({'@context':{'schema':'https://schema.org/','owl':'http://www.w3.org/2002/07/owl#','sameAs':{'@id':'owl:sameAs','@type':'@id'},'name':'schema:name','identifier':'schema:identifier','url':{'@id':'schema:url','@type':'@id'}},'@graph':identifierRows.map(r=>({'@id':r.uri,...(['active','provisional'].includes(r.status)?{sameAs:r.legacyUri,url:r.profile}:{}),name:r.label,identifier:r.identifier}))},null,2));
// ───────────────────────── dataset files ─────────────────────────
const fullGraph = { '@context': CONTEXT, '@graph': graph };
await out('data/kehillot.jsonld', JSON.stringify(fullGraph, null, 2));
const triples = []; bnodeCount = 0;
for (const n of graph) toTriples(n, triples);
await out('data/kehillot.nt', triples.join('\n') + '\n');
await buildNetwork({triples,graph,BASE,out,layout,viewExport,exportButton,presets:connections.raw.presets,esc});

// CSV + CSVW
const csvCell = (v) => { const s = Array.isArray(v) ? v.join('|') : v == null ? '' : String(v); return /[",\n|]/.test(s) && !Array.isArray(v) ? `"${s.replace(/"/g, '""')}"` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
// Editable review exports: IDs and snapshot hashes survive sorting and partial returns.
const reviewColumns = ['review_schema','record_type','record_id','current_name','corrected_name','current_wikidata','proposed_wikidata','review_status','review_notes','correction_source','place','roles_as_recorded','name_variants_as_recorded','survey_ids','survey_dates','source_references','scan_urls','record_url','snapshot_sha256'];
const boardReviewRows = [];
for (const type of ['person','congregation','institution','place']) for (const r of data[type]) {
  const personRoles = type === 'person' ? (r.roles || []).filter(role=>role.survey) : data.person.flatMap(p=>p.roles.filter(role=>role.org===r.id && role.survey));
  const ids = new Set([...(r.surveyIds || []), ...personRoles.map(role=>role.survey), ...surveys.filter(sv=>type==='place' ? sv.place===r.id : type==='congregation' && sv.congregation===r.id).map(sv=>sv.id)]);
  const boardSources = (r.sources || []).filter(id=>id.startsWith('bdai-'));
  if (!ids.size && !boardSources.length) continue;
  const returns = surveys.filter(sv=>ids.has(sv.id));
  const refs = [...new Set([...returns.map(sv=>`${sv.source}: ${sv.locator}`), ...Object.values(claimEvidence[`${type}/${r.id}`] || {}).flat().filter(e=>e.source.startsWith('bdai-')).map(e=>`${e.source}: ${e.locator}`), ...boardSources])];
  const currentWikidata = wikidata[type]?.[r.id] || '';
  boardReviewRows.push({review_schema:'board-records-v1',record_type:type,record_id:r.id,current_name:r.name,corrected_name:'',current_wikidata:currentWikidata,proposed_wikidata:'',review_status:'',review_notes:'',correction_source:'',place:type==='place' ? placeLabel(r.id) : (r.places || [r.place]).filter(Boolean).map(placeLabel).join(' | '),roles_as_recorded:type==='person' ? personRoles.map(role=>`${role.role}; ${orgLike(role.org)?.name || role.org}; reported ${role.documented}; reading ${role.readingCertainty}; ${role.survey}`).join(' | ') : '',name_variants_as_recorded:type==='person' ? [...new Set(personRoles.map(role=>role.nameAsWritten).filter(Boolean))].join(' | ') : returns.filter(sv=>sv.congregation===r.id || sv.institution===r.id).map(sv=>sv.nameAsWritten).join(' | '),survey_ids:returns.map(sv=>sv.id).join(' | '),survey_dates:returns.map(sv=>sv.date).join(' | '),source_references:refs.join(' | '),scan_urls:[...new Set(returns.map(sv=>sv.image).filter(Boolean))].join(' | '),record_url:docUri(type,r.id),snapshot_sha256:createHash('sha256').update(JSON.stringify({record:r,wikidata:currentWikidata})).digest('hex')});
}
const answerReviewColumns = ['review_schema','survey_id','question_id','survey_date','congregation_as_written','place','question','current_answer','corrected_answer','review_status','review_notes','correction_source','source','locator','scan_url','snapshot_sha256'];
const answerReviewRows = surveys.flatMap(sv=>sv.answers.map(a=>({review_schema:'board-answers-v1',survey_id:sv.id,question_id:a.q,survey_date:sv.date,congregation_as_written:sv.nameAsWritten,place:placeLabel(sv.place),question:a.question,current_answer:a.answer,corrected_answer:'',review_status:'',review_notes:'',correction_source:'',source:sv.source,locator:sv.locator,scan_url:sv.image || '',snapshot_sha256:createHash('sha256').update(JSON.stringify({survey:sv.id,date:sv.date,source:sv.source,locator:sv.locator,answer:a})).digest('hex')})));
const TABLES = {
  'board-records-review': {rows:boardReviewRows,cols:reviewColumns.map(c=>[c,'string']),get:(r,c)=>r[c]},
  'board-answers-review': {rows:answerReviewRows,cols:answerReviewColumns.map(c=>[c,'string']),get:(r,c)=>r[c]},
  'community-mentions': {rows:communityMentions,cols:[['placeAsWritten','string'],['survey','string'],['date','string'],['source','string'],['locator','string'],['answer','string'],['status','string'],['guide','string']],get:(r,c)=>r[c]},
  'congregation-organization-reports': {rows:data.congregation.flatMap(c=>(c.reportedOrganization || []).map(a=>({congregation:c.id,adoptedFoundingYear:c.founded,...a}))),cols:[['congregation','string'],['adoptedFoundingYear','gYear'],['survey','string'],['date','string'],['answer','string'],['source','string'],['locator','string']],get:(r,c)=>r[c]},
  'survey-institution-links': {rows:data.institution.flatMap(o=>(o.surveyIds || []).map(id=>({institution:o.id,congregation:o.congregation,survey:id,documented:surveys.find(sv=>sv.id===id).date}))),cols:[['institution','string'],['congregation','string'],['survey','string'],['documented','string']],get:(r,c)=>r[c]},
  'advertised-locations':{rows:data.advertisedLocation,cols:[['id','string'],['advertisement','string'],['advertisements','string'],['name','string'],['place','string'],['address','string'],['lat','decimal'],['lon','decimal'],['precision','string'],['extent','string'],['note','string'],['sources','string']],get:(r,c)=>r[c],about:'advertisedLocation'},
  'advertisement-mentions': {rows:data.advertisement.flatMap(r=>r.attestations.map(a=>({record:r.id,name:r.name,publication:r.publication,...a}))),cols:[['record','string'],['name','string'],['publication','string'],['date','string'],['dateBasis','string'],['fileDate','string'],['addressAsRead','string'],['contactAsRead','string'],['source','string'],['locator','string'],['text','string']],get:(r,c)=>r[c]},
  advertisements: {rows:data.advertisement,cols:[['id','string'],['name','string'],['adKind','string'],['date','string'],['dateBasis','string'],['place','string'],['placeAsRead','string'],['addressAsRead','string'],['contactAsRead','string'],['nameStatus','string'],['evidenceCategory','string'],['verificationStatus','string'],['description','string'],['sources','string']],get:(r,c)=>r[c],about:'advertisement'},
  places: { rows: data.place, cols: [['id', 'string'], ['name', 'string'], ['state', 'string'], ['region', 'string'], ['lat', 'decimal'], ['lon', 'decimal'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.place?.[r.id] : r[c]), about: 'place', titles: { lat: 'latitude', lon: 'longitude' } },
  congregations: { rows: data.congregation, cols: [['id', 'string'], ['name', 'string'], ['translation', 'string'], ['place', 'string'], ['founded', 'gYear'], ['documented','gYear'], ['documentedYears','gYear'], ['dissolved', 'gYear'], ['rite', 'string'], ['orientation', 'string'], ['certainty', 'string'], ['splitFrom', 'string'], ['surveyIds', 'string'], ['surveyDates', 'string'], ['note', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.congregation?.[r.id] : r[c]), about: 'congregation' },
  people: { rows: data.person, cols: [['id', 'string'], ['name', 'string'], ['born', 'gYear'], ['died', 'gYear'], ['birthPlace', 'string'], ['occupation', 'string'], ['places', 'string'], ['description', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.person?.[r.id] : r[c]), about: 'person' },
  roles: { rows: data.person.flatMap((p) => p.roles.map((x) => ({ person: p.id, organization: x.org, organizationType: typeOfOrg(x.org), role: x.role, start: x.start, end: x.end, documented:x.documented,survey:x.survey,source:x.source,locator:x.locator,nameAsWritten:x.nameAsWritten,readingCertainty:x.readingCertainty }))),
    cols: [['person', 'string'], ['organization', 'string'], ['organizationType', 'string'], ['role', 'string'], ['start', 'gYear'], ['end', 'gYear'], ['documented','string'], ['survey','string'], ['source','string'], ['locator','string'], ['nameAsWritten','string'], ['readingCertainty','string']], get: (r, c) => r[c] },
  institutions: { rows: data.institution, cols: [['id', 'string'], ['name', 'string'], ['category', 'string'], ['place', 'string'], ['founded', 'gYear'], ['documented', 'gYear'], ['documentedYears', 'gYear'], ['dissolved', 'gYear'], ['certainty', 'string'], ['description', 'string'], ['schoolType', 'string'], ['congregation', 'string'], ['surveyIds', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.institution?.[r.id] : r[c]), about: 'institution' },
  periodicals: { rows: data.periodical, cols: [['id', 'string'], ['name', 'string'], ['place', 'string'], ['founded', 'gYear'], ['ceased', 'gYear'], ['language', 'string'], ['frequency', 'string'], ['orientation', 'string'], ['certainty', 'string'], ['description', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.periodical?.[r.id] : r[c]), about: 'periodical' },
  cemeteries: { rows: data.cemetery, cols: [['id', 'string'], ['name', 'string'], ['place', 'string'], ['address', 'string'], ['lat', 'decimal'], ['lon', 'decimal'], ['precision', 'string'], ['established', 'gYear'], ['closed', 'gYear'], ['owners', 'string'], ['certainty', 'string'], ['note', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.cemetery?.[r.id] : r[c]), about: 'cemetery', titles: { lat: 'latitude', lon: 'longitude' } },
  sites: { rows: data.site, cols: [['id', 'string'], ['name', 'string'], ['kind', 'string'], ['place', 'string'], ['address', 'string'], ['lat', 'decimal'], ['lon', 'decimal'], ['precision', 'string'], ['built', 'gYear'], ['certainty', 'string'], ['note', 'string'], ['sources', 'string'], ['wikidata', 'string']],
    get: (r, c) => (c === 'wikidata' ? wikidata.site?.[r.id] : r[c]), about: 'site', titles: { lat: 'latitude', lon: 'longitude' } },
  occupancy: { rows: data.site.flatMap((st) => (st.occupants || []).map((o) => ({ site: st.id, organization: o.org, organizationType: typeOfOrg(o.org), from: o.from, to: o.to }))),
    cols: [['site', 'string'], ['organization', 'string'], ['organizationType', 'string'], ['from', 'gYear'], ['to', 'gYear']], get: (r, c) => r[c] },
  events: { rows: data.event, cols: [['id', 'string'], ['name', 'string'], ['date', 'string'], ['place', 'string'], ['site', 'string'], ['alsoAt', 'string'], ['category', 'string'], ['certainty', 'string'], ['people', 'string'], ['orgs', 'string'], ['description', 'string'], ['sources', 'string']],
    get: (r, c) => r[c], about: 'event' },
  'congregation-surveys': { rows: surveys.map((sv) => ({ ...sv, ...(sv.figures || {}) })), cols: [['id', 'string'], ['congregation', 'string'], ['institution', 'string'], ['integrationStatus', 'string'], ['integrationNote', 'string'], ['nameAsWritten', 'string'], ['place', 'string'], ['form', 'string'], ['date', 'string'],
    ...SURVEY_FIGS.map(([k]) => [k, 'decimal']), ['signed', 'string'], ['note', 'string'], ['source', 'string'], ['locator', 'string'], ['image', 'anyURI']], get: (r, c) => r[c] },
  'congregation-survey-answers': { rows: surveys.flatMap((sv) => sv.answers.map((a) => ({ survey: sv.id, congregation: sv.congregation, form: sv.form, date: sv.date, ...a }))),
    cols: [['survey', 'string'], ['congregation', 'string'], ['form', 'string'], ['date', 'string'], ['q', 'string'], ['question', 'string'], ['answer', 'string']], get: (r, c) => r[c] },
  'congregation-survey-officers': { rows: surveys.flatMap((sv) => (sv.officers || []).map((o) => ({ survey: sv.id, congregation: sv.congregation, date: sv.date, ...o }))),
    cols: [['survey', 'string'], ['congregation', 'string'], ['date', 'string'], ['name', 'string'], ['office', 'string'], ['certainty', 'string']], get: (r, c) => r[c] },
  sources: { rows: data.source, cols: [['id', 'string'], ['type', 'string'], ['author', 'string'], ['title', 'string'], ['publisher', 'string'], ['place', 'string'], ['year', 'gYear'], ['url', 'anyURI'], ['note', 'string']],
    get: (r, c) => r[c], about: 'source' },
};
const csvw = { '@context': ['http://www.w3.org/ns/csvw', { '@language': 'en' }], 'dc:title': `${cfg.title} tabular data`, 'dc:license': { '@id': cfg.license.url }, tables: [] };
for (const [name, t] of Object.entries(TABLES)) {
  const lines = [t.cols.map(([c]) => c).join(',')];
  for (const r of t.rows) lines.push(t.cols.map(([c]) => csvCell(t.get(r, c))).join(','));
  await out(`data/${name}.csv`, (name.startsWith('board-') ? '\uFEFF' : '') + lines.join('\r\n') + '\r\n');
  csvw.tables.push(strip({
    url: `${name}.csv`,
    tableSchema: strip({
      columns: t.cols.map(([c, dt]) => strip({ name: c, titles: t.titles?.[c] || c, datatype: dt,
        separator: ['sources', 'places', 'alsoAt', 'people', 'orgs', 'occupation', 'owners', 'language', 'documentedYears','advertisements','surveyIds','surveyDates'].includes(c) ? '|' : undefined,
        required: c === 'id' ? true : undefined })),
      primaryKey: t.about ? 'id' : undefined,
      aboutUrl: t.about ? `${BASE}${TYPE_INFO[t.about].path}/{id}/#this` : undefined,
    }),
  }));
}
await out('data/csv-metadata.json', JSON.stringify(csvw, null, 2));
// media table
{
  const cols = ['id', 'title', 'source', 'page', 'holder', 'collection', 'identifier', 'date', 'license', 'about', 'places', 'lat', 'lon', 'image', 'manifest'];
  const rows = MEDIA.map((m) => ({ id: m.id, title: m.title, source: m.source, page: m.page, holder: m.holder, collection: m.collection?.title, identifier: m.identifier, date: m.date,
    license: m.licenseUrl || m.license, about: m.about.map((a) => `${a.type}/${a.id}`), places: m.places, lat: m.geo?.lat, lon: m.geo?.lon, image: m.image.full, manifest: m.manifest }));
  await out('data/media.csv', [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n');
}

// ───────────────────────── readers map ─────────────────────────
{
  const papers = Object.keys(READERS);
  const allYears = papers.flatMap((p) => READERS[p].years);
  const yMin = Math.min(...allYears), yMax = Math.max(...allYears);
  // compact place table for the map: one row per place, counts per paper per year
  const columns = ['source_uuid','name','entry_type','periodical_uri','year','locality_key','community_url','deposit_doi','person_uri'];
  const rows = papers.flatMap(paper => {
    const locations = new Map(READ_PLACES.filter(place => place.keys[paper]).map(place => [place.keys[paper],place]));
    return READERS[paper].subs.map(row => {
      const [name,key,year,kind,id] = row;
      const place = locations.get(key);
      return [id,name,kind,uri('periodical',paper),year,key,place ? `${BASE}city/${place.cityId}/` : '',
        datasetFor(paper)?.doiUrl,isNamedIndividual(row) ? BASE+subscriberPath(paper,id)+'#this' : ''];
    });
  });
  await out('data/subscriber-entries.csv',[columns.join(','),...rows.map(row => row.map(csvCell).join(','))].join('\r\n')+'\r\n');
  const mapData = { range: [yMin, yMax], papers: papers.map((p) => ({ id: p, name: nameOf('periodical', p), doi: datasetFor(p)?.doiUrl, total: READERS[p].total, years: READERS[p].years, place: index.place.get(index.periodical.get(p).place).name })), places: READ_PLACES };
  await out('data/readership-places.json', JSON.stringify(mapData));
  for (const p of papers) await out(`data/readership/${p}.json`, JSON.stringify(READERS[p]));
  {
    const cols = ['periodical', 'place_key', 'place', 'state', 'country', 'wikidata', 'geonames', 'lcnaf', 'kehillot_place', 'latitude', 'longitude', 'year', 'subscriptions'];
    const lines = [cols.join(',')];
    for (const p of papers) for (const x of READERS[p].places) for (const [y, n] of Object.entries(x.y).concat(x.n - Object.values(x.y).reduce((a, b) => a + b, 0) > 0 ? [['', x.n - Object.values(x.y).reduce((a, b) => a + b, 0)]] : []))
      lines.push([p, x.k, x.name, x.state, x.country, x.qid, x.geonames, x.lcnaf, x.qid ? placeIdByQid.get(x.qid) : '', x.lat, x.lon, y, n].map(csvCell).join(','));
    await out('data/subscriptions-by-place.csv', lines.join('\r\n') + '\r\n');
  }

  await out('subscribers/index.html', layout({ rel: '../', title: 'Subscribers', canonical: `${BASE}subscribers/`, current: 'subscribers/',
    description: `Where the subscribers to the American Jewish press lived: ${READ_TOTAL.toLocaleString('en-US')} subscriptions to ${papers.length} periodicals, ${yMin}–${yMax}, mapped from their subscriber lists.`,
    jsonld: { '@context': CONTEXT, '@graph': DATASETS.map(datasetNode) },
    styles: ['assets/vendor/leaflet/leaflet.css'], scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/js/city-navigation.js', viewExport, 'assets/js/readers.js'],
    body: `<div class="atlas wrap readers-page"><header class="page-head"><h1>Newspaper subscribers</h1><p>Choose a city to see its recorded subscribers, or compare the papers and years on the map.</p><p class="small">These are recorded subscriptions, not a count of readers or unique subscribers. A copy could have multiple readers, and the same subscriber may appear more than once.</p></header>
  ${cityNavigator('../','Show subscribers')}
  <details class="map-filter-panel"><summary>Newspapers &amp; years</summary>    <fieldset class="map-key">
      <legend>Explanation</legend>
      ${papers.map((p) => `<label><input type="checkbox" name="paper" value="${p}" checked><svg width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5" class="sym" style="fill:${PAPER_TINT[p]};fill-opacity:.75"/></svg><i>${esc(nameOf('periodical', p).replace(/ and American Jewish Advocate$/, ''))}</i> <span class="muted key-n" data-n="${p}"></span></label>`).join('')}
      <p class="key-street">Circle area shows the number of subscriptions.</p>
    </fieldset>
  <div class="timeline readers-time">
    <label class="r-yr">From <input type="range" id="r-from" min="${yMin}" max="${yMax}" value="${yMin}"> <output id="r-from-out">${yMin}</output></label>
    <label class="r-yr">to <input type="range" id="r-to" min="${yMin}" max="${yMax}" value="${yMax}"> <output id="r-to-out">${yMax}</output></label>
  </div>
</details>
  <p>${exportButton('subscriber-map-selection', 'Download mapped subscription counts (JSON)')}</p>
  <div class="plate"><div id="readers-map" class="atlas-map" role="region" aria-label="Map of subscribers to the Jewish press" data-tiles="${esc(TILES)}"></div></div>
  ${cityGuideContext('../')}
  <p class="map-summary"><output id="r-range">${yMin}–${yMax}</output> · <span id="r-summary" aria-live="polite"></span></p>
  <div class="readers-cols">
    <details class="gazetteer ranked-places"><summary id="r-top-h">Browse places by subscription count</summary>

      <p class="gaz-note">The places with the most subscriptions for the papers and years chosen. Select one to see it on the map and list its subscribers.</p>
      <ol id="r-top" class="place-list"></ol>
    </details>
    <section class="r-detail" aria-live="polite" aria-labelledby="r-detail-h">
      <h2 id="r-detail-h">Subscribers</h2>
      <p>${exportButton('subscriber-list-selection', 'Download this subscriber list (JSON)')} <a href="../data/subscriber-entries.csv" download>Download all subscription entries (CSV)</a></p>
      <div id="r-detail"><p class="gaz-note">Choose a place on the map or in the list.</p></div>
    </section>
  </div>
  <details class="prose-wide r-about"><summary>Sources and methods</summary>
    <p>Each 19th-century Jewish periodical printed lists of subscribers and agents who had paid. These lists were transcribed, with subscribers' names, the date of the issue, and the place, reconciled to Wikidata, GeoNames and the Library of Congress. Kehillot maps them by place and links them to its own places through their Wikidata identifiers. Subscriptions without a recorded place are counted but not mapped.</p>
    <ul class="sources">${DATASETS.filter((d) => d.use === 'subscriptions').map((d) => `<li>${dsCitation(d)}. License: ${esc(d.license?.toUpperCase().replace(/-/g, ' ') || 'see record')}.</li>`).join('')}</ul>
    ${listsExplorer ? `<div class="linked-dataset">${listsExplorerLabel}<p><a href="../lists-explorer/">Explore source citations and original list entries</a></p></div>` : ''}
    <p class="small">Download the mapped counts: <a href="../data/subscriptions-by-place.csv">subscriptions-by-place.csv</a> (one row per periodical, place and year). Full subscriber lists are in the Zenodo deposits above.</p>
  </details>
</div>
<noscript><div class="wrap"><p>The subscriber map needs JavaScript. Each periodical's page lists where its subscribers lived, and the data can be downloaded from the Datasets page.</p></div></noscript>` }));
}


// GeoJSON of everything with a location (used by the atlas)
const feature = (type, r, placeId) => { const p = index.place.get(placeId);
  return { type: 'Feature', id: uri(type, r.id), geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
    properties: strip({ type, id: r.id, name: r.name, place: placeId, founded: r.founded, documented:r.documented, documentedYears:r.documentedYears, dissolved: r.dissolved, date: r.date, rite: r.rite, orientation: r.orientation, category: r.category, certainty: r.certainty, uri: uri(type, r.id) }) }; };
await out('data/atlas.geojson', JSON.stringify({ type: 'FeatureCollection',
  features: [...data.congregation.map((r) => feature('congregation', r, r.place)), ...data.institution.map((r) => feature('institution', r, r.place)),
    ...data.periodical.map((r) => feature('periodical', r, r.place)), ...data.event.map((r) => feature('event', r, r.place)),
    ...LOCATED.flatMap((t) => data[t].map((r) => ({ type: 'Feature', id: uri(t, r.id), geometry: { type: 'Point', coordinates: [r.lon, r.lat] },
      properties: strip({ type: t, id: r.id, name: r.name, kind: r.kind, place: r.place, address: r.address, precision: r.precision, established: r.established, built: r.built, closed: r.closed, uri: uri(t, r.id) }) })))] }, null, 1));

// Linked Places Format (World Historical Gazetteer interchange)
await out('data/places.lpf.json', JSON.stringify({
  type: 'FeatureCollection', '@context': 'https://raw.githubusercontent.com/LinkedPasts/linked-places/master/linkedplaces-context-v1.1.jsonld',
  features: data.place.map((p) => ({
    '@id': uri('place', p.id), type: 'Feature',
    properties: { title: p.name, ccodes: ['US'] },
    when: { timespans: [{ start: { in: String(Y0) }, end: { in: String(Y1) } }] },
    names: [{ toponym: p.name, lang: 'en', citations: [{ label: 'Kehillot gazetteer', '@id': docUri('place', p.id) }] }],
    types: [{ identifier: 'aat:300008389', label: 'cities' }],
    geometry: { type: 'Point', coordinates: [p.lon, p.lat], certainty: 'certain' },
    links: wikidata.place?.[p.id] ? [{ type: 'closeMatch', identifier: `wd:${wikidata.place[p.id]}` }] : [],
    descriptions: [{ value: `${p.name}, ${p.state} (${p.region})`, lang: 'en' }],
  })),
}, null, 1));

// Compact JSON for the browser apps
const compact = {
  advertisedLocations:data.advertisedLocation,
  advertisements: data.advertisement,
  baseUrl: BASE,
  media: MEDIA.map(m=>({id:m.id,name:m.title,title:m.title,holder:m.holder,description:m.description,date:m.date,places:m.places})),
  yearRange: [Y0, ATLAS_END],
  places: data.place.map((p) => ({ ...p, wikidata: wikidata.place?.[p.id] })),
  congregations: data.congregation.map((c) => ({ ...c, wikidata: wikidata.congregation?.[c.id] })),
  subscriberPeople: subscriberSearch,
  people: data.person.map((p) => ({ ...p, wikidata: wikidata.person?.[p.id] })),
  institutions: data.institution.map((o) => ({ ...o, wikidata: wikidata.institution?.[o.id] })),
  periodicals: data.periodical.map((o) => ({ ...o, wikidata: wikidata.periodical?.[o.id] })),
  cemeteries: data.cemetery.map((o) => ({ ...o, wikidata: wikidata.cemetery?.[o.id] })),
  sites: data.site.map((o) => ({ ...o, wikidata: wikidata.site?.[o.id] })),
  langs: LANGS,
  cityGuides: CITY_IDS,
  events: data.event,
  sources: data.source,
  vocab: Object.fromEntries(Object.entries(VOCAB).map(([k, v]) => [k, Object.fromEntries(Object.entries(v.concepts).map(([c, [l]]) => [c, l]))])),
};
await out('data/site.json', JSON.stringify(compact));

// SKOS vocabulary + ontology terms
const vocabGraph = [
  { '@id': `${BASE}vocab/`, '@type': 'http://www.w3.org/2002/07/owl#Ontology', 'dcterms:title': `${cfg.title} vocabulary`, 'dcterms:license': { '@id': cfg.license.url } },
  { '@id': 'kh:Occupancy', '@type': 'rdfs:Class', 'rdfs:label': 'Occupancy', 'rdfs:comment': 'The use of a site by an organization over a period, with schema:startDate and schema:endDate.' },
  { '@id': 'kh:Congregation', '@type': 'rdfs:Class', 'rdfs:label': 'Congregation', 'rdfs:subClassOf': { '@id': 'schema:Organization' }, 'rdfs:comment': 'A Jewish religious congregation (kahal), distinct from the building in which it worshipped.' },
  ...[['rite', 'Rite at founding'], ['orientation', 'Orientation by c. 1870'], ['certainty', 'Certainty of dating'], ['splitFrom', 'Formed by secession from'], ['dormantFrom', 'Without resident congregation from'], ['dormantUntil', 'Without resident congregation until'], ['nameTranslation', 'English translation of the Hebrew name'], ['birthPlaceLabel', 'Birthplace as recorded (text)'], ['occupation', 'Occupation (text)'], ['involves', 'Person or organization involved in an event'], ['alsoAt', 'Additional place where the event occurred'], ['frequency', 'Publication frequency'], ['established', 'Year a cemetery was established'], ['closed', 'Year a cemetery closed to burials'], ['built', 'Year a building was built or acquired'], ['maintainedBy', 'Congregation that owned or maintained a cemetery'], ['occupancy', 'A period during which an organization used a site'], ['occupant', 'The organization in an occupancy'], ['locationPrecision', 'How precisely the coordinates locate the site'], ['atSite', 'Site within a city where an event took place'], ['proprietor', 'Person who owned or kept a business, hotel or boarding house'], ['supervisedBy', 'Person or congregation that certified a bakery or restaurant as kosher'], ['advertisedIn', 'Periodical in which a business advertised'], ['clergyTitle', 'Religious office a person held'], ['recordedDate', 'Date of a source notice or issue, with its date basis retained in the research record; not an opening or founding date'], ['documentedYear', 'Year a cited source documents an institution; does not state its foundation or complete lifespan']]
    .map(([t, l]) => ({ '@id': `kh:${t}`, '@type': 'rdf:Property', 'rdfs:label': l })),
  ...Object.entries(VOCAB).flatMap(([scheme, v]) => [
    { '@id': `${BASE}vocab/#${scheme}`, '@type': 'skos:ConceptScheme', 'skos:prefLabel': v.label },
    ...Object.entries(v.concepts).map(([k, [l, d]]) => ({ '@id': conceptUri(scheme, k), '@type': 'skos:Concept', 'skos:prefLabel': l, 'skos:definition': d, 'skos:inScheme': { '@id': `${BASE}vocab/#${scheme}` } })),
  ]),
];
const vocabDoc = { '@context': { ...CONTEXT, rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#' }, '@graph': vocabGraph };
await out('vocab/index.jsonld', JSON.stringify(vocabDoc, null, 2));

// DCAT + VoID catalog
await out('data/survey-transcriptions.json', JSON.stringify(surveys));
await out('data/evidence.json',JSON.stringify(claimEvidence,null,2));
const evidenceLD={'@context':'https://schema.org','@graph':Object.entries(claimEvidence).flatMap(([key,fields])=>{
  const [type,id]=key.split('/'), record=index[type].get(id);
  return Object.entries(fields).map(([field,entries])=>({'@id':`${docUri(type,id)}#claim-${field}`,'@type':'Claim',text:`${record.name}: ${field} = ${field==='location' ? `${record.lat}, ${record.lon}` : record[field]}`,about:{'@id':uri(type,id)},citation:entries.map(e=>({'@type':'CreativeWork',name:e.locator,isPartOf:{'@id':uri('source',e.source)},url:index.source.get(e.source).url,description:e.note}))}));
})};
await out('data/evidence.jsonld',JSON.stringify(evidenceLD,null,2));
const subscriberNodes = subscriberGraph.map(person => ({
  ...person, '@type':'schema:Person',
  subjectOf:{...person.subjectOf, '@type':'schema:CreativeWork'},
}));
const claimNodes = evidenceLD['@graph'].map(claim => ({
  ...claim, '@type':'schema:Claim',
  citation:claim.citation.map(citation => ({...strip(citation),'@type':'schema:CreativeWork'})),
}));
const subscriberLocalities = READ_PLACES.filter(place => !place.own).map(place => strip({
  '@id':`${BASE}city/${place.cityId}/#locality`, '@type':'schema:Place', name:place.name,
  sameAs:place.qid ? `https://www.wikidata.org/entity/${place.qid}` : undefined,
  geo:{'@type':'schema:GeoCoordinates',latitude:String(place.lat),longitude:String(place.lon)},
}));
const extraGraph = [...subscriberNodes,...subscriberLocalities,...claimNodes];
await out('data/complete-graph.jsonld', JSON.stringify({'@context':CONTEXT,'@graph':[...graph,...extraGraph]}));
const extraTriples = [];
for (const node of extraGraph) toTriples(node, extraTriples);
await out('data/complete-graph.nt', triples.concat(extraTriples).join('\n')+'\n');
const DISTS = [
  ['complete-graph.jsonld', 'application/ld+json', 'Integrated entity graph, subscriber evidence and claim citations'],
  ['complete-graph.nt', 'application/n-triples', 'Integrated RDF graph including provisional people and source assertions'],
  ['subscriber-entries.csv', 'text/csv', 'Individual and institutional subscription entries with source UUIDs and deposit DOIs'],
  ['survey-transcriptions.json', 'application/json', 'Survey transcriptions, source references and reported figures'],
  ['evidence.jsonld', 'application/ld+json', 'Claim-level citations and source locators'],
  ['evidence.json', 'application/json', 'Claim-level evidence for curated records'],
  ['identifier-registry.csv', 'text/csv', 'Persistent identifiers and legacy URI crosswalk'],
  ['identifier-registry.jsonld', 'application/ld+json', 'Persistent identifier equivalence graph'],
  ['subscriber-profiles.jsonld', 'application/ld+json', 'Provisional people and their subscription evidence, with source IDs, DOIs and locality links'],
  ...(listsExplorer ? [['lists-explorer.json', 'application/json', 'Lists Explorer crosswalk, linked observations and source revision']] : []),
  ['subscriptions-by-place.csv', 'text/csv', 'Periodical subscriptions by place and year, derived from the deposited subscriber lists (CSV)'],
  ['media.csv', 'text/csv', 'Linked pictures and documents, with holders, rights and the records they depict (CSV)'],
  ['kehillot.jsonld', 'application/ld+json', 'Curated knowledge graph (JSON-LD)'],
  ['kehillot.nt', 'application/n-triples', 'Curated knowledge graph (N-Triples)'],
  ['atlas.geojson', 'application/geo+json', 'Mapped records (GeoJSON)'],
  ['places.lpf.json', 'application/ld+json', 'Gazetteer in Linked Places Format (for World Historical Gazetteer)'],
  ['advertisement-import.json','application/json','Advertisement import scope, review status and unresolved source quality'],
  ['advertised-location-review.json','application/json','Address resolution tracker: mapped areas, reused sites and unresolved addresses'],
  ['advertised-locations.json','application/json','Address-level locations with notice links, precision and geographic evidence'],
  ['advertised-locations.geojson','application/geo+json','Mapped advertised addresses; unresolved city-only locations excluded'],
  ['advertisements.json','application/json','Advertisement research records, readings and source links'],
  ['advertisements.geojson','application/geo+json','In-period advertisement research leads at city centers; not street geocoding'],
  ['csv-metadata.json', 'application/csvm+json', 'CSVW metadata describing the CSV tables'],
  ...Object.keys(TABLES).map((t) => [`${t}.csv`, 'text/csv', `${t[0].toUpperCase()}${t.slice(1)} table (CSV)`]),
];
const exportFiles = await Promise.all(DISTS.map(async ([file, mediaType, description]) => {
  const bytes = await readFile(path.join(DIST, 'data', file));
  return {file, mediaType, description, url: `${BASE}data/${file}`,
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')};
}));
const exportFingerprint = createHash('sha256').update(JSON.stringify(exportFiles.map(({file, sha256}) => [file, sha256]))).digest('hex');
await out('data/export-manifest.json', JSON.stringify({
  dataset: `${BASE}datasets/#dataset`, version: cfg.version, built: BUILD_DATE,
  fingerprint: exportFingerprint, license: cfg.license.url, sourceRevision,
  listsExplorerRevision: listsExplorer?.source.revision,
  subscriberSources: Object.keys(READERS).map(paper => ({paper, doi: datasetFor(paper)?.doiUrl})),
  files: exportFiles,
}, null, 2));
DISTS.push(['export-manifest.json', 'application/json', 'Export versions, source deposits and SHA-256 checksums']);
const catalog = {
  '@context': CONTEXT,
  '@id': `${BASE}datasets/#dataset`,
  '@type': ['dcat:Dataset', 'void:Dataset', 'schema:Dataset'],
  'dcterms:title': `${cfg.title}: ${cfg.subtitle}`,
  name: `${cfg.title}: ${cfg.subtitle}`,
  description: 'A curated, source-cited dataset of Jewish congregations, institutions, people, events and places in the United States, c. 1840–1870, published as linked open data.',
  'dcterms:license': { '@id': cfg.license.url },
  'schema:license': { '@id': cfg.license.url },
  'dcterms:publisher': cfg.publisher,
  'schema:version': cfg.version,
  'dcterms:modified': { '@value': BUILD_DATE, '@type': 'xsd:date' },
  'dcterms:temporal': cfg.temporalCoverage,
  'schema:temporalCoverage': cfg.temporalCoverage,
  spatialCoverage: cfg.spatialCoverage,
  'schema:keywords': ['American Jewish history', 'synagogues', 'congregations', 'nineteenth century', 'immigration', 'linked open data', 'digital atlas'],
  'schema:isAccessibleForFree': true,
  'void:triples': triples.length,
  'void:entities': graph.length,
  'void:uriSpace': BASE,
  'void:vocabulary': [{ '@id': 'https://schema.org/' }, { '@id': `${BASE}vocab/` }, { '@id': 'http://www.w3.org/2004/02/skos/core#' }],
  'void:dataDump': { '@id': `${BASE}data/kehillot.nt` },
  'void:exampleResource': { '@id': uri('congregation', 'emanu-el-ny') },
  'dcat:distribution': DISTS.map(([f, mt, title]) => ({ '@type': 'dcat:Distribution', 'dcterms:title': title, 'dcat:downloadURL': { '@id': `${BASE}data/${f}` }, 'dcat:mediaType': mt })),
  'schema:distribution': DISTS.map(([f, mt]) => ({ '@type': 'schema:DataDownload', 'schema:contentUrl': { '@id': `${BASE}data/${f}` }, 'schema:encodingFormat': mt })),
};
const datasetGroups = [
  { id:'people', title:'People', coverage:'Nineteenth-century Jewish life',
    count:`${data.person.length.toLocaleString('en-US')} curated people and ${subscriberGraph.length.toLocaleString('en-US')} provisional profiles`,
    method:'Biographical records, documented affiliations, and people named in subscriber lists.',
    limits:'Provisional people reflect source entries. Identity across entries requires review before records are merged.',
    files:['people.csv','subscriber-profiles.jsonld','complete-graph.jsonld'], related:'people/' },
  { id:'relationships', title:'Historical relationships', coverage:'Nineteenth century, with earlier and later evidence where available',
    count:`${data.person.reduce((total,p) => total+p.roles.length,0).toLocaleString('en-US')} recorded affiliations`,
    method:'Documented ties between people and organizations, with source locators and original name readings when available.',
    limits:'Documentation dates refer to observations. Adopted tenure dates are provided in distinct fields when established.',
    files:['roles.csv','evidence.jsonld','complete-graph.nt'], related:'network/' },
  { id:'institutions', title:'Congregations and institutions', coverage:`1840–${ATLAS_END} focus`,
    count:`${data.congregation.length+data.institution.length} congregations and institutions`,
    method:'Curated organizations, affiliated people, and evidence of activity.',
    limits:'Founding dates and dates of documented activity are separate. Source coverage varies geographically.',
    files:['congregations.csv','institutions.csv','roles.csv','complete-graph.jsonld'], related:'institutions/' },
  { id:'historical-records', title:'Complete knowledge graph', coverage:`1840–${ATLAS_END} focus, with earlier foundations and later evidence`,
    count:`${graph.length.toLocaleString('en-US')} curated entities plus provisional profiles and source evidence`,
    method:'Curated biographies, congregations, institutions, places, events, publications and sources. Date certainty and source citations are recorded on the individual profiles.',
    limits:'Coverage varies by locality and source. The atlas is a documented sample of communal life.',
    files:['complete-graph.jsonld','complete-graph.nt','kehillot.jsonld','kehillot.nt','csv-metadata.json','people.csv','congregations.csv','institutions.csv','places.csv','roles.csv','sources.csv'],
    related:'browse/' },
  { id:'board-evidence', title:'Board and UAHC source evidence', coverage:'1860–1880',
    count:`${surveys.length.toLocaleString('en-US')} source records`,
    method:'Manuscript returns, correspondence and published statistics, with original readings, citations, figures and linked evidence.',
    limits:'Different forms and sources report different measures. Blank values describe unavailable readings. Aggregated place observations can recur across rows.',
    files:['survey-transcriptions.json','congregation-surveys.csv','congregation-survey-answers.csv','congregation-survey-officers.csv','evidence.jsonld'],
    related:'surveys/' },
  { id:'subscriptions', title:'Newspaper subscriptions', coverage:[...new Set(Object.values(READERS).flatMap(r=>r.years))].sort((a,b)=>a-b).filter((_,i,a)=>i===0||i===a.length-1).join('–'),
    count:`${READ_TOTAL.toLocaleString('en-US')} source entries and ${subscriberGraph.length.toLocaleString('en-US')} provisional person profiles`,
    method:'Transcription records derived from the cited Zenodo deposits. Profile identifiers retain the original row UUID and each observation cites its deposit.',
    limits:'Counts concern recorded subscriptions. Recurring names may represent the same individual and require identity review.',
    files:['subscriber-entries.csv','subscriber-profiles.jsonld','subscriptions-by-place.csv'], related:'subscribers/' },
  { id:'geography', title:'Historical geography', coverage:`1840–${ATLAS_END} focus`,
    count:`${data.place.length} curated localities`, method:'Gazetteer and mapped historical features with coordinate precision and source links.',
    limits:'Coordinates may represent a city center or an approximate address. Consult precision and evidence fields before using a feature for street-level analysis.',
    files:['places.csv','atlas.geojson','places.lpf.json','advertised-locations.geojson'], related:'maps/' },
  { id:'collections', title:'Pictures and archival materials', coverage:'Nineteenth-century materials and later documentation',
    count:`${MEDIA.length} linked items`, method:'Item-level descriptions and links to the holdings, images and available IIIF manifests.',
    limits:'Item-level rights govern the linked images and documents. The Kehillot data license covers the curated metadata.',
    files:['media.csv'], related:'collections/' },
];
const datasetLinks = `<div id="profile-filter" hidden><label for="profile-search">Find a dataset</label> <input id="profile-search" type="search"><p id="profile-count" role="status"></p>${exportButton('profile-selection', 'Download matching dataset links (JSON)')}</div>
  <ul id="profile-entries" class="resource-list">${datasetGroups.map(group => `<li><h3><a href="${group.id}/">${esc(group.title)}</a></h3><p>${esc(group.method)}</p><p class="small">${esc(group.coverage)} · ${esc(group.count)}</p></li>`).join('')}</ul>`;
for (const group of datasetGroups) {
  resourceItems.set(`datasets/${group.id}/`, {title:group.title+' data', description:group.method, coverage:group.coverage, group:'Open data'});
  const page = `${BASE}datasets/${group.id}/`;
  const files = exportFiles.filter(file => group.files.includes(file.file));
  const ld = {'@context':'https://schema.org', '@id':page+'#dataset', '@type':'Dataset', name:group.title,
    description:group.method+' '+group.limits, version:cfg.version, dateModified:BUILD_DATE,
    license:cfg.license.url, publisher:{'@type':'Organization',name:cfg.publisher}, url:page,
    isPartOf:{'@id':catalog['@id']}, distribution:files.map(file => ({'@type':'DataDownload',
      name:file.file, contentUrl:file.url, encodingFormat:file.mediaType}))};
  await out(`datasets/${group.id}/index.jsonld`, JSON.stringify(ld,null,2));
  await out(`datasets/${group.id}/index.html`, layout({rel:'../../', title:group.title, canonical:page,
    current:'datasets/', alternate:'index.jsonld', jsonld:ld, description:group.method,
    body:`<article class="wrap prose-wide data-portal">
      <nav class="crumbs" aria-label="Breadcrumb"><a href="../">Open data</a></nav>
      <header class="page-head"><h1>${esc(group.title)}</h1><p>${esc(group.method)}</p></header>
      <dl><dt>Coverage</dt><dd>${esc(group.coverage)}</dd><dt>Contents</dt><dd>${esc(group.count)}</dd>
      <dt>Publisher</dt><dd>${esc(cfg.publisher)} · <a href="../../contributors/">Project contributors</a></dd>
      <dt>Metadata license</dt><dd><a rel="license" href="${cfg.license.url}">${esc(cfg.license.name)}</a></dd></dl>
      <h2>Scope and limitations</h2><p>${esc(group.limits)}</p>
      ${group.id === 'subscriptions' ? ul(DATASETS.map(dsCitation)) : ''}
      <h2>Downloads</h2>${ul(files.map(file => `<a href="../../data/${file.file}" download>${file.file}</a> · ${esc(file.description)}`))}
      <p><a href="index.jsonld" download>Dataset metadata (JSON-LD)</a> · <a href="../../${group.related}">Explore these records</a></p>
      <h2>Cite this dataset</h2><p>${esc(cfg.publisher)}. <cite>${esc(group.title)}</cite>. Version ${esc(cfg.version)}, built ${BUILD_DATE}. <a class="persistent-id" href="#dataset" id="dataset">${page}#dataset</a>.</p>
      <p>For a file-level citation, include its SHA-256 checksum from the <a href="../../data/export-manifest.json" download>export manifest</a>. Follow <a href="../../about/#cite">the project citation guidance</a> for underlying sources.</p>
    </article>`}));
}

catalog['schema:hasPart'] = datasetGroups.map(group => ({'@id':`${BASE}datasets/${group.id}/#dataset`}));
await out('data/catalog.jsonld', JSON.stringify(catalog, null, 2));

// ───────────────────────── chart (build-time SVG) ─────────────────────────
const REGIONS = ['Northeast', 'South', 'Midwest', 'West'];
const placeRegion = (id) => index.place.get(id).region;
const years = Array.from({ length: Y1 - Y0 + 1 }, (_, i) => Y0 + i);
const series = years.map((y) => Object.fromEntries(REGIONS.map((rg) => [rg, data.congregation.filter((c) => placeRegion(c.place) === rg && activeIn(c, y) && !dormantIn(c, y)).length])));
function growthChart() {
  const W = 720, H = 300, m = { t: 16, r: 110, b: 32, l: 40 };
  const max = Math.max(...series.map((s) => REGIONS.reduce((a, rg) => a + s[rg], 0)));
  const yMax = Math.ceil(max / 10) * 10;
  const x = (y) => m.l + ((y - Y0) / (Y1 - Y0)) * (W - m.l - m.r);
  const yy = (v) => H - m.b - (v / yMax) * (H - m.t - m.b);
  let lower = years.map(() => 0);
  const areas = REGIONS.map((rg) => {
    const upper = lower.map((l, i) => l + series[i][rg]);
    const d = `M${years.map((y, i) => `${x(y).toFixed(1)},${yy(upper[i]).toFixed(1)}`).join('L')}L${years.slice().reverse().map((y, i) => `${x(y).toFixed(1)},${yy(lower[years.length - 1 - i]).toFixed(1)}`).join('L')}Z`;
    const mid = (upper.at(-1) + lower.at(-1)) / 2;
    const res = { rg, d, labelY: yy(mid), total: series.at(-1)[rg] };
    lower = upper; return res;
  });
  const grid = Array.from({ length: yMax / 10 + 1 }, (_, i) => i * 10).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${yy(v)}" y2="${yy(v)}" class="grid"/><text x="${m.l - 8}" y="${yy(v) + 4}" class="tick" text-anchor="end">${v}</text>`).join('');
  const xt = [1840, 1845, 1850, 1855, 1860, 1865, 1870, 1875, 1880].map((y) => `<text x="${x(y)}" y="${H - m.b + 20}" class="tick" text-anchor="middle">${y}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-labelledby="chart-title chart-desc">
  <title id="chart-title">Active congregations recorded in Kehillot, by region, ${Y0}–${Y1}</title>
  <desc id="chart-desc">Stacked area chart. In ${Y0}, ${REGIONS.reduce((a, rg) => a + series[0][rg], 0)} congregations were active; by ${Y1}, ${REGIONS.reduce((a, rg) => a + series.at(-1)[rg], 0)}.</desc>
  ${grid}${areas.map((a, i) => `<path d="${a.d}" class="area area-${i}"/>`).join('')}
  ${areas.map((a, i) => `<text x="${W - m.r + 8}" y="${a.labelY + 4}" class="series-label sl-${i}">${a.rg} · ${a.total}</text>`).join('')}
  ${xt}</svg>`;
}
const chartTable = `<details class="chart-data"><summary>Show chart data as a table</summary><table><thead><tr><th scope="col">Year</th>${REGIONS.map((r) => `<th scope="col">${r}</th>`).join('')}<th scope="col">Total</th></tr></thead><tbody>${years.filter((y) => y % 5 === 0).map((y) => { const s = series[y - Y0]; return `<tr><th scope="row">${y}</th>${REGIONS.map((r) => `<td>${s[r]}</td>`).join('')}<td>${REGIONS.reduce((a, r) => a + s[r], 0)}</td></tr>`; }).join('')}</tbody></table></details>`;

// ───────────────────────── top-level pages ─────────────────────────
const websiteLD = { '@context': 'https://schema.org', '@type': 'WebSite', name: cfg.title, alternateName: cfg.subtitle, url: BASE, inLanguage: cfg.language, license: cfg.license.url,
  potentialAction: { '@type': 'SearchAction', target: `${BASE}database/#q={search_term_string}`, 'query-input': 'required name=search_term_string' } };
const counts = Object.fromEntries(Object.entries(data).map(([t, r]) => [t, r.length]));

function homeMap() {
  const points = data.place.filter(p => p.lon >= -126 && p.lon <= -66 && p.lat >= 24 && p.lat <= 50);
  const x = lon => 30 + (lon + 126) / 60 * 520;
  const y = lat => 300 - (lat - 24) / 26 * 230;
  const labels = new Map([['New York', [9, -13]], ['Cincinnati', [-15, -20]], ['Charleston', [-65, 24]], ['New Orleans', [-30, 27]], ['San Francisco', [12, 25]]]);
  return `<svg viewBox="0 0 600 380" class="home-map" role="img" aria-labelledby="home-map-title home-map-desc"><title id="home-map-title">Cities in the collection</title><desc id="home-map-desc">Cities positioned by their recorded coordinates. This schematic shows places in the collection in the contiguous United States; open the atlas for the full interactive map.</desc>
  <defs><pattern id="atlas-grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="currentColor" stroke-width=".5" opacity=".18"/></pattern></defs><rect width="600" height="380" fill="url(#atlas-grid)"/>
  <text x="28" y="32" class="map-overline">RECORDED CITIES / CONTIGUOUS UNITED STATES</text>

  ${points.map(p => { const n=data.congregation.filter(c=>c.place===p.id).length; return `<circle cx="${x(p.lon)}" cy="${y(p.lat)}" r="${3+Math.sqrt(n)*1.6}" class="map-place"/>`; }).join('')}
  ${points.filter(p=>labels.has(p.name)).map(p=>{const [dx,dy]=labels.get(p.name);return `<text x="${x(p.lon)+dx}" y="${y(p.lat)+dy}" class="map-city">${esc(p.name)}</text>`;}).join('')}
  <g transform="translate(545 300)" aria-hidden="true"><path d="M0 -22L5 0 0 -4 -5 0Z" fill="currentColor"/><path d="M0 0V17M-12 0H12" stroke="currentColor"/><text x="0" y="-29" text-anchor="middle" class="map-overline">N</text></g>
  <text x="28" y="351" class="map-overline">1840 — 1870</text><text x="28" y="368" class="map-overline">CITY POSITIONS FROM THE PROJECT GAZETTEER</text></svg>`;
}

await out('index.html', layout({ rel: '', title: '', canonical: BASE, current: '',
  description: `${cfg.subtitle}. An open, source-cited atlas and linked-data database of Jewish congregations, institutions, people and events.`,
  jsonld: websiteLD,
  body: `<section class="hero"><div class="wrap hero-inner">
    <div class="hero-copy"><p class="kicker"><span class="kicker-line"></span> Jewish communal life · ${Y0}–${Y1}</p>
    <h1>Jewish America.<br><em>1840–1870.</em></h1>
    <p class="lede">The congregations, people, institutions, and newspapers of Jewish America, with every record linked to its historical sources.</p>
    <form class="home-search" role="search" action="database/"><label for="home-query">Search the collection</label><div><input id="home-query" type="search" name="q" placeholder="A name, city, or congregation"><button class="btn" type="submit">Search</button></div></form>
    </div>
    <figure class="hero-plate"><div class="plate-heading"><span>KEHILLOT / LOCATIONS</span><span>1840–1870</span></div>${homeMap()}<figcaption><span>Recorded cities</span><a href="atlas/">View congregations over time</a></figcaption></figure>
  </div></section>
  <section class="wrap home-doors" aria-labelledby="doors-heading">
    <h2 id="doors-heading" class="visually-hidden">Start exploring</h2>
    <ul class="door-list">
      <li><a href="cities/"><strong>Communities</strong><span>${CITY_IDS.length} city guides to local congregations, people, and buildings</span></a></li>
      <li><a href="people/"><strong>People</strong><span>${counts.person.toLocaleString('en-US')} rabbis, hazzanim, leaders, and subscribers</span></a></li>
      <li><a href="institutions/"><strong>Institutions</strong><span>${counts.congregation} congregations, plus schools, societies, and hospitals</span></a></li>
      <li><a href="maps/"><strong>Maps</strong><span>Watch congregations appear year by year</span></a></li>
    </ul>
  </section>
  <section class="wrap home-tools" aria-labelledby="explore-heading">
    <h2 id="explore-heading">Follow the connections</h2>
    <p>Every record links to the people, places, and sources around it. Three places to start:</p>
    <div class="research-grid">
      <article class="research-card"><h3><a href="person/isaac-leeser/">Isaac Leeser in Philadelphia</a></h3><p>Trace Leeser’s work as hazan at <a href="congregation/mikveh-israel-phl/">Mikveh Israel</a> and as founder and editor of <a href="periodical/occident/"><i>The Occident</i></a>.</p></article>
      <article class="research-card"><h3><a href="city/boston/#h-surveys">Boston’s congregational reports</a></h3><p>Go from <a href="congregation/ohabei-shalom-bos/">Ohabei Shalom</a> to its <a href="surveys/boston-ohabei-shalom-return-1860/">1860 return</a> to the Board of Delegates of American Israelites.</p></article>
      <article class="research-card"><h3><a href="city/sacramento/#community-evidence">Jewish life in Sacramento</a></h3><p>Find <a href="congregation/bnai-israel-sac/">B’nai Israel</a> in the city guide and explore the local records.</p></article>
    </div>
  </section>
  <section class="wrap home-research" aria-labelledby="home-research-heading">
    <h2 id="home-research-heading">For researchers</h2>
    <p>Read the communal reports, newspaper indexes, and archival pictures behind the records, or download the full dataset. <a href="sources/">Sources &amp; data →</a></p>
  </section>` }));

await out('newspapers/index.html', layout({ rel: '../', title: 'Newspapers', canonical: `${BASE}newspapers/`, current: 'newspapers/',
  description: 'Explore the nineteenth-century Jewish press through the Occident article index, newspaper subscribers, and periodical records.',
  body: `<div class="wrap"><header class="page-head"><p class="kicker">The Jewish press</p><h1>Newspapers &amp; their subscribers</h1><p class="lede">Find an article, explore a newspaper’s recorded subscriptions, or learn about a publication. Each tool covers a different part of the evidence.</p></header>
  <div class="research-grid newspaper-tools">
    <article class="research-card"><h2><a href="../sources/occident/">Find an Occident article</a></h2><p>Search article titles from ten volume indexes, April 1843–March 1853, and follow links to the transcriptions.</p><p class="small">This is an index of titles, not a full-text search or the complete newspaper run.</p><a class="btn" href="../sources/occident/">Search article titles</a></article>
    <article class="research-card"><h2><a href="../subscribers/">Trace recorded subscriptions</a></h2><p>Compare subscriber locations by newspaper and year. Open a city to find the subscriber names recorded there.</p><p class="small">Subscriber lists document subscriptions, not who read a newspaper. A copy could have multiple readers, and repeated entries may refer to the same subscriber.</p><a class="btn" href="../subscribers/">Explore subscribers</a></article>
    <article class="research-card"><h2><a href="../database/#type=periodicals">Learn about a publication</a></h2><p>Browse the periodicals in the collection and follow links to their editors, places, and sources.</p><a class="btn" href="../database/#type=periodicals">Browse periodical records</a></article>
  </div><section class="research-next"><h2>Follow the evidence further</h2><ul><li><a href="../database/#type=advertisements">Advertised places and institutions</a> — businesses, schools, and communal life documented in notices.</li><li><a href="../sources/occident/review/">Occident source coverage</a> — what has been reviewed and which research leads remain.</li>${listsExplorer ? `<li><a href="../lists-explorer/">${listsExplorerMark} linked evidence</a></li>` : ''}<li><a href="../visualizations/#subs">Subscriptions over time</a> — compare the recorded subscriptions by year.</li><li><a href="../contribute/">Contribute a source or correction</a> — help expand and improve the collection.</li></ul></section></div>` }));

// Shared city finder: built from curated places and address-level records, never geocoded guesses.
function isSeparateLocality(p) { return !p.own && !data.place.some(c=>c.subscriberLocality === p.k); }
function cityNavigator(rel, action = 'Zoom to city') {
  const cities = data.place.map(p => {
    const sites = [...data.site, ...data.cemetery].filter(x => x.place === p.id && x.precision !== 'city');
    const readership = READ_PLACES.find(x => x.own === p.id || x.k === p.subscriberLocality);
    return { id: p.id, name: p.name, state: p.state, lat: p.lat, lon: p.lon, aliases: readership && readership.name !== p.name ? [readership.name] : [], subscriptions: readership ? subscriptionCount(readership) : 0, points: sites.map(x => [x.lat, x.lon]), guide: CITY_IDS.includes(p.id) ? `${rel}city/${p.id}/` : null };
  }).concat(READ_PLACES.filter(isSeparateLocality).map(p => ({ id: p.cityId, name: p.name, state: p.state || p.country || '', lat: p.lat, lon: p.lon, subscriptions: subscriptionCount(p), points: [], guide: `${rel}city/${p.cityId}/` }))).sort((a,b)=>a.name.localeCompare(b.name));
  return `<section class="city-navigator" aria-labelledby="city-nav-title"><h2 id="city-nav-title" class="visually-hidden">Zoom the map to a city</h2>
  <form id="city-jump-form" class="city-jump-form"><label for="city-jump">Zoom to a city</label><div class="city-jump-fields"><input id="city-jump" type="search" list="city-choices" placeholder="Try New York or Cincinnati" autocomplete="off" required disabled aria-describedby="city-jump-status"><datalist id="city-choices">${cities.map(p=>`<option value="${esc(p.name)}, ${esc(p.state)}"></option>`).join('')}</datalist><button class="btn btn-ghost" type="submit" disabled>${esc(action)}</button><button class="btn btn-ghost" id="city-reset" type="button" disabled>National view</button></div></form>
  <details class="city-shortcuts"><summary>Map help &amp; quick cities</summary>${['new-york','philadelphia','cincinnati','san-francisco'].filter(id=>index.place.has(id)).map(id=>`<button type="button" data-city-jump="${id}" disabled>${esc(index.place.get(id).name)}</button>`).join('')}<p>Modern streets provide context. Dashed symbols are approximate; city-level records are not street addresses.</p></details>
  <p id="city-jump-status" class="city-jump-status" role="status" aria-live="polite">Loading city navigation…</p>

  <script type="application/json" id="city-navigation-data">${jsonForScript(cities)}</script></section>`;
}

function cityGuideContext(rel) {
  return `<aside id="city-guide-context" class="map-city-context" hidden><div><p class="map-control-label">City guide</p><h2 id="map-city-name"></h2><p class="small muted">Read about this city’s people, institutions and sources.</p></div><a class="btn btn-ghost city-guide-link" id="city-guide-link" href="${rel}cities/" data-directory="${rel}cities/">Read the city guide →</a></aside>`;
}

await out('atlas/index.html', layout({ rel: '../', title: 'Atlas', canonical: `${BASE}atlas/`, current: 'maps/',
  description: `Interactive map of Jewish congregations, institutions and events in the United States, ${Y0}–${Y1}, with a year slider.`,
  styles: ['assets/vendor/leaflet/leaflet.css'], scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/js/symbols.js', 'assets/js/city-navigation.js', viewExport, 'assets/js/atlas.js'],
  body: `<div class="atlas wrap">
<header class="page-head"><h1>Congregations over time</h1><p>Choose a year to compare congregations, or enter a city to explore its streets. The timeline extends to 1880 to include the Board’s 1878 statistics. Records with unknown founding dates appear only in their documented years.</p></header>
  <div class="timeline">
    <div class="atlas-year-controls">
      <label for="atlas-year">Year <input type="number" id="atlas-year" min="${Y0}" max="${ATLAS_END}" step="1" value="1850" inputmode="numeric" disabled></label>
      <button class="btn btn-small btn-ghost" type="button" id="atlas-year-prev" aria-label="Previous year" disabled>←</button>
      <button class="btn btn-small btn-ghost" type="button" id="atlas-year-next" aria-label="Next year" disabled>→</button>
      <button class="btn btn-small btn-ghost" type="button" id="play" aria-pressed="false" disabled>Play</button>
    </div>
    <div class="timeline-track">
      <label for="year" class="visually-hidden">Year slider</label>
      <input type="range" id="year" min="${Y0}" max="${ATLAS_END}" step="1" value="1850" disabled>
      <ol class="ticks" aria-hidden="true">${[1840, 1850, 1860, 1870, 1880].map((y) => `<li style="left:${((y - Y0) / (ATLAS_END - Y0)) * 100}%"><span>${y}</span></li>`).join('')}</ol>
    </div>
  </div>
  <p class="map-summary"><output id="year-out" for="year atlas-year">1850</output> · <span id="atlas-summary" role="status">Loading atlas records…</span></p>
  ${cityNavigator('../')}
  <details class="map-filter-panel atlas-layers">
    <summary>Filter map layers</summary>
    <div class="atlas-layer-groups">
      <fieldset class="atlas-layer-group">
        <legend>Congregations by founding rite</legend>
        <p class="small muted">Each circle represents a congregation.</p>
        ${Object.entries(VOCAB.rite.concepts).map(([key, [label]]) => `<label><input type="checkbox" name="rite" value="${key}" checked><svg width="15" height="15" aria-hidden="true"><circle cx="7.5" cy="7.5" r="4.5" class="sym sym-${key}"/></svg>${key === 'unknown' ? 'Rite not established' : key === 'unrecorded' ? 'Rite unrecorded' : esc(label)}</label>`).join('')}
      </fieldset>
      <fieldset class="atlas-layer-group">
        <legend>Other records</legend>
        <p class="small muted">Shown at the city level for the selected year.</p>
        <label><input type="checkbox" name="layer" value="institution" checked><svg width="15" height="15" aria-hidden="true"><rect x="4" y="4" width="7" height="7" class="sym sym-inst"/></svg>Societies and schools</label>
        <label><input type="checkbox" name="layer" value="periodical" checked><svg width="15" height="15" aria-hidden="true"><path d="M4.5 3.5h6v8h-6z M6 5.5h3 M6 7.5h3" class="sym sym-press"/></svg>Newspapers and journals</label>
        <label><input type="checkbox" name="layer" value="event" checked><svg width="15" height="15" aria-hidden="true"><path d="M7.5 4 L12 11.5 L3 11.5Z" class="sym sym-event"/></svg>Events through the selected year</label>
      </fieldset>
      <fieldset class="atlas-layer-group">
        <legend>Sites at street level</legend>
        <p class="small muted" id="atlas-street-layer-status">Zoom into a city to see these sites.</p>
        <label><input type="checkbox" name="layer" value="site" checked>${SYM.svg('synagogue', { size: 15 })}Synagogue buildings and other mapped sites</label>
        <label><input type="checkbox" name="layer" value="cemetery" checked>${SYM.svg('cemetery', { size: 15 })}Cemeteries</label>
      </fieldset>
    </div>
    <button class="btn btn-small btn-ghost" id="atlas-reset-layers" type="button" disabled>Reset layers</button>
  </details>
  <div class="plate">
    <div id="map" class="atlas-map" role="region" aria-label="Map of Jewish congregations in the United States" data-tiles="${esc(TILES)}"></div>
  </div>
  ${cityGuideContext('../')}
  <p><a href="#year=1878" id="atlas-report-year">View the 1878 reporting year</a> · <a href="../maps/board-sources/">Map Board source records, including unresolved entries</a></p>
  <p>${exportButton('atlas-selection', 'Download this atlas selection (JSON)')}</p>
  <details class="gazetteer map-record-list"><summary id="gaz-h">Browse cities on this map</summary>
    <p class="gaz-note">With the number of congregations active in the year shown. Select a city name to zoom directly to its streets and recorded sites.</p>
    <ol id="place-list" class="place-list"></ol>
    <p class="gaz-note">Congregations are marked at the city; each small circle is one congregation, tinted by its rite at founding, and a dashed ring marks a synagogue without a resident congregation. Zoom into a city, or use the city finder above, to see synagogue buildings and cemeteries at their own addresses; dashed outlines there mean the location is approximate.</p>
  </details>
</div>
<noscript><div class="wrap"><p>The interactive atlas needs JavaScript. Every record is also available as a plain page from <a href="../browse/">Browse</a>.</p></div></noscript>` }));

await out('database/index.html', layout({ rel: '../', title: 'Search records', canonical: `${BASE}database/`, current: 'database/',
  description: 'Search and filter every congregation, person, cemetery, synagogue site, periodical, institution, event and place in the Kehillot dataset.',
  scripts: [viewExport, 'assets/js/database.js'],
  body: `<div class="wrap">
  <h1>Search records</h1>
  <p class="lede">Search every person, place, congregation, institution, and source in Kehillot.</p>
  <div class="db" id="db">
    <form class="db-controls" role="search" onsubmit="return false">
      <div class="db-field db-search"><label for="q">Name, place, or keyword</label><input type="search" id="q" disabled autocomplete="off" enterkeyhint="search"></div>
      <button type="submit" id="db-submit" class="btn" disabled>Search</button>
      <div class="db-field record-type-control"><label for="record-type">Record type</label><select id="record-type" disabled><option value="all">All record types</option><option value="advertisements">Advertised places and institutions</option><option value="congregations">Congregations</option><option value="people">People</option><option value="clergy">Clergy</option><option value="cemeteries">Cemeteries</option><option value="sites">Sites and buildings</option><option value="periodicals">Periodicals</option><option value="events">Events</option><option value="institutions">Institutions</option><option value="places">Places</option><option value="sources">Sources</option><option value="media">Pictures and documents</option></select></div>
      <details class="search-filters" id="db-filters"><summary>Refine results<span id="db-active"></span></summary><div id="facets" class="facets"></div><button class="link-button" id="db-reset" type="button">Reset refinements</button></details>
    </form>
    <section class="db-results" aria-labelledby="db-results-h">
      <h2 id="db-results-h" tabindex="-1">Results</h2>
      <p id="db-count" class="db-count" aria-live="polite">Loading records…</p>
      <div class="db-sort" id="db-sort-bar" hidden><div class="db-field"><label for="db-sort">Sort by</label><select id="db-sort"></select></div><button type="button" id="db-dir" class="btn btn-ghost"></button></div>
      <div class="table-wrap"><table id="db-table" class="db-table" role="table"></table></div>
      <button type="button" id="db-more" class="btn btn-ghost" hidden>Show more results</button>
    </section>
    <div class="db-after">
      <details class="page-downloads"><summary>Download these results</summary><p><button type="button" id="export" disabled class="btn btn-small btn-ghost">Spreadsheet (CSV)</button> ${exportButton('record-search', 'Records with sources (JSON)')}</p></details>
      <p class="small muted">Looking for newspaper articles or communal reports? See <a href="../sources/">Sources &amp; data</a>.</p>
    </div>
  </div>
  <noscript><p>The search interface needs JavaScript. All records are listed on <a href="../browse/">Browse</a> and downloadable from <a href="../datasets/">Datasets</a>.</p></noscript>
</div>` }));

// Survey directory and permanent reading pages retain the original fragment links.
const orderedSurveys = [...surveys].sort((a,b) => placeLabel(a.place).localeCompare(placeLabel(b.place)) || a.date.localeCompare(b.date));
await out('surveys/index.html', layout({ rel:'../', title:'Board of Delegates collections', canonical:`${BASE}surveys/`, current:'surveys/', scripts:[viewExport, 'assets/js/surveys.js'],
  description:'Find, read and compare Board of Delegates manuscript returns, correspondence and published statistics.',
  body:`<div class="wrap survey-directory"><header class="page-head"><p class="kicker">Primary sources · Congregational life</p><h1>Board of Delegates collections</h1><p class="lede">Explore ${surveys.length} source records: manuscript returns and correspondence from 1860–1872, alongside 1878 figures published in <cite>Statistics of the Jews of the United States</cite> in 1880 and the Union of American Hebrew Congregations’ yearly abstracts of member congregations, 1874–1880.</p><p>Start with a community or a source collection. These records document congregations and societies; they are not a complete census. Later records extend beyond the atlas’s main 1840–1870 period.</p></header>
  <nav class="section-nav" aria-label="Survey tools"><a href="#survey-results">Find a source record</a><a href="#survey-compare">Compare figures</a><a href="#survey-review">Correct names &amp; add Wikidata</a><a href="#survey-downloads">Download data</a></nav>
  <div class="board-overview"><a href="?collection=manuscript#survey-results"><strong>${surveys.filter(sv=>!PUBLISHED_FORMS.has(sv.form)).length}</strong><span>Manuscript returns &amp; letters</span><small>1860–1872 · original responses</small></a><a href="?collection=published#survey-results"><strong>${surveys.filter(sv=>PUBLISHED_FORMS.has(sv.form)).length}</strong><span>Published entries</span><small>1880 statistics · UAHC abstracts 1874–1880</small></a><a href="#survey-review"><strong>Review &amp; reuse</strong><span>Correct names, add Wikidata, or download data</span><small>Keep original wording alongside corrections</small></a></div>
  <p><a href="https://babel.hathitrust.org/cgi/pt?id=hvd.hnrqec&amp;seq=5">Read the original September 1880 report at HathiTrust</a> · <a href="../source/statistics-jews-us-1880/">Report citation &amp; source notes</a> · <a href="../maps/board-sources/">Map all Board source records</a> · <a href="../atlas/#year=1878">Congregations in 1878</a></p><details class="board-collections"><summary>Browse source collections</summary><ul>${[...new Set(surveys.map(sv=>sv.source))].map(id=>`<li><a href="collections/${id}/">${esc(index.source.get(id).title)}</a> · ${surveys.filter(sv=>sv.source===id).length} records</li>`).join('')}</ul></details>
  <form id="survey-filters" class="survey-filters" role="search"><label>Search transcriptions<input id="survey-query" type="search" placeholder="Congregation, place, person, or answer"></label><label>Collection<select id="survey-collection"><option value="">All collections</option><option value="manuscript">Manuscript returns &amp; letters</option><option value="published">Published statistics &amp; UAHC abstracts</option></select></label><label>Place<select id="survey-place"><option value="">All places</option>${[...new Set(surveys.map(sv=>sv.place))].sort((a,b)=>placeLabel(a).localeCompare(placeLabel(b))).map(id=>`<option value="${id}">${esc(placeLabel(id))}</option>`).join('')}</select></label><label>Evidence year<select id="survey-year"><option value="">All years</option>${[...new Set(surveys.map(x=>x.date.slice(0,4)))].sort().map(y=>`<option>${y}</option>`).join('')}</select></label><label>Form<select id="survey-form"><option value="">All forms</option>${[...new Set(surveys.map(x=>x.form))].map(f=>`<option value="${esc(f)}">${esc(surveys.find(x=>x.form===f).formLabel)}</option>`).join('')}</select></label><button type="reset" class="btn btn-ghost">Clear filters</button></form>
  <p>${exportButton('survey-selection', 'Download matching transcriptions (JSON)')}</p>
  <p id="survey-count" role="status" aria-live="polite">${surveys.length} source records</p><p id="survey-empty" hidden>No records match. Try another word or clear the filters.</p>
  <section id="survey-results" aria-label="Board source records" class="research-grid">${orderedSurveys.map(sv=>`<article class="research-card" id="survey-${esc(sv.id)}" data-survey="${esc(sv.id)}" data-place="${sv.place}" data-collection="${PUBLISHED_FORMS.has(sv.form) ? 'published' : 'manuscript'}" data-year="${sv.date.slice(0,4)}" data-form="${esc(sv.form)}" data-search="${esc([surveyName(sv),placeLabel(sv.place),sv.nameAsWritten,sv.signed,sv.note,...sv.answers.map(a=>a.question+' '+a.answer),...(sv.officers||[]).map(o=>o.name+' '+o.office)].join(' ').toLowerCase())}"><p class="kicker">${esc(placeLabel(sv.place))}</p><h2><a href="${sv.id}/">${esc(surveyName(sv))}</a></h2><p><span class="board-source-type">${surveyKind(sv)}</span><br>${surveyDateLabel(sv)}</p><p class="small">${esc(sv.locator)}</p><a class="btn btn-ghost" href="${sv.id}/">${PUBLISHED_FORMS.has(sv.form) ? 'Read published entry' : 'Read source record'}</a></article>`).join('')}</section>
  <nav id="survey-pagination" class="board-pagination" aria-label="Result pages" hidden><button type="button" id="survey-prev" class="btn btn-ghost">Previous</button><span id="survey-page" role="status"></span><button type="button" id="survey-next" class="btn btn-ghost">Next</button></nav>
  <section id="survey-compare"><h2>Compare reported figures</h2><label class="board-measure-control" hidden>Show measures<select id="survey-measures"><option value="membership">Membership &amp; finances</option><option value="education">Schools</option><option value="community">Community estimates &amp; vital statistics</option><option value="all">All measures</option></select></label><p>Membership may mean members or seat holders, depending on the source. Place-level population estimates may repeat across entries: do not add them together. Family counts, membership, pupils, and estimated population are distinct measures.</p><p>Filters above also apply to this table. “—” means no unambiguous numeric value was extracted; it does not mean zero. Different forms ask different questions: read the original answer before comparing figures.</p><p>${exportButton('survey-comparison', 'Download this comparison table (JSON)')}</p><div class="table-wrap" tabindex="0" role="region" aria-label="Survey comparison table, scroll horizontally"><table><caption>Figures reported in the selected source records</caption><thead><tr><th scope="col">Congregation</th><th scope="col">Place</th><th scope="col">Date</th>${SURVEY_FIGS.map(([,l])=>`<th scope="col">${l}</th>`).join('')}</tr></thead><tbody>${orderedSurveys.map(sv=>`<tr data-survey-row="${sv.id}"><th scope="row"><a href="${sv.id}/">${esc(surveyName(sv))}</a></th><td>${esc(placeLabel(sv.place))}</td><td>${esc(sv.date)}</td>${SURVEY_FIGS.map(([k])=>`<td>${sv.figures?.[k] ?? '—'}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>
  <section id="survey-review" class="research-card"><h2>Review names &amp; add Wikidata</h2><p>Download an editable spreadsheet of the people, congregations, institutions, and places connected to the Board returns. Each row includes its record ID, current name, available source references, and space for your corrections.</p><p><a class="btn" href="../data/board-records-review.csv" download>Download names &amp; Wikidata review CSV</a> <a class="btn btn-ghost" href="../data/board-answers-review.csv" download>Download transcription review CSV</a></p><ol><li>Open the CSV in Excel, Google Sheets, or another spreadsheet app.</li><li>For names and identities, fill in <strong>corrected_name</strong> and <strong>proposed_wikidata</strong> (a QID such as Q123, or a Wikidata item URL). Leave blank to keep the current value.</li><li>Use <strong>review_status</strong> for “reviewed”, “needs discussion”, or “possible duplicate”. Put explanations, proposed merges, or requests to clear a value in <strong>review_notes</strong>, and supporting references in <strong>correction_source</strong>.</li><li>Keep IDs, current values, and snapshot columns unchanged. You may sort rows or return only the rows you reviewed. Save as CSV UTF-8 and <a href="${projectContact}">contact the Judaica DH team</a> to share the edited file for review.</li></ol><p class="small">For transcription changes, use the second CSV and fill in <strong>corrected_answer</strong>. Original spellings remain separate from corrected display names. Corrections are reviewed before incorporation; this download does not change the site or Wikidata.</p></section>
  <section id="survey-downloads"><h2>Use the survey data</h2><p><a href="../data/roles.csv">People and role evidence (CSV)</a> · <a href="../data/community-mentions.csv">Unreconciled community mentions (CSV)</a></p><p><a href="../data/congregation-organization-reports.csv">Reported organization dates (CSV)</a> · <a href="../data/survey-institution-links.csv">Survey-to-institution links (CSV)</a> · <a href="../database/#type=institutions&amp;category=education">Educational institutions</a></p><p>These downloads include all ${surveys.length} source records, regardless of the filters above. Answers preserve the transcription; [?] marks uncertain readings and blank answers remain blank.</p><ul><li><a href="../data/congregation-surveys.csv" download>Source records and numeric figures (CSV)</a> — dates, places, source references, and extracted figures.</li><li><a href="../data/congregation-survey-answers.csv" download>Every question and answer (CSV)</a> — for searching and comparing the transcribed responses.</li><li><a href="../data/congregation-survey-officers.csv" download>Officers named (CSV)</a> — names, offices, and reading certainty.</li></ul></section></div>` }));
for (const sourceId of [...new Set(surveys.map(sv=>sv.source))]) {
  const src=index.source.get(sourceId), records=orderedSurveys.filter(sv=>sv.source===sourceId), rel='../../../';
  const years=records.map(sv=>Number(sv.date.slice(0,4)));
  await out(`surveys/collections/${sourceId}/transcriptions.json`, JSON.stringify({
    source: uri('source', sourceId), version: cfg.version, built: BUILD_DATE, sourceRevision,
    license: cfg.license.url, records,
  }));
  const entities=[...data.congregation.filter(c=>records.some(sv=>sv.congregation===c.id)).map(r=>({type:'congregation',r})),...data.institution.filter(o=>records.some(sv=>(o.surveyIds||[]).includes(sv.id))).map(r=>({type:'institution',r})),...data.person.filter(p=>p.roles.some(role=>records.some(sv=>role.survey===sv.id))).map(r=>({type:'person',r}))];
  await out(`surveys/collections/${sourceId}/index.html`,layout({rel,title:src.title,canonical:`${BASE}surveys/collections/${sourceId}/`,current:'surveys/',body:`<div class="wrap"><nav class="crumbs"><a href="../../">Board of Delegates collections</a> / Source collection</nav><header class="page-head"><h1>${esc(src.title)}</h1><p>${records.length} source records · evidence dated ${Math.min(...years)}${Math.min(...years)!==Math.max(...years)?`–${Math.max(...years)}`:''}${sourceId==='statistics-jews-us-1880'?' · published September 1880':''}</p><p>${esc(src.note || '')}</p></header><nav class="section-nav" aria-label="Collection tools"><a href="#transcriptions">Read transcriptions</a><a href="#identities">Named entities</a>${src.url?`<a href="${esc(src.url)}">Original source</a>`:''}<a href="${rel}maps/board-sources/#source=${sourceId}&amp;from=${Math.min(...years)}&amp;to=${Math.max(...years)}">Map this collection</a><a href="transcriptions.json" download>Download this collection (JSON)</a><a href="../../#survey-review">Correct names &amp; transcriptions</a></nav><p><a href="${rel}source/${sourceId}/">Full source citation</a> · <a href="../../#survey-downloads">All survey downloads</a></p><section id="transcriptions"><h2>Transcriptions &amp; scans</h2><ul>${records.map(sv=>`<li><a href="../../${sv.id}/">${esc(sv.nameAsWritten)}</a> · ${link(rel,'place',sv.place,placeLabel(sv.place))} · ${surveyDateLabel(sv)}${surveyScans(rel,sv).length?` · <a href="${esc(surveyScans(rel,sv)[0])}">Page image</a>`:''}</li>`).join('')}</ul></section><section id="identities"><h2>Linked people, congregations &amp; institutions</h2><p>Provisional identities retain source spellings and need review.</p><ul>${entities.map(({type,r})=>`<li>${link(rel,type,r.id,r.name)} · ${TYPE_INFO[type].label}</li>`).join('')}</ul></section></div>`}));
}
for (const sv of orderedSurveys) {
  const rel='../../', src=index.source.get(sv.source);
  await out(`surveys/${sv.id}/transcription.json`, JSON.stringify({
    source: uri('source', sv.source), version: cfg.version, built: BUILD_DATE, sourceRevision,
    license: cfg.license.url, record: sv,
  }));
  await out(`surveys/${sv.id}/index.jsonld`, JSON.stringify({'@context':CONTEXT,...surveyNode(sv)},null,2));
  const related=orderedSurveys.filter(other=>other.id!==sv.id && (sv.congregation ? other.congregation===sv.congregation : other.place===sv.place));
  const people=data.person.filter(p=>(p.surveyIds || []).includes(sv.id));
  const institutions=data.institution.filter(o=>(o.surveyIds || []).includes(sv.id));
  await out(`surveys/${sv.id}/index.html`, layout({rel,title:`${surveyName(sv)} · ${sv.date}`,canonical:`${BASE}surveys/${sv.id}/`,alternate:'index.jsonld',jsonld:{'@context':CONTEXT,...surveyNode(sv)},current:'surveys/',description:`${sv.formLabel}: ${surveyName(sv)}, ${placeLabel(sv.place)}. Transcription and source context.`,
    body:`<div class="wrap board-record"><nav class="crumbs" aria-label="Breadcrumb"><a href="../">Board of Delegates collections</a> / ${surveyKind(sv)}</nav><header class="page-head"><p class="kicker">${surveyKind(sv)} · ${surveyDateLabel(sv)}</p><h1>${esc(surveyName(sv))}</h1><p>${link(rel,'place',sv.place,placeLabel(sv.place))}${sv.congregation ? ` · ${link(rel,'congregation',sv.congregation,'Congregation record')}` : sv.institution ? ` · ${link(rel,'institution',sv.institution,'Institution record')}` : ' · Grouped or unnamed source evidence'}</p></header>
    <nav class="section-nav" aria-label="Record sections"><a href="../collections/${sv.source}/">Source collection</a><a href="${rel}city/${sv.place}/?year=${sv.date.slice(0,4)}">City guide</a><a href="${rel}maps/board-sources/#city=${sv.place}&amp;from=${sv.date.slice(0,4)}&amp;to=${sv.date.slice(0,4)}&amp;record=${sv.id}">Show on map</a><a href="#source-reading">Read the source</a><a href="#source-context">Source &amp; interpretation</a><a href="#linked-records">People &amp; institutions</a><a href="#related-returns">Related records</a><a href="../#survey-review">Suggest corrections</a></nav>
    <div id="source-reading" class="survey-reader"><section class="board-image"><h2>${surveyScans(rel,sv).length ? 'Source image' : 'Published source'}</h2>${surveyScanFigure(rel,sv) || `<div class="board-source-placeholder"><p>No page image is linked to this entry.</p><p><strong>${esc(src?.title || sv.source)}</strong><br>${esc(sv.locator)}</p>${src?.url ? `<a class="btn btn-ghost" href="${esc(src.url)}">Open digitized source</a>` : ''}</div>`}</section>
    <section><h2>${PUBLISHED_FORMS.has(sv.form) ? 'Transcribed table entry' : 'Transcription'}</h2><p class="small">Name as written: <strong>${esc(sv.nameAsWritten)}</strong>. Blank responses remain blank; [?] marks an uncertain reading.</p><dl class="facts survey-answers">${sv.answers.map(a=>`<div id="answer-${esc(a.q)}"><dt>${esc(a.question)}</dt><dd>${a.answer ? esc(a.answer) : '<span class="muted">No answer recorded</span>'}</dd></div>`).join('')}</dl>${sv.signed ? `<p><strong>Signed:</strong> ${esc(sv.signed)}</p>` : ''}</section></div>
    <section id="source-context" class="board-context"><h2>Source &amp; interpretation</h2><p>${link(rel,'source',sv.source,src?.title || sv.source)} · ${esc(sv.locator)}</p><p>${sv.form==='statistics-1880' ? 'These are figures for 1878 printed in the 1880 compilation, not a dated manuscript return. Members or seat holders follow the printed column definition. Population estimates concern the place and must not be summed across its entries.' : sv.form==='uahc-abstract' ? 'This is a row in the annual abstract of member congregations printed in the Proceedings of the Union of American Hebrew Congregations. It shows that the congregation reported to the Union that year and names the officers printed for it; it does not date anyone’s term of office.' : 'This record preserves a dated return or letter. Report dates do not establish founding dates or the beginning and end of a person’s tenure.'}</p>${sv.note ? `<p>${esc(sv.note)}</p>` : ''}${sv.integrationNote ? `<p><strong>Identification:</strong> ${esc(sv.integrationNote)}</p>` : ''}<p class="small">Display names and linked identities are editorial identifications; the transcription above retains the source wording.</p></section>
    <section id="linked-records"><h2>People &amp; institutions</h2>${people.length ? `<ul class="board-linked-list">${people.map(p=>`<li>${link(rel,'person',p.id,p.name)}${p.roles.filter(r=>r.survey===sv.id).map(r=>`<p class="small">${esc(r.role)} · ${esc(orgLike(r.org)?.name || r.org)}${r.readingCertainty ? ` · name reading: ${esc(r.readingCertainty)}` : ''}</p>`).join('')}</li>`).join('')}</ul>` : '<p>No person records have been linked to this source yet.</p>'}${sv.officers?.length ? `<details><summary>Names and offices transcribed from this source</summary><ul>${sv.officers.map(o=>`<li>${esc(o.name)} — ${esc(o.office)} (${esc(o.certainty)} reading)</li>`).join('')}</ul></details>` : ''}${institutions.length ? `<h3>Institution records</h3><ul>${institutions.map(o=>`<li>${link(rel,'institution',o.id,o.name)}</li>`).join('')}</ul>` : ''}${communityMentions.filter(m=>m.survey===sv.id).map(m=>`<p><strong>${m.guide?`<a href="${rel}city/${m.guide}/#place-references">${esc(m.placeAsWritten)}</a>`:esc(m.placeAsWritten)}</strong>: ${esc(m.answer)} <span class="muted">${esc(m.status)}.</span></p>`).join('')}</section>
    <section id="related-returns"><h2>${sv.congregation ? 'Other records linked to this congregation' : 'Other records from this place'}</h2>${related.length ? `<ul>${related.map(other=>`<li><a href="../${other.id}/">${esc(surveyName(other))} · ${surveyDateLabel(other)} · ${surveyKind(other)}</a></li>`).join('')}</ul>` : '<p>No other records are linked here yet.</p>'}<p><a href="../?place=${sv.place}#survey-results">Browse this place in the collection</a> · <a href="transcription.json" download>Download this transcription (JSON)</a> · <a href="index.jsonld" download>Linked data (JSON-LD)</a> · <a href="../#survey-review">Correct a name or transcription</a></p></section></div>`}));
}

// Browse (no-JS, crawlable list of everything)
const browseSection = (type, rows, fmt) => `<section id="${type}" aria-labelledby="h-${type}"><h2 id="h-${type}">${TYPE_INFO[type].plural} <span class="muted">(${rows.length})</span></h2><ul class="browse-list">${rows.map((r) => `<li>${link('../', type, r.id, type === 'source' ? r.title : r.name)} <span class="muted">${fmt(r)}</span></li>`).join('')}</ul></section>`;
const sortName = (a, b) => (a.name || a.title).localeCompare(b.name || b.title);
await out('browse/index.html', layout({ rel: '../', title: 'Browse', canonical: `${BASE}browse/`, current: 'browse/',
  description: 'Every record in the Kehillot dataset, listed by type.',
  body: `<div class="wrap"><h1>Browse</h1><nav class="toc" aria-label="Record types"><ul>${['congregation', 'person', 'cemetery', 'site', 'periodical', 'event', 'institution', 'place', 'advertisement', 'advertisedLocation', 'media', 'source'].map((t) => `<li><a href="#${t}">${TYPE_INFO[t].plural}</a></li>`).join('')}</ul></nav>
  ${browseSection('congregation', [...data.congregation].sort(sortName), (r) => `${index.place.get(r.place).name} · ${institutionDateLabel(r)}`)}
  ${browseSection('place', [...data.place].sort(sortName), (r) => r.state)}
  ${browseSection('person', [...data.person].sort((a, b) => a.name.split(' ').at(-1).localeCompare(b.name.split(' ').at(-1))), (r) => lifespan(r))}
  ${browseSection('institution', [...data.institution].sort(sortName), (r) => `${index.place.get(r.place).name} · ${institutionDateLabel(r)}`)}
  ${browseSection('cemetery', [...data.cemetery].sort(sortName), (r) => `${index.place.get(r.place).name} · est. ${r.established}`)}
  ${browseSection('site', [...data.site].sort(sortName), (r) => `${index.place.get(r.place).name} · ${r.address}`)}
  ${browseSection('periodical', [...data.periodical].sort(sortName), (r) => `${index.place.get(r.place).name} · ${span(r.founded, r.ceased)}`)}
  ${browseSection('event', [...data.event].sort((a, b) => String(a.date).localeCompare(String(b.date))), (r) => formatDate(r.date))}
  <section id="media" aria-labelledby="h-media"><h2 id="h-media"><a href="../collections/">Pictures and documents</a> <span class="muted">(${MEDIA.length})</span></h2><ul class="browse-list">${MEDIA.map((m) => `<li><a href="../media/${m.id}/">${esc(m.title)}</a> <span class="muted">${esc(m.holder)}${m.identifier ? ` · ${esc(m.identifier)}` : ''}</span></li>`).join('')}</ul></section>
  ${browseSection('advertisement', [...data.advertisement].sort(sortName), r=>`${r.date || 'Date uncertain'} · ${esc(r.placeAsRead)} · ${esc(r.verificationStatus)}`)}
  ${browseSection('advertisedLocation', [...data.advertisedLocation].sort(sortName), r=>`${esc(r.address)} · ${esc(r.precision)} ${esc(r.extent)}`)}
  ${browseSection('source', [...data.source].sort((a, b) => (a.author || a.title).localeCompare(b.author || b.title)), (r) => r.author || 'Unsigned / institutional')}
  </div>` }));

const fileSize = (s) => (s > 1024 * 1024 ? `${(s / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(s / 1024))} KB`);
const { stat } = await import('node:fs/promises');
const distRows = [];
for (const [f, mt, title] of DISTS) distRows.push(`<tr><td><a href="../data/${f}" download>${f}</a></td><td>${esc(title)}</td><td><code>${mt}</code></td><td>${fileSize((await stat(path.join(DIST, 'data', f))).size)}</td></tr>`);

await out('datasets/index.html', layout({ rel: '../', title: 'Datasets', canonical: `${BASE}datasets/`, current: 'datasets/',
  description: 'Download the Kehillot data as JSON-LD, N-Triples, CSV with CSVW metadata, GeoJSON and Linked Places Format.',
  jsonld: catalog, scripts:[viewExport, 'assets/js/profile-directory.js'],
  body: `<div class="wrap prose-wide data-portal">
  <h1>Open data</h1>
  <p class="lede">Kehillot’s curated data is licensed under <a href="${cfg.license.url}" rel="license">${esc(cfg.license.name)}</a>. Version ${cfg.version}, built ${BUILD_DATE}: ${graph.length} entities, ${triples.length.toLocaleString('en-US')} triples.</p>
  <dl class="download-choices"><div><dt>Work in a spreadsheet</dt><dd><a href="#download-files">Choose a CSV table →</a><span>Separate tables for people, places, congregations, and other record types.</span></dd></div><div><dt>Use the map data</dt><dd><a href="../data/atlas.geojson" download>Download GeoJSON ↓</a><span>Geographic features for GIS and web maps.</span></dd></div><div><dt>Explore connections</dt><dd><a href="../network/">Open the interactive knowledge network →</a><span>Search records and follow their RDF relationships.</span></dd></div><div><dt>Use linked data</dt><dd><a href="../data/kehillot.jsonld" download>Download JSON-LD ↓</a><span>Permanent identifiers and relationships between records.</span></dd></div></dl>
  ${listsExplorer ? `<section class="linked-dataset" aria-labelledby="h-lists-explorer-dataset">
    ${listsExplorerLabel}
    <h2 id="h-lists-explorer-dataset">Historical lists linked to Kehillot records</h2>
    <p><a href="../lists-explorer/">Browse the Lists Explorer crosswalk</a> · <a href="../data/lists-explorer.json" download>Download linked observations (JSON)</a></p>
  </section>` : ''}
  <h2>Datasets</h2>
  ${datasetLinks}
  <h2 id="download-files">All files and formats</h2>
  <p>See the <a href="fair/">FAIR assessment and preservation status</a> for what the project publishes and retains.</p>
  <p>For a reproducible citation, save the files you used with the <a href="../data/export-manifest.json" download>export manifest</a> and cite the dataset version and the file’s SHA-256 checksum. This build’s export fingerprint is <code class="export-fingerprint">${exportFingerprint}</code>.</p>
  ${sourceRevision ? `<p>Source revisions for this build: <a href="https://github.com/${esc(cfg.contribute.repo)}/tree/${sourceRevision}">Kehillot ${sourceRevision.slice(0, 12)}</a>${listsExplorer ? ` · <a href="${esc(listsExplorer.source.revisionUrl)}">Lists Explorer ${esc(listsExplorer.source.revision.slice(0, 12))}</a>` : ''}.</p>` : ''}
  <p>The subscriber export includes provisional person profiles and their subscription evidence. Each profile uses its publication and source UUID for a persistent identifier. The subscription cites the deposit DOI and links the recorded locality when available. Repeated names remain separate pending identity review. Cite the deposit as well as the Kehillot profile when reusing these records.</p><div class="table-wrap"><table class="files"><thead><tr><th scope="col">File</th><th scope="col">Contents</th><th scope="col">Media type</th><th scope="col">Size</th></tr></thead><tbody>${distRows.join('')}</tbody></table></div>
  <h2 id="data-documentation">Data documentation</h2><p><a href="../identifiers/">Persistent identifier policy and lifecycle</a> · <a href="../about/#cite">Citing and reusing data</a></p><p><a href="../data/identifier-registry.csv" download>Persistent identifier registry (CSV)</a> · <a href="../data/identifier-registry.jsonld" download>Identifier equivalences (JSON-LD)</a>. Curated records have opaque identifiers; provisional subscriber profiles use the publication and source UUID. Both retain their existing hash URIs. Existing graph identifiers remain unchanged for compatibility.</p>
  <p><a href="../data/csv-metadata.json">CSVW data dictionary</a> · <a href="../vocab/">Vocabulary and schema</a> · <a href="../context.jsonld">JSON-LD context</a> · <a href="../about/#cite">Licensing and citation</a></p>
  <p>Retrieve the listed data files directly over HTTPS. Use <a href="../data/complete-graph.nt" download>the integrated RDF dump</a> in a local SPARQL engine.</p>
  <h2>Linked data</h2>
  <ul>
    <li><strong>URIs.</strong> Each entity has a hash URI, e.g. <code>${esc(uri('congregation', 'emanu-el-ny'))}</code>. The part before <code>#this</code> is the page that describes it; <code>#this</code> names the congregation itself, following the <a href="https://www.w3.org/TR/cooluris/">Cool URIs for the Semantic Web</a> hash pattern, which works on any static host.</li>
    <li><strong>Per-record data.</strong> Every page embeds its JSON-LD and links to an <code>index.jsonld</code> file with <code>&lt;link rel="alternate"&gt;</code>.</li>
    <li><strong>Vocabularies.</strong> <a href="https://schema.org/">schema.org</a> for core description, <a href="https://www.w3.org/TR/skos-reference/">SKOS</a> for the controlled vocabularies, and a small <a href="../vocab/">project vocabulary</a> for concepts schema.org lacks (rite, orientation, certainty, secessions). The JSON-LD context is published at <a href="../context.jsonld"><code>context.jsonld</code></a>.</li>
    <li><strong>Links out.</strong> <code>schema:sameAs</code> to Wikidata where a match has been reviewed by hand (see <code>data/wikidata.json</code> in the source).</li>
    <li><strong>Related datasets.</strong> The subscriber layer is derived from subscriber lists deposited on Zenodo, each cited by DOI and linked as a <code>schema:Dataset</code> that is <code>about</code> its periodical:<ul>${DATASETS.map((d) => `<li>${dsCitation(d)}</li>`).join('')}</ul></li>
    <li><strong>Catalog.</strong> This page embeds a <a href="https://www.w3.org/TR/vocab-dcat-3/">DCAT</a> / <a href="https://www.w3.org/TR/void/">VoID</a> / schema.org <code>Dataset</code> description (also at <a href="../data/catalog.jsonld">catalog.jsonld</a>), so the dataset can be found by Google Dataset Search and data portals.</li>
    <li><strong>Tabular data.</strong> CSV files are described by <a href="https://www.w3.org/TR/tabular-data-primer/">CSV on the Web</a> metadata; multi-valued cells use <code>|</code> as the separator.</li>
    <li><strong>Gazetteer.</strong> Places are also published in <a href="https://github.com/LinkedPasts/linked-places-format">Linked Places Format</a> for contribution to the World Historical Gazetteer.</li>
  </ul>
  <p><a href="../sources/occident/">Occident article catalogue (1843–1853)</a> · <a href="../data/evidence.json">Claim evidence (JSON)</a> · <a href="../data/evidence.jsonld">Claim evidence (JSON-LD)</a></p>
  <h2>Example: load into Python</h2>
<pre tabindex="0" role="region" aria-label="Python example"><code>import pandas as pd
base = "${esc(BASE)}data/"
congs = pd.read_csv(base + "congregations.csv")
places = pd.read_csv(base + "places.csv")
congs.merge(places, left_on="place", right_on="id", suffixes=("", "_place")) \\
     .groupby("region").size()</code></pre>
  <h2>Example: SPARQL over the dump</h2>
  <p>Load <code>kehillot.nt</code> into any triple store (e.g. Apache Jena, Oxigraph, GraphDB) and run:</p>
<pre tabindex="0" role="region" aria-label="SPARQL example"><code>PREFIX schema: &lt;https://schema.org/&gt;
PREFIX kh: &lt;${esc(BASE)}vocab/#&gt;
SELECT ?name ?founded ?city WHERE {
  ?c a kh:Congregation ; schema:name ?name ; schema:foundingDate ?founded ;
     kh:rite kh:rite-reform ; schema:location/schema:name ?city .
} ORDER BY ?founded</code></pre>
</div>` }));

const fairAssessment = [
  ['F1', 'Persistent identifiers', 'Implemented for curated records and provisional subscriber profiles', '<a href="../../identifiers/">Identifier policy</a> and <a href="../../data/identifier-registry.csv">registry</a>. The dataset and its subcollections have HTTPS identifiers. The resolver depends on the project’s Pages hosting.'],
  ['F2–F3', 'Descriptive metadata and identifiers', 'Implemented', '<a href="../../data/catalog.jsonld">Machine-readable catalogue</a> and dataset landing pages describe coverage, distributions, license, and identity. Curated records identify entities and profile pages separately.'],
  ['F4', 'Indexing and discovery', 'Implemented on the site', '<a href="../../database/">Record search</a>, <a href="../../sitemap.xml">sitemap</a>, and schema.org metadata support local discovery and external harvesting. External indexing coverage varies.'],
  ['A1–A1.2', 'Standard retrieval and access', 'Implemented for public project data', 'Profiles and listed downloads are available over HTTPS without login. External scans and images follow the holding institution’s access terms.'],
  ['A2', 'Metadata after withdrawal', 'Partial', 'Retired persistent identifiers retain a status page and JSON-LD. Long-term access to metadata if the site or its hosting is withdrawn still needs a preservation arrangement.'],
  ['I1', 'Shared machine-readable formats', 'Implemented', '<a href="../../data/complete-graph.nt">RDF</a>, JSON-LD, <a href="../../data/csv-metadata.json">CSVW</a>, GeoJSON, and Linked Places Format support reuse in common tools.'],
  ['I2', 'Published vocabularies', 'Implemented with local terms', 'The <a href="../../vocab/">project vocabulary</a> publishes definitions and a SKOS representation alongside terms from Schema.org, Dublin Core, DCAT, and VoID.'],
  ['I3', 'Qualified links', 'Implemented where documented', 'Relationships connect records to source citations and dated observations. The graph includes reviewed Wikidata links and cites source deposits by DOI. Some identities and place references await review.'],
  ['R1', 'Metadata for reuse', 'Implemented with varying evidence coverage', 'Record and dataset pages describe date, place, sources, and uncertainty where recorded. The <a href="../../about/#method">methodology</a> describes evidence coverage.'],
  ['R1.1', 'Reuse terms', 'Implemented', 'Kehillot’s curated data is CC BY 4.0. <a href="../#data-documentation">Reuse documentation</a> and item-level rights identify terms for linked material.'],
  ['R1.2', 'Provenance and reproducible citation', 'Partial', '<a href="../../data/evidence.jsonld">Claim evidence</a>, source locators, subscriber deposit DOIs, and the <a href="../../data/export-manifest.json">export manifest</a> document the current release. Keep the files and manifest you cite. Earlier generated files still need an immutable archive.'],
  ['R1.3', 'Community standards', 'Implemented across core exports', 'RDF, SKOS, CSVW, Linked Places Format, and GeoJSON support reuse in linked data, spreadsheet, gazetteer, and GIS tools. <a href="../../contribute/">The contribution desk</a> explains how to propose source-based corrections and additions.'],
];
await out('datasets/fair/index.html', layout({
  rel: '../../', title: 'FAIR data assessment', current: 'datasets/', canonical: `${BASE}datasets/fair/`,
  description: 'Findability, accessibility, interoperability, and reusability of Kehillot data.',
  body: `<article class="wrap"><h1>FAIR data assessment</h1>
  <p class="lede">Kehillot’s self-assessment covers the data and metadata it publishes, including the curated graph and source-derived exports.</p>
  <p>Version ${esc(cfg.version)} · Site build ${BUILD_DATE}. Based on the <a href="https://www.gofair.foundation/fair-principles">FAIR Guiding Principles</a> and the <a href="https://www.rd-alliance.org/system/files/FAIR%20Data%20Maturity%20Model_%20specification%20and%20guidelines_v1.00.pdf">Research Data Alliance maturity model</a>.</p>
  <div class="table-wrap" tabindex="0" role="region" aria-label="FAIR assessment table"><table><thead><tr><th scope="col">Principle</th><th scope="col">Status</th><th scope="col">Evidence and gaps</th></tr></thead><tbody>
  ${fairAssessment.map(([id, name, status, evidence]) => `<tr><th scope="row">${id} · ${name}</th><td>${status}</td><td>${evidence}</td></tr>`).join('')}
  </tbody></table></div><p><a href="../">Open data and downloads</a> · <a href="../../about/#cite">How to cite</a></p></article>`,
}));

const contributionEndpoint = cfg.contribute.endpoint || '';
if (contributionEndpoint && !/^https:\/\//.test(contributionEndpoint)) throw new Error('contribute.endpoint must be an HTTPS form submission endpoint');
await out('contribute/index.html', layout({ rel: '../', title: 'Contribution desk', canonical: `${BASE}contribute/`, current: 'contribute/',
  description: 'Help document Jewish America with a sourced discovery or correction. Prepare a contribution without a GitHub account.', styles: ['assets/vendor/leaflet/leaflet.css'], scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/js/location-picker.js', 'assets/js/contribute.js'],
  body: `<div class="wrap contribution-page"><header class="contribution-intro"><p class="kicker">Research contributions</p><h1>Contribute to<br><em>Kehillot.</em></h1><p class="lede">Suggest an addition, correct a record, or help locate a historical address. Include a source so an editor can check the evidence.</p></header>
  <div class="contribution-grid"><form id="contribution-form" class="contribution-form" ${contributionEndpoint ? `action="${esc(contributionEndpoint)}" method="POST"` : ''} data-delivery="${contributionEndpoint ? 'online' : 'download'}">
        <p class="delivery-note">${contributionEndpoint ? 'Your suggestion will be sent to the project’s configured form inbox for editorial review. It will not be published automatically.' : 'Online delivery is not connected yet. You can download your suggestion as a text file to share with an editor. Downloading does not send it to the project.'}</p>
    ${contributionEndpoint ? '' : `<p class="small">After downloading, use the <a href="${projectContact}">Judaica DH contact page</a> to share your suggestion with the project team.</p>`}
    <p class="kicker">The contribution desk · No GitHub account needed</p><h2>What have you found?</h2>
    <label for="contribution-type">I would like to</label><select id="contribution-type" name="type" required><option value="add-site">Add another place or building</option><option value="synagogue">Add a synagogue building</option><option value="education">Add a school or educational institution</option><option value="matzah-bakery">Add a matzah bakery</option><option value="lodging">Add a hotel or boarding house</option><option value="kosher-restaurant">Add a kosher restaurant</option><option value="business">Add a Jewish-owned business</option><option value="bookstore">Add a bookstore</option><option value="add-institution">Add another institution or society</option><option value="add-periodical">Add a periodical</option><option value="add-event">Add an event</option><option value="add-cemetery">Add a cemetery</option><option value="add-person">Add a person</option><option value="add-congregation">Add a congregation</option><option value="evidence">Add evidence for a date or location</option><option value="correction">Correct a record</option><option value="location">Locate a historical place</option></select>
    <label for="record">Page or record <span class="muted">(for corrections or evidence)</span></label><input id="record" name="record" type="url" placeholder="https://…">
    <label for="subject">Name or subject</label><input id="subject" name="subject" maxlength="250" required>
    <label for="place">City, state, and dates <span class="muted">(if known)</span></label><input id="place" name="place" maxlength="500" placeholder="Philadelphia, Pennsylvania · about 1855">
    <fieldset id="location-fields" class="location-fields" hidden disabled><legend>Propose a historical location</legend>
      <p>Use a period map or directory to identify the place, then click the map or enter coordinates. A pin is a proposal for review; the source and precision explain what it means.</p>
      <div id="location-map" class="location-map" role="region" aria-label="Map for proposing a historical location" data-tiles="${esc(JSON.stringify({...cfg.streetmap,terrain:cfg.terrain}))}"></div>
      <p id="location-map-status" class="small" role="status" aria-live="polite">Choose a point to propose a location.</p>
      <div class="coordinate-fields"><div><label for="proposed-lat">Proposed latitude</label><input id="proposed-lat" name="proposed_latitude" type="number" step="any" min="-90" max="90" required></div><div><label for="proposed-lon">Proposed longitude</label><input id="proposed-lon" name="proposed_longitude" type="number" step="any" min="-180" max="180" required></div></div><button class="btn btn-small btn-ghost" id="location-recenter" type="button">Show entered coordinates</button>
      <label for="location-precision">What does the evidence locate?</label><select id="location-precision" name="location_precision" required><option value="">Choose the supported precision</option><option value="building">A building or parcel</option><option value="block">A block or intersection</option><option value="street">A street, without a known building</option><option value="city">The city or town only</option></select>
      <label for="historical-address">Address as written in the source</label><input id="historical-address" name="historical_address" maxlength="1000" placeholder="Keep the historical street name and numbering">
      <label for="map-date">Date of the map, directory, or other location source</label><input id="map-date" name="location_source_date" maxlength="100" required placeholder="e.g. 1855, or undated">
      <label for="location-reason">How did you identify this location?</label><textarea id="location-reason" name="location_reason" rows="3" maxlength="5000" required placeholder="Describe the matching streets, landmarks, address changes, or other evidence."></textarea>
      <p class="small muted">The map shows modern streets. Six decimal places describe the selected point, not the certainty of the historical location. Cite the map or directory in Source citation below.</p>
      <details><summary>Find historical map evidence</summary><ul><li><a href="https://www.davidrumsey.com/view/georeferencer" target="_blank" rel="noopener">David Rumsey: compare historical and modern maps</a></li><li><a href="https://atlascope.leventhalmap.org/" target="_blank" rel="noopener">Atlascope: Boston and Massachusetts</a></li><li><a href="https://www.loc.gov/collections/sanborn-maps/" target="_blank" rel="noopener">Library of Congress: Sanborn maps (1867 onward)</a></li></ul></details>
    </fieldset>
    <label for="details">Your discovery or proposed correction</label><textarea id="details" name="details" rows="5" maxlength="10000" required></textarea>
    <label for="source">Source citation</label><textarea id="source" name="source" rows="3" maxlength="5000" required placeholder="Author, title, date, page, archive, or a link someone else can check"></textarea>
    <fieldset id="evidence-fields" hidden disabled><legend>Evidence for a specific claim</legend><label for="evidence-claim">Claim or field</label><input id="evidence-claim" name="claim" required maxlength="100"><label for="evidence-value">Value currently recorded</label><input id="evidence-value" name="claim_value" maxlength="500"><label for="evidence-locator">Page, issue, entry or passage</label><input id="evidence-locator" name="locator" required maxlength="1000" placeholder="Volume VIII, no. 4, p. 202, opening paragraph"><p class="small muted">Use the details above to explain whether this source supports or challenges the recorded claim.</p></fieldset>
    <label for="source-url">Source link <span class="muted">(if online)</span></label><input id="source-url" name="source_url" type="url" placeholder="https://…">
    <label for="certainty">How certain is the information?</label><select id="certainty" name="certainty" required><option value="">Choose one</option><option>High — clearly stated in the source</option><option>Medium — approximate or conflicting sources</option><option>Low — a lead that needs checking</option></select>
    <label for="credit">Your name for the credit line <span class="muted">(optional)</span></label><input id="credit" name="credit" autocomplete="name" maxlength="200"><p class="small muted">Leave blank to contribute anonymously.</p>
    <label for="orcid">ORCID iD <span class="muted">(optional)</span></label><input id="orcid" name="orcid" maxlength="19" pattern="[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{3}[0-9X]" placeholder="0000-0000-0000-0000">
    <div class="form-trap" aria-hidden="true"><label>Leave this blank<input name="website" tabindex="-1" autocomplete="off"></label></div>
    <label class="consent"><input type="checkbox" name="consent" value="CC BY 4.0; no private information about living people" required><span>I agree that my contribution may be published under CC BY 4.0, and it contains no private information about living people.</span></label>

    <button class="btn" type="submit"${contributionEndpoint ? '' : ' disabled'}>${contributionEndpoint ? 'Send for review ↗' : 'Download your suggestion ↓'}</button><p id="contribution-status" role="status" aria-live="polite"></p><noscript><p>${contributionEndpoint ? 'This form works without JavaScript.' : 'Downloading requires JavaScript. You can instead use one of the GitHub forms listed here.'}</p></noscript>
  </form><aside class="contribution-aside"><p class="kicker">From discovery to record</p><ol class="review-steps"><li><strong>You share a lead.</strong><p>Tell us what you found and where you found it. You do not need to know the data format.</p></li><li><strong>An editor checks the source.</strong><p>We review the evidence, dates, location, and any existing records.</p></li><li><strong>The atlas grows.</strong><p>Accepted discoveries become cited records, with your chosen credit.</p></li></ol><div class="desk-note"><h2>Document the uncertainty</h2><p>Conflicting dates and incomplete information are part of historical research. Tell us what is uncertain; we can work from there.</p></div><details><summary>Prefer contributing on GitHub?</summary><ul>${[['add-site','Place, school, bakery, hotel, restaurant, business or bookstore'],['add-cemetery','Cemetery'],['add-person','Person'],['add-congregation','Congregation'],['correction','Correction']].map(([id,label])=>`<li><a href="https://github.com/${esc(cfg.contribute.repo)}/issues/new?template=${id}.yml">${label} issue form</a></li>`).join('')}</ul><p class="small">GitHub forms require a GitHub account and are public.</p></details></aside></div></div>` }));

await out('about/index.html', layout({ rel: '../', title: 'About', canonical: `${BASE}about/`, current: 'about/',
  description: 'Scope, methods, data model, sources and how to cite or contribute to Kehillot.',
  body: `<div class="wrap prose-wide">
  <h1>About the project</h1>
  <p class="lede">${esc(cfg.title)} is a static, open digital atlas and database of Jewish communal life in the United States between ${Y0} and ${Y1}, the era of mass Central European immigration, westward expansion, the first American Reform congregations, and the Civil War.</p>
  <h2 id="contribute">Contribute</h2>
  <p>Anyone can suggest additions and corrections. Start at the <a href="../contribute/">contribution desk</a>; you do not need a GitHub account to prepare a suggestion. GitHub issue forms remain available for contributors who prefer them. An editor checks it against its source; once accepted, it becomes a record that the site validates automatically, and it is published when an editor approves it. Contributors are credited on the record and on the <a href="../contributors/">Contributors</a> page, with an ORCID iD if you give one.</p>
  <ul class="suggest-buttons">
    <li><a class="btn btn-small" href="${esc(suggestUrl('add-site'))}">Suggest a place</a> <span class="small muted">synagogue, school, bakery, hotel, restaurant, business, bookstore</span></li>
    <li><a class="btn btn-small" href="${esc(suggestUrl('add-cemetery'))}">Suggest a cemetery</a></li>
    <li><a class="btn btn-small" href="${esc(suggestUrl('add-person'))}">Suggest a person or clergy member</a></li>
    <li><a class="btn btn-small" href="${esc(suggestUrl('add-congregation'))}">Suggest a congregation</a></li>
    <li><a class="btn btn-small btn-ghost" href="${esc(suggestUrl('correction'))}">Suggest a correction</a> <span class="small muted">or use the link at the foot of any record</span></li>
  </ul>
  <h3>What makes a good suggestion</h3>
  <ul>
    <li><strong>Cite a source</strong> that someone else could check: a book, newspaper, directory, census, synagogue record or archive, with date and page. Family memory is welcome as a lead but needs a documentary source to be published.</li>
    <li><strong>Say how sure you are.</strong> Use “medium” certainty when sources disagree or a date is approximate, and give an approximate location rather than none.</li>
    <li><strong>Stay in the period.</strong> Kehillot covers about 1840 to 1870; earlier or later places are welcome when they explain something in that period.</li>
    <li><strong>No private information about living people.</strong> Approved contributions are public; choose the name you want used for credit. GitHub submissions and usernames are public.</li>
    <li><strong>Licensing.</strong> Contributions are published under CC BY 4.0, like the rest of the data. Don't paste long passages from copyrighted works; summarise and cite.</li>
  </ul>
  <p class="small">Working with a large list, such as a city directory or a run of advertisements? Get in touch through a <a href="${esc(suggestUrl('correction', { title: '[Bulk contribution] ' }))}">suggestion</a>: a spreadsheet can be imported in one go.</p>
  <h2 id="collecting">What we're collecting</h2>
  <p>Kehillot is built to grow. Each category below has a place in the data model, a map symbol and a filter, even where nothing has been recorded yet. Copy a template from <code>data/templates/</code> in the source repository, fill it in from a cited source, and add it to the matching data file.</p>
  <div class="table-wrap"><table class="files collecting"><thead><tr><th scope="col"></th><th scope="col">Category</th><th scope="col">Recorded</th><th scope="col">Where it goes</th><th scope="col">Useful fields</th></tr></thead><tbody>
  ${[
    ['synagogue', 'Synagogues', data.site.filter((x) => x.kind === 'synagogue').length, 'sites.json', 'address, built, occupants (congregations, with years)'],
    ['cemetery', 'Cemeteries', data.cemetery.length, 'cemeteries.json', 'address, established, closed, owners (congregations)'],
    ['school', 'Educational institutions', data.site.filter((x) => x.kind === 'school').length + data.institution.filter((x) => x.category === 'education').length, 'sites.json (kind "school") or organizations.json (category "education")', 'founded, address, teachers and founders (people roles)'],
    ['matzah-bakery', 'Matzah bakeries', data.site.filter((x) => x.kind === 'matzah-bakery').length, 'sites.json (kind "matzah-bakery")', 'opened, closed, proprietors, supervisedBy, advertisedIn'],
    ['lodging', 'Jewish hotels and boarding houses', data.site.filter((x) => x.kind === 'lodging').length, 'sites.json (kind "lodging")', 'opened, closed, proprietors, supervisedBy, advertisedIn'],
    ['kosher-restaurant', 'Kosher restaurants', data.site.filter((x) => x.kind === 'kosher-restaurant').length, 'sites.json (kind "kosher-restaurant")', 'opened, closed, proprietors, supervisedBy, advertisedIn'],
    ['business', 'Jewish-owned businesses', data.site.filter((x) => x.kind === 'business').length, 'sites.json (kind "business")', 'opened, closed, proprietors, advertisedIn'],
    ['bookstore', 'Bookstores', data.site.filter((x) => x.kind === 'bookstore').length, 'sites.json (kind "bookstore")', 'opened, closed, proprietors, advertisedIn'],
    ['city', 'Clergy', data.person.filter((x) => clergyTitles(x).length).length, 'people.json', 'clergyTitles (rabbi, hazan, minister, preacher, chaplain, shochet, mohel, shammash), roles with congregations and years'],
  ].map(([k, label, n, where, fields]) => `<tr><td>${k === 'city' ? '' : SYM.svg(k, { size: 18 })}</td><th scope="row">${label}</th><td>${n || '<span class="muted">none yet</span>'}</td><td><code>${esc(where)}</code></td><td class="small">${esc(fields)}</td></tr>`).join('')}
  </tbody></table></div>
  <h2 id="scope">Scope</h2>
  <p>The dataset records congregations active at any point in ${Y0}–${Y1} (including colonial-era congregations still active), their synagogue buildings and cemeteries, the periodicals that connected them, the institutions that grew up beside them (benevolent societies, schools, fraternal orders, hospitals), people with documented communal roles, and events that shaped communal life.</p>
  <p>Places are recorded at two scales. Congregations, periodicals, institutions and events are placed at the <strong>city</strong>. Synagogue buildings, other sites and cemeteries are placed at their own <strong>address within the city</strong>, each with a stated precision: <em>exact</em> where the building or grounds survive or the address is documented, <em>approximate</em> where only the street or block is known. Buildings are linked to the congregations that used them, with dates, so a congregation's moves across a city can be traced.</p>
  <p>This is a <strong>seed dataset</strong>: it covers the major communities documented in the standard secondary literature, not the hundreds of small congregations and burial societies that also existed. It is designed to grow.</p>
  <h2 id="method">Method and certainty</h2>
  <ul>
    <li>Every congregation, institution, person and event cites at least one source. The build fails if a citation is missing or points nowhere.</li>
    <li>Founding dates are notoriously slippery: a congregation may date itself from its first minyan, its charter, or its first building. Records whose dates vary between sources carry <em>medium</em> certainty. Check the cited sources before relying on them.</li>
    <li>Rite records the minhag at founding; orientation records where a congregation stood by about 1870. Both are simplifications of contested, gradual change.</li>
    <li>Wikidata matches are proposed by a script (<code>scripts/reconcile.mjs</code>) and accepted by hand; unmatched records carry no <code>sameAs</code> rather than a guessed one.</li>
  </ul>
  <h2 id="model">Data model</h2>
  ${dataModel()}
  <h2 id="cite">How to cite</h2>
  <p class="cite-text">${esc(cfg.title)}: ${esc(cfg.subtitle)}. Version ${cfg.version}. ${esc(cfg.publisher)}, ${BUILD_DATE.slice(0, 4)}. ${esc(BASE)}</p>
  <p>Each record page has its own citation with a permanent URI.</p>
  <h2 id="editing">Editing the data directly</h2>
  <p>The data lives in plain JSON files in the <code>data/</code> folder of the <a href="https://github.com/${cfg.contribute.repo}">source repository</a>, with templates in <code>data/templates/</code>. Edit a record, add a source, and run <code>npm run build</code>: the build validates every reference before publishing. To suggest changes without editing files, use the <a href="#contribute">suggestion forms</a>.</p>
  <h2 id="principles">Principles</h2>
  <ul>
    <li><a href="https://www.go-fair.org/fair-principles/">FAIR</a>: findable (stable URIs, DCAT, sitemap), accessible (static files, no login), interoperable (RDF, CSVW, GeoJSON, LPF), reusable (CC BY, provenance on every record).</li>
    <li>Minimal computing: no server, database or framework. The site is plain HTML, CSS and JavaScript that any host, or a USB stick, can serve, and the whole thing can be archived as-is.</li>
    <li>Accessible: semantic HTML, keyboard navigation, a text list alongside the map, and a data table behind every chart.</li>
  </ul>
  <h2 id="sources">Principal sources</h2>
  <ol class="sources">${[...data.source].sort((a, b) => (a.author || a.title).localeCompare(b.author || b.title)).map((s) => `<li>${citationText(s)}</li>`).join('')}</ol>
  <h2>Credits</h2>
  <p>Basemap © <a href="https://www.esri.com/">Esri</a> and contributors. Mapping with <a href="https://leafletjs.com/">Leaflet</a>.</p>
</div>` }));

function dataModel() {
  const W = 150, H = 54;
  const box = (x, y, label, sub, cls = '') => `<g><rect x="${x}" y="${y}" width="${W}" height="${H}" rx="6" class="m-box ${cls}"/><text x="${x + W / 2}" y="${y + 24}" text-anchor="middle" class="m-label">${label}</text><text x="${x + W / 2}" y="${y + 42}" text-anchor="middle" class="m-sub">${sub}</text></g>`;
  const frame = (x, y, w, h, label, cls = '', right = false) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" class="m-frame ${cls}"/><text x="${right ? x + w - 14 : x + 14}" y="${y + 21}" text-anchor="${right ? 'end' : 'start'}" class="m-group">${label}</text>`;
  const bar = (y, label, sub) => `<rect x="45" y="${y}" width="710" height="44" rx="6" class="m-box"/><text x="60" y="${y + 28}" class="m-label">${label}</text><text x="740" y="${y + 27}" text-anchor="end" class="m-elabel">${sub}</text>`;
  const edge = (d, label, x, y, { cls = '', anchor = 'middle', id = 'm-arr' } = {}) => `<path d="${d}" class="m-edge ${cls}" marker-end="url(#${id})"/>${label ? `<text x="${x}" y="${y}" class="m-elabel" text-anchor="${anchor}">${label}</text>` : ''}`;
  const marker = (id) => `<defs><marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" class="m-arrow"/></marker></defs>`;
  const figure = (label, svg, caption) => `<figure class="model"><div class="model-scroll" role="region" aria-label="${label}" tabindex="0">${svg}</div><figcaption>${caption}</figcaption></figure>`;
  const X = [65, 238, 411, 584];

  const records = `<svg viewBox="0 0 800 620" class="model-svg" role="img" aria-labelledby="mt md"><title id="mt">Kehillot data model</title>
  <desc id="md">Evidence records (subscriptions, Board reports, advertisements and pictures) describe people and organizations, and events and locations. People belong to organizations; sites and cemeteries are tied to congregations; events involve people and organizations. Records are set in a place and cite sources. The table below lists every link.</desc>
  ${marker('m-arr')}
  ${frame(45, 10, 710, 100, 'Evidence', '', true)}
  ${frame(45, 160, 710, 130, 'People and organizations', '', true)}
  ${frame(45, 350, 710, 100, 'Events and locations', '', true)}
  ${edge('M400,110 L400,157', 'about', 412, 138, { anchor: 'start' })}
  ${edge('M215,225 L235,225', '', 0, 0)}
  ${edge('M411,225 L391,225', '', 0, 0)}
  ${edge('M100,252 L100,272 L659,272 L659,255', 'memberOf, with role and dates', 590, 284)}
  ${edge('M275,198 L275,182 L350,182 L350,195', 'splitFrom', 312, 178)}
  ${edge('M140,384 L140,255', 'involves', 132, 322, { anchor: 'end' })}
  ${edge('M313,384 L313,255', 'occupancy, with dates', 305, 322, { anchor: 'end' })}
  ${edge('M486,384 L375,255', 'maintainedBy', 452, 322, { anchor: 'start' })}
  ${edge('M215,411 L235,411', '', 0, 0)}
  ${box(X[0], 42, 'Subscription', 'CreativeWork')}
  ${box(X[1], 42, 'Board report', 'CreativeWork')}
  ${box(X[2], 42, 'Advertisement', 'CreativeWork')}
  ${box(X[3], 42, 'Picture', 'ImageObject')}
  ${box(X[0], 198, 'Person', 'Person')}
  ${box(X[1], 198, 'Congregation', 'kh:Congregation')}
  ${box(X[2], 198, 'Institution', 'NGO, Hospital …')}
  ${box(X[3], 198, 'Periodical', 'Periodical')}
  ${box(X[0], 384, 'Event', 'Event')}
  ${box(X[1], 384, 'Site', 'Synagogue …')}
  ${box(X[2], 384, 'Cemetery', 'Cemetery')}
  ${box(X[3], 384, 'Advertised place', 'Place')}
  ${edge('M755,60 L778,60 L778,502 L758,502', '', 0, 0)}
  <path d="M755,225 L778,225 M755,400 L778,400 M45,60 L22,60 M45,225 L22,225 M45,400 L22,400" class="m-edge"/>
  ${edge('M22,60 L22,572 L42,572', '', 0, 0)}
  ${bar(480, 'Place', 'location · containedInPlace · homeLocation')}
  ${bar(550, 'Source', 'citation')}
  </svg>`;

  const count = (type) => listsExplorer ? listsExplorer.records.filter((r) => type.includes(r.type)).length : 0;
  const matched = (...type) => count(type) ? `same as · ${count(type)}` : 'same as';
  const y = [48, 132, 216, 300, 400];
  const lists = `<svg viewBox="0 0 800 480" class="model-svg" role="img" aria-labelledby="mlt mld"><title id="mlt">How Kehillot connects to Lists Explorer</title>
  <desc id="mld">In Lists Explorer a list is printed in a source, has an organizer and a place, and contains entries; an entry names a person and a place. Its organizations match Kehillot institutions and congregations, its sources match periodicals, its places match places, and its people match people. Its page scans illustrate Kehillot Board reports.</desc>
  ${marker('m-arr2')}
  ${frame(10, 10, 510, 460, 'Lists Explorer', 'm-lists')}
  ${frame(610, 10, 180, 460, 'Kehillot')}
  ${edge(`M180,108 L347,${y[0] + 27}`, 'organizer', 250, 82, { id: 'm-arr2' })}
  ${edge(`M180,128 L347,${y[1] + 27}`, 'printed in', 264, 136, { id: 'm-arr2' })}
  ${edge(`M180,146 L347,${y[2] + 20}`, 'place of list', 258, 192, { id: 'm-arr2' })}
  ${edge('M105,154 L105,277', 'contains', 97, 220, { anchor: 'end', id: 'm-arr2' })}
  ${edge(`M180,296 L347,${y[2] + 36}`, 'place recorded', 258, 270, { id: 'm-arr2' })}
  ${edge(`M180,314 L347,${y[3] + 27}`, 'names', 264, 336, { id: 'm-arr2' })}
  ${[[0, matched('institution', 'congregation')], [1, matched('periodical')], [2, matched('place')], [3, matched('person')], [4, 'illustrates']].map(([i, label]) => edge(`M500,${y[i] + 27} L622,${y[i] + 27}`, label, 565, y[i] + 19, { cls: 'm-match', id: 'm-arr2' })).join('')}
  ${box(30, 100, 'List', 'lists.csv')}
  ${box(30, 280, 'Entry', 'entries.csv')}
  ${box(350, y[0], 'Organization', 'organizations.csv')}
  ${box(350, y[1], 'Source', 'sources.csv')}
  ${box(350, y[2], 'Place', 'places.csv')}
  ${box(350, y[3], 'Person', 'people.csv')}
  ${box(350, y[4], 'Page scan', 'images')}
  ${box(625, y[0], 'Institution', 'or Congregation')}
  ${box(625, y[1], 'Periodical', 'Periodical')}
  ${box(625, y[2], 'Place', 'City')}
  ${box(625, y[3], 'Person', 'Person')}
  ${box(625, y[4], 'Board report', 'CreativeWork')}
  </svg>`;

  // The table is read from the published graph, so it cannot drift from the data.
  const LABELS = { surveys: 'Board report', media: 'Picture', 'advertised-location': 'Advertised place', city: 'Place', collections: 'Picture collection' };
  const typeLabel = (t) => LABELS[t] || t[0].toUpperCase() + t.slice(1);
  const typeOf = (u) => typeof u === 'string' && u.startsWith(BASE) ? /^([a-z-]+)\/[^/]+\//.exec(u.slice(BASE.length))?.[1] : null;
  const term = (k) => { const v = CONTEXT[k]; const id = typeof v === 'object' ? v['@id'] : v; return (id || k).replace('http://www.w3.org/ns/prov#', 'prov:').replace(/^https?:\/\/schema\.org\//, 'schema:'); };
  const found = new Map();
  const walk = (from, trail, v) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(from, trail, x));
    if (v && typeof v === 'object') return Object.entries(v).forEach(([k, x]) => k === '@id' ? walk(from, trail, x) : k !== '@type' && walk(from, [...trail, k], x));
    const to = typeOf(v);
    if (!to || to === 'vocab' || to === 'id' || v.includes('#role-')) return;
    const key = [typeLabel(from), trail.map(term).filter((t, i, all) => t !== all[i - 1]).join(' → '), typeLabel(to)].join('\t');
    found.set(key, (found.get(key) || 0) + 1);
  };
  for (const n of graph) {
    const from = typeOf(n['@id']);
    if (from) for (const [k, v] of Object.entries(n)) if (!['@id', '@type', 'sameAs', 'mainEntityOfPage', 'identifier'].includes(k)) walk(from, [k], v);
  }
  found.set(['Person', 'schema:subjectOf', 'Subscription'].join('\t'), subscriberGraph.length);
  const rows = [...found].map(([k, n]) => [...k.split('\t'), n]).sort((a, b) => a[0].localeCompare(b[0]) || b[3] - a[3]);
  const table = (head, body) => `<div class="table-wrap" tabindex="0" role="region" aria-label="${head[0]}"><table class="files"><thead><tr>${head[1].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;

  return `<h3 id="model-records">Kehillot records</h3>
  ${figure('Kehillot data model diagram', records, 'The main record types and links. Small text gives the schema.org type unless marked <code>kh:</code>. The line under People and organizations stands for membership in any congregation, institution or periodical. Unlabelled arrows: an institution can be part of a congregation (<code>isPartOf</code>), and an event can happen at a site (<code>atSite</code>).')}
  <details class="model-links"><summary>Every link between record types (${rows.length})</summary>
  <p>Counted from the data published with this build.</p>
  ${table(['Links between record types', ['From', 'Property', 'To', 'Links']], rows.map(([f, prop, t, n]) => `<tr><th scope="row">${esc(f)}</th><td><code>${esc(prop)}</code></td><td>${esc(t)}</td><td>${n.toLocaleString('en-US')}</td></tr>`).join(''))}</details>
  <h3 id="model-lists">Connection to Lists Explorer</h3>
  <p><a href="${LISTS_EXPLORER_SITE}">Lists Explorer</a> is a separate dataset of historical lists: subscribers, donors, officers and others. Kehillot does not copy its records. It matches the two catalogues’ people, places, organizations and periodicals, then links to each list and entry that mentions them.</p>
  ${figure('Lists Explorer connection diagram', lists, `Dashed lines join the two datasets.${listsExplorer ? ` Numbers count matched records. Through them, ${listsExplorer.lists.length} lists from ${Y0}–${Y1} connect to Kehillot.` : ''}`)}
  <ul>
    <li><strong>How records are matched.</strong> A shared Wikidata ID that points to only one record on each side, or a match an editor has reviewed. Unmatched names stay unlinked.</li>
    <li><strong>What a link says.</strong> Published in this periodical, place of the list, organizer, named in the list, place recorded for an entry, intermediary, or credited role. A list’s place and an entry’s place are kept apart.</li>
    <li><strong>Where to find it.</strong> ${listsExplorer ? '<a href="../lists-explorer/">Linked source lists</a> and the <a href="../data/lists-explorer.json" download>crosswalk (JSON)</a>. The links are in that file, not in the main RDF graph.' : 'On the Lists Explorer evidence page and in the crosswalk file, not in the main RDF graph.'}</li>
    <li><strong>Subscriptions are different.</strong> The subscriber records in the first diagram come from the project’s Zenodo deposits, not from Lists Explorer.</li>
  </ul>`;
}

await out('vocab/index.html', layout({ rel: '../', title: 'Vocabulary', canonical: `${BASE}vocab/`, current: 'datasets/',
  description: 'Classes, properties and SKOS concept schemes used in the Kehillot dataset.', alternate: 'index.jsonld',
  body: `<div class="wrap prose-wide"><h1>Vocabulary</h1>
  <p class="lede">Namespace <code>${esc(BASE)}vocab/#</code> (prefix <code>kh:</code>). Machine-readable: <a href="index.jsonld">index.jsonld</a>.</p>
  <h2 id="Congregation">Class: kh:Congregation</h2><p>A Jewish religious congregation (<i>kahal</i>), distinct from the building in which it worshipped. Subclass of <code>schema:Organization</code>.</p>
  <h2>Properties</h2><dl class="vocab-props">${vocabGraph.filter((n) => n['@type'] === 'rdf:Property').map((n) => `<div id="${n['@id'].slice(3)}"><dt><code>${n['@id']}</code></dt><dd>${esc(n['rdfs:label'])}</dd></div>`).join('')}</dl>
  ${Object.entries(VOCAB).map(([scheme, v]) => `<h2 id="scheme-${scheme}">Concept scheme: ${esc(v.label)}</h2><dl class="vocab-props">${Object.entries(v.concepts).map(([k, [l, d]]) => `<div id="${scheme}-${k}"><dt><code>kh:${scheme}-${k}</code> — ${esc(l)}</dt><dd>${esc(d)}</dd></div>`).join('')}</dl>`).join('')}
  </div>` }));

await out('404.html', layout({ rel: BASE, title: 'Not found', canonical: `${BASE}404.html`, description: 'Page not found.',
  body: `<div class="wrap prose-wide"><h1>Page not found</h1><p>Try the <a href="${BASE}browse/">list of all records</a> or the <a href="${BASE}database/">database search</a>.</p></div>` }));


// ───────────────────────── media pages ─────────────────────────
function mediaNode(m) {
  return strip({
    '@id': uri('media', m.id), '@type': 'schema:ImageObject', mainEntityOfPage: docUri('media', m.id),
    name: m.title, description: m.description || undefined, identifier: m.identifier || undefined,
    url: m.page, contentUrl: m.image.full, thumbnailUrl: m.image.thumb,
    license: m.licenseUrl || undefined, creditText: [m.holder, m.attribution].filter(Boolean).join('. '),
    holderDate: m.date ? String(m.date) : undefined,
    photographDate: m.displayDate || undefined,
    photographer: m.photographer ? {'@type':'schema:Person',name:m.photographer} : undefined,
    about: m.about.map((a) => uri(a.type, a.id)),
    isPartOf: m.collection ? collectionUri(m.collection.id) : undefined,
    iiifManifest: m.manifest || undefined, iiifService: m.image.service || undefined,
    contentLocation: m.geo ? { '@type': 'schema:Place', geo: { '@type': 'schema:GeoCoordinates', latitude: String(m.geo.lat), longitude: String(m.geo.lon) } } : undefined,
  });
}

const collections=(mediaConfig.collections || []).filter(c=>mediaCache.collections[c.id]).map(c=>({...c,metadata:mediaCache.collections[c.id],items:MEDIA.filter(m=>(mediaCache.collections[c.id].photos || []).includes(m.requestedUrl))}));
for (const c of collections) {
  const rel='../../', page=`${BASE}collections/${c.id}/`;
  if(c.expectedPhotoCount && c.items.length !== c.expectedPhotoCount) throw new Error(`Incomplete collection ${c.id}: ${c.items.length} of ${c.expectedPhotoCount} photos cached`);
  const ld={'@context':'https://schema.org','@graph':[
    {'@id':page,'@type':'CollectionPage',name:c.metadata.title,url:page,mainEntity:{'@id':collectionUri(c.id)}},
    {'@id':collectionUri(c.id),'@type':'Collection',name:c.metadata.title,url:c.url,description:c.summary || c.dateNote || 'Linked photographs and documents from the source collection.',provider:{'@type':'Organization',name:c.holder,url:c.holderUrl},hasPart:c.items.map(m=>({'@id':uri('media',m.id)})),about:(c.about||[]).map(a=>({'@id':uri(a.type,a.id)}))}
  ]};
  await out(`collections/${c.id}/index.jsonld`,JSON.stringify(ld,null,2));
  await out(`collections/${c.id}/index.html`,layout({rel,title:c.metadata.title,description:c.summary || c.metadata.title,canonical:page,alternate:'index.jsonld',jsonld:ld,current:'sources/',body:`<div class="wrap"><nav class="crumbs"><a href="../">Pictures &amp; archives</a> / Collection</nav><header class="record-head"><p class="kicker">${esc(c.holder)}</p><h1>${esc(c.metadata.title)}</h1>${c.contextLabel ? `<p class="collection-context">${esc(c.contextLabel)}</p>` : ''}<p class="lede">${esc(c.summary || c.dateNote || '')}</p><p>${c.items.length} linked ${c.items.length === 1 ? 'item' : 'items'} · <a href="${esc(c.url)}">View original album on Flickr ↗</a></p>${c.dateNote ? `<details><summary>How to read these dates</summary><p class="small">${esc(c.dateNote)}</p></details>` : ''}<p class="small">Each item retains its source caption and rights statement. Images are shown from the source image service.</p>${(c.cityGuides||[]).length ? `<p>${c.cityGuides.map(id=>`<a class="btn btn-small btn-ghost" href="${rel}city/${id}/">Open ${esc(ALL_GUIDES.get(id))} guide →</a>`).join(' ')}</p>` : ''}</header>${gallery(rel,c.items,{heading:'Items in this collection',limit:c.items.length})}<p class="data-links"><a href="index.jsonld">Collection linked data (JSON-LD)</a></p></div>`}));
}
const collectionListLD={'@context':'https://schema.org','@type':'CollectionPage','@id':`${BASE}collections/`,name:'Pictures & archives',hasPart:collections.map(c=>({'@id':collectionUri(c.id)}))};
await out('collections/index.jsonld',JSON.stringify(collectionListLD,null,2));
await out('collections/index.html',layout({rel:'../',title:'Pictures & archives',description:'Browse photographs, family papers, synagogue records and business documents, with original captions and rights information.',canonical:`${BASE}collections/`,alternate:'index.jsonld',jsonld:collectionListLD,current:'sources/',scripts:[viewExport, 'assets/js/collections.js'],body:`<div class="wrap"><header class="page-head"><p class="kicker">Source collections</p><h1>Pictures &amp; archives</h1><p class="lede">Photographs, synagogue records, family papers and business documents from the Magnes Collection.</p><p>Some objects date from 1840–1870; others are later records or photographs that help document these communities. Check the date and rights on each item.</p></header><label for="collection-search">Find a collection, city or subject</label><input id="collection-search" type="search" placeholder="Try Nevada City, invoices, or synagogue"><p id="collection-count" class="small" role="status">${collections.length} collections</p><p>${exportButton('collection-selection', 'Download matching collection metadata (JSON)')}</p><ul class="collection-grid">${collections.map(c=>`<li class="collection-card" data-source="${esc(c.url)}" data-holder="${esc(c.holder)}" data-items="${c.items.length}" data-collection-search="${esc([c.metadata.title,c.summary,c.contextLabel,...(c.cityGuides||[]).map(id=>ALL_GUIDES.get(id))].join(' ').toLowerCase())}">${c.items[0] ? `<a href="${c.id}/" tabindex="-1" aria-hidden="true"><img src="${esc(c.items[0].image.thumb)}" alt="" loading="lazy" width="110" height="100"></a>` : ''}<div><h2><a href="${c.id}/">${esc(c.metadata.title)}</a></h2><p class="small">${esc(c.contextLabel || 'Source photographs and documents')} · ${c.items.length} ${c.items.length === 1 ? 'item' : 'items'}</p></div></li>`).join('')}</ul><p class="small"><a href="../database/#type=media">Search individual pictures and documents →</a></p></div>`}));

for (const m of MEDIA) {
  const rel = '../../';
  const n = mediaNode(m);
  const depicted = m.about.map((a) => `${link(rel, a.type, a.id, nameOf(a.type, a.id))} <span class="muted">${TYPE_INFO[a.type].label}</span>`);
  const viewer = m.source === 'iiif' && m.image.service
    ? `<div class="viewer" id="osd" data-services="${esc(JSON.stringify(m.pages.map((p) => p.service).filter(Boolean)))}" role="img" aria-label="${esc(m.title)}, zoomable"><noscript><img src="${esc(m.image.medium)}" alt="${esc(m.title)}"></noscript></div>
       <p class="viewer-help small">Scroll or pinch to zoom; drag to pan.${m.pages.length > 1 ? ` ${m.pages.length} images: use the arrows to turn pages.` : ''}</p>`
    : `<a class="viewer-img" href="${esc(m.page)}"><img src="${esc(m.image.full)}" alt="${esc(m.title)}"${m.image.width ? ` width="${m.image.width}" height="${m.image.height}"` : ''}></a>`;
  const others = m.collection ? MEDIA.filter((x) => x.collection?.id === m.collection.id && x.id !== m.id) : [];
  const body = `<div class="wrap">
  <nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="${rel}">Home</a></li><li><a href="${rel}collections/">Pictures &amp; archives</a></li><li aria-current="page">${esc(m.title)}</li></ol></nav>
  <article class="record record-media">
    <header class="record-head"><p class="kicker">${m.source === 'iiif' ? 'Document or artwork' : 'Picture or document'}</p><h1>${esc(m.title)}</h1></header>
    <div class="media-grid">
      <figure class="media-figure">${viewer}
        <figcaption>${m.description ? `${esc(m.description)} ` : ''}<span class="credit">${esc(m.holder)}${m.attribution && !m.attribution.includes(m.holder) ? `. ${esc(m.attribution)}` : ''}. ${rightsLink(m)}.</span></figcaption>
      </figure>
      <div class="media-meta">
        ${dl([
          ['Depicts / about', depicted.join('<br>')],
          ['Photographer', esc(m.photographer || '')],
          ['Photograph date', m.displayDate ? `${esc(m.displayDate)}<br><span class="small muted">As dated in the Magnes collection description.</span>` : ''],
          ['Holder’s item date', m.date ? `${esc(m.date)}${m.dateNote ? `<br><span class="muted small">${esc(m.dateNote)}</span>` : '<br><span class="muted small">As given by the holder.</span>'}` : ''],
          ['Holder', m.holderUrl ? `<a href="${esc(m.holderUrl)}">${esc(m.holder)}</a>` : esc(m.holder)],
          ['Collection', m.collection ? `<a href="${rel}collections/${m.collection.id}/">${esc(m.collection.title)}</a>${m.collection.identifier ? ` <span class="muted">(${esc(m.collection.identifier)})</span>` : ''}` : esc(m.collection || '')],
          ['Identifier', esc(m.identifier || '')],
          ['Rights', rightsLink(m)],
          ['Where', m.geo ? `${m.places.map((p) => link(rel, 'place', p, placeLabel(p))).join(', ')} <span class="muted small">(${m.geo.lat.toFixed(5)}, ${m.geo.lon.toFixed(5)}, geotag by holder)</span>` : m.places.map((p) => link(rel, 'place', p, placeLabel(p))).join(', ')],
          ['Original', `<a href="${esc(m.page)}">View at ${esc(sourceName(m))}</a>${m.manifest ? ` · <a href="${esc(m.manifest)}" type="application/ld+json">IIIF manifest</a>` : ''}`],
        ])}
        ${(m.collection?.cityGuides || []).filter(id=>!m.places.includes(id)).map(id=>`<p><a class="btn btn-small btn-ghost" href="${rel}city/${id}/">Open ${esc(ALL_GUIDES.get(id))} city guide →</a></p>`).join('')}
        ${m.places.filter((p) => CITY_IDS.includes(p)).map((p) => `<p><a class="btn btn-small btn-ghost" href="${rel}city/${p}/">Explore ${esc(index.place.get(p).name)} →</a></p>`).join('')}
      </div>
    </div>
    ${m.collection ? `<p><a href="${rel}collections/${m.collection.id}/">Browse the full collection in Kehillot →</a></p>` : ''}
    ${others.length ? gallery(rel, others, { heading: `More from “${esc(m.collection.title)}”`, limit: 12, more: `in <a href="${esc(m.collection.url)}">the album</a>` }) : ''}
    <section class="cite"><h2>Cite this item</h2><p class="cite-text">“${esc(m.title)}.” ${esc(m.holder)}${m.identifier ? `, ${esc(m.identifier)}` : ''}. ${esc(m.page)}. Linked in <cite>${esc(cfg.title)}</cite>, <span class="uri">${esc(uri('media', m.id))}</span>.</p>
    <p class="data-links">Machine-readable: <a href="index.jsonld">JSON-LD</a></p></section>
  </article></div>`;
  await out(`media/${m.id}/index.jsonld`, JSON.stringify({ '@context': `${BASE}context.jsonld`, ...n }, null, 2));
  await out(`media/${m.id}/index.html`, layout({ rel, title: m.title, description: (m.description || `${m.title}, ${m.holder}`).slice(0, 300), canonical: docUri('media', m.id),
    alternate: 'index.jsonld', jsonld: { '@context': CONTEXT, ...n }, body, current: 'browse/',
    scripts: m.source === 'iiif' && m.image.service ? ['assets/vendor/openseadragon/openseadragon.min.js', 'assets/js/viewer.js'] : [] }));
}

// ───────────────────────── city guides ─────────────────────────
const AD_GROUP='Advertised places & services';
const GROUP_NAMES = [...SYM.GROUPS.map((g) => g[0]),AD_GROUP];
const entryGroup=e=>e.type==='advertisedLocation' ? AD_GROUP : KIND_GROUP(e.kind);
const KIND_GROUP = (k) => SYM.groupOf(k);
const KIND_ORDER = (k) => GROUP_NAMES.indexOf(SYM.groupOf(k));
const PROPRIETOR_KINDS = ['matzah-bakery', 'lodging', 'kosher-restaurant', 'business', 'bookstore'];
function cityEntries(placeId, rel) {
  const sites = (siteByPlace.get(placeId) || []).map((s) => ({ type: 'site', r: s, kind: s.kind, from: s.built || s.opened || (s.occupants || []).map((o) => o.from).filter(Boolean).sort()[0] || null, to: s.closed || null }));
  const cems = (cemByPlace.get(placeId) || []).map((c) => ({ type: 'cemetery', r: c, kind: 'cemetery', from: c.established, to: c.closed || null }));
  const adLocations=data.advertisedLocation.filter(l=>l.place===placeId).map(l=>({type:'advertisedLocation',r:l,kind:l.kind,from:l.documentedYears?.[0] || null,to:l.documentedYears?.at(-1) || null}));
  return [...sites, ...cems,...adLocations].sort((a, b) => (KIND_ORDER(a.kind) - KIND_ORDER(b.kind)) || ((a.from || 9999) - (b.from || 9999))).map((e) => {
    const s = e.r;
    const pics = mediaByRecord.get(`${e.type}/${s.id}`) || [];
    const advertisedNotices=e.type==='site' ? data.advertisement.filter(a=>a.knownSites?.includes(s.id)) : [];
    const users = e.type === 'site'
      ? (s.occupants || []).map((o) => `${link(rel, typeOfOrg(o.org), o.org, nameOf(typeOfOrg(o.org), o.org))}${o.from ? ` <span class="muted">${span(o.from, o.to)}</span>` : ''}`)
        .concat((s.proprietors || s.people || []).map((p) => link(rel, 'person', p, nameOf('person', p))))
      : (s.owners || []).map((o) => link(rel, 'congregation', o, nameOf('congregation', o)));
    const evs = e.type === 'site' ? eventsBySite.get(s.id) || [] : [];
    return { ...e, pics, html: `<li class="entry" id="e-${s.id}" data-id="${s.id}" data-type="${e.type}" data-entity-uri="${esc(uri(e.type,s.id))}" data-record-url="${esc(docUri(e.type,s.id))}" data-jsonld-url="${esc(rel+docPath(e.type,s.id))}index.jsonld" data-kind="${e.kind}" data-group="${entryGroup(e)}" data-advertised="${e.type==='advertisedLocation' || advertisedNotices.length ? '1' : '0'}" data-notice-years="${e.type==='advertisedLocation' ? esc(JSON.stringify(s.documentedYears || [])) : ''}" data-lat="${s.lat}" data-lon="${s.lon}" data-from="${e.from || ''}" data-to="${e.type === 'cemetery' ? '' : e.to || ''}" data-precision="${s.precision}" data-pics="${pics.length}">
      <span id="stop-${e.type}-${s.id}" class="stop-anchor" aria-hidden="true"></span><button type="button" class="entry-head" aria-expanded="false"><span class="entry-sym" title="${esc(SYM.label(e.kind))}">${SYM.svg(e.kind, { size: 18, approx: s.precision === 'approximate' })}</span><span class="entry-name">${esc(s.name)}</span><span class="entry-type">${esc(SYM.label(e.kind))}</span><span class="entry-years">${e.type==='advertisedLocation' ? esc(s.dates?.join(', ') || 'Date unresolved') : e.from ? span(e.from, e.to) : ''}</span></button>
      <div class="entry-body">
        <p class="entry-addr">${esc(s.address)}${s.precision === 'approximate' ? ' <span class="muted">(location approximate)</span>' : ''}</p>
        ${s.note ? `<p>${esc(s.note)}</p>` : ''}
        ${advertisedNotices.length ? `<p>Advertised notices: ${advertisedNotices.map(a=>link(rel,'advertisement',a.id,a.name)).join('; ')}</p>` : ''}
        ${users.length ? `<p><span class="entry-label">${e.type === 'cemetery' ? 'Maintained by' : PROPRIETOR_KINDS.includes(e.kind) ? 'Proprietors' : 'Used by'}</span> ${users.join(', ')}</p>` : ''}
        ${(s.advertisedIn || []).length ? `<p><span class="entry-label">Advertised in</span> ${s.advertisedIn.map((x) => `<i>${link(rel, 'periodical', x.periodical, nameOf('periodical', x.periodical))}</i>${x.date ? ` ${esc(x.date)}` : ''}`).join('; ')}</p>` : ''}
        ${evs.length ? `<p><span class="entry-label">Here</span> ${evs.map((x) => `${link(rel, 'event', x.id, x.name)} <span class="muted">${formatDate(x.date)}</span>`).join('; ')}</p>` : ''}
        ${pics.length ? `<ul class="entry-thumbs">${pics.slice(0, 6).map((m) => `<li><a href="${rel}media/${m.id}/"><img src="${esc(m.image.square || m.image.thumb)}" alt="${esc(m.title)}" loading="lazy" width="64" height="64"></a></li>`).join('')}${pics.length > 6 ? `<li class="entry-more"><a href="${rel}${docPath(e.type, s.id)}#h-gal-${pics[0].id}">+${pics.length - 6}</a></li>` : ''}</ul>` : ''}
        <p class="small"><a href="${rel}${docPath(e.type,s.id)}#claim-location">Check date &amp; location evidence →</a></p>
        <p class="entry-sources"><span class="entry-label">Sources</span> ${s.sources.map(id => link(rel, 'source', id, index.source.get(id).title.split(':')[0])).join('; ')}</p>
        <p><a href="${rel}${docPath(e.type, s.id)}">Full record →</a> · <a href="${locateUrl(rel,e.type,s)}">Help locate this place ↗</a></p>
      </div></li>` };
  });
}
function clergySection(placeId, rel) {
  const p = index.place.get(placeId);
  const local = new Set([...(congByPlace.get(placeId) || [])].map((c) => c.id));
  const rows = data.person.filter((x) => clergyTitles(x).length && (x.roles.some((r) => local.has(r.org)) || x.places.includes(placeId)));
  return `<section class="clergy" aria-labelledby="h-clergy"><h2 id="h-clergy">Clergy</h2>
  ${rows.length ? `<ul class="related">${rows.sort((a, b) => (a.roles.find((r) => local.has(r.org))?.start || 9999) - (b.roles.find((r) => local.has(r.org))?.start || 9999)).map((x) => `<li>${link(rel, 'person', x.id, x.name)} ${clergyTitles(x).map((t) => badge('clergyTitle', t)).join(' ')}
    ${x.roles.filter((r) => local.has(r.org)).map((r) => `<br><span class="muted small">${esc(r.role)}, ${nameOf('congregation', r.org)}${roleEvidence(rel,r)}${r.start ? ` ${span(r.start, r.end)}` : ''}</span>`).join('')}</li>`).join('')}</ul>` : ''}
  <p class="section-note">${rows.length ? 'Recorded so far. ' : `No clergy recorded yet for ${esc(p.name)}. `}Rabbis, hazanim, ministers, shochtim, mohalim and shamashim can be added; see <a href="${rel}about/#collecting">what we're collecting</a>.</p></section>`;
}
function educationSection(placeId, rel) {
  const insts = (instByPlace.get(placeId) || []).filter((o) => o.category === 'education');
  const schools = (siteByPlace.get(placeId) || []).filter((s) => s.kind === 'school');
  const p = index.place.get(placeId);
  return `<section class="education" aria-labelledby="h-edu"><h2 id="h-edu">Educational institutions</h2>
  ${insts.length || schools.length ? ul([...insts.map((o) => `${link(rel, 'institution', o.id, o.name)} <span class="muted">${institutionDateLabel(o)}${o.dissolved ? ` · ceased ${o.dissolved}` : ''}</span>`), ...schools.map((s) => `<a href="#e-${s.id}" data-goto="${s.id}">${esc(s.name)}</a> <span class="muted">${esc(s.address)}</span>`)]) : ''}
  <p class="section-note">${insts.length || schools.length ? 'Recorded so far. ' : `No schools recorded yet for ${esc(p.name)}. `}Day schools, Sunday schools, Hebrew classes, seminaries and educational societies can be added; see <a href="${rel}about/#collecting">what we're collecting</a>.</p></section>`;
}
function congregationMoves(placeId, rel) {
  const cs = (congByPlace.get(placeId) || []).sort((a, b) => a.founded - b.founded);
  if (!cs.length) return '';
  return `<section class="moves" aria-labelledby="h-moves"><h2 id="h-moves">Where the congregations worshipped</h2>
  <p class="section-note">Each congregation's recorded buildings in order, with its burial grounds. Many congregations met in rented rooms that are not yet mapped.</p>
  <ol class="moves-list">${cs.map((c) => {
    const sites = (sitesByOrg.get(c.id) || []).sort((a, b) => (a.from || 0) - (b.from || 0));
    const cems = cemByOwner.get(c.id) || [];
    return `<li><div class="moves-head">${link(rel, 'congregation', c.id, c.name)} <span class="muted">${institutionDateLabel(c)}</span> ${badge('rite', c.rite)}</div>
      ${sites.length ? `<ol class="moves-path">${sites.map((x) => `<li><a href="#e-${x.site.id}" data-goto="${x.site.id}">${esc(x.site.name.replace(/^.*?,\s*/, '') || x.site.name)}</a> <span class="muted">${span(x.from, x.to)}</span></li>`).join('')}</ol>` : '<p class="muted small">No building mapped yet.</p>'}
      ${cems.length ? `<p class="moves-cem small">Burials: ${cems.map((x) => `<a href="#e-${x.id}" data-goto="${x.id}">${esc(x.name.replace(/\s*\(.*\)/, ''))}</a>`).join(', ')}</p>` : ''}</li>`;
  }).join('')}</ol></section>`;
}
function cityAdvertisementSection(placeId,rel) {
  const ads=data.advertisement.filter(a=>a.place===placeId);if(!ads.length)return '';
  const mapped=[...data.advertisedLocation.filter(l=>l.place===placeId),...new Map(ads.flatMap(a=>(a.knownSites || []).map(id=>[id,index.site.get(id)]))).values()];
  return `<section><h2>Advertised places &amp; services</h2><p>${mapped.length} address locations are on the city map. Other addresses remain listed below for research; city-center points are not used as premises.</p>${ul(ads.map(a=>{const locations=advertisedMapTargets(a.id).map(t=>t.r);return `${link(rel,'advertisement',a.id,a.name)} · ${esc(a.date || 'Date uncertain')}<br><span class="small">${esc(a.addressAsRead || 'Address not supplied')}</span>${locations.length ? `<br>${locations.map(l=>`<a href="#e-${l.id}" data-goto="${l.id}">Show ${esc(l.address)} on map</a> <span class="small muted">(${esc(l.precision)} ${esc(l.extent || 'site')})</span>`).join('<br>')}` : ` <span class="small muted">· Address not located</span>`}`;}))}</section>`;
}
function cityTimelineRows(placeId, rel) {
  const rows = [];
  for (const c of congByPlace.get(placeId) || []) rows.push([c.founded ?? c.documented, `${link(rel, 'congregation', c.id, c.name)} ${c.founded != null ? 'founded' : 'documented (founding unknown)'}`]);
  for (const s of siteByPlace.get(placeId) || []) if (s.built) rows.push([s.built, `${link(rel, 'site', s.id, s.name)} built or acquired`]);
  for (const c of cemByPlace.get(placeId) || []) rows.push([c.established, `${link(rel, 'cemetery', c.id, c.name)} established`]);
  for (const o of instByPlace.get(placeId) || []) rows.push([institutionYear(o), `${link(rel, 'institution', o.id, o.name)} ${o.founded != null ? 'founded' : 'documented in sources (founding date unknown)'}`]);
  for (const o of perByPlace.get(placeId) || []) rows.push([o.founded, `<i>${link(rel, 'periodical', o.id, o.name)}</i> begins publication`]);
  for (const e of [...(eventByPlace.get(placeId) || []), ...(eventAlsoByPlace.get(placeId) || [])]) rows.push([yearOf(e.date), link(rel, 'event', e.id, e.name)]);
  return rows.sort((a, b) => a[0] - b[0]);
}
function cityTimeline(rows) {
  if (!rows.length) return '';
  const byYear = rows.reduce((m, [y, h]) => m.set(y, [...(m.get(y) || []), h]), new Map());
  return `<section class="city-chronology" aria-labelledby="h-tl"><h2 id="h-tl">Chronology</h2><dl class="tl">${[...byYear].map(([y, hs]) => `<div><dt>${y}</dt><dd>${hs.join('<br>')}</dd></div>`).join('')}</dl></section>`;
}
function archiveMatches(name) {
  const token = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return occidentArchive.articles.filter(a=>new RegExp(`(^|[^a-z])${token}([^a-z]|$)`,'i').test(a.title));
}
function researchProfile(placeId, rel) {
  const p=index.place.get(placeId), sites=siteByPlace.get(placeId)||[], cems=cemByPlace.get(placeId)||[], congs=congByPlace.get(placeId)||[], insts=instByPlace.get(placeId)||[];
  const records=[...congs,...insts,...sites,...cems,...(perByPlace.get(placeId)||[]),...(eventByPlace.get(placeId)||[])];
  const sources=[...new Set(records.flatMap(r=>r.sources||[]))], readers=readersFor(placeId), leads=archiveMatches(p.name);
  const approximate=[...sites,...cems].filter(r=>r.precision!=='exact').length;
  const missing=['school','matzah-bakery','lodging','kosher-restaurant'].filter(kind=>!sites.some(r=>r.kind===kind) && !(kind==='school' && insts.some(r=>r.category==='education'))).map(kind=>SYM.label(kind).toLowerCase());
  return `<details class="research-profile"><summary>Research profile <span class="small muted">· records, evidence &amp; gaps</span></summary><div class="profile-content"><h2>What is recorded here</h2><p>${congs.length} congregations · ${insts.length} institutions · ${sites.length} sites · ${cems.length} ${cems.length === 1 ? 'cemetery' : 'cemeteries'}. These counts describe Kehillot’s current coverage.</p>${readers.length ? `<p>${readers.reduce((n,r)=>n+r.n,0).toLocaleString('en-US')} subscription entries in ${readers.length} newspapers; entries may refer to the same person more than once. <a href="#h-readers">Inspect the subscriber records</a>.</p>` : '<p>Subscriber records are not yet linked to this city.</p>'}<p>${approximate ? `${approximate} mapped locations have approximate precision. ` : ''}Open a full record to check evidence for its dates and coordinates. A linked bibliography alone does not establish every claim.</p>${sources.length ? `<details><summary>Sources behind the local records (${sources.length})</summary><ul>${sources.map(id=>`<li>${link(rel,'source',id,index.source.get(id).title)}</li>`).join('')}</ul></details>` : ''}<h3>Open research questions</h3><p>${missing.length ? `${esc(missing.join(', '))} are not yet recorded here. ` : ''}Which historical addresses can be supported by a directory, advertisement or period map? Missing records do not establish historical absence.</p><p><a href="${esc(suggestUrl('add-site',{place:p.name,title:`Research in ${p.name}`}))}">Contribute a sourced discovery →</a></p>${leads.length ? `<h3>In the Occident archive</h3><p class="small">${leads.length} index links mention this city name. These are reading leads; similarly named places and the contents of each article still need checking.</p><ul>${leads.slice(0,4).map(a=>`<li><a href="${esc(a.url)}">${esc(a.title)}</a> <span class="small muted">${a.date}</span></li>`).join('')}</ul><a href="${rel}sources/occident/?q=${encodeURIComponent(p.name)}">Search all matching article titles →</a>` : `<p><a href="${rel}sources/occident/?q=${encodeURIComponent(p.name)}">Look for this city in the Occident article index →</a></p>`}</div></details>`;
}
for (const placeId of CITY_IDS) {
  const p = index.place.get(placeId);
  const rel = '../../';
  const C = cityConfig[placeId] || {};
  const entries = cityEntries(placeId, rel);
  const pics = mediaByPlace.get(placeId) || [];
  // On the street map, only pictures geotagged inside the city itself (≈12 km); others stay in the gallery.
  const geoPics = pics.filter((m) => m.geo && nearestPlace(m.geo.lat, m.geo.lon) === placeId && Math.hypot(m.geo.lat - p.lat, m.geo.lon - p.lon) < 0.12);
  const years = entries.map((e) => e.from).filter(Boolean);
  const yMin = Math.min(Y0, ...years), yMax = Math.max(ATLAS_END, ...years);
  const groups = GROUP_NAMES;
  const counts = Object.fromEntries(groups.map((g) => [g, entries.filter(e=>entryGroup(e)===g || g===AD_GROUP && e.type==='site' && data.advertisement.some(a=>a.knownSites?.includes(e.r.id))).length]));
  const groupIcon = (g) => SYM.svg(g===AD_GROUP ? 'business' : SYM.GROUPS.find((x) => x[0] === g)[1][0], { size: 16 });
  if (C.historicalMap && (!/^https:\/\//.test(C.historicalMap.url || '') || !['{z}','{x}','{y}'].every(token=>C.historicalMap.url.includes(token)) || !C.historicalMap.label || !C.historicalMap.attribution || !/^https:\/\//.test(C.historicalMap.sourceUrl || ''))) throw new Error(`City ${placeId}: historicalMap needs an HTTPS XYZ tile URL, dated label, attribution and HTTPS sourceUrl`);
  const cityData = {
    name: p.name, tiles: { relief: cfg.basemap, street: cfg.streetmap, terrain: cfg.terrain }, center: [p.lat, p.lon], range: [yMin, yMax],
    hasAdvertisements:entries.some(e=>e.type==='advertisedLocation' || e.type==='site' && data.advertisement.some(a=>a.knownSites?.includes(e.r.id))),
    historicalMap: C.historicalMap || null,
    photos: geoPics.map((m) => ({ id: m.id, title: m.title, lat: m.geo.lat, lon: m.geo.lon, thumb: m.image.square || m.image.thumb, href: `${rel}media/${m.id}/`, date: m.date ? String(m.date).slice(0, 4) : null })),
  };
  const others = [
    ...(instByPlace.get(placeId) || []).map((o) => `${link(rel, 'institution', o.id, o.name)} <span class="muted">${institutionDateLabel(o)}</span>`),
    ...(perByPlace.get(placeId) || []).map((o) => `<i>${link(rel, 'periodical', o.id, o.name)}</i> <span class="muted">${span(o.founded, o.ceased)}</span>`),
  ];
  const ps = peopleByPlace.get(placeId) || [];
  const title = C.title || `Jewish ${p.name}`;
  const reports = surveysByPlace.get(placeId) || [];
  const congregations = congregationMoves(placeId, rel);
  const references = placeReferences(rel, placeId);
  const advertisements = cityAdvertisementSection(placeId, rel);
  const subscriptions = readersSection(rel, placeId, { names: true });
  const archives = listsExplorerSection('place', placeId, rel) + cityCollections(placeId, rel) + gallery(rel, pics, { limit: 48 });
  const chronologyRows = cityTimelineRows(placeId, rel);
  const archiveCount = pics.length + (mediaConfig.collections || []).filter((c) => (c.cityGuides || []).includes(placeId)).length
    + new Set((listsExplorerRecords.get('place/' + placeId)?.evidence || []).map((x) => x.listId)).size;
  const referenceCount = (references.match(/<article>|<li>/g) || []).length;
  // Dots on the year slider mark the years in which a mapped place begins or is documented.
  const milestones = [...new Set(entries.flatMap((e) => [e.from, ...(e.type === 'advertisedLocation' ? e.r.documentedYears || [] : [])]).filter((y) => y >= yMin && y <= yMax).map(Number))].sort((a, b) => a - b);
  const milestoneDots = milestones.map((y) => `<i style="--at:${((y - yMin) / (yMax - yMin)).toFixed(4)}"></i>`).join('');
  const clergyAndEducation = clergySection(placeId, rel) + educationSection(placeId, rel);
  const communityCount = ps.length + others.length;
  // Each tab opens one panel. Without JavaScript the tabs are links to sections of one page.
  const tabs = [
    [true, entries.length, '#local-map', 'Map & city journey'],
    [congregations, (congByPlace.get(placeId) || []).length, '#city-congregations', 'Congregations & buildings'],
    [communityCount, communityCount, '#community-evidence', 'People & institutions'],
    [connections.count(`place/${placeId}`), connections.count(`place/${placeId}`), '#connections', 'Connections'],
    [reports.length, reports.length, '#h-surveys', 'Board reports'],
    [subscriptions, readersFor(placeId).reduce((n, r) => n + r.n, 0), '#city-subscribers', 'Newspaper subscriptions'],
    [advertisements, data.advertisement.filter((a) => a.place === placeId).length, '#city-advertisements', 'Advertisements'],
    [archives, archiveCount, '#city-archives', 'Lists, pictures & archives'],
    [references, referenceCount, '#place-references', 'Other source references'],
    [chronologyRows.length, chronologyRows.length, '#h-tl', 'Chronology'],
  ].filter(([available]) => available);
  const body = `<div class="city wrap">
  <nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="${rel}">Home</a></li><li><a href="${rel}cities/">Communities</a></li><li aria-current="page">${esc(p.name)}</li></ol></nav>
  <header class="city-head">
    <p class="kicker">City guide · ${esc(p.state)}</p>
    <h1>${esc(p.name)}</h1>
    <details class="city-background"><summary>About this city &amp; sources</summary>
    ${(C.intro || []).map((t) => `<p class="city-intro">${esc(t)}</p>`).join('')}
    ${C.sources?.length ? `<p class="small muted">Sources: ${C.sources.map((s) => `<i>${link(rel, 'source', s, index.source.get(s).title.split(/[:(]/)[0].trim())}</i>`).join('; ')}. Underlying place data: <a href="${rel}place/${placeId}/">${esc(p.name)} record</a>.</p>` : `<p class="small"><a href="${rel}place/${placeId}/">Underlying place data for ${esc(p.name)} →</a></p>`}
  <div class="historical-research"><h2>Historical maps</h2><p>Compare period maps and directories before placing a historical address. Street names, numbering, and shorelines may have changed.</p><ul>${(C.historicalMap ? [{title:C.historicalMap.label,url:C.historicalMap.sourceUrl}] : []).concat(C.mapSources || []).map(m=>`<li><a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(m.title)}</a>${m.date ? ` · ${esc(m.date)}` : ''}</li>`).join('')}<li><a href="https://www.davidrumsey.com/view/georeferencer" target="_blank" rel="noopener">Find and compare georeferenced maps at David Rumsey</a></li><li><a href="https://atlascope.leventhalmap.org/" target="_blank" rel="noopener">Atlascope: Boston and Massachusetts city atlases</a></li></ul></div>
    </details>
  </header>
  <nav class="community-nav" aria-label="Community research shortcuts"><ul>${tabs.map(([, count, href, label]) => `<li><a href="${href}">${esc(label)} <span class="tab-count">(${count.toLocaleString('en-US')})</span></a></li>`).join('')}</ul></nav>
  <section class="city-panel" id="local-map" aria-label="Map and city journey">
  <div class="city-timeline" role="group" aria-label="Years shown">
    <div class="year-mode">
      <label><input type="radio" name="year-mode" id="city-by-year" value="year" checked><span>By year (<output id="city-year-out" for="city-year">${yMax}</output>)</span></label>
      <label><input type="radio" name="year-mode" id="city-all-dates" value="all"><span>All years (${yMin}–${yMax})</span></label>
    </div>
    <div class="city-timeline-track"><label for="city-year">Year</label><span class="year-end" aria-hidden="true">${yMin}</span><div class="year-slider"><input type="range" id="city-year" min="${yMin}" max="${yMax}" value="${yMax}" step="1"><div class="year-dots" aria-hidden="true">${milestoneDots}</div></div><span class="year-end" aria-hidden="true">${yMax}</span></div>
    <p id="city-count" class="city-count" aria-live="polite"></p>
  </div>
  <div class="explorer">
    <div class="plate explorer-map"><div id="tour-map-controls" class="tour-map-controls" hidden><button type="button" data-tour-action="prev" aria-label="Previous stop on map">←</button><span id="tour-map-progress"></span><button type="button" data-tour-action="next" aria-label="Next stop on map">→</button><button type="button" data-tour-action="end" aria-label="End city journey on map">×</button></div><div id="tour-map-caption" class="tour-map-caption" hidden></div><div id="city-map" class="city-map" role="region" aria-label="Map of Jewish sites in ${esc(p.name)}"></div><button class="btn btn-ghost map-reset" type="button" id="city-fit">Reset map zoom</button></div>
    <section class="explorer-panel" aria-labelledby="h-places">
      <div class="places-head"><h2 id="h-places" tabindex="-1">Mapped places</h2>${entries.length ? '<p class="places-note">Select a place to see it on the map.</p>' : ''}</div>
      <section class="city-tour" id="journey" aria-label="Guided tour"${entries.length ? '' : ' hidden'}>
        <button class="btn btn-ghost" id="tour-start" type="button" hidden>Take the guided tour</button>
        <p class="tour-progress" id="tour-progress" role="status" aria-live="polite"></p>
        <div id="tour-active" hidden><h3 id="tour-title"></h3><div class="tour-story" id="tour-story" aria-labelledby="tour-title"></div>
          <div class="tour-controls"><button class="btn btn-ghost" id="tour-prev" type="button">← Previous</button><button class="btn" id="tour-next" type="button">Next stop →</button></div>
          <div class="tour-share"><button type="button" id="tour-share">Share this stop ↗</button><button id="tour-show-map" type="button">View on map ↑</button><button id="tour-end" type="button" hidden>Exit tour</button><label class="visually-hidden" for="tour-share-url">Link to this stop</label><input id="tour-share-url" type="url" readonly hidden><p id="tour-share-status" class="small" role="status" aria-live="polite"></p></div>
          <details><summary>All stops</summary><ol class="tour-stop-list" id="tour-stops"></ol></details><details class="tour-data"><summary>Linked data</summary><p><a id="tour-entity-link">Permanent place identifier</a> · <a id="tour-jsonld-link">JSON-LD record</a> · <a href="index.jsonld">Journey metadata</a></p></details>
        </div>
      </section>
      <details class="explorer-controls"${groups.filter((g) => counts[g]).length + (geoPics.length ? 1 : 0) > 1 ? '' : ' hidden'}><summary>Filter by type</summary>
        <fieldset class="filters"><legend class="visually-hidden">Types of place to show</legend>
          ${groups.filter((g) => counts[g]).map((g) => `<label><input type="checkbox" name="group" value="${g}" checked> <span class="f-sym">${groupIcon(g)}</span>${g} <span class="muted">${counts[g]}</span></label>`).join('')}
          ${geoPics.length ? `<label><input type="checkbox" name="group" value="Pictures" checked> <span class="f-sym" aria-hidden="true">▣</span>Pictures <span class="muted">${geoPics.length}</span></label>` : ''}
        </fieldset>
      </details>
      <ol class="entries" id="city-list">${entries.map((e) => e.html).join('')}</ol>
      ${!entries.length ? '<p class="muted">No address-level sites are mapped yet. This does not mean there was no Jewish community here; explore the linked records and sources in the other tabs.</p>' : ''}
      <p class="suggest-place">Know of a synagogue, cemetery, or business that’s missing? <a href="${esc(suggestUrl('add-site', { title: `[Place] … in ${p.name}` }))}">Suggest a place</a>.</p>
    </section>
  </div>
  <p class="map-context">Modern streets · historical locations. Hover over a marker for its name.</p>
  </section>
  <script type="application/json" id="city-data">${JSON.stringify(cityData).replace(/</g, '\\u003c')}</script>
  ${congregations ? `<div class="city-panel" id="city-congregations">${congregations}</div>` : ''}
  ${communityCount ? `<section class="city-panel" id="community-evidence" aria-labelledby="h-community"><h2 id="h-community">People and institutions</h2>
  <div class="city-cols">
    ${others.length ? `<section><h3>Institutions and periodicals</h3>${ul(others)}</section>` : ''}
    ${ps.length ? `<section><h3>People</h3>${ul(ps.map((x) => `${link(rel, 'person', x.id, x.name)} <span class="muted">${lifespan(x)}</span>`))}</section>` : ''}
  </div>${clergyAndEducation}</section>` : ''}
  ${connections.count(`place/${placeId}`) ? `<div class="city-panel">${connections.section(`place/${placeId}`, rel)}</div>` : ''}
  ${reports.length ? `<section class="city-panel city-surveys" aria-labelledby="h-surveys"><h2 id="h-surveys">Board of Delegates collections</h2><div class="research-grid">${reports.map(sv=>`<article class="research-card" id="survey-${esc(sv.id)}"><h3><a href="${rel}surveys/${sv.id}/">${esc(surveyName(sv))}</a></h3><p>${esc(surveyKind(sv))} · ${esc(surveyDateLabel(sv))}</p></article>`).join('')}</div><p><a href="${rel}surveys/?place=${placeId}#survey-results">Browse this community’s reports</a> · <a href="${rel}surveys/#survey-compare">Compare reported figures</a></p></section>` : ''}
  ${subscriptions ? `<div class="city-panel" id="city-subscribers">${subscriptions}</div>` : ''}
  ${advertisements ? `<div class="city-panel" id="city-advertisements">${advertisements}</div>` : ''}
  ${archives ? `<div class="city-panel" id="city-archives">${archives}</div>` : ''}
  ${references ? `<div class="city-panel">${references}</div>` : ''}
  ${chronologyRows.length ? `<div class="city-panel">${cityTimeline(chronologyRows)}</div>` : ''}
  ${communityCount ? '' : `<details class="research-profile" id="community-evidence"><summary>Clergy and education</summary>${clergyAndEducation}</details>`}
  ${researchProfile(placeId,rel)}
  <p class="guide-data"><a href="index.jsonld" download>Download guide data</a> · <a href="${rel}${idPath('place',placeId)}">Persistent identifier</a> ${exportButton('city-map-selection', 'Download mapped sites for this view (JSON)')}</p>
</div>`;
  const cityPage = `${BASE}city/${placeId}/`;
  const journeyId = `${cityPage}#journey`;
  const journeyEntries = entries.filter(e => e.r.precision !== 'city').sort((a,b)=>(a.from || Infinity)-(b.from || Infinity)||a.r.name.localeCompare(b.r.name));
  const ld = { '@context':'https://schema.org', '@graph': [
    { '@id':cityPage, '@type':'WebPage', name:title, url:cityPage, about:{'@id':uri('place',placeId)}, mainEntity:{'@id':journeyId} },
    { '@id':journeyId, '@type':'ItemList', name:`Recorded places in ${p.name}, in date order`, mainEntityOfPage:{'@id':cityPage},
      description:'Address-level records in date order. The interactive journey can filter these records by year and category.',
      itemListOrder:'https://schema.org/ItemListOrderAscending', numberOfItems:journeyEntries.length,
      itemListElement:journeyEntries.map((e,i)=>({ '@id':`${cityPage}#stop-${e.type}-${e.r.id}`, '@type':'ListItem', position:i+1,
        item:{'@id':uri(e.type,e.r.id)}, name:e.r.name,
        url:`${cityPage}?${new URLSearchParams(e.type==='advertisedLocation' ? {when:'all',tour:'1',stop:e.r.id} : {year:String(Math.max(Y1,e.from || Y1)),tour:'1',stop:e.r.id})}#journey` })) }
  ] };
  await out(`city/${placeId}/index.jsonld`,JSON.stringify(ld,null,2));
  await out(`city/${placeId}/index.html`, layout({ rel, title, description: `${title}: synagogues, cemeteries, pictures and documents on a map${C.intro ? '. ' + C.intro[0] : ''}`.slice(0, 300),
    canonical: cityPage, alternate:'index.jsonld', jsonld: ld, body, current: 'cities/',
    styles: ['assets/vendor/leaflet/leaflet.css'], scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/js/symbols.js', viewExport, 'assets/js/city.js', ...CONNECTION_SCRIPTS] }));
}

// Keep subscriber guide bookmarks working when authority links join a locality
// to an existing city record. The canonical city now includes its subscribers.
for (const place of READ_PLACES.filter(p => p.own && p.qid)) {
  const target = `${BASE}city/${place.own}/`;
  await out(`city/subscriber-${place.qid.toLowerCase()}/index.html`, `<!doctype html><html lang="en"><meta charset="utf-8"><title>City guide moved</title><link rel="canonical" href="${esc(target)}"><meta http-equiv="refresh" content="0;url=${esc(target)}"><p><a href="${esc(target)}">Open ${esc(place.name)} city guide</a></p></html>`);
}

for (const place of READ_PLACES.filter(p => !p.own)) {
  const rel = '../../';
  const papers = Object.keys(place.keys);
  const label = [place.name, place.state || place.country].filter(Boolean).join(', ');
  const subscriptions = papers.map(paper => {
    const R = READERS[paper], key = place.keys[paper];
    const sourcePlace = R.places.find(p => p.k === key);
    const subs = R.subs.filter(s => s[1] === key).sort((a,b)=>(a[2]||0)-(b[2]||0) || String(a[0]).localeCompare(String(b[0])));
    return {paper, sourcePlace, subs};
  });
  const rows = subscriptions.map(({paper, sourcePlace, subs}) => {
    return `<section><h2>${link(rel, 'periodical', paper, nameOf('periodical',paper))}</h2><p>${sourcePlace.n.toLocaleString('en-US')} subscriptions recorded in this locality. Counts represent entries in the source lists, not necessarily distinct people.</p><details class="subs"><summary>List the subscribers (${subs.length})</summary><ol class="subs-list">${subs.map(s=>`<li>${subscriberName(rel, paper, s)} <span class="muted">${s[2] || 'undated'}${s[3] && s[3] !== 'I' ? ` · ${esc(TYPE_LABEL[s[3]] || s[3])}` : ''}</span></li>`).join('')}</ol></details>${datasetFor(paper) ? `<p class="small">Source: ${dsCitation(datasetFor(paper))}</p>` : ''}</section>`;
  }).join('');
  const cityPage = `${BASE}city/${place.cityId}/`;
  await out(`city/${place.cityId}/subscriptions.json`, JSON.stringify({
    locality: `${cityPage}#locality`, version: cfg.version, built: BUILD_DATE, sourceRevision, license: cfg.license.url,
    publications: subscriptions.map(({paper, sourcePlace, subs}) => ({
      periodical: uri('periodical', paper), source: datasetFor(paper)?.doiUrl, sourceLocality: sourcePlace.k,
      recordedCount: sourcePlace.n,
      entries: subs.map(row => {
        const [name,,year,kind,sourceRow] = row;
        return {name, year: year || null, kind, sourceRow,
          person: isNamedIndividual(row) ? `${BASE}${subscriberPath(paper, sourceRow)}#this` : undefined};
      }),
    })),
  }));
  const localityLD = { '@context':'https://schema.org', '@graph': [
    {'@id':cityPage,'@type':'WebPage',name:label,url:cityPage,about:{'@id':`${cityPage}#locality`},citation:papers.map(p=>datasetFor(p)?.doiUrl).filter(Boolean)},
    {'@id':`${cityPage}#locality`,'@type':'Place',name:place.name,description:'Locality identified in the source subscriber lists; coordinates identify the locality, not subscriber addresses.',
      address:[place.state,place.country].filter(Boolean).join(', '),geo:{'@type':'GeoCoordinates',latitude:place.lat,longitude:place.lon},
      identifier:{'@type':'PropertyValue',propertyID:'Locality key in the source datasets',value:place.k} }
  ] };
  await out(`city/${place.cityId}/index.jsonld`,JSON.stringify(localityLD,null,2));
  await out(`city/${place.cityId}/index.html`, layout({ rel, title: label, alternate:'index.jsonld', jsonld:localityLD, canonical: `${BASE}city/${place.cityId}/`, current: 'cities/',
    description: `Jewish newspaper subscribers recorded in ${label}, with names, dates and source datasets.`,
    styles: ['assets/vendor/leaflet/leaflet.css'], scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/js/subscriber-city.js', ...CONNECTION_SCRIPTS],
    body: `<div class="wrap"><nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="${rel}">Home</a></li><li><a href="${rel}cities/">Communities</a></li><li aria-current="page">${esc(place.name)}</li></ol></nav><header class="city-head" id="locality"><p class="kicker">Place guide · subscription evidence</p><h1>${esc(place.name)}</h1><p class="lede">${esc(place.state || '')}${place.state && place.country ? ' · ' : ''}${esc(place.country || '')}</p><p>${subscriptionCount(place).toLocaleString('en-US')} subscriptions across ${papers.length} newspaper${papers.length === 1 ? '' : 's'}.</p></header>
    <p><a href="subscriptions.json" download>Download subscriptions for this locality (JSON)</a> · <a href="index.jsonld" download>Download place data (JSON-LD)</a></p>
    <div class="plate"><div id="subscriber-city-map" class="city-map subscriber-city-map" role="region" aria-label="Street map of ${esc(label)}"></div></div><p class="section-note">The marker identifies the locality recorded in the source, not a subscriber’s home or business address. Modern streets and optional terrain relief show today’s geography. No congregation or institution is inferred from a subscription.</p>
    ${connections.section(`place/${place.cityId}`, rel)}
    <p class="cta"><a class="btn btn-small btn-ghost" href="${rel}contribute/?type=location&amp;record=${encodeURIComponent(`${BASE}city/${place.cityId}/`)}&amp;title=${encodeURIComponent(place.name)}&amp;place=${encodeURIComponent(label)}&amp;lat=${place.lat}&amp;lon=${place.lon}">Help locate a historical address ↗</a><a class="btn btn-small" href="${rel}subscribers/#place=${encodeURIComponent(place.k)}">See this place on the subscriber map ↗</a><a class="btn btn-small btn-ghost" href="${esc(suggestUrl('add-site',{title:`[Place] ${place.name}`}))}">Add a sourced local site</a></p>
    <details class="research-profile"><summary>Research profile · evidence &amp; gaps</summary><div class="profile-content"><p>This locality is documented by the subscriber lists cited below. Subscription years identify entries in those lists, not a person’s complete residence history.</p><p>${data.place.some(p=>p.subscriberLocality===place.k) ? `<a href="${rel}city/${data.place.find(p=>p.subscriberLocality===place.k).id}/">Explore the connected city guide and institutional records →</a>` : "Congregations, institutions and specific subscriber addresses are not yet linked to this locality in Kehillot."} The map point identifies a locality center; it is not evidence for a home or business location.</p><a href="${rel}sources/occident/?q=${encodeURIComponent(place.name)}">Find reading leads in the Occident archive →</a></div></details>${placeReferences(rel,place.cityId)}${cityCollections(place.cityId,rel)}${rows}${place.qid ? `<p class="small">Source locality identifier: <a href="https://www.wikidata.org/wiki/${esc(place.qid)}">${esc(place.qid)}</a>.</p>` : ''}</div>
    <script type="application/json" id="subscriber-city-data">${jsonForScript({lat:place.lat,lon:place.lon,tiles:cfg.streetmap,terrain:cfg.terrain})}</script>` }));
}

// Original-source article catalogue: metadata only, independently identifiable entries.
const institutionReview = await readJSON('data/occident-review.json');
await out('data/occident-review.json',JSON.stringify(institutionReview,null,2));
const reviewRel='../../../';
await out('sources/occident/review/index.html',layout({rel:reviewRel,title:'Occident institution review',description:institutionReview.scope,canonical:`${BASE}sources/occident/review/`,current:'newspapers/',body:`<article class="wrap archive-page"><nav class="crumbs"><a href="../">Occident article index</a> / Review coverage</nav><header><p class="kicker">Research notebook · Volumes I–X</p><h1>Institutions in the Occident</h1><p class="lede">Ten indexes screened. 57 institutions added.</p><p>${esc(institutionReview.scope)}</p></header><h2>What this pass covers</h2><ul>${institutionReview.method.map(m=>`<li>${esc(m)}</li>`).join('')}</ul><p><strong>${institutionReview.counts.pagesScreened} source pages screened</strong> · ${institutionReview.counts.pagesWithLinkedPassages} with passages linked to records · ${institutionReview.counts.institutionsTotal} institutions now in the dataset.</p><p><a href="${reviewRel}maps/education/">Explore schools on the map →</a> · <a href="${reviewRel}maps/societies/">Explore societies →</a></p><h2>By volume</h2><p>Open a volume to see its source pages and the records supported by selected passages. A page without a linked record may still contain useful research leads.</p>${Array.from({length:10},(_,i)=>i+1).map(v=>{const rows=institutionReview.pages.filter(p=>p.volume===v);return `<details class="archive-volume"><summary>Volume ${v} · ${1842+v}–${1843+v} · ${rows.length} pages screened</summary><ul>${rows.map(p=>`<li><a href="${esc(p.url)}">${esc(p.titles.join(' / ') || p.url.split('/').pop())}</a><br><span class="small muted">${p.institutions.length ? 'Selected passages linked to: ' : 'Screened; no record linked in this pass.'}</span>${p.institutions.map(id=>link(reviewRel,'institution',id,index.institution.get(id).name)).join('; ')}</li>`).join('')}</ul></details>`;}).join('')}<h2>Still to resolve</h2><ul>${institutionReview.followUp.map(f=>`<li><strong>${esc(f.issue)}.</strong> ${esc(f.detail)}</li>`).join('')}</ul><details class="archive-volume"><summary>Index entries without a linked transcription · ${institutionReview.unlinkedIndexEntries.length}</summary><ul>${institutionReview.unlinkedIndexEntries.map(a=>`<li>Volume ${a.volume}: <a href="${esc(a.url)}">${esc(a.title)}</a></li>`).join('')}</ul></details><p class="small">Reviewed ${esc(institutionReview.reviewed)}. Transcriptions remain on TheOccident.com. <a href="${reviewRel}data/occident-review.json">Download the review ledger (JSON)</a>.</p></article>`}));

const archivePage=`${BASE}sources/occident/`;
const archiveLD={'@context':'https://schema.org','@graph':[
  {'@id':archivePage,'@type':'CollectionPage',name:occidentArchive.title,url:archivePage,description:occidentArchive.coverage,isBasedOn:occidentArchive.source},
  ...occidentArchive.articles.map(a=>({'@id':`${archivePage}#article-${a.id}`,'@type':'Article',name:a.title,url:a.url,datePublished:a.date,isPartOf:{'@id':uri('periodical','occident')},isBasedOn:a.indexUrl}))
]};
await out('sources/occident/index.jsonld',JSON.stringify(archiveLD,null,2));
await out('data/occident-articles.json',JSON.stringify(occidentArchive,null,2));
await out('sources/occident/index.html',layout({rel:'../../',title:'Read the Occident',description:'Search article titles from ten Occident volume indexes, 1843–1853, with links to original reports.',canonical:archivePage,current:'newspapers/',alternate:'index.jsonld',jsonld:archiveLD,scripts:[viewExport, 'assets/js/occident-archive.js'],body:`<div class="wrap archive-page"><nav class="crumbs"><a href="../../newspapers/">Newspapers</a> / Occident article index</nav><header><p class="kicker">Primary sources · article index</p><h1>Read the Occident</h1><p class="lede">Explore ${occidentArchive.articles.length.toLocaleString('en-US')} article links from the ten volume indexes linked by <a href="${esc(occidentArchive.source)}">TheOccident.com</a>.</p><p>Coverage: April 1843–March 1853. This catalogue imports article links and their labels, not full text or the complete 1843–1868 run. See the <a href="review/">institution review and remaining research leads →</a></p><p>Issue months come from archive paths; publication dates may differ from the events described.</p></header><label for="archive-search">Find a city, person, institution or subject in article titles</label><input type="search" id="archive-search" placeholder="Try Philadelphia, school, or Buffalo"><p id="archive-status" class="small" role="status" aria-live="polite"></p><p>${exportButton('article-selection', 'Download matching article metadata (JSON)')}</p>${Array.from({length:10},(_,i)=>i+1).map(v=>`<details class="archive-volume"><summary>Volume ${v} · ${1842+v}–${1843+v}</summary><ul>${occidentArchive.articles.filter(a=>a.volume===v).map(a=>`<li id="article-${a.id}" data-article-title="${esc(a.title.toLowerCase())}" data-date="${esc(a.date)}" data-volume="${a.volume}" data-index="${esc(a.indexUrl)}"><a href="${esc(a.url)}">${esc(a.title)}</a> <span class="small muted">${a.date}</span></li>`).join('')}</ul></details>`).join('')}<p class="small">Titles follow the archive’s link labels, including abbreviated headings. Imported ${esc(occidentArchive.imported)}. Transcriptions remain with the Jewish-American History Documentation Foundation. Some archive links use HTTP because its HTTPS certificate could not be verified during import.</p><p><a href="../../data/occident-articles.json">Download article metadata (JSON)</a> · <a href="index.jsonld">Linked data (JSON-LD)</a></p></div>`}));

const unresolvedPlaces=data.advertisement.filter(a=>!a.place && !a.locality);
for(const ad of unresolvedPlaces){
  const rel='../../';
  await out(`place-references/${ad.id}/index.html`,layout({rel,title:ad.placeAsRead || 'Place not stated',canonical:`${BASE}place-references/${ad.id}/`,current:'cities/',body:`<div class="wrap"><nav class="crumbs"><a href="${rel}cities/">All places &amp; references</a> / Unresolved reference</nav><h1>${esc(ad.placeAsRead || 'Place not stated')}</h1><p class="record-status">Place identification needs review</p><p>This wording appears in a source record. It has not yet been linked to a single geographic place. No map point or institutional identity is inferred.</p><h2>Source evidence</h2><p>${link(rel,'advertisement',ad.id,ad.name)} · ${esc(ad.date || 'Date uncertain')}</p><p>${esc(ad.description || '')}</p>${sourcesSection(rel,ad.sources)}<p><a class="btn" href="${rel}contribute/?${esc(new URLSearchParams({type:'correction',record:docUri('advertisement',ad.id),title:'Identify place: '+(ad.placeAsRead || ad.name)}).toString())}">Help identify this place</a></p></div>`}));
}

// Cities index
const cityCards = CITY_IDS.map((id) => {
  const p = index.place.get(id);
  const n = (siteByPlace.get(id) || []).length + (cemByPlace.get(id) || []).length;
  const pics = mediaByPlace.get(id) || [];
  const cover = pics.find((m) => m.feature) || pics[0];
  return { id, p, n, pics, cover, score: n * 3 + pics.length };
}).sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name));
await out('cities/index.html', layout({ rel: '../', title: 'Communities', canonical: `${BASE}cities/`, current: 'cities/',
  description: 'Explore Jewish sites city by city: synagogues, cemeteries and other places on street maps, with pictures and documents from libraries and museums.',
  scripts: [viewExport, 'assets/js/city-directory.js'],
  body: `<div class="wrap"><h1>Communities</h1>
  <p class="lede">Each community guide gathers a city’s congregations, people, institutions, buildings, and sources in one place.</p>
  <section class="locality-directory" id="all-places"><h2 class="visually-hidden">Find a place</h2><label for="locality-search">Find a city, town, state, or country</label><input id="locality-search" type="search" placeholder="New York, Cincinnati, Georgia…" autocomplete="off"><p class="locality-status"><span id="locality-count" role="status">${data.place.length + READ_PLACES.filter(isSeparateLocality).length} places</span> <button class="link-button" id="locality-browse" type="button" hidden>Browse all places A–Z</button></p>
  <div class="table-wrap"><table id="locality-table"><thead><tr><th scope="col">Place</th><th scope="col">State or country</th><th scope="col">Evidence recorded</th></tr></thead><tbody>
  ${[...data.place.map(p=>({id:p.id,name:p.name,region:p.state,sites:(siteByPlace.get(p.id)||[]).length+(cemByPlace.get(p.id)||[]).length, subscriptions:readersFor(p.id).reduce((n,x)=>n+x.n,0),guide:CITY_IDS.includes(p.id)})),...READ_PLACES.filter(isSeparateLocality).map(p=>({id:p.cityId,name:p.name,region:[p.state,p.country].filter(Boolean).join(' · '),sites:0,subscriptions:subscriptionCount(p),guide:true}))].sort((a,b)=>a.name.localeCompare(b.name)||a.region.localeCompare(b.region)).map(p=>`<tr><th scope="row"><a href="../${p.guide?'city':'place'}/${p.id}/">${esc(p.name)}</a></th><td>${esc(p.region)}</td><td>${[p.sites ? `${p.sites} mapped sites` : '',p.subscriptions ? `${p.subscriptions.toLocaleString('en-US')} subscriptions` : '',communityMentions.some(m=>m.guide===p.id)?'Survey reference':''].filter(Boolean).join(' · ') || 'Community records'}</td></tr>`).join('')}
  ${unresolvedPlaces.map(ad=>`<tr data-reference="true"><th scope="row"><a href="../place-references/${ad.id}/">${esc(ad.placeAsRead || 'Place not stated')}</a></th><td>Not reconciled</td><td>Unresolved source reference · ${esc(ad.name)}</td></tr>`).join('')}</tbody></table></div><button class="btn btn-small btn-ghost" id="locality-more" type="button" hidden>Show more places</button>
  <details class="page-downloads"><summary>Download these places</summary><p>${exportButton('locality-selection', 'Matching places and references (JSON)')}</p></details></section>
  <section aria-labelledby="featured-guides"><h2 id="featured-guides">Start with a city guide</h2>
  <ul class="city-cards">${cityCards.slice(0,8).map((c) => `<li><a class="city-card" href="../city/${c.id}/">
    ${c.cover ? `<img src="${esc(c.cover.image.thumb)}" alt="" loading="lazy">` : '<span class="city-card-blank" aria-hidden="true">'+(c.n || 'Guide')+'<small>'+(c.n?'mapped places':'community records')+'</small></span>'}
    <span class="city-card-body"><strong>${esc(c.p.name)}</strong><span class="muted">${esc(c.p.state)}</span>
    <span class="small">${[c.n && `${c.n} mapped site${c.n === 1 ? '' : 's'}`, c.pics.length && `${c.pics.length} picture${c.pics.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ') || (readersFor(c.id).length ? `${readersFor(c.id).reduce((n,x)=>n+x.n,0)} subscriptions recorded` : 'Community records · street locations not yet mapped')}</span><span class="guide-open-label">Open city guide ↗</span></span></a></li>`).join('')}</ul>

  <details class="more-guides"><summary>All ${cityCards.length} city guides</summary>
  <ul class="city-cards">${cityCards.slice(8).map((c) => `<li><a class="city-card" href="../city/${c.id}/">
    ${c.cover ? `<img src="${esc(c.cover.image.thumb)}" alt="" loading="lazy">` : '<span class="city-card-blank" aria-hidden="true">'+(c.n || 'Guide')+'<small>'+(c.n?'mapped places':'community records')+'</small></span>'}
    <span class="city-card-body"><strong>${esc(c.p.name)}</strong><span class="muted">${esc(c.p.state)}</span>
    <span class="small">${[c.n && `${c.n} mapped site${c.n === 1 ? '' : 's'}`, c.pics.length && `${c.pics.length} picture${c.pics.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ') || (readersFor(c.id).length ? `${readersFor(c.id).reduce((n,x)=>n+x.n,0)} subscriptions recorded` : 'Community records · street locations not yet mapped')}</span><span class="guide-open-label">Open city guide ↗</span></span></a></li>`).join('')}</ul>

  </details>
  <p class="home-browse"><a href="../maps/all/">See communities on the map →</a></p></section>
  <details class="about-data"><summary>About these places</summary>
  <p>The list includes places with community records, places named in newspaper subscription lists, and place names from sources that have not yet been matched to a single location. Subscriptions are not counts of readers. <a href="../subscribers/">Explore subscription localities</a>.</p></details>
</div>` }));



// ───────────────────────── feature maps (one per feature + one comprehensive) ─────────────────────────
// Every mappable record becomes one item in data/features.json. To add a feature, add a line to
// FEATURES with a symbol from assets/js/symbols.js and a function that returns its items.
{
  const cityPt = (placeId) => { const p = index.place.get(placeId); return { lat: p.lat, lon: p.lon, precision: 'city', place: placeId }; };
  const sitePt = (s) => ({ lat: s.lat, lon: s.lon, precision: s.precision, place: s.place, address: s.address });
  const R = '../../';
  const adItems = kinds => data.advertisement.filter(r=>r.inAtlasPeriod && r.date && !r.proposal && kinds.includes(r.adKind)).flatMap(r=>{
    const located=advertisedLocationsFor(r.id);
    if(located.length)return located.filter(l=>l.documentedYears?.length).map(l=>({lat:l.lat,lon:l.lon,place:l.place,precision:l.precision,address:l.address,id:l.id,name:r.name,href:docPath('advertisedLocation',l.id),from:Math.min(...l.documentedYears),to:Math.max(...l.documentedYears),documentedYears:l.documentedYears,dateLabel:`Notice dates ${l.dates.join(', ')}`,sub:`${l.precision} ${l.extent} · ${l.address}`}));
    if(r.relatedRecord || r.knownSites?.length || !advertisementPoint(r))return [];
    const years=[...new Set(r.attestations.filter(a=>a.date).map(a=>+a.date.slice(0,4)))];
    return [{...advertisementPoint(r),id:r.id,name:r.name,href:docPath('advertisement',r.id),from:Math.min(...years),to:Math.max(...years),documentedYears:years,dateLabel:`Dated mention ${r.date}; opening date unknown`,sub:`Research record · ${r.verificationStatus} · city-level location`}];
  });
  const siteItems = (kinds) => data.site.filter((s) => kinds.includes(s.kind)).map((s) => ({ ...sitePt(s), id: s.id, name: s.name, href: docPath('site', s.id),
    from: s.built || s.opened || null, to: s.closed || (s.occupants || []).map((o) => o.to).filter(Boolean).sort().at(-1) || null,
    sub: (s.occupants || []).map((o) => nameOf(typeOfOrg(o.org), o.org)).concat((s.proprietors || s.people || []).map((p) => nameOf('person', p))).join(', ') }));
  const FEATURES = [
    { id:'board-sources', symbol:'institution', label:'Board source records', blurb:'Dated source observations at city centers, including grouped and unnamed entries. These are source rows, not counts of distinct institutions.', items:()=>surveys.map(sv=>({...cityPt(sv.place),id:sv.id,source:sv.source,name:sv.nameAsWritten,href:`surveys/${sv.id}/`,from:Number(sv.date.slice(0,4)),to:Number(sv.date.slice(0,4)),documentedYears:[Number(sv.date.slice(0,4))],dateLabel:surveyDateLabel(sv),sub:sv.integrationNote || surveyKind(sv)})) },
    { id: 'congregations', symbol: 'congregation', label: 'Congregations', blurb: 'Congregations at their cities, with separate dated advertisement notices where identity remains unresolved.',
      items: () => [...adItems(['congregation']), ...data.congregation.map((c) => ({ ...cityPt(c.place), id: c.id, name: c.name, href: docPath('congregation', c.id), from: c.founded ?? c.documented, to: c.founded != null ? c.dissolved || null : Math.max(...institutionReports(c)), documentedYears:c.founded == null ? institutionReports(c) : undefined, dateLabel:institutionDateLabel(c), sub: `${conceptLabel('rite', c.rite)} rite` }))] },
    { id: 'synagogues', symbol: 'synagogue', label: 'Synagogue buildings', blurb: 'Buildings congregations worshipped in, at their addresses.', items: () => siteItems(['synagogue']) },
    { id: 'cemeteries', symbol: 'cemetery', label: 'Cemeteries', blurb: 'Jewish burial grounds and the congregations that kept them.',
      items: () => data.cemetery.map((c) => ({ ...sitePt(c), id: c.id, name: c.name, href: docPath('cemetery', c.id), from: c.established, to: null, sub: (c.owners || []).map((o) => nameOf('congregation', o)).join(', ') })) },
    { id: 'clergy', symbol: 'clergy', label: 'Clergy', blurb: 'Rabbis, hazanim, ministers and other religious functionaries, placed where they served, with their years of service.',
      items: () => data.person.filter((p) => clergyTitles(p).length).flatMap((p) => {
        const served = p.roles.filter((r) => index.congregation.has(r.org));
        const title = clergyTitles(p).map((t) => conceptLabel('clergyTitle', t)).join(', ');
        return served.length
          ? served.map((r, i) => ({ ...cityPt(index.congregation.get(r.org).place), id: `${p.id}-${i}`, name: p.name, href: docPath('person', p.id), from: r.start || (r.documented ? yearOf(r.documented) : null), to: r.end || (r.documented ? yearOf(r.documented) : null), dateLabel:r.documented ? `Documented ${r.documented}; tenure unknown` : undefined, sub: `${r.role}, ${nameOf('congregation', r.org)}` }))
          : p.places.slice(0, 1).map((pl) => ({ ...cityPt(pl), id: p.id, name: p.name, href: docPath('person', p.id), from: null, to: null, sub: title }));
      }) },
    { id: 'education', symbol: 'school', label: 'Educational institutions', blurb: 'Schools, Sunday schools, seminaries and educational societies.',
      items: () => [...siteItems(['school']), ...adItems(['education']), ...data.institution.filter((o) => o.category === 'education').map((o) => ({ ...cityPt(o.place), id: o.id, name: o.name, href: docPath('institution', o.id), from: institutionYear(o), to: o.founded != null ? o.dissolved || null : Math.max(...institutionReports(o)), documentedYears:o.founded == null ? institutionReports(o) : undefined, dateLabel:o.founded == null ? `${institutionDateLabel(o)}; founding date unknown` : null, sub: 'Educational institution' }))] },
    { id: 'matzah-bakeries', symbol: 'matzah-bakery', label: 'Matzah bakeries', blurb: 'Bakeries producing matzah for Passover.', items: () => [...siteItems(['matzah-bakery']), ...adItems(['matzah-bakery'])] },
    { id: 'lodging', symbol: 'lodging', label: 'Hotels and boarding houses', blurb: 'Hotels and boarding houses documented in Jewish newspapers. Research records identify unverified readings and unstated kosher status.', items: () => [...siteItems(['lodging']), ...adItems(['lodging'])] },
    { id: 'kosher-restaurants', symbol: 'kosher-restaurant', label: 'Kosher restaurants', blurb: 'Eating houses advertised as kosher.', items: () => [...siteItems(['kosher-restaurant']), ...adItems(['kosher-restaurant'])] },
    { id: 'businesses', symbol: 'business', label: 'Businesses and trades', blurb: 'Shops, markets, trades and professional services recorded in the sources. Ownership is stated only where supported.', items: () => [...siteItems(['business']), ...adItems(['business'])] },
    { id: 'bookstores', symbol: 'bookstore', label: 'Bookstores', blurb: 'Sellers of Hebrew and Jewish books and religious goods.', items: () => [...siteItems(['bookstore']), ...adItems(['bookstore'])] },
    { id: 'societies', symbol: 'society', label: 'Societies and institutions', blurb: 'Benevolent societies, fraternal orders, hospitals and communal bodies.',
      items: () => [...adItems(['institution']), ...data.institution.filter((o) => o.category !== 'education').map((o) => ({ ...cityPt(o.place), id: o.id, name: o.name, href: docPath('institution', o.id), from: institutionYear(o), to: o.founded != null ? o.dissolved || null : Math.max(...institutionReports(o)), documentedYears:o.founded == null ? institutionReports(o) : undefined, dateLabel:o.founded == null ? `${institutionDateLabel(o)}; founding date unknown` : null, sub: conceptLabel('category', o.category) })),
        ...siteItems(['hospital', 'meeting-place'])] },
    { id: 'periodicals', symbol: 'periodical', label: 'Periodicals', blurb: 'Jewish newspapers and journals, at their place of publication.',
      items: () => data.periodical.map((o) => ({ ...cityPt(o.place), id: o.id, name: o.name, href: docPath('periodical', o.id), from: o.founded, to: o.ceased || null, sub: `${o.language.map((l) => LANGS[l]).join('/')} ${o.frequency}` })) },
    { id: 'events', symbol: 'event', label: 'Events', blurb: 'Protests, conferences, dedications and other events, at their site or city.',
      items: () => data.event.map((e) => { const s = e.site && index.site.get(e.site); return { ...(s ? sitePt(s) : cityPt(e.place)), id: e.id, name: e.name, href: docPath('event', e.id), from: yearOf(e.date), to: yearOf(e.date), sub: formatDate(e.date) }; }) },
    { id: 'pictures', symbol: 'picture', label: 'Pictures and documents', blurb: 'Photographs and documents from libraries and museums, where their holders placed them.',
      items: () => MEDIA.filter((m) => m.geo).map((m) => ({ lat: m.geo.lat, lon: m.geo.lon, precision: 'geotag', place: m.places[0] || null, id: m.id, name: m.title, href: `media/${m.id}/`, from: null, to: null, sub: m.holder, thumb: m.image.square || m.image.thumb })) },
  ];
  for (const feature of FEATURES) resourceItems.set(`maps/${feature.id}/`, {title:`${feature.label} map`, description:feature.blurb, group:'Maps'});
  resourceItems.get('maps/all/').group = 'Maps';
  const items = [];
  const counts = {};
  for (const F of FEATURES) { const its = F.items(); counts[F.id] = its.length; for (const it of its) items.push({ f: F.id, ...it, placeName: it.place ? placeLabel(it.place) : null }); }
  for (const item of items) {
    const record=index.congregation.get(item.id) || index.institution.get(item.id);
    if(record){const note=record.note || record.description || '';item.sub=[item.sub,/provisional/i.test(note)?'Provisional identification':null,/editorial label/i.test(note)?'School reported; name supplied editorially':null].filter(Boolean).join(' · ');}
  }
  const years = items.flatMap((i) => [i.from, i.to]).filter(Boolean);
  // Slider spans 1820 to the last dated record before 1910; earlier records still show while they stand.
  const range = [Y0 - 20, Math.max(Y1, ...years.filter((y) => y <= 1910))];
  // Clergy journeys: each clergy member's pulpits (congregation roles) in date order.
  const journeys = data.person.filter((p) => clergyTitles(p).length).map((p) => {
    const stops = p.roles.filter((r) => index.congregation.has(r.org)).sort((a, b) => (a.start || 9999) - (b.start || 9999)).map((r) => {
      const c = index.congregation.get(r.org), pl = index.place.get(c.place);
      return { cong: c.name, congHref: docPath('congregation', c.id), place: placeLabel(c.place), lat: pl.lat, lon: pl.lon, start: r.start || null, end: r.end || null, role: r.role };
    });
    return { id: p.id, name: p.name, href: docPath('person', p.id), titles: clergyTitles(p).map((t) => conceptLabel('clergyTitle', t)), stops };
  }).filter((j) => j.stops.length >= 2);
  await out('data/features.json', JSON.stringify({ range, cityGuides: CITY_IDS, features: FEATURES.map(({ id, symbol, label, blurb }) => ({ id, symbol, label, blurb, count: counts[id] })), items, journeys }));

  const mapPage = async (slug, title, featureIds, intro, opts = {}) => {
    const rel = slug === 'all' ? '../../' : '../../';
    const defaultEnd = ATLAS_END;
    const multi = featureIds.length > 1;
    const F0 = FEATURES.find((f) => f.id === featureIds[0]);
    const n = featureIds.reduce((a, id) => a + counts[id], 0);
    const body = `<div class="atlas wrap fmap">
  <header class="page-head"><h1>${esc(multi ? 'Explore the map' : F0.label)}</h1><p>${esc(intro)}</p></header>
  ${cityNavigator(rel)}
  <p id="fm-record-context" hidden>Showing the linked record. <button type="button" class="btn btn-small btn-ghost" id="fm-clear-record">Show other records</button></p>
  <section class="map-choices" aria-label="Map choices">
    <div class="map-question"><p class="map-control-label">Explore</p><details class="map-type-picker"><summary><span>${multi ? 'All record types' : esc(F0.label)}</span><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></summary><nav class="map-type-menu" aria-label="Record type"><a href="${rel}maps/all/" data-map-type-link${multi?' aria-current="page"':''}>All record types<span>All</span></a>${FEATURES.map(F=>`<a href="${rel}maps/${F.id}/" data-map-type-link${!multi&&F.id===F0.id?' aria-current="page"':''}><span>${esc(F.label)}</span><span class="type-count">${counts[F.id] || 'No records yet'}</span></a>`).join('')}</nav></details></div>
    <fieldset class="map-period"><legend><span class="map-control-label">When</span><output id="fm-period">${Y0}–${defaultEnd}</output></legend>
      <div class="map-year-fields"><label>Start year <input type="number" id="fm-start-year" min="${range[0]}" max="${range[1]}" value="${Y0}" inputmode="numeric"></label><span aria-hidden="true">to</span><label>End year <input type="number" id="fm-end-year" min="${range[0]}" max="${range[1]}" value="${defaultEnd}" inputmode="numeric"></label></div>
      <div class="map-year-range"><input type="range" id="fm-from" aria-label="Start year slider" min="${range[0]}" max="${range[1]}" value="${Y0}"><input type="range" id="fm-to" aria-label="End year slider" min="${range[0]}" max="${range[1]}" value="${defaultEnd}"></div><output id="fm-from-out" hidden>${Y0}</output><output id="fm-to-out" hidden>${defaultEnd}</output>

      <p class="small muted">Drag either handle, or edit the years above. Shows records active or documented during these years.</p>
      <p class="small muted" id="fm-picture-note"${featureIds.includes('pictures') ? '' : ' hidden'}>Pictures remain visible as supporting material, including later photographs.</p>
    </fieldset>
  </section>
  <details class="map-filter-panel map-refinements"><summary>${multi ? 'Combine categories or search by name' : 'Search by name'}</summary>
    ${multi ? `<fieldset class="map-key fm-key"><legend>Include these categories</legend>${featureIds.filter(id=>counts[id]).map(id=>{const F=FEATURES.find(f=>f.id===id);return `<label><input type="checkbox" name="feature" value="${id}"${id==='board-sources'?'':' checked'}><span class="f-sym">${SYM.svg(F.symbol,{size:14})}</span>${esc(F.label)} <span class="muted" data-feature-count="${id}">${counts[id]}</span></label>`;}).join('')}</fieldset><p class="small muted">Board source observations are an optional evidence layer, off by default. Counts distinguish these observations from other mapped records. Counts reflect the selected period and name search. A year labelled “Documented” records evidence of an institution, not its full lifespan.</p>` : ''}
    ${featureIds.includes('board-sources')?`<label>Board evidence collection<select id="fm-source"><option value="">All Board collections</option>${[...new Set(surveys.map(sv=>sv.source))].map(id=>`<option value="${id}">${esc(index.source.get(id).title)}</option>`).join('')}</select></label><p class="small">This filter applies only to Board source observations.</p>`:''}<label class="fm-search">Name or place contains <input type="search" id="fm-q" placeholder="Search these records…" autocomplete="off"></label><button class="btn btn-small btn-ghost" id="fm-reset" type="button">Reset choices</button>
  </details>
  ${opts.journeys ? `<details class="map-filter-panel"><summary>Follow clergy journeys</summary><div class="fm-journeys"><label><input type="checkbox" id="fm-jr"> Show journeys between pulpits</label><label class="fm-jr-who">for <select id="fm-jr-who"><option value="">everyone who moved (${journeys.length})</option>${journeys.map(j=>`<option value="${j.id}">${esc(j.name)} (${j.stops.length} pulpits)</option>`).join('')}</select></label><div id="fm-itinerary" class="fm-itinerary" aria-live="polite"></div></div></details>` : ''}
  ${!n?`<p class="empty-state">No ${esc(F0.label.toLowerCase())} recorded yet. <a href="${esc(suggestUrl(({education:'education','matzah-bakeries':'matzah-bakery',lodging:'lodging','kosher-restaurants':'kosher-restaurant',businesses:'business',bookstores:'bookstore',synagogues:'synagogue',cemeteries:'add-cemetery',clergy:'add-person',congregations:'add-congregation',societies:'add-institution',periodicals:'add-periodical',events:'add-event'}[F0.id]||'add-site'),{title:F0.label}))}">Suggest a sourced addition →</a></p>`:''}
  <div class="plate"><div id="fmap" class="atlas-map" role="region" aria-label="Map: ${esc(title)}"></div></div>
  ${cityGuideContext(rel)}
  <p id="fm-summary" class="map-summary" aria-live="polite"></p><p class="map-context">Modern street context. Records without an address are placed at the city center; approximate locations are marked with dashed symbols.</p>
  <p>${exportButton('map-selection', 'Download matching map records (JSON)')}</p>
  <details class="map-record-list"><summary id="fm-list-h">Browse the records on this map</summary><ol id="fm-list" class="fm-list"></ol></details>
</div>
<script type="application/json" id="fm-config">${JSON.stringify({features:featureIds,journeys:!!opts.journeys,tiles:{relief:cfg.basemap,street:cfg.streetmap,terrain:cfg.terrain}}).replace(/</g,'\\u003c')}</script>
<noscript><div class="wrap"><p>The map needs JavaScript. Every record is also listed in <a href="${rel}browse/">Browse</a>.</p></div></noscript>`;
    await out(`maps/${slug}/index.html`, layout({ rel, title, description: `${title}: ${intro}`.slice(0, 300), canonical: `${BASE}maps/${slug}/`, current: 'maps/', body,
      styles: ['assets/vendor/leaflet/leaflet.css', 'assets/vendor/markercluster/MarkerCluster.css'],
      scripts: ['assets/vendor/leaflet/leaflet.js', 'assets/vendor/markercluster/leaflet.markercluster.js', 'assets/js/symbols.js', 'assets/js/city-navigation.js', viewExport, 'assets/js/featuremap.js'] }));
  };
  await mapPage('all', 'Jewish America, All Features', FEATURES.map((f) => f.id), 'Find a city, choose a record type, and explore the years that interest you.');
  for (const F of FEATURES) await mapPage(F.id, F.label, [F.id], F.blurb, { journeys: F.id === 'clergy' });

  // Maps index
  const card = (href, symbol, title, blurb, count) => `<li><a class="map-card${count === 0 ? ' is-empty' : ''}" href="${href}"><span class="map-card-sym">${SYM.svg(symbol, { size: 34 })}</span><span class="map-card-body"><strong>${esc(title)}</strong><span>${esc(blurb)}</span><span class="small muted">${count === null ? '' : count ? `${count.toLocaleString('en-US')} on the map` : 'None recorded yet'}</span></span></a></li>`;
  await out('maps/index.html', layout({ rel: '../', title: 'Maps', canonical: `${BASE}maps/`, current: 'maps/',
    description: 'Maps of Jewish America, 1840–1870: a comprehensive map, one map for each kind of feature, the congregations atlas and the map of newspaper subscribers.',
    body: `<div class="wrap"><h1>Maps</h1>
  <p class="lede">Explore a community, follow change over time, or find people and institutions. Maps include later Board evidence through 1880.</p>
  <h2>What would you like to explore?</h2>
  <ul class="map-cards">${card('../cities/', 'city', 'Explore a city', 'Local congregations, people, institutions, sources and historical images in one guide.', null)}
  ${card('../atlas/', 'congregation', 'Follow congregations over time', 'Choose a year from 1840–1880. Documented dates remain distinct from founding dates.', null)}
  ${card('all/', 'society', 'Map people and institutions', 'Combine record types and dates. Board source observations are optional evidence.', null)}</ul>
  <details class="map-topic-list"><summary>More maps of community life</summary><ul class="map-cards">${FEATURES.filter(F=>!['board-sources','pictures','clergy'].includes(F.id)).map(F=>card(`${F.id}/`,F.symbol,F.label,F.blurb,counts[F.id])).join('')}</ul></details>
  <h2>People and their connections</h2><ul class="map-cards">${FEATURES.filter(F=>F.id==='clergy').map(F=>card(`${F.id}/`,F.symbol,F.label,F.blurb,counts[F.id])).join('')}</ul>
  <h2>Explore the sources</h2><p>These maps show observations in particular sources. Multiple observations can describe the same institution; subscriptions do not measure readership.</p><ul class="map-cards">${card('board-sources/','society','Board source observations','Manuscript returns and published statistics, including grouped and unnamed entries.',null)}${card('../subscribers/','periodical','Newspaper subscriptions','Places associated with recorded subscriptions, not a count of readers.',null)}${FEATURES.filter(F=>F.id==='pictures').map(F=>card(`${F.id}/`,F.symbol,F.label,F.blurb,counts[F.id])).join('')}</ul>
  <p><a href="../surveys/">Read the Board collections</a> · <a href="../datasets/">Download data and read definitions</a></p></div>` }));
}


// ───────────────────────── visualizations ─────────────────────────
// Charts are drawn as SVG at build time (they work without JavaScript and carry a table view);
// the network is laid out in the browser with d3-force. Colors use the validated --viz-1..4 tokens.
{
  const VIZ = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)'];
  const tip = (t) => ` data-tip="${esc(t)}" tabindex="0"`;
  const tableView = (caption, head, rows) => `<details class="chart-data"><summary>Show the data as a table</summary><table><caption class="visually-hidden">${esc(caption)}</caption><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => (i ? `<td>${c}</td>` : `<th scope="row">${c}</th>`)).join('')}</tr>`).join('')}</tbody></table>${exportButton('chart-'+caption.toLowerCase().replace(/[^a-z0-9]+/g,'-'), 'Download this chart’s table (JSON)')}</details>`;
  const legend = (items) => `<ul class="viz-legend">${items.map(([label, color]) => `<li><span class="viz-swatch" style="background:${color}"></span>${esc(label)}</li>`).join('')}</ul>`;

  // 1. Network: people ↔ congregations / institutions / periodicals (roles), congregation ↔ congregation (secession)
  const NODE_TYPES = [['person', 'Person'], ['congregation', 'Congregation'], ['institution', 'Institution'], ['periodical', 'Periodical']];
  const nodes = new Map(), links = [];
  const addNode = (type, id) => { const k = `${type}/${id}`; if (!nodes.has(k)) { const r = index[type].get(id); nodes.set(k, { id: k, type, name: r.name, href: docPath(type, id), place: r.place ? index.place.get(r.place).name : (r.places || []).map((p) => index.place.get(p).name).join(', ') }); } return k; };
  for (const p of data.person) for (const r of p.roles) {
    const t = typeOfOrg(r.org);
    links.push({ source: addNode('person', p.id), target: addNode(t, r.org), kind: 'role', label: `${r.role}${r.start ? `, ${span(r.start, r.end)}` : ''}` });
  }
  for (const c of data.congregation) if (c.splitFrom) links.push({ source: addNode('congregation', c.id), target: addNode('congregation', c.splitFrom), kind: 'split', label: `formed from, ${c.founded}` });
  for (const e of data.event) {
    const parts = [...(e.people || []).map((p) => ['person', p]), ...(e.orgs || []).map((o) => [typeOfOrg(o), o])];
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++)
      if (parts[i][0] === 'person' && parts[j][0] === 'person') links.push({ source: addNode(...parts[i]), target: addNode(...parts[j]), kind: 'event', label: e.name });
  }
  const degree = {};
  for (const l of links) { degree[l.source] = (degree[l.source] || 0) + 1; degree[l.target] = (degree[l.target] || 0) + 1; }
  const netData = { types: NODE_TYPES, nodes: [...nodes.values()].map((n) => ({ ...n, degree: degree[n.id] || 0 })), links };
  await out('data/network.json', JSON.stringify(netData));

  // 2. Rite at founding → orientation by 1870 (two-column flow)
  const rites = Object.keys(VOCAB.rite.concepts), ors = Object.keys(VOCAB.orientation.concepts);
  const flow = rites.flatMap((r) => ors.map((o) => ({ r, o, n: data.congregation.filter((c) => c.rite === r && c.orientation === o).length }))).filter((x) => x.n);
  const total = data.congregation.length;
  const FW = 640, FH = 300, FT = 26, colW = 14, gap = 10, x0 = 150, x1 = FW - 170;
  const scale = (FH - gap * (Math.max(rites.length, ors.length) - 1)) / total;
  const leftY = {}, rightY = {};
  let y = 0; for (const r of rites) { const n = data.congregation.filter((c) => c.rite === r).length; leftY[r] = { y, n }; y += n * scale + gap; }
  y = 0; for (const o of ors) { const n = data.congregation.filter((c) => c.orientation === o).length; rightY[o] = { y, n }; y += n * scale + gap; }
  const lOff = Object.fromEntries(rites.map((r) => [r, 0])), rOff = Object.fromEntries(ors.map((o) => [o, 0]));
  const ribbons = flow.map((f) => {
    const h = f.n * scale, ya = leftY[f.r].y + lOff[f.r], yb = rightY[f.o].y + rOff[f.o];
    lOff[f.r] += h; rOff[f.o] += h;
    const xa = x0 + colW, xb = x1, mx = (xa + xb) / 2;
    const d = `M${xa},${ya} C${mx},${ya} ${mx},${yb} ${xb},${yb} L${xb},${yb + h} C${mx},${yb + h} ${mx},${ya + h} ${xa},${ya + h} Z`;
    return `<path d="${d.replace(/(\d+\.\d{2})\d+/g, '$1')}" class="flow-ribbon" style="fill:${VIZ[rites.indexOf(f.r)]}"${tip(`${f.n} congregation${f.n === 1 ? '' : 's'}: founded ${conceptLabel('rite', f.r)}, ${conceptLabel('orientation', f.o)} by c. 1870`)}/>`;
  }).join('');
  const flowSvg = `<svg viewBox="0 -${FT} ${FW} ${FH + FT + 4}" class="viz-svg" role="img" aria-labelledby="flow-t flow-d"><title id="flow-t">Rite at founding and orientation by about 1870</title>
    <desc id="flow-d">${flow.map((f) => `${f.n} ${conceptLabel('rite', f.r)} to ${conceptLabel('orientation', f.o)}`).join('; ')}.</desc>
    ${ribbons}
    ${rites.map((r, i) => `<rect x="${x0}" y="${leftY[r].y}" width="${colW}" height="${leftY[r].n * scale}" style="fill:${VIZ[i]}" class="flow-node"/><text x="${x0 - 8}" y="${leftY[r].y + leftY[r].n * scale / 2 + 4}" text-anchor="end" class="viz-label">${conceptLabel('rite', r)} <tspan class="viz-num">${leftY[r].n}</tspan></text>`).join('')}
    ${ors.map((o) => `<rect x="${x1}" y="${rightY[o].y}" width="${colW}" height="${rightY[o].n * scale}" class="flow-node flow-node-r"/><text x="${x1 + colW + 8}" y="${rightY[o].y + rightY[o].n * scale / 2 + 4}" class="viz-label">${conceptLabel('orientation', o)} <tspan class="viz-num">${rightY[o].n}</tspan></text>`).join('')}
    <text x="${x0 + colW / 2}" y="-10" text-anchor="middle" class="viz-axis">At founding</text><text x="${x1 + colW / 2}" y="-10" text-anchor="middle" class="viz-axis">By c. 1870</text></svg>`;

  // 3. Congregations founded per decade, by region (stacked bars)
  const REG = ['Northeast', 'South', 'Midwest', 'West'];
  const decades = ['before 1820', ...[1820, 1830, 1840, 1850, 1860].map((d) => `${d}s`)];
  const decOf = (y) => (y < 1820 ? 'before 1820' : `${Math.floor(y / 10) * 10}s`);
  const dec = decades.map((d) => ({ d, by: Object.fromEntries(REG.map((r) => [r, data.congregation.filter((c) => decOf(c.founded) === d && index.place.get(c.place).region === r).length])) }));
  const maxDec = Math.max(...dec.map((x) => REG.reduce((a, r) => a + x.by[r], 0)));
  const BW = 640, BH = 260, bm = { l: 36, r: 10, t: 10, b: 30 }, bw = (BW - bm.l - bm.r) / decades.length;
  const yMax = Math.ceil(maxDec / 5) * 5, by = (v) => BH - bm.b - (v / yMax) * (BH - bm.t - bm.b);
  const bars = dec.map((x, i) => {
    let acc = 0;
    return REG.map((r, k) => {
      const v = x.by[r]; if (!v) return '';
      const y1 = by(acc + v), y0 = by(acc); acc += v;
      return `<rect x="${(bm.l + i * bw + bw * 0.22).toFixed(1)}" y="${(y1 + 1).toFixed(1)}" width="${(bw * 0.56).toFixed(1)}" height="${Math.max(0, y0 - y1 - 2).toFixed(1)}" rx="2" style="fill:${VIZ[k]}"${tip(`${x.d}: ${v} in the ${r}`)}/>`;
    }).join('') + `<text x="${(bm.l + i * bw + bw / 2).toFixed(1)}" y="${BH - 10}" text-anchor="middle" class="viz-axis">${x.d}</text><text x="${(bm.l + i * bw + bw / 2).toFixed(1)}" y="${(by(acc) - 5).toFixed(1)}" text-anchor="middle" class="viz-num">${acc}</text>`;
  }).join('');
  const grid = Array.from({ length: yMax / 5 + 1 }, (_, i) => i * 5).map((v) => `<line x1="${bm.l}" x2="${BW - bm.r}" y1="${by(v)}" y2="${by(v)}" class="viz-grid"/><text x="${bm.l - 6}" y="${by(v) + 4}" text-anchor="end" class="viz-axis">${v}</text>`).join('');
  const decSvg = `<svg viewBox="0 0 ${BW} ${BH}" class="viz-svg" role="img" aria-labelledby="dec-t"><title id="dec-t">Congregations founded per decade, by region</title>${grid}${bars}</svg>`;

  // 4. Clergy tenures (timeline of bars), grouped by congregation
  const tenures = data.person.filter((p) => clergyTitles(p).length).flatMap((p) => p.roles.filter((r) => index.congregation.has(r.org) && r.start).map((r) => ({ p, r, c: index.congregation.get(r.org) })))
    .sort((a, b) => a.c.name.localeCompare(b.c.name) || a.r.start - b.r.start);
  const TX0 = 1820, TX1 = 1900, TW = 700, rowH = 20, tl = 330, TH = tenures.length * rowH + 34;
  const tx = (y) => tl + ((Math.min(Math.max(y, TX0), TX1) - TX0) / (TX1 - TX0)) * (TW - tl - 10);
  const tenSvg = `<svg viewBox="0 0 ${TW} ${TH}" class="viz-svg" role="img" aria-labelledby="ten-t"><title id="ten-t">Clergy tenures by congregation, ${TX0}–${TX1}</title>
    ${[1820, 1840, 1860, 1880, 1900].map((yv) => `<line x1="${tx(yv)}" x2="${tx(yv)}" y1="4" y2="${TH - 24}" class="viz-grid"/><text x="${tx(yv)}" y="${TH - 8}" text-anchor="middle" class="viz-axis">${yv}</text>`).join('')}
    <rect x="${tx(Y0)}" y="4" width="${tx(Y1) - tx(Y0)}" height="${TH - 28}" class="viz-period"/>
    ${tenures.map((t, i) => { const yy = 6 + i * rowH, end = t.r.end || Math.min((t.p.died || TX1), TX1); const open = !t.r.end;
      return `<text x="${tl - 8}" y="${yy + 12}" text-anchor="end" class="viz-label viz-small">${esc(t.p.name)}, <tspan class="viz-muted">${esc(t.c.name.replace(/\s*\(.*\)/, '').replace(/^Kahal Kadosh /, ''))} (${esc(index.place.get(t.c.place).name)})</tspan></text>
      <rect x="${tx(t.r.start)}" y="${yy + 3}" width="${Math.max(3, tx(end) - tx(t.r.start))}" height="11" rx="2" class="ten-bar${open ? ' ten-open' : ''}"${tip(`${t.p.name}: ${t.r.role}, ${t.c.name}, ${t.r.start}–${t.r.end || (t.p.died ? `until death in ${t.p.died}?` : 'end not recorded')}`)}/>`; }).join('')}</svg>`;

  // 5. Subscriptions recorded per year, by paper (lines, shared axis)
  const papers = Object.keys(READERS);
  const sYears = papers.flatMap((p) => READERS[p].subs.map((x) => x[2]).filter(Boolean));
  const SY0 = Math.min(...sYears), SY1 = Math.max(...sYears);
  const perYear = Object.fromEntries(papers.map((p) => { const m = {}; for (const x of READERS[p].subs) if (x[2]) m[x[2]] = (m[x[2]] || 0) + 1; return [p, m]; }));
  const sMax = Math.ceil(Math.max(...papers.flatMap((p) => Object.values(perYear[p]))) / 250) * 250;
  const LW = 640, LH = 280, lm = { l: 44, r: 120, t: 12, b: 28 };
  const lx = (yv) => lm.l + ((yv - SY0) / (SY1 - SY0)) * (LW - lm.l - lm.r), ly = (v) => LH - lm.b - (v / sMax) * (LH - lm.t - lm.b);
  // End labels: place at each line's last point, then push apart so none overlap (min 14px).
  const ends = papers.map((p) => { const ys = Object.keys(perYear[p]).map(Number).sort((a, b) => a - b); const last = ys.at(-1); return { p, x: lx(last) + 8, y: ly(perYear[p][last]) + 4 }; }).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
  for (let i = ends.length - 1; i >= 0; i--) if (ends[i].y > LH - lm.b + 2) { ends[i].y = LH - lm.b + 2; for (let j = i - 1; j >= 0; j--) if (ends[j + 1].y - ends[j].y < 14) ends[j].y = ends[j + 1].y - 14; }
  const endAt = Object.fromEntries(ends.map((e) => [e.p, e]));
  const lines = papers.map((p, k) => {
    const ys = Object.keys(perYear[p]).map(Number).sort((a, b) => a - b);
    // break the line across gaps in the record rather than drawing through missing years
    let d = '', prev = null;
    for (const yv of ys) { d += `${prev !== null && yv === prev + 1 ? 'L' : 'M'}${lx(yv).toFixed(1)},${ly(perYear[p][yv]).toFixed(1)}`; prev = yv; }
    const last = ys.at(-1);
    return `<path d="${d}" class="viz-line" style="stroke:${VIZ[k]}"/>${ys.map((yv) => `<circle cx="${lx(yv).toFixed(1)}" cy="${ly(perYear[p][yv]).toFixed(1)}" r="4" class="viz-dot" style="fill:${VIZ[k]}"${tip(`${nameOf('periodical', p)}, ${yv}: ${perYear[p][yv]} subscriptions`)}/>`).join('')}
      <text x="${endAt[p].x.toFixed(1)}" y="${endAt[p].y.toFixed(1)}" class="viz-label viz-small">${esc(nameOf('periodical', p).replace(/^The /, '').replace(/ and American Jewish Advocate$/, ''))}</text>`;
  }).join('');
  const sGrid = Array.from({ length: sMax / 250 + 1 }, (_, i) => i * 250).map((v) => `<line x1="${lm.l}" x2="${LW - lm.r}" y1="${ly(v)}" y2="${ly(v)}" class="viz-grid"/><text x="${lm.l - 6}" y="${ly(v) + 4}" text-anchor="end" class="viz-axis">${v}</text>`).join('');
  const sTicks = Array.from({ length: Math.floor((SY1 - SY0) / 5) + 1 }, (_, i) => SY0 + i * 5).map((yv) => `<text x="${lx(yv)}" y="${LH - 8}" text-anchor="middle" class="viz-axis">${yv}</text>`).join('');
  const subSvg = `<svg viewBox="0 0 ${LW} ${LH}" class="viz-svg" role="img" aria-labelledby="sub-t"><title id="sub-t">Subscriptions recorded per year, by paper, ${SY0}–${SY1}</title>${sGrid}${sTicks}${lines}</svg>`;

  const body = `<div class="wrap viz-page">
  <h1>Networks &amp; charts</h1><p><a class="btn" href="../network/">Explore the full knowledge network →</a></p>
  <p class="lede">Choose a view of the collection. Each chart includes a table of its underlying data.</p>
  <nav class="toc viz-view-tabs" aria-label="Chart view"><ul><li><a href="#network">Network</a></li><li><a href="#growth">Growth over time</a></li><li><a href="#rites">Rites and reform</a></li><li><a href="#decades">Foundings by decade</a></li><li><a href="#tenures">Clergy tenures</a></li><li><a href="#subs">Subscriptions</a></li></ul></nav>

  <section id="network" class="viz-block" aria-labelledby="net-h">
    <h2 id="net-h">Network of people and institutions</h2><p><a href="../data/network.json" download>Download network nodes and edges (JSON)</a></p>
    <p class="section-note">Lines join people to the congregations, institutions and periodicals they served (roles), congregations to the congregations they broke away from, and people who took part in the same event. Larger circles have more connections. Drag to rearrange, scroll or pinch to zoom, and select a circle to see its connections.</p>
    <div class="net-controls">${legend(NODE_TYPES.map(([, label], i) => [label, VIZ[i]]))}
      <label class="net-search">Find <input type="search" id="net-q" list="net-names" placeholder="A name…" autocomplete="off"><datalist id="net-names">${netData.nodes.map((n) => `<option value="${esc(n.name)}${n.place ? ` (${esc(n.place)})` : ''}"></option>`).join('')}</datalist></label>
      <label><input type="checkbox" id="net-labels"> Show all names</label></div>
    <div class="plate net-plate"><svg id="net" class="net-svg" role="group" aria-labelledby="net-h"></svg><div id="net-info" class="net-info" aria-live="polite"><p class="gaz-note">Select a circle.</p></div></div>
    ${tableView('Network connections', ['From', 'Connection', 'To'], links.map((l) => [esc(nodes.get(l.source).name), esc(l.kind === 'role' ? l.label : l.kind === 'split' ? `formed from (${l.label.replace('formed from, ', '')})` : `both in: ${l.label}`), esc(nodes.get(l.target).name)]))}
  </section>

  <section id="growth" class="viz-block" aria-labelledby="growth-h">
    <h2 id="growth-h">Congregations active each year, by region</h2>
    <p class="section-note">Counts reflect the records gathered so far, not a complete census of Jewish America. Newport's Touro Synagogue, without a resident congregation for most of the period, is excluded while dormant.</p>
    <figure class="chart-fig">${growthChart()}${chartTable}</figure>
    <h3>National population estimates</h3>
    <table class="mini"><caption class="visually-hidden">Estimated U.S. Jewish population</caption><thead><tr><th scope="col">Year</th><th scope="col">Estimate</th></tr></thead><tbody>${population.series.map((p) => `<tr><th scope="row">${p.year}</th><td>c. ${p.estimate.toLocaleString('en-US')}</td></tr>`).join('')}</tbody></table>
    <p class="muted small">${esc(population.note)}</p>
  </section>

  <section id="rites" class="viz-block" aria-labelledby="rites-h">
    <h2 id="rites-h">From rite at founding to orientation by about 1870</h2>
    <p class="section-note">Each band is a group of congregations, from the rite they were founded in (left) to where they stood by about 1870 (right). ${(() => { const ash = data.congregation.filter((c) => c.rite === 'ashkenazic'); const ashR = ash.filter((c) => c.orientation !== 'traditional').length; const seph = data.congregation.filter((c) => c.rite === 'sephardic'); const sephR = seph.filter((c) => c.orientation !== 'traditional').length; return `${ashR} of ${ash.length} congregations founded in an Ashkenazic rite, and ${sephR} of ${seph.length} founded in the Sephardic rite, had adopted Reform or moderate reform.`; })()}</p>
    ${legend(rites.map((r, i) => [conceptLabel('rite', r), VIZ[i]]))}
    <figure class="viz-fig">${flowSvg}</figure>
    ${tableView('Rite at founding by orientation by 1870', ['Rite at founding', ...ors.map((o) => conceptLabel('orientation', o)), 'Total'], rites.map((r) => [conceptLabel('rite', r), ...ors.map((o) => String(data.congregation.filter((c) => c.rite === r && c.orientation === o).length)), String(data.congregation.filter((c) => c.rite === r).length)]))}
  </section>

  <section id="decades" class="viz-block" aria-labelledby="dec-h">
    <h2 id="dec-h">Congregations founded per decade</h2>
    <p class="section-note">Foundings recorded in Kehillot, by region. ${(() => { const n4050 = dec.filter((x) => x.d === '1840s' || x.d === '1850s').reduce((a, x) => a + REG.reduce((b, r) => b + x.by[r], 0), 0); return `${n4050} of the ${data.congregation.length} congregations were founded in the 1840s and 1850s, the decades of heaviest Central European immigration.`; })()}</p>
    ${legend(REG.map((r, i) => [r, VIZ[i]]))}
    <figure class="viz-fig">${decSvg}</figure>
    ${tableView('Congregations founded per decade by region', ['Decade', ...REG, 'Total'], dec.map((x) => [x.d, ...REG.map((r) => String(x.by[r])), String(REG.reduce((a, r) => a + x.by[r], 0))]))}
  </section>

  <section id="tenures" class="viz-block" aria-labelledby="ten-h">
    <h2 id="ten-h">Clergy tenures</h2>
    <p class="section-note">Each bar is one clergyman's service at one congregation, grouped by congregation. Pale dashed bars have no recorded end date and run to the person's death or to 1900. The shaded band marks ${Y0}–${Y1}. <a href="../maps/clergy/">Map their journeys between pulpits →</a></p>
    <figure class="viz-fig">${tenSvg}</figure>
    <h3>Clergy documented in survey returns</h3><p>These are dated role reports, not established tenure ranges. Uncertain name readings remain flagged on the linked person records.</p>
    ${tableView('Clergy role observations', ['Person','Role','Organization','Reported date','Source return'], data.person.filter(p=>clergyTitles(p).length).flatMap(p=>p.roles.filter(r=>r.survey).map(r=>[link('../','person',p.id,p.name),esc(r.role),link('../',typeOfOrg(r.org),r.org,nameOf(typeOfOrg(r.org),r.org)),esc(r.documented),`<a href="../surveys/${r.survey}/">${esc(r.locator)}</a>`])))}
    ${tableView('Clergy tenures', ['Person', 'Role', 'Congregation', 'Years'], tenures.map((t) => [esc(t.p.name), esc(t.r.role), esc(`${t.c.name}, ${index.place.get(t.c.place).name}`), `${t.r.start}–${t.r.end || ''}`]))}
  </section>

  <section id="subs" class="viz-block" aria-labelledby="subs-h">
    <h2 id="subs-h">Subscriptions recorded per year</h2>
    <p class="section-note">Counts of subscriptions in each paper's printed lists, from the deposited datasets. They show how often lists were printed and transcribed as much as how many people subscribed; gaps are years with no list. <a href="../subscribers/">Map the subscribers →</a></p>
    ${legend(papers.map((p, i) => [nameOf('periodical', p), VIZ[i]]))}
    <figure class="viz-fig">${subSvg}</figure>
    ${tableView('Subscriptions per year', ['Year', ...papers.map((p) => nameOf('periodical', p))], Array.from({ length: SY1 - SY0 + 1 }, (_, i) => SY0 + i).map((yv) => [String(yv), ...papers.map((p) => String(perYear[p][yv] || ''))]))}
  </section>
  <div id="viz-tip" class="viz-tip" role="tooltip" hidden></div>
</div>`;
  await out('visualizations/index.html', layout({ rel: '../', title: 'Networks & charts', canonical: `${BASE}visualizations/`, current: 'visualizations/',
    description: 'Network diagram of people and institutions, and charts of congregational change, clergy tenures and newspaper subscriptions in Jewish America, 1840–1870.',
    body, scripts: ['assets/vendor/d3/d3.min.js', viewExport, 'assets/js/viz.js'] }));
}


// ───────────────────────── contributors ─────────────────────────
{
  const people = new Map();
  for (const [type, rows] of Object.entries(data)) for (const r of rows) for (const c of r.contributors || []) {
    const k = c.github || c.name;
    if (!people.has(k)) people.set(k, { ...c, records: [] });
    const p = people.get(k);
    if (!p.name && c.name) p.name = c.name;
    if (!p.orcid && c.orcid) p.orcid = c.orcid;
    p.records.push({ type, r });
  }
  const list = [...people.values()].sort((a, b) => b.records.length - a.records.length || String(a.name || a.github).localeCompare(String(b.name || b.github)));
  await out('contributors/index.html', layout({ rel: '../', title: 'Contributors', canonical: `${BASE}contributors/`, current: 'about/',
    description: 'People who have contributed records to Kehillot.',
    jsonld: list.length ? { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Kehillot contributors', itemListElement: list.map((c, i) => ({ '@type': 'ListItem', position: i + 1, item: strip({ '@type': 'Person', name: c.name || `@${c.github}`, sameAs: c.orcid ? `https://orcid.org/${c.orcid}` : undefined, url: c.github ? `https://github.com/${c.github}` : undefined }) })) } : undefined,
    body: `<div class="wrap prose-wide"><h1>Contributors</h1>
  <p class="lede">Kehillot grows through suggestions from researchers, librarians, genealogists, students and descendants. Everyone whose suggestion becomes a record is credited here and on the record itself.</p>
  ${list.length ? `<ul class="contributors">${list.map((c) => `<li><h2>${c.github ? `<a href="https://github.com/${esc(c.github)}">` : ''}${esc(c.name || '@' + c.github)}${c.github ? '</a>' : ''}${c.orcid ? ` <a class="orcid" href="https://orcid.org/${esc(c.orcid)}" title="ORCID iD">iD</a>` : ''} <span class="muted">${c.records.length} record${c.records.length === 1 ? '' : 's'}</span></h2>
    ${ul(c.records.map(({ type, r }) => `${link('../', type, r.id, type === 'source' ? r.title : r.name)} <span class="muted">${TYPE_INFO[type].label}</span>`))}</li>`).join('')}</ul>`
    : '<p>No contributed records yet. The first could be yours.</p>'}
  <p><a class="btn" href="../about/#contribute">How to contribute</a></p></div>` }));
}

await out('identifiers/index.html',layout({rel:'../',title:'Persistent identifiers',canonical:`${BASE}identifiers/`,current:'datasets/',description:'Identifier allocation, historical identity and URI preservation in Kehillot.',body:`<article class="wrap prose-wide"><h1>Persistent identifiers</h1><p>Kehillot distinguishes the historical entity, the human-readable profile and its machine-readable representation. Existing hash identifiers are retained as legacy references. New opaque identifiers are allocated once, never renumbered or reused. Subscriber identifiers are anchored to the publication and source UUID; they describe provisional identities, not reconciled people.</p><h2>Changes to records</h2><p>Correct labels in place. Do not infer identity from a shared name. When records are merged, split or retired, retain the old registry entry, record the reason and a reviewed replacement where applicable. Split records must not be asserted equivalent to every successor. The retired identifier continues to resolve to a status page.</p><h2>Use the registry</h2><p><a href="../data/identifier-registry.csv" download>CSV crosswalk</a> · <a href="../data/identifier-registry.jsonld" download>JSON-LD equivalences</a> · <a href="../contribute/">Propose an identity correction</a></p><p>To add curated records, run <code>npm run identifiers</code> before committing their data. Review the registry diff and run <code>npm run build</code> and <code>npm run test:research</code>.</p></article>`}));
await out('robots.txt', `User-agent: *\nAllow: /\nSitemap: ${BASE}sitemap.xml\n`);
for (const [href, [description, coverage]] of Object.entries(resourceDetails)) {
  if (!resourceItems.has(href)) resourceItems.set(href,{title:href.split('/').filter(Boolean).at(-1).replace(/-/g,' ')});
  Object.assign(resourceItems.get(href), {description, coverage});
}
// Automatically generated from the first-parent history of the deployed branch.
const changes = getChangelog();
const changelogGroups = Map.groupBy
  ? Map.groupBy(changes, c => c.date.slice(0, 7))
  : changes.reduce((m,c) => m.set(c.date.slice(0,7), [...(m.get(c.date.slice(0,7)) || []), c]), new Map());
const monthName = (ym) => {
  const [year, month] = ym.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(Date.UTC(year,month-1,1)));
};
await out('changelog/index.html', layout({rel:'../',title:'What’s New',canonical:`${BASE}changelog/`,current:'changelog/',
  description:'Dated updates to Kehillot generated automatically from the GitHub history of the published site.',
  body:`<div class="wrap prose-wide"><header class="page-head"><h1>What’s New</h1>
  <p class="lede">Recent changes to Kehillot’s maps, historical records, sources, and research tools.</p>
  <p class="small muted">This log is generated automatically from the published branch’s Git commit history when the site builds. Entries reflect developers’ commit descriptions, not independently reviewed release notes; routine maintenance or technical changes may appear. Only updates that have reached the published branch are included.</p></header>
  ${changes.length ? [...changelogGroups].map(([month,entries]) => `<section aria-label="${esc(monthName(month))}"><h2>${esc(monthName(month))}</h2><ol class="resource-list">${entries.map(c => `<li><p class="small muted"><time datetime="${esc(c.date)}">${esc(c.date)}</time> · ${esc(c.category)}</p><h3>${esc(c.subject)}</h3><p class="small"><a href="https://github.com/judaicadh/kehillot/commit/${c.sha}" rel="noopener noreferrer">View change on GitHub</a></p></li>`).join('')}</ol></section>`).join('') : '<p>The build did not include Git history. See <a href="https://github.com/judaicadh/kehillot/commits/main">the project’s GitHub history</a> for recent changes.</p>'}
  <p><a href="https://github.com/judaicadh/kehillot/commits/main">Browse complete Git history</a> · <a href="../contribute/">Suggest a correction or improvement</a></p></div>`}));

// Grouped in the same order as the header, so the index reads like the site.
const RESOURCE_ORDER = ['Communities', 'People', 'Institutions', 'Maps', 'Sources', 'Research tools', 'Open data', 'Project resources'];
const resourceGroupsInOrder = [...new Set([...resourceItems.values()].map(item => item.group || 'Other resources'))]
  .sort((a, b) => (RESOURCE_ORDER.indexOf(a) + 1 || 99) - (RESOURCE_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
await out('resources/index.html', layout({rel:'../', title:'Site index', canonical:`${BASE}resources/`, current:'resources/', scripts:[viewExport, 'assets/js/profile-directory.js'],
  body:`<div class="wrap"><header class="page-head"><h1>Site index</h1><p>Every page, map, tool, and dataset on Kehillot.</p></header>
  <div id="profile-filter" class="resource-filter" hidden><label for="profile-search">Filter the index</label>
  <input id="profile-search" type="search" placeholder="For example: clergy, newspapers, education"><label for="resource-group">Area</label><select id="resource-group"><option value="">All areas</option>${resourceGroupsInOrder.map(group=>`<option>${esc(group)}</option>`).join('')}</select><p id="profile-count" role="status"></p></div>
  <div id="profile-entries">${resourceGroupsInOrder.map(group => `<section data-group-section><h2>${esc(group)}</h2><ul class="resource-list">${[...resourceItems].filter(([,item]) => (item.group || 'Other resources') === group).sort(([,a],[,b]) => a.title.localeCompare(b.title)).map(([href,item]) =>
    `<li data-resource-group="${esc(group)}"><h3><a href="../${esc(href)}">${esc(item.title)}</a></h3>${item.description ? `<p>${esc(item.description)}</p>` : ''}${item.coverage ? `<p class="small">${esc(item.coverage)}</p>` : ''}</li>`).join('')}</ul></section>`).join('')}</div>
  <details class="page-downloads"><summary>Download this index</summary><p>${exportButton('profile-selection', 'Matching entries (JSON)')}</p></details></div>`}));
const htmlPages = written.filter((f) => f.endsWith('index.html'));
await out('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${htmlPages
  .map((f) => `  <url><loc>${BASE}${f.replace(/index\.html$/, '')}</loc><lastmod>${BUILD_DATE}</lastmod></url>`).join('\n')}\n</urlset>\n`);

console.log(`✓ Built ${written.length} files into dist/ (${graph.length} entities, ${triples.length} triples) with base ${BASE}`);
