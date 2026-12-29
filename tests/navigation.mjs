import assert from 'node:assert/strict';
import {readFile,stat,readdir} from 'node:fs/promises';
import path from 'node:path';
const root=path.resolve('dist');
const read=p=>readFile(path.join(root,p),'utf8');
async function checkLinks(page,markup){
 for(const match of markup.matchAll(/href="([^"]+)"/g)){
  const href=match[1].replaceAll('&amp;','&');
  if(/^(https?:|mailto:|#)/.test(href))continue;
  const target=path.resolve(root,path.dirname(page),decodeURIComponent(href.split(/[?#]/)[0]));
  try {await stat(target);}catch {assert.fail(`${page} links to missing ${href}`);}
 }
}
const map=await read('maps/all/index.html');
assert.match(map,/value="board-sources"(?! checked)/);
assert.doesNotMatch(map,/value="board-sources" checked/);
assert.match(map,/Explore the sources|Board source observations are an optional evidence layer/);
const directory=await read('maps/index.html');
for(const label of ['Explore a city','Follow congregations over time','Map people and institutions','Explore the sources'])assert(directory.includes(label));
await checkLinks('maps/index.html',directory);
for(const type of ['congregation','institution','person','place','source']){
 for(const id of await readdir(path.join(root,type))){
  const page=`${type}/${id}/index.html`, html=await read(page);
  const nav=html.match(/<nav class="record-actions"[\s\S]*?<\/nav>/)?.[0];
  assert(nav,`No navigation: ${page}`);await checkLinks(page,nav);
  assert(nav.includes('Suggest a correction'));
 }
}
for(const id of await readdir(path.join(root,'surveys/collections'))){
 const page=`surveys/collections/${id}/index.html`;await checkLinks(page,await read(page));
}
console.log('Verified record navigation routes, collection hubs, map directory and default evidence separation.');
const places=JSON.parse(await readFile('data/places.json','utf8'));
const guides=await read('cities/index.html');
const site=JSON.parse(await read('data/site.json'));
for(const place of places){
 assert(site.cityGuides.includes(place.id),`No guide registered for ${place.id}`);
 await stat(path.join(root,'city',place.id,'index.html'));
 assert(guides.includes(`class="city-card" href="../city/${place.id}/"`),`No directory card for ${place.id}`);
}
console.log(`Verified guide pages and visible directory cards for all ${places.length} curated places.`);
const subscriberPlaces=JSON.parse(await read('data/readership-places.json')).places;
for(const place of subscriberPlaces.filter(p=>!p.own && !places.some(c=>c.subscriberLocality===p.k))){
 assert(guides.includes(`../city/${place.cityId}/`),`Missing subscriber locality ${place.cityId}`);
 await stat(path.join(root,'city',place.cityId,'index.html'));
}
const ads=JSON.parse(await readFile('data/advertisements.json','utf8'));
for(const ad of ads.filter(a=>!a.place && !a.locality)){
 assert(guides.includes(`../place-references/${ad.id}/`));
 await checkLinks(`place-references/${ad.id}/index.html`,await read(`place-references/${ad.id}/index.html`));
}
const mentions=JSON.parse(await readFile('data/community-mentions.json','utf8'));
for(const mention of mentions.filter(m=>m.guide))assert((await read(`city/${mention.guide}/index.html`)).includes(`surveys/${mention.survey}/`));
assert(guides.indexOf('id="all-places"')<guides.indexOf('class="city-cards"'));
console.log('Verified subscriber localities, unresolved references, and survey-to-guide links.');

const home = await read('index.html');
const primary = home.match(/<nav id="primary-nav"[\s\S]*?<\/nav>/)[0];
assert.deepEqual([...primary.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(match => match[1]),
 ['Communities', 'People', 'Institutions', 'Maps', 'Sources &amp; data', 'About']);
assert.match(home, /class="brand" href="\.\/" aria-current="page"/);
assert.match(home, /<form class="header-search" role="search" action="database\/"><label for="site-search"[^>]*>[^<]+<\/label><input id="site-search" type="search" name="q"/);
// Every page sits under exactly one menu item, so visitors arriving deep in the site see where they are.
for (const [page, label] of [['network/index.html','Sources &amp; data'],['datasets/index.html','Sources &amp; data'],['atlas/index.html','Maps'],['contribute/index.html','About']]) {
 const markup = (await read(page)).match(/<nav id="primary-nav"[\s\S]*?<\/nav>/)[0];
 assert.match(markup, new RegExp(`aria-current="(?:page|true)">${label}<`), `${page} should highlight ${label}`);
}
assert.doesNotMatch(await read('person/isaac-leeser/index.html'), /<nav class="section-nav wrap"/);
for (const page of ['index.html','sources/index.html','research-tools/index.html','resources/index.html']) {
 await checkLinks(page,await read(page));
}
console.log('Verified the research destinations, global search, and resource directory links.');

const people = await read('people/index.html');
assert.doesNotMatch(people, /<nav class="section-nav wrap" aria-label="People"/);
assert.match(people, /<form [^>]*action="\.\.\/database\/"/);
assert.match(people, /name="type" value="people"/);
assert.match(people, /id="subscriber-profiles"/);
const curatedPeople = JSON.parse(await readFile(new URL('../data/people.json', import.meta.url)));
const peopleIndex = people.match(/<section id="person-records"[\s\S]*?<section id="subscriber-profiles"/)[0];
for (const {id} of curatedPeople) assert(peopleIndex.includes(`href="../person/${id}/"`), `Missing from the people index: ${id}`);
for (const [, letter] of peopleIndex.matchAll(/href="#people-([^"]+)"/g)) assert(peopleIndex.includes(`<h3 id="people-${letter}"`));
await checkLinks('people/index.html', people);
console.log('Verified the People search entry and retained browsing links.');

assert.match(home,/Follow the connections/);
assert.match(home,/For researchers/);
for (const hub of ['cities/','people/','institutions/','maps/']) assert.match(home, new RegExp(`<ul class="door-list">[\\s\\S]*href="${hub}"`), `Home is missing the ${hub} door`);
assert.match(home,/Complete site directory/);
assert.match(await read('visualizations/index.html'),/id="growth"/);
const guide=await read('city/philadelphia/index.html');
assert.match(guide,/id="community-evidence"/);
assert.match(guide,/Community research shortcuts/);
assert.match(guide,/Download guide data/);
const guideNav = guide.match(/<nav class="community-nav"[\s\S]*?<\/nav>/)[0];
for (const [, fragment] of guideNav.matchAll(/href="#([^"]+)"/g)) assert(guide.includes(`id="${fragment}"`));
assert.match(guideNav, /Newspaper subscriptions/);
const sonora = await read('city/sonora/index.html');
assert.match(sonora, /href="#local-map">Map &amp; city journey <span class="tab-count">\(1\)</);
for (const {id} of places) {
 const page = await read(`city/${id}/index.html`), nav = page.match(/<nav class="community-nav"[\s\S]*?<\/nav>/)[0];
 const mapped = (page.match(/<li class="entry"/g) || []).length;
 assert(nav.includes(`Map &amp; city journey <span class="tab-count">(${mapped})</span>`), `Wrong map count for ${id}`);
 for (const [, fragment] of nav.matchAll(/href="#([^"]+)"/g)) assert(page.includes(`id="${fragment}"`), `${id} has no #${fragment}`);
 assert.equal((page.match(/class="city-panel/g) || []).length, (nav.match(/<li>/g) || []).length, `Tabs and panels differ for ${id}`);
 assert.equal((page.match(/name="year-mode"/g) || []).length, 2);
}
const boston = await read('city/boston/index.html');
assert.match(boston, /href="#h-surveys">Board reports/);
assert.match(boston, /href="\.\.\/\.\.\/surveys\/boston-ohabei-shalom-return-1860\/"/);
const occident = await read('periodical/occident/index.html');
const subscriberTable = occident.match(/<table class="mini readers-top"[\s\S]*?<\/table>/)[0];
assert.match(subscriberTable, /href="\.\.\/\.\.\/city\/[^\"]+"/);
await checkLinks('periodical/occident/index.html', subscriberTable);
const connectionIndex = JSON.parse(await read('data/connections.json'));
for (const [page, related, report] of [
 ['person/isaac-leeser/index.html', '../../congregation/mikveh-israel-phl/'],
 ['periodical/occident/index.html', '../../person/isaac-leeser/'],
 ['congregation/ohabei-shalom-bos/index.html', '../../city/boston/', '../../surveys/boston-ohabei-shalom-return-1860/'],
]) {
 const markup = await read(page);
 const connections = markup.match(/<section class="cx" id="connections"[\s\S]*?<p class="cx-foot">[\s\S]*?<\/section>/)[0];
 await checkLinks(page, connections);
 assert(connections.includes(`href="${related}"`));
 const aside = markup.match(/<aside class="record-connections"[\s\S]*?<\/aside>/)[0];
 await checkLinks(page, aside);
 if (report) assert(aside.includes(`href="${report}"`));
 for (const block of [connections, aside]) {
  const params = new URLSearchParams(block.match(/network\/#([^"]+)/)[1].replaceAll('&amp;', '&'));
  assert(connectionIndex.nodes.some(node => node[0] === params.get('node')));
 }
}
console.log('Verified shortcuts and direct links between people, congregations, periodicals, and historical reports.');

for(const hub of ['cities','people','institutions','maps','sources','research-tools','datasets']){
 const page=hub+'/index.html', markup=await read(page);
 // The People page has its own search, so it leaves out the shared header search.
 if(hub==='people')assert.equal(markup.match(/type="search"/g).length,1,'People should have one search box');
 else assert.match(markup,/class="header-search"/);
 assert.doesNotMatch(markup,/<nav class="section-nav wrap"/,hub+' repeats the primary navigation');
 await checkLinks(page,markup);
}
const resources=await read('resources/index.html');
assert.match(resources,/id="resource-group"/);
for(const id of ['clergy','cemeteries','businesses','bookstores','education','board-sources']) {
  assert.match(resources, new RegExp(`<li data-resource-group="Maps">(?:(?!</li>).)*href="../maps/${id}/"`), `Missing map in Maps resources: ${id}`);
}
const institutions=await read('institutions/index.html');
assert.match(institutions,/name="type" value="institutions"/);
assert.match(institutions,/<summary>Browse all congregations A–Z<\/summary>/);
console.log('Verified consistent research hubs, directory discovery and search shortcuts.');

const atlas = await read('atlas/index.html');
for (const id of ['atlas-year', 'atlas-year-prev', 'atlas-year-next', 'play', 'year']) {
  assert.match(atlas, new RegExp(`id="${id}"[^>]* disabled`), `${id} must wait for atlas data`);
}
assert.match(atlas, /href="#year=1878" id="atlas-report-year"/);
const fair = await read('datasets/fair/index.html');
await checkLinks('datasets/fair/index.html', fair);
assert.match(fair, /A2 · Metadata after withdrawal/);
assert.match(fair, /R1\.2 · Provenance and reproducible citation/);
