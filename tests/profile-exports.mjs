import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const manifest = await json('dist/data/export-manifest.json');
const graph = (await json('dist/data/subscriber-profiles.jsonld'))['@graph'];
const base = manifest.dataset.replace(/datasets\/#dataset$/, '');
const byUri = new Map(graph.map(entry => [entry['@id'], entry]));
assert.equal(byUri.size, graph.length);

let entries = 0;
for (const file of await readdir('data/readership')) {
  const paper = file.replace(/\.json$/, '');
  const source = manifest.subscriberSources.find(source => source.paper === paper);
  const readership = await json(`data/readership/${file}`);
  const rows = readership.subs.filter(([name,,,kind]) => kind === 'I' && name?.trim());
  entries += rows.length;
  for (const [name,,year,,uuid] of rows) {
    const path = `person/subscriber-${paper}-${uuid}/`;
    const entry = byUri.get(base + path + '#this');
    assert.equal(entry?.name, name);
    assert.equal(entry['@type'], 'Person');
    assert.equal(entry.subjectOf['@type'], 'CreativeWork');
    assert.equal(entry.subjectOf.isBasedOn['@id'], source.doi);
    assert.equal(entry.subjectOf.temporalCoverage, year ? String(year) : undefined);
    assert.equal(entry.sameAs, undefined);
  }
  const path = `person/subscriber-${paper}-${rows[0][4]}/`;
  const page = await json(`dist/${path}index.jsonld`);
  assert.equal(page['@id'], base + path + '#this');
  assert.match(await readFile(`dist/${path}index.html`, 'utf8'), /Download this profile/);
}
assert.equal(graph.length, entries);
for (const file of manifest.files) {
  const data = await readFile(`dist/data/${file.file}`);
  assert.equal(file.bytes, data.length);
  assert.equal(file.sha256, createHash('sha256').update(data).digest('hex'));
}
console.log(`Verified ${entries} source entries and ${manifest.files.length} export checksums.`);

const catalog = await json('dist/data/catalog.jsonld');
for (const child of catalog['schema:hasPart']) {
  const route = child['@id'].slice(base.length).replace('#dataset', '');
  const dataset = await json(`dist/${route}index.jsonld`);
  assert.equal(dataset['@id'], child['@id']);
  assert(dataset.distribution.length);
  for (const file of dataset.distribution) assert(manifest.files.some(entry => entry.url === file.contentUrl));
}

const compact = await json('dist/data/site.json');
assert.equal(compact.subscriberPeople.length, entries);
for (const person of compact.subscriberPeople) {
  assert.equal(byUri.get(base + 'person/' + person.id + '/#this').subjectOf.identifier, person.sourceRow);
}
const curated = (await json('dist/data/kehillot.jsonld'))['@graph'];
const roles = curated.flatMap(record => record.memberOf || []).filter(role => role.derivedFrom);
assert(roles.length > 0);
assert.equal(new Set(roles.map(role => role['@id'])).size, roles.length);
for (const role of roles) {
  assert(role.recordedDate);
  assert(role.citation);
  assert(role.sourceLocator);
}
const [profile, hash] = roles[0]['@id'].slice(base.length).split('#');
assert((await readFile(`dist/${profile}index.html`, 'utf8')).includes(`id="${hash}"`));
console.log(`Verified catalogue landing pages, the unified person search index and ${roles.length} citable role observations.`);

const integrated = (await json('dist/data/complete-graph.jsonld'))['@graph'];
const integratedIds = new Set(integrated.map(node => node['@id']));
assert.equal(integratedIds.size, integrated.length);
for (const person of graph) {
  assert(integratedIds.has(person['@id']));
  if (person.subjectOf.spatialCoverage) assert(integratedIds.has(person.subjectOf.spatialCoverage['@id']));
}
const rdf = await readFile('dist/data/complete-graph.nt','utf8');
assert(rdf.includes('<' + graph[0].subjectOf['@id'] + '> <https://schema.org/isBasedOn>'));
const leeser = await readFile('dist/person/isaac-leeser/index.html','utf8');
for (const id of ['this','timeline','places','institutions','publications','h-sources','h-cite']) {
  assert(leeser.includes(`id="${id}"`), `Missing Leeser section ${id}`);
}
const related = (await json('dist/person/isaac-leeser/related.jsonld'))['@graph'];
assert(related.some(node => node['@id'] === base + 'periodical/occident/#this'));
assert(related.some(node => node['@id'] === base + 'place/philadelphia/#this'));
assert(related.some(node => node['@id'] === base + 'source/sussman-1995/#this'));
console.log('Verified the integrated graph and the Isaac Leeser profile and evidence download.');

const surveys = await json('dist/data/survey-transcriptions.json');
for (const source of new Set(surveys.map(survey => survey.source))) {
  const collection = await json(`dist/surveys/collections/${source}/transcriptions.json`);
  assert.equal(collection.source, `${base}source/${source}/#this`);
  const expected = surveys.filter(survey => survey.source === source);
  assert.deepEqual(collection.records.sort((a, b) => a.id.localeCompare(b.id)),
    expected.sort((a, b) => a.id.localeCompare(b.id)));
  const survey = expected[0];
  const transcription = await json(`dist/surveys/${survey.id}/transcription.json`);
  assert.deepEqual(transcription.record, survey);
  assert.equal(transcription.source, collection.source);
}
const localities = (await json('dist/data/readership-places.json')).places;
const locality = localities.find(place => !place.own);
const subscriptions = await json(`dist/city/${locality.cityId}/subscriptions.json`);
for (const [paper, localityKey] of Object.entries(locality.keys)) {
  const publication = subscriptions.publications.find(record => record.periodical.endsWith(`/${paper}/#this`));
  const readership = await json(`data/readership/${paper}.json`);
  const expected = readership.subs.filter(row => row[1] === localityKey);
  assert.equal(publication.sourceLocality, localityKey);
  assert.equal(publication.source, manifest.subscriberSources.find(source => source.paper === paper).doi);
  assert.deepEqual(publication.entries.map(entry => entry.sourceRow).sort(), expected.map(row => row[4]).sort());
}
console.log('Verified collection and record transcriptions plus source-specific locality downloads.');
