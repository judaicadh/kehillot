// Use the same filtered records that each research view renders.
window.KehillotExport = {
  bind(buttonId, snapshot) {
    const button = document.getElementById(buttonId);
    button.hidden = false;
    button.addEventListener('click', () => {
      const {version, license, dataset} = document.body.dataset;
      const {hash, search, pathname} = location;
      const data = {dataset, version, license, view: pathname + search + hash, ...snapshot()};
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
      const link = document.createElement('a');
      link.href = url;
      link.download = buttonId + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  },
};
