(() => {
  const search = document.querySelector('#profile-search');
  const entries = Array.from(document.querySelector('#profile-entries').children, element => ({
    element,
    text: element.textContent.toLowerCase(),
  }));
  const status = document.querySelector('#profile-count');
  document.querySelector("#profile-filter").hidden = false;
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const {element, text} of entries) {
      element.hidden = !text.includes(query);
      if (!element.hidden) count++;
    }
    status.textContent = `${count.toLocaleString()} matching entries`;
  });
})();
