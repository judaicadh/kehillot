(() => {
  const search = document.querySelector('#profile-search');
  const directory = document.querySelector('#profile-entries');
  const status = document.querySelector('#profile-count');
  const controls = document.querySelector('#profile-filter');
  if (!search || !directory || !status || !controls) return;
  const group = document.querySelector('#resource-group');
  // A plain list filters its items; a grouped index filters the items inside each section.
  const items = directory.tagName === 'UL' ? Array.from(directory.children) : Array.from(directory.querySelectorAll('li[data-resource-group]'));
  const sections = Array.from(directory.querySelectorAll('section[data-group-section]'));
  const entries = items.map(element => ({
    element,
    group: element.dataset.resourceGroup || '',
    text: element.textContent.toLowerCase(),
  }));
  controls.hidden = false;
  const params = new URLSearchParams(location.search);
  search.value = params.get('q') || '';
  if (group && [...group.options].some(option => option.value === params.get('area'))) {
    group.value = params.get('area');
  }
  if (document.getElementById('profile-selection')) {
    const source = directory.dataset.source;
    window.KehillotExport.bind('profile-selection', () => ({
      query: search.value.trim(),
      ...(group && {area: group.value}),
      source,
      records: entries.filter(item => !item.element.hidden).map(({element, group}) => {
        const link = element.querySelector('a');
        const {row, locality, year, identifier} = element.dataset;
        return {name: link.textContent, url: link.href,
          ...(source ? {identifier, sourceRow: row, locality, year: year ? Number(year) : null} : group ? {area: group} : {})};
      }),
    }));
  }
  function filter(){
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let count = 0;
    for (const item of entries) {
      item.element.hidden = !(terms.every(term => item.text.includes(term)) && (!group?.value || group.value === item.group));
      if (!item.element.hidden) count++;
    }
    sections.forEach(section => { section.hidden = !section.querySelector('li:not([hidden])'); });
    const url = new URL(location.href);
    if (search.value.trim()) url.searchParams.set('q', search.value.trim());
    else url.searchParams.delete('q');
    if (group?.value) url.searchParams.set('area', group.value);
    else url.searchParams.delete('area');
    history.replaceState(null, '', url);
    status.textContent = count ? `${count.toLocaleString()} matching entries` : 'No matching entries. Try a broader search or choose another research area.';
  }
  search.addEventListener('input',filter);
  group?.addEventListener('change',filter);
  filter();
})();
