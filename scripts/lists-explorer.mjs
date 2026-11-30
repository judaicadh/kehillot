import { execFileSync } from 'node:child_process';
import { parseCSV } from './csv.mjs';

export const REPOSITORY = 'https://github.com/judaicadh/listsexplorer';
export const SITE = 'https://judaicadh.github.io/listsexplorer/';
const paths = {
  list: 'lists', source: 'sources', place: 'places', person: 'people', organization: 'organizations',
};
const compatible = {
  place: ['place'], person: ['person'], organization: ['congregation', 'institution'], source: ['periodical'],
};
const fields = {
  list: 'id title date list_type source_id place_id organizer_id citation pages status',
  source: 'id title',
  place: 'id name authority',
  person: 'id name authorities merged_into',
  organization: 'id name authorities merged_into',
  entry: 'id list_id name_as_printed entity_id place_as_printed place_id role amount currency quantity agent_id certainty note',
  role: 'list_id entity_id role name_as_printed note',
};

function readTable(checkout, revision, type) {
  const table = type === 'entry' ? 'entries' : paths[type] || 'roles';
  const file = 'data/' + table + '.csv';
  const text = execFileSync('git', ['-C', checkout, 'show', revision + ':' + file], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  });
  const [header = [], ...rows] = parseCSV(text.replace(/^\uFEFF/, ''));
  for (const name of fields[type].split(' ')) {
    if (!header.includes(name)) throw new Error(file + ': missing column ' + name);
  }
  return rows.filter(row => row.some(cell => cell.trim())).map(row => {
    if (row.length !== header.length) throw new Error(file + ': unexpected column count');
    return Object.fromEntries(header.map((name, i) => [name, row[i].trim()]));
  });
}

function indexRows(rows, type) {
  const index = new Map();
  for (const row of rows) {
    if (!row.id || index.has(row.id)) throw new Error('Lists Explorer ' + type + ': invalid or duplicate ID ' + row.id);
    index.set(row.id, row);
  }
  return index;
}

const recordUrl = (type, id) => SITE + paths[type] + '/' + encodeURIComponent(id) + '/';
const qids = (authorities = '') => authorities.split('|').flatMap(authority => {
  const match = /^(?:https?:\/\/(?:www\.)?wikidata\.org\/(?:wiki|entity)\/)?(Q[1-9]\d*)\/?$/.exec(authority.trim());
  return match ? [match[1]] : [];
});

function canonical(row, index) {
  const seen = new Set();
  while (row.merged_into) {
    if (seen.has(row.id) || !index.has(row.merged_into)) {
      throw new Error('Lists Explorer: invalid profile merge at ' + row.id);
    }
    seen.add(row.id);
    row = index.get(row.merged_into);
  }
  return row;
}

function inPeriod(date, [start, end]) {
  const [from, to] = date.split('/');
  const first = /^(\d{4})/.exec(from);
  const last = /^(\d{4})/.exec(to || from);
  if (first && last) return Number(first[1]) <= end && Number(last[1]) >= start;
  const decade = /^(\d{3})X$/.exec(date);
  return decade ? Number(decade[1]) * 10 <= end && Number(decade[1]) * 10 + 9 >= start : false;
}

export function crosswalk(tables, revision, local, wikidata, reviewed, years) {
  const upstream = Object.fromEntries(
    Object.keys(paths).map(type => [type, indexRows(tables[type], type)]),
  );
  indexRows(tables.entry, 'entry');
  const entity = new Map();
  for (const type of ['person', 'organization']) {
    for (const row of tables[type]) {
      if (entity.has(row.id)) throw new Error('Lists Explorer: ambiguous entity ID ' + row.id);
      entity.set(row.id, [type, canonical(row, upstream[type]).id]);
    }
  }

  const matches = new Map();
  const usedTargets = new Set();
  function match(type, id, upstreamType, row, method, wikidataId) {
    const key = upstreamType + '/' + row.id;
    const target = type + '/' + id;
    if (matches.has(key) || usedTargets.has(target)) throw new Error('Duplicate Lists Explorer crosswalk: ' + key + ' → ' + target);
    usedTargets.add(target);
    matches.set(key, {
      type, id, upstreamType, upstreamId: row.id, name: row.name || row.title,
      url: recordUrl(upstreamType, row.id), method, ...(wikidataId ? { wikidataId } : {}),
    });
  }
  for (const { type, id, upstreamType, upstreamId } of reviewed) {
    const row = upstream[upstreamType]?.get(upstreamId);
    if (!compatible[upstreamType]?.includes(type) || !local[type]?.has(id)) {
      throw new Error('Invalid reviewed Lists Explorer crosswalk: ' + upstreamType + '/' + upstreamId + ' → ' + type + '/' + id);
    }
    if (!row) {
      console.warn('Lists Explorer: reviewed upstream ID is unavailable: ' + upstreamType + '/' + upstreamId);
      continue;
    }
    match(type, id, upstreamType, canonical(row, upstream[upstreamType]), 'reviewed');
  }

  // Use only unambiguous authority matches in both catalogues.
  for (const upstreamType of ['place', 'person', 'organization']) {
    const localByQid = new Map();
    for (const type of compatible[upstreamType]) {
      for (const [id, qid] of Object.entries(wikidata[type] || {})) {
        const records = localByQid.get(qid) || [];
        records.push({ type, id });
        localByQid.set(qid, records);
      }
    }
    const candidates = new Map();
    const upstreamByQid = new Map();
    for (const row of tables[upstreamType]) {
      const id = canonical(row, upstream[upstreamType]).id;
      for (const qid of qids(row.authority || row.authorities)) {
        const records = upstreamByQid.get(qid) || new Set();
        records.add(id);
        upstreamByQid.set(qid, records);
        const targets = localByQid.get(qid);
        if (targets?.length !== 1) continue;
        const [target] = targets;
        const byTarget = candidates.get(id) || new Map();
        byTarget.set(target.type + '/' + target.id, { ...target, qid });
        candidates.set(id, byTarget);
      }
    }
    for (const [id, targets] of candidates) {
      if (targets.size !== 1 || matches.has(upstreamType + '/' + id)) continue;
      const [[key, { type, id: targetId, qid }]] = targets;
      if (upstreamByQid.get(qid).size === 1 && !usedTargets.has(key)) {
        match(type, targetId, upstreamType, upstream[upstreamType].get(id), 'wikidata', qid);
      }
    }
  }

  const lists = new Map();
  const evidence = new Map();
  function connect(list, type, id, relation, entry) {
    if (!type || !id) return;
    const mapped = matches.get(type + '/' + id);
    if (!mapped) return;
    const key = mapped.type + '/' + mapped.id;
    const links = evidence.get(key) || [];
    links.push({ listId: list.id, relation, ...(entry ? { entry } : {}) });
    evidence.set(key, links);
    lists.set(list.id, list);
  }
  const eligible = new Map();
  for (const row of tables.list) {
    if (!inPeriod(row.date, years)) continue;
    const source = upstream.source.get(row.source_id);
    if (!source) throw new Error('Lists Explorer list ' + row.id + ': unknown source ' + row.source_id);
    const list = {
      id: row.id, title: row.title, date: row.date, listType: row.list_type,
      citation: row.citation, pages: row.pages, status: row.status, url: recordUrl('list', row.id),
      source: { id: source.id, title: source.title, url: recordUrl('source', source.id) },
    };
    eligible.set(row.id, list);
    connect(list, 'source', source.id, 'publication');
    connect(list, 'place', row.place_id, 'list-place');
    const organizer = entity.get(row.organizer_id);
    if (organizer) connect(list, ...organizer, 'organizer');
  }
  for (const row of tables.entry) {
    const list = eligible.get(row.list_id);
    if (!list) continue;
    const entry = {
      id: row.id, url: list.url + '#' + encodeURIComponent(row.id), nameAsPrinted: row.name_as_printed,
      placeAsPrinted: row.place_as_printed, role: row.role, certainty: row.certainty,
      amount: row.amount, currency: row.currency, quantity: row.quantity, note: row.note,
    };
    const [type, id] = entity.get(row.entity_id) || [];
    const [agentType, agentId] = entity.get(row.agent_id) || [];
    connect(list, type, id, 'named-entry', entry);
    connect(list, 'place', row.place_id, 'entry-place', entry);
    if (agentId) connect(list, agentType, agentId, 'intermediary', entry);
  }
  for (const row of tables.role) {
    const list = eligible.get(row.list_id);
    const linked = entity.get(row.entity_id);
    if (list && linked) {
      connect(list, ...linked, 'credited-role', {
        url: list.url, nameAsPrinted: row.name_as_printed, role: row.role, note: row.note,
      });
    }
  }

  return {
    schemaVersion: 1, source: { name: 'Lists Explorer', url: SITE, revision, revisionUrl: REPOSITORY + '/commit/' + revision },
    years, records: [...matches.values()].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))
      .map(record => ({ ...record, evidence: evidence.get(record.type + '/' + record.id) || [] })),
    lists: [...lists.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
  };
}

export function loadListsExplorer(checkout, local, wikidata, reviewed, years) {
  const revision = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tables = Object.fromEntries(Object.keys(fields).map(type => [type, readTable(checkout, revision, type)]));
  return crosswalk(tables, revision, local, wikidata, reviewed, years);
}
