// The full directory remains readable without JS; search and paging run locally.
(() => {
  const input = document.querySelector('#locality-search');
  const rows = [...document.querySelectorAll('#locality-table tbody tr')];
  const more = document.querySelector('#locality-more');
  if (!input) return;
  const guideForm=document.querySelector('#guide-open-form');
  if(guideForm){
    const cityInput=document.querySelector('#guide-city'), choices=document.querySelector('#guide-city-choices'), message=document.querySelector('#guide-open-status'), suggestions=document.querySelector('#guide-matches');
    const records=rows.map(row=>({name:row.cells[0].textContent.trim(),label:row.cells[0].textContent.trim()+', '+row.cells[1].textContent.trim(),href:row.querySelector('a').getAttribute('href')}));
    records.forEach(record=>{const option=document.createElement('option');option.value=record.label;choices.append(option);});
    cityInput.disabled=false;guideForm.querySelector('button').disabled=false;
    cityInput.addEventListener('input',()=>{suggestions.hidden=true;});
    guideForm.addEventListener('submit',event=>{
      event.preventDefault();const query=cityInput.value.trim().toLocaleLowerCase();
      const exact=records.filter(record=>record.label.toLocaleLowerCase()===query);
      const names=records.filter(record=>record.name.toLocaleLowerCase()===query);
      const matches=exact.length ? exact : names.length ? names : records.filter(record=>record.label.toLocaleLowerCase().includes(query));
      if(matches.length===1)location.assign(matches[0].href);
      else {
        message.textContent=matches.length ? 'Choose a city, or add a state to narrow the search:' : 'No matching city found. Try another name or state.';
        suggestions.replaceChildren();suggestions.hidden=!matches.length;
        matches.slice(0,10).forEach(record=>{const li=document.createElement('li'),link=document.createElement('a');link.href=record.href;link.textContent=record.label;li.append(link);suggestions.append(li);});
      }
    });
  }
  let limit = 50;
  let matchingRows = [];
  window.KehillotExport.bind('locality-selection', () => ({
    query: input.value.trim(),
    records: matchingRows.map(row => ({
      name: row.cells[0].textContent,
      region: row.dataset.reference ? null : row.cells[1].textContent,
      evidence: row.cells[2].textContent,
      kind: row.dataset.reference ? 'unresolved-source-reference' : 'place',
      url: row.querySelector('a').href,
    })),
  }));
  function render() {
    const query = input.value.trim().toLocaleLowerCase();
    const url=new URL(location.href);if(query)url.searchParams.set('q',input.value.trim());else url.searchParams.delete('q');history.replaceState(null,'',url);
    matchingRows = rows.filter(row => row.textContent.toLocaleLowerCase().includes(query));
    const matches = matchingRows.length;
    const shown = Math.min(matches, limit);
    const visible = new Set(matchingRows.slice(0, limit));
    rows.forEach(row => { row.hidden = !visible.has(row); });
    document.querySelector('#locality-count').textContent = `${shown.toLocaleString('en-US')} of ${matches.toLocaleString('en-US')} matching places and references (${rows.length.toLocaleString('en-US')} total)`;
    more.hidden = shown >= matches;
  }
  input.addEventListener('input', () => {limit = 50; render();});
  more.addEventListener('click', () => {limit += 50; render();});
  input.value=new URLSearchParams(location.search).get('q') || '';
  render();
})();
