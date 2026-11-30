import assert from 'node:assert/strict';
import { crosswalk } from '../scripts/lists-explorer.mjs';

const local = {
  place: new Map([['philadelphia', {}], ['ambiguous-a', {}], ['ambiguous-b', {}]]),
  person: new Map([['leeser', {}]]),
  periodical: new Map([['occident', {}]]),
};
const wikidata = {
  place: { philadelphia: 'Q1345', 'ambiguous-a': 'Q2', 'ambiguous-b': 'Q2' },
  person: { leeser: 'Q1673417' },
};
const reviewed = [{ type: 'periodical', id: 'occident', upstreamType: 'source', upstreamId: 'occident' }];
const tables = {
  place: [{ id: 'phila', name: 'Philadelphia', authority: 'https://www.wikidata.org/wiki/Q1345' },
    { id: 'ambiguous', name: 'Ambiguous', authority: 'Q2' }],
  person: [{ id: 'old-leeser', name: 'Rev. Leeser', merged_into: 'isaac', authorities: 'Q1673417' },
    { id: 'isaac', name: 'Isaac Leeser' }],
  organization: [],
  source: [{ id: 'occident', title: 'The Occident' }],
  list: [{ id: 'a-list', title: 'A list', date: '1843-07', source_id: 'occident', list_type: 'subscription' },
    { id: 'other-century', date: '1902', source_id: 'occident' }],
  entry: [{ id: 'entry-1', list_id: 'a-list', name_as_printed: 'Rev. Leeser', entity_id: 'old-leeser',
    place_id: 'phila', role: 'subscriber', certainty: 'probable' },
    { id: 'outside', list_id: 'other-century', entity_id: 'old-leeser', place_id: 'phila' }],
  role: [],
};

const result = crosswalk(tables, 'first', local, wikidata, reviewed, [1840, 1870]);
assert.deepEqual(result.lists.map(list => list.id), ['a-list']);
assert.deepEqual(result.records.map(record => record.id), ['occident', 'leeser', 'philadelphia']);
const [, person, place] = result.records;
assert.equal(person.upstreamId, 'isaac');
assert.equal(person.evidence[0].relation, 'named-entry');
assert.equal(place.evidence[0].relation, 'entry-place');
assert.match(person.evidence[0].entry.url, /lists\/a-list\/#entry-1$/);
assert.equal(person.evidence[0].entry.certainty, 'probable');

const updated = structuredClone(tables);
updated.entry[0].name_as_printed = 'Isaac Leeser';
updated.entry[0].place_id = 'ambiguous';
const fresh = crosswalk(updated, 'second', local, wikidata, reviewed, [1840, 1870]);
assert.equal(fresh.source.revision, 'second');
assert.equal(fresh.records[1].evidence[0].entry.nameAsPrinted, 'Isaac Leeser');
assert.equal(fresh.records[2].evidence.length, 0);

console.log('Verified Lists Explorer authority and reviewed joins, merge redirects, entry provenance, date scope, and updated observations.');
