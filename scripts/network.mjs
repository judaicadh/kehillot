import {createHash} from 'node:crypto';
export async function buildNetwork({triples,graph,BASE,out,layout,viewExport,exportButton,presets,esc}) {
  const records=new Map(graph.map(n=>[n['@id'],n]));
  const nodes=new Map();
  const short=id=>id.startsWith('_:')?'Relationship '+id.slice(2):decodeURIComponent(id.split(/[/#]/).filter(Boolean).at(-1));
  function add(id){if(!nodes.has(id)){const r=records.get(id);nodes.set(id,{id,label:r?.name||r?.title||short(id),type:r?String([].concat(r['@type'])[0]).replace(/^.*:/,''):id.startsWith('_:')?'Relationship':'External',url:r?id.replace(BASE,'../'):null});}}
  const statements=triples.map(line=>{
    const m=line.match(/^(<[^>]+>|_:[^ ]+) <([^>]+)> (.*) \.$/);
    if(!m)throw Error('Cannot parse generated triple');
    const s=m[1].replace(/^<|>$/g,''),p=m[2],raw=m[3];
    const resource=raw.startsWith('<')||raw.startsWith('_:');
    const o=resource?raw.replace(/^<|>$/g,''):raw;
    add(s);if(resource)add(o);
    return [s,p,o,resource?1:0];
  });
  const version=createHash('sha256').update(triples.join('\n')).digest('hex').slice(0,16);
  await out('data/triple-network.json',JSON.stringify({version,updated:new Date().toISOString(),nodes:[...nodes.values()],triples:statements}));
  const example=(key,label)=>`<button type="button" class="link-button" data-example="${key}">${label}</button>`;
  await out('network/index.html',layout({rel:'../',title:'The knowledge network',description:'Follow sourced links between people, communities, institutions and newspapers.',canonical:BASE+'network/',current:'network/',styles:['assets/css/network.css'],
    scripts:[viewExport,'assets/js/connections-core.js','assets/js/connections.js','assets/js/network.js'],body:`<div class="network-page"><header><h1>The knowledge network</h1><p>See how people, communities, institutions and newspapers link to one another, and which sources say so.</p></header>
    <form class="net-find" id="net-find" role="search" aria-label="Find a record in the network"><label for="net-search">Focus on a person, place, institution or newspaper</label><div class="net-find-row"><input id="net-search" type="text" role="combobox" aria-expanded="false" aria-controls="net-options" aria-autocomplete="list" autocomplete="off" spellcheck="false"><button class="btn">Show links</button></div><ul id="net-options" role="listbox" aria-label="Matching records" hidden></ul></form>
    <p class="cx-note" id="net-missing" role="status" hidden></p>
    <noscript><p>The interactive network needs JavaScript. Every record page lists its connections without it.</p></noscript>
    <div id="net-start"><p class="net-examples">Try ${example('person/isaac-mayer-wise','Isaac Mayer Wise')}${example('place/sonora','Sonora')}${example('periodical/occident','The Occident')}</p>
    <section class="net-views" aria-labelledby="net-views-h"><h2 id="net-views-h">Or start with a historical network</h2><ul>${presets.map(p=>`<li><button type="button" data-view="${p.id}"><strong>${esc(p.title)}</strong>${esc(p.text)}</button></li>`).join('')}</ul></section></div>
    <div id="net-work" hidden><form class="net-filters" id="net-filters"><div class="cx-filter-row"><fieldset><legend>Records</legend><div id="net-types"></div></fieldset>
    <fieldset><legend>Reach</legend><label class="cx-pill"><input type="radio" name="hops" value="1" checked><span>Direct links</span></label><label class="cx-pill"><input type="radio" name="hops" value="2"><span>Two steps</span></label></fieldset>
    <fieldset><legend>Decades</legend><div class="net-years"><label>From <input type="range" id="net-from" min="1840" max="1880" step="10" value="1840"><output id="net-from-out" for="net-from">1840s</output></label><label>To <input type="range" id="net-to" min="1840" max="1880" step="10" value="1880"><output id="net-to-out" for="net-to">1880s</output></label><label><input type="checkbox" id="net-undated" checked> Include undated links</label></div></fieldset></div>
    <details class="net-kinds"><summary>Choose kinds of link</summary><div class="cx-filter-row"><fieldset><legend class="visually-hidden">Kinds of link</legend><div id="net-kinds"></div></fieldset></div></details></form>
    <div class="net-bar"><p id="net-status" role="status"></p><button type="button" class="link-button" id="net-more" hidden>Show 100 more</button><button type="button" class="link-button" id="net-clear">Reset filters</button><button type="button" class="link-button" id="net-restart">Start over</button>${exportButton('network-selection','Download this view (JSON)')}<button type="button" class="btn btn-small btn-ghost" id="net-toggle" aria-expanded="false">Open interactive graph</button></div>
    <div class="net-space"><div class="net-graph"><div class="cx-stage" id="net-stage"></div></div><aside id="net-inspector" aria-label="Selected record" tabindex="0"></aside></div></div>
    <p class="network-foot">Dashed lines are not established links: “possible subscriber” means only that a name and community match a subscriber-list entry. A missing link means nothing is recorded here yet. <a href="../data/connections.json" download>Download these connections (JSON)</a> · <a href="../data/kehillot.nt" download>Full triples (N-Triples)</a> · <a href="../data/triple-network.json" download>Triple network (JSON)</a> · <a href="../datasets/">About the data</a></p></div>`}));
}
