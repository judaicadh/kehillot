(() => {
  const input=document.querySelector('#archive-search'), volumes=[...document.querySelectorAll('.archive-volume')];
  const rows=[...document.querySelectorAll('[data-article-title]')];
  input.value=new URLSearchParams(location.search).get('q') || '';
  let matches = rows;
  window.KehillotExport.bind('article-selection', () => ({
    query: input.value.trim(),
    records: matches.map(row => {
      const link = row.querySelector('a');
      return {id: row.id.slice('article-'.length), title: link.textContent, url: link.href,
        date: row.dataset.date, volume: Number(row.dataset.volume), indexUrl: row.dataset.index};
    }),
  }));
  function filter() {
    const words=input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    rows.forEach(row => { row.hidden = !words.every(w => row.dataset.articleTitle.includes(w)); });
    matches = rows.filter(row => !row.hidden);
    const count = matches.length;
    volumes.forEach(v=>{v.hidden=![...v.querySelectorAll('li')].some(r=>!r.hidden);v.open=words.length>0 && !v.hidden;});
    document.querySelector('#archive-status').textContent=count.toLocaleString()+' article links'+(words.length ? ' matching these words.' : '. Open a volume to browse.');
    const url=new URL(location.href); if(input.value.trim()) url.searchParams.set('q',input.value.trim()); else url.searchParams.delete('q');
    history.replaceState(null,'',url.pathname+url.search+url.hash);
  }
  input.addEventListener('input',filter);filter();
  function anchor() {const row=document.getElementById(location.hash.slice(1));if(row?.matches('[data-article-title]')) {row.hidden=false;row.closest('details').hidden=false;row.closest('details').open=true;row.scrollIntoView();}}
  anchor();window.addEventListener('hashchange',anchor);
})();
