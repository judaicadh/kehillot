(() => {
  const search = document.querySelector('#profile-search');
  const directory = document.querySelector('#profile-entries');
  const status = document.querySelector('#profile-count');
  const controls = document.querySelector('#profile-filter');
  if (!search || !directory || !status || !controls) return;
  const group = document.querySelector('#resource-group');
  const entries = Array.from(directory.children, element => ({
    element,
    group: element.dataset.resourceGroup || '',
    text: element.textContent.toLowerCase(),
  }));
  controls.hidden = false;
  function filter(){
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let count = 0;
    for (const item of entries) {
      item.element.hidden = !(terms.every(term => item.text.includes(term)) && (!group?.value || group.value === item.group));
      if (!item.element.hidden) count++;
    }
    status.textContent = count ? `${count.toLocaleString()} matching entries` : 'No matching entries. Try a broader search or choose another research area.';
  }
  search.addEventListener('input',filter);
  group?.addEventListener('change',filter);
  filter();
})();
