/* The Knowledge Network: start from one record or a prepared view, then widen or narrow it. */
(function () {
  'use strict';
  var C = window.KehillotConnections, G = window.KehillotGraph, $ = function (id) { return document.getElementById(id); };
  var root = '../', form = $('net-filters'), search = $('net-search'), options = $('net-options'), status = $('net-status');
  var ix, graph, sub, focus = null, preset = null, selected = null, limit = 150, matches = [], active = -1;

  $('net-types').innerHTML = G.typePills();
  $('net-kinds').innerHTML = Object.keys(C.KINDS).filter(function (k) { return k !== 'entry'; }).map(function (k) { return G.pill('kind', k, C.KINDS[k].label, k !== 'served'); }).join('');

  // ── address: #node=person/isaac-leeser, or #view=gold-rush. Older links used the full identifier. ──
  function keyFrom(value) {
    if (!value || ix.byKey.has(value)) return value;
    var path = value.replace(/#.*$/, '').replace(/\/$/, '').split('/').slice(-2);
    return (path[0] === 'city' ? 'place' : path[0]) + '/' + path[1];
  }
  function defaults() { return Object.keys(C.KINDS).filter(function (k) { return k !== 'served' && k !== 'entry'; }); }
  function setChecks(name, values) { form.querySelectorAll('input[name=' + name + ']').forEach(function (x) { x.checked = values.indexOf(x.value) >= 0; }); }
  function setFilters(s) {
    setChecks('type', s.types || C.TYPES.map(function (t) { return t[0]; }));
    setChecks('kind', s.kinds || defaults());
    $('net-from').value = s.from || C.FIRST; $('net-to').value = s.to || C.LAST; $('net-undated').checked = s.undated !== false;
    form.querySelector('input[name=hops][value="' + (s.hops === 2 ? 2 : 1) + '"]').checked = true;
  }
  function filters() {
    return { types: G.checked(form, 'type'), kinds: G.checked(form, 'kind'), from: +$('net-from').value, to: +$('net-to').value, undated: $('net-undated').checked, hops: +form.querySelector('input[name=hops]:checked').value };
  }
  function save(push) {
    var p = new URLSearchParams(), f = filters();
    if (preset) p.set('view', preset.id); else if (focus != null) p.set('node', ix.nodes[focus].key);
    if (p.size) {
      if (f.types.size < C.TYPES.length) p.set('types', Array.from(f.types).join(','));
      if (Array.from(f.kinds).sort().join() !== defaults().sort().join()) p.set('links', Array.from(f.kinds).join(','));
      if (f.from !== C.FIRST || f.to !== C.LAST) p.set('years', f.from + '-' + f.to);
      if (!f.undated) p.set('undated', '0');
      if (f.hops === 2) p.set('steps', '2');
    }
    history[push ? 'pushState' : 'replaceState'](null, '', location.pathname + (p.size ? '#' + p : ''));
  }
  function restore() {
    var p = new URLSearchParams(location.hash.slice(1)), years = (p.get('years') || '').split('-');
    preset = ix.presets.filter(function (x) { return x.id === p.get('view'); })[0] || null;
    var wanted = keyFrom(p.get('node')), i = wanted == null ? null : ix.byKey.get(wanted);
    focus = preset || i == null ? null : i; selected = focus; limit = 150;
    setFilters({ types: p.has('types') ? p.get('types').split(',') : preset && preset.types, kinds: p.has('links') ? p.get('links').split(',') : preset && preset.kinds,
      from: +years[0] || preset && preset.from, to: +years[1] || preset && preset.to, undated: p.has('undated') ? false : preset ? preset.undated : true, hops: +p.get('steps') });
    if (p.get('q')) search.value = p.get('q');
    $('net-missing').hidden = !(wanted && i == null && !preset);
    if (wanted && i == null) $('net-missing').textContent = 'That record is not a person, community, institution or newspaper, so it has no place in this view. Search for a related record instead.';
    draw();
  }

  // ── drawing ──
  function draw() {
    var idle = !preset && focus == null, f = filters();
    $('net-work').hidden = idle; $('net-start').hidden = !idle;
    $('net-from-out').textContent = f.from + 's'; $('net-to-out').textContent = f.to + 's';
    document.querySelectorAll('[data-view]').forEach(function (b) { b.setAttribute('aria-pressed', String(!!preset && b.dataset.view === preset.id)); });
    if (idle) { sub = null; status.textContent = ''; return; }
    var seeds = preset ? preset.seeds.filter(function (i) { return f.types.has(ix.nodes[i].type); }) : [focus];
    sub = C.subgraph(ix, seeds, { hops: f.hops, limit: limit, filters: f });
    if (preset) { // drop starting records that nothing links to under these filters
      var tied = new Set(); sub.edges.forEach(function (e) { tied.add(e.s); tied.add(e.t); });
      sub.total -= sub.nodes.length; sub.nodes = sub.nodes.filter(function (i) { return tied.has(i); }); sub.total += sub.nodes.length;
    }
    if (selected != null && !sub.hop.has(selected)) selected = focus;
    graph.update(ix, sub, { centre: focus, selected: selected });
    status.textContent = sub.nodes.length.toLocaleString('en-US') + ' records and ' + sub.edges.length.toLocaleString('en-US') + ' links shown' + (sub.total > sub.nodes.length ? ', of ' + sub.total.toLocaleString('en-US') + ' records in reach' : '') + '.';
    $('net-more').hidden = sub.total <= sub.nodes.length || limit >= 450;
    inspect();
  }
  function inspect() {
    var box = $('net-inspector'), f = filters();
    if (selected == null) {
      box.innerHTML = '<h2>' + C.esc(preset.title) + '</h2><p>' + C.esc(preset.text) + '</p><p class="cx-note">Choose a record to see its links and sources.</p>' +
        C.TYPES.map(function (t) {
          var rows = sub.nodes.filter(function (i) { return ix.nodes[i].type === t[0]; });
          return rows.length ? '<section class="cx-group"><h3><span class="cx-dot cx-dot-' + t[0] + '" aria-hidden="true"></span>' + t[1] + ' <span class="cx-count">' + rows.length + '</span></h3><ul>' + rows.map(function (i) { return '<li><button type="button" class="cx-pick" data-pick="' + C.esc(ix.nodes[i].key) + '">' + C.esc(ix.nodes[i].name) + '</button> <span class="cx-sub">' + C.esc(ix.nodes[i].sub) + '</span></li>'; }).join('') + '</ul></section>' : '';
        }).join('');
      return;
    }
    var n = ix.nodes[selected];
    box.innerHTML = '<p class="cx-kicker"><i class="cx-dot cx-dot-' + n.type + '" aria-hidden="true"></i>' + G.typeName[n.type] + (n.sub ? ' · ' + C.esc(n.sub) : '') + '</p><h2 tabindex="-1">' + C.esc(n.name) + '</h2>' +
      (n.summary ? '<p>' + C.esc(n.summary) + '</p>' : '') + '<p class="cx-card-actions"><a class="btn btn-small" href="' + C.esc(root + n.href) + '">Open full record</a> ' +
      (selected !== focus ? '<button type="button" class="btn btn-small btn-ghost" data-focus>Focus on this record</button>' : '') + '</p>' +
      '<p class="cx-count-line">Linked to ' + (C.countText(ix, selected, f) || 'no records with these filters') + '.</p>' + C.listHTML(ix, selected, root, { filters: f, focusable: true });
  }
  function select(i) { selected = i == null ? focus : i; graph.select(selected); inspect(); $('net-inspector').scrollTop = 0; }
  function focusOn(i, push) {
    if (preset) setFilters({});
    preset = null; focus = selected = i; limit = 150; $('net-missing').hidden = true; search.value = ix.nodes[i].name; closeOptions(); draw(); save(push !== false);
  }

  // ── search ──
  function closeOptions() { options.hidden = true; search.setAttribute('aria-expanded', 'false'); search.removeAttribute('aria-activedescendant'); active = -1; }
  function find() {
    var q = fold(search.value.trim());
    if (!q) return closeOptions();
    matches = ix.nodes.map(function (n) { var t = fold(n.name), at = t.indexOf(q); return at < 0 ? null : { n: n, s: (t === q ? 0 : at === 0 ? 1 : t[at - 1] === ' ' ? 2 : 3), d: ix.adj[n.i].length }; })
      .filter(Boolean).sort(function (a, b) { return a.s - b.s || b.d - a.d; }).slice(0, 10).map(function (m) { return m.n; });
    options.innerHTML = matches.length ? matches.map(function (n, i) { return '<li role="option" id="net-o' + i + '" data-i="' + n.i + '" aria-selected="false"><i class="cx-dot cx-dot-' + n.type + '" aria-hidden="true"></i><span>' + C.esc(n.name) + ' <small>' + G.typeName[n.type] + (n.sub ? ' · ' + C.esc(n.sub) : '') + '</small></span></li>'; }).join('') : '<li role="option" aria-disabled="true" aria-selected="false">No matching records</li>';
    options.hidden = false; search.setAttribute('aria-expanded', 'true'); active = -1;
  }
  function fold(s) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’‘]/g, "'").toLowerCase(); }
  function mark(i) {
    active = i;
    options.querySelectorAll('[role=option]').forEach(function (o, n) { o.setAttribute('aria-selected', String(n === i)); if (n === i) { search.setAttribute('aria-activedescendant', o.id); o.scrollIntoView({ block: 'nearest' }); } });
  }
  search.addEventListener('input', function () { if (ix) find(); });
  search.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeOptions(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault(); if (options.hidden) find();
    if (matches.length && !options.hidden) mark((active + (e.key === 'ArrowDown' ? 1 : active < 0 ? 0 : -1) + matches.length) % matches.length);
  });
  search.addEventListener('blur', function () { setTimeout(closeOptions, 150); });
  options.addEventListener('mousedown', function (e) { e.preventDefault(); var o = e.target.closest('[data-i]'); if (o) focusOn(+o.dataset.i); });
  $('net-find').addEventListener('submit', function (e) { e.preventDefault(); if (!ix) return; if (options.hidden) find(); var n = matches[Math.max(active, 0)]; if (n && search.value.trim()) focusOn(n.i); });

  // ── controls ──
  form.addEventListener('input', function (e) {
    var a = $('net-from'), b = $('net-to');
    if (+a.value > +b.value) { if (e.target === a) b.value = a.value; else a.value = b.value; }
    if (ix) { draw(); save(); }
  });
  form.addEventListener('submit', function (e) { e.preventDefault(); });
  $('net-clear').addEventListener('click', function () { setFilters(preset || {}); draw(); save(); });
  $('net-more').addEventListener('click', function () { limit += 100; draw(); });
  $('net-restart').addEventListener('click', function () { preset = null; focus = selected = null; search.value = ''; setFilters({}); draw(); save(true); search.focus(); });
  document.querySelectorAll('[data-view]').forEach(function (b) { b.addEventListener('click', function () { if (!ix) return; history.pushState(null, '', '#view=' + b.dataset.view); search.value = ''; restore(); }); });
  document.querySelectorAll('[data-example]').forEach(function (b) { b.addEventListener('click', function () { if (ix) focusOn(ix.byKey.get(b.dataset.example)); }); });
  $('net-inspector').addEventListener('click', function (e) {
    var b = e.target.closest('[data-pick]');
    if (b) { var i = ix.byKey.get(b.dataset.pick); if (sub.hop.has(i)) select(i); else focusOn(i); var h = $('net-inspector').querySelector('h2'); if (h) h.focus({ preventScroll: true }); }
    else if (e.target.closest('[data-focus]')) focusOn(selected);
  });
  var toggle = $('net-toggle');
  toggle.addEventListener('click', function () { var on = $('net-work').classList.toggle('show-graph'); toggle.setAttribute('aria-expanded', String(on)); toggle.textContent = on ? 'Hide interactive graph' : 'Open interactive graph'; });
  window.addEventListener('popstate', function () { if (ix) restore(); });

  Promise.all([G.loadIndex(), G.loadD3()]).then(function (r) {
    ix = r[0];
    graph = G.create($('net-stage'), { select: select, hover: function () {} });
    window.KehillotExport.bind('network-selection', function () {
      var f = filters();
      return { indexVersion: ix.version, start: preset ? { view: preset.id } : focus == null ? null : { record: ix.nodes[focus].key },
        filters: { types: Array.from(f.types), links: Array.from(f.kinds), fromDecade: f.from, toDecade: f.to, undated: f.undated, steps: f.hops },
        nodes: sub ? sub.nodes.map(function (i) { var n = ix.nodes[i]; return { id: n.key, type: n.type, name: n.name }; }) : [],
        links: sub ? sub.edges.map(function (e) { return { source: ix.nodes[e.s].key, target: ix.nodes[e.t].key, kind: e.k, label: e.fwd, dates: e.when, note: e.note, status: e.status || 'sourced', sources: e.cites.map(function (c) { return { label: ix.cites[c][0], url: ix.cites[c][1] }; }) }; }) : [] };
    });
    restore();
  }).catch(function () { status.textContent = 'The network could not load. Reload the page to try again, or browse records from the menu.'; });
})();
