// The full directory remains readable without JS; search and paging run locally.
(() => {
  const input = document.querySelector('#locality-search');
  const rows = [...document.querySelectorAll('#locality-table tbody tr')];
  const more = document.querySelector('#locality-more');
  if (!input) return;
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
  // With an empty search the long A–Z table stays folded away until asked for.
  const browse = document.querySelector('#locality-browse');
  const tableWrap = document.querySelector('#locality-table').closest('.table-wrap');
  const downloads = document.querySelector('#all-places .page-downloads');
  let browsing = false;
  function render() {
    const query = input.value.trim().toLocaleLowerCase();
    const url=new URL(location.href);if(query)url.searchParams.set('q',input.value.trim());else url.searchParams.delete('q');history.replaceState(null,'',url);
    if (!query && !browsing && browse) {
      matchingRows = rows;
      tableWrap.hidden = true; more.hidden = true; browse.hidden = false; if (downloads) downloads.hidden = true;
      document.querySelector('#locality-count').textContent = `${rows.length.toLocaleString('en-US')} recorded places and references.`;
      return;
    }
    tableWrap.hidden = false; if (browse) browse.hidden = true; if (downloads) downloads.hidden = false;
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
  browse?.addEventListener('click', () => {browsing = true; render(); tableWrap.querySelector('a')?.focus();});
  input.value=new URLSearchParams(location.search).get('q') || '';
  render();
})();
