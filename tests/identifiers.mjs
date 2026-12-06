import assert from 'node:assert/strict';
import {readFile,stat} from 'node:fs/promises';
const json=async p=>JSON.parse(await readFile(p,'utf8'));
const cfg=await json('site.config.json');
const base=cfg.baseUrl.replace(/\/?$/,'/');
const registry=await json('data/identifier-registry.json');
const manifest=await json('dist/data/export-manifest.json');
const crosswalk=(await json('dist/data/identifier-registry.jsonld'))['@graph'];
const byId=new Map(crosswalk.map(r=>[r['@id'],r]));
assert.equal(byId.size,crosswalk.length,'Identifier URI collision');
const paths={advertisedLocation:'advertised-location'};
for(const [type,entries] of Object.entries(registry.entities)){
 const ids=new Set();
 for(const [slug,entry] of Object.entries(entries)){
  assert(!ids.has(entry.id),'Reused identifier '+type+'/'+entry.id); ids.add(entry.id);
  const route='id/'+(paths[type]||type)+'/'+entry.id+'/';
  const uri=base+route;
  const match=byId.get(uri);
  assert(match,'Missing identifier crosswalk '+uri);
  const old=base+(paths[type]||type)+'/'+slug+'/#this';
  assert.equal(match.sameAs,old);
  await stat('dist/'+route+'index.html');
  const ld=await json('dist/'+route+'index.jsonld');
  assert.equal(ld['@id'],uri);
  assert(ld.sameAs.includes(old));
 }
}
assert(manifest.files.some(f=>f.file==='identifier-registry.csv'));
assert(manifest.files.some(f=>f.file==='identifier-registry.jsonld'));
console.log('Verified '+byId.size+' persistent identifier mappings and their representations.');
