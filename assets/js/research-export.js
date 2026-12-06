// Use the same filtered records that each research view renders.
window.KehillotExport = {
  bind(buttonId, snapshot) {
    const button = document.getElementById(buttonId);
    button.hidden = false;
    button.addEventListener('click', () => {
      const {version, license, dataset, built, revision: sourceRevision} = document.body.dataset;
      const {hash, search, pathname} = location;
      const viewUrl = new URL(document.querySelector('link[rel="canonical"]').href);
      viewUrl.search = search;
      viewUrl.hash = hash;
      const data = {dataset, version, license, built, sourceRevision, view: pathname + search + hash,
        viewUrl: viewUrl.href, ...snapshot()};
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
      const link = document.createElement('a');
      link.href = url;
      link.download = buttonId + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  },
};
