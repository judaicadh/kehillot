// Allocate new identifiers without changing previously allocated numbers.
// Run explicitly after adding curated records; commit the registry with the data.
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const root = new URL('../',import.meta.url);
const files={place:'places',congregation:'congregations',person:'people',institution:'organizations',periodical:'periodicals',cemetery:'cemeteries',site:'sites',event:'events',source:'sources',advertisement:'advertisements',advertisedLocation:'advertised-locations'};
const read=async p=>JSON.parse(await readFile(new URL(p,root),'utf8'));
const registry=await read('data/identifier-registry.json');
let added=0;
for(const [type,file] of Object.entries(files)){
 const entries=registry.entities[type] ||= {};
 let next=Math.max(0,...Object.values(entries).map(x=>Number(x.id)))+1;
 for(const row of await read('data/'+file+'.json')){
  if(Object.hasOwn(entries,row.id)) continue;
  entries[row.id]={id:String(next++).padStart(6,'0'),status:'active'};
  added++;
 }
}
if(added) await writeFile(new URL('data/identifier-registry.json',root),JSON.stringify(registry,null,2)+'\n');
console.log('Allocated '+added+' new identifiers; existing allocations preserved.');
