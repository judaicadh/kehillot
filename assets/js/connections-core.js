/* Shared by scripts/connections.mjs (build) and the browser, so the printed list
   and the interactive graph always describe the same connections. */
(function (root) {
  'use strict';

  var TYPES = [
    ['person', 'People', 'Person'],
    ['place', 'Communities', 'Community'],
    ['institution', 'Institutions', 'Institution'],
    ['periodical', 'Newspapers', 'Newspaper'],
  ];
  // Every kind reads from source to target (fwd) and back (rev).
  // status: "unverified" and "inferred" links are always drawn dashed and labelled.
  var KINDS = {
    office: { label: 'Offices and clergy' },
    editor: { label: 'Newspaper editors' },
    assoc: { label: 'People and communities', fwd: 'Associated with', rev: 'Associated here' },
    located: { label: 'Locations', fwd: 'Located in', rev: 'Located here' },
    affil: { label: 'Affiliated congregations', fwd: 'Affiliated with', rev: 'Affiliated institution' },
    formed: { label: 'Congregations formed from others', fwd: 'Formed from', rev: 'Later formed out of this congregation' },
    subs: { label: 'Subscriptions by community', fwd: 'Subscribers to', rev: 'Subscribers here' },
    ad: { label: 'Advertisements and notices', fwd: 'Advertised or noticed in', rev: 'Advertised or noticed here' },
    event: { label: 'Shared events', fwd: 'Shared an event with', rev: 'Shared an event with' },
    entry: { label: 'Subscriber-list entry', fwd: 'Subscriber to', rev: 'Subscriber' },
    match: { label: 'Possible subscribers (name match)', fwd: 'Possible subscriber to', rev: 'Possible subscriber', status: 'unverified' },
    served: { label: 'Served in the same decade', fwd: 'Served in the same decade as', rev: 'Served in the same decade as', status: 'inferred' },
  };
  var FIRST = 1840, LAST = 1880;

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function createIndex(raw) {
    var nodes = raw.nodes.map(function (n, i) {
      return { i: i, key: n[0], type: n[1], name: n[2], sub: n[3], href: n[4], summary: n[5] || '' };
    });
    var edges = raw.edges.map(function (e, i) {
      var kind = KINDS[e[0]];
      return { i: i, k: e[0], s: e[1], t: e[2], fwd: e[3] || kind.fwd, rev: e[4] || kind.rev,
        spans: e[5] || [], when: e[6] || '', cites: e[7] || [], note: e[8] || '', weight: e[9] || 1, status: kind.status || '' };
    });
    var adj = nodes.map(function () { return []; }), byKey = new Map();
    nodes.forEach(function (n) { byKey.set(n.key, n.i); });
    edges.forEach(function (e) { adj[e.s].push(e.i); if (e.t !== e.s) adj[e.t].push(e.i); });
    return { version: raw.version, nodes: nodes, edges: edges, adj: adj, byKey: byKey, cites: raw.cites, presets: raw.presets || [] };
  }

  // filters: { types:Set, kinds:Set, from, to, undated }
  function edgeVisible(ix, e, f) {
    if (!f) return true;
    if (f.kinds && !f.kinds.has(e.k)) return false;
    if (f.from == null || (f.from <= FIRST && f.to >= LAST)) return e.spans.length > 0 || f.undated !== false;
    if (!e.spans.length) return f.undated !== false;
    // The first and last decades are open-ended, so earlier and later dates are never lost.
    var from = f.from <= FIRST ? -Infinity : f.from, to = f.to >= LAST ? Infinity : f.to + 9;
    return e.spans.some(function (s) { return s[0] <= to && s[1] >= from; });
  }
  function other(e, i) { return e.s === i ? e.t : e.s; }

  function neighbours(ix, i, f) {
    var found = new Map();
    ix.adj[i].forEach(function (id) {
      var e = ix.edges[id], j = other(e, i);
      if (!edgeVisible(ix, e, f) || (f && f.types && !f.types.has(ix.nodes[j].type))) return;
      if (!found.has(j)) found.set(j, []);
      found.get(j).push(e);
    });
    return found;
  }

  // Sourced links first, then by recorded volume, then name; alternate types so none is crowded out.
  function ranked(ix, map) {
    var groups = TYPES.map(function (t) {
      return Array.from(map).filter(function (x) { return ix.nodes[x[0]].type === t[0]; })
        .map(function (x) {
          return { j: x[0], sure: x[1].some(function (e) { return !e.status; }) ? 1 : 0, w: x[1].reduce(function (a, e) { return a + e.weight; }, 0) };
        })
        .sort(function (a, b) { return b.sure - a.sure || b.w - a.w || ix.nodes[a.j].name.localeCompare(ix.nodes[b.j].name); });
    });
    var out = [];
    for (var n = 0; groups.some(function (g) { return n < g.length; }); n++) groups.forEach(function (g) { if (g[n]) out.push(g[n].j); });
    return out;
  }

  // Seeds plus their neighbours, up to `limit` nodes. `total` counts what would show without the limit.
  function subgraph(ix, seeds, opts) {
    var f = opts.filters, limit = opts.limit || 60, hops = opts.hops || 1;
    var hop = new Map(), via = new Map(), all = new Set(seeds);
    seeds.slice(0, limit).forEach(function (i) { hop.set(i, 0); });
    var frontier = seeds.slice();
    for (var h = 1; h <= hops; h++) {
      var next = [], queues = frontier.map(function (i) { return [i, ranked(ix, neighbours(ix, i, f))]; });
      var longest = queues.reduce(function (m, q) { return Math.max(m, q[1].length); }, 0);
      for (var n = 0; n < longest; n++) queues.forEach(function (q) {
        var j = q[1][n];
        if (j == null || all.has(j)) return;
        all.add(j); next.push(j); via.set(j, q[0]);
        if (hop.size < limit && hop.has(q[0])) hop.set(j, h);
      });
      frontier = next;
    }
    var edges = ix.edges.filter(function (e) { return hop.has(e.s) && hop.has(e.t) && edgeVisible(ix, e, f); });
    return { nodes: Array.from(hop.keys()), hop: hop, via: via, edges: edges, total: all.size };
  }

  function citeLinks(ix, e, rel) {
    return e.cites.map(function (c) {
      var cite = ix.cites[c];
      return '<a href="' + esc(/^https?:/.test(cite[1]) ? cite[1] : rel + cite[1]) + '">' + esc(cite[0]) + '</a>';
    });
  }
  // These links cite the sources of the whole record, not a passage about the link itself.
  var RECORD_LEVEL = { assoc: 1, located: 1, affil: 1, formed: 1 };
  function sourcesHTML(ix, e, rel) {
    var links = citeLinks(ix, e, rel), of = RECORD_LEVEL[e.k] ? 'record source' : 'source';
    if (!links.length) return '';
    if (links.length === 1) return '<span class="cx-source">' + of.charAt(0).toUpperCase() + of.slice(1) + ': ' + links[0] + '</span>';
    return '<details class="cx-source"><summary>' + links.length + ' ' + of + 's</summary><ul>' + links.map(function (l) { return '<li>' + l + '</li>'; }).join('') + '</ul></details>';
  }
  function relationHTML(ix, e, from, rel) {
    var bits = [esc(e.s === from ? e.fwd : e.rev)];
    if (e.when) bits.push(esc(e.when));
    if (e.note) bits.push(esc(e.note));
    return '<span class="cx-rel">' + (e.status ? '<span class="cx-tag">' + (e.status === 'inferred' ? 'Inferred' : 'Unverified') + '</span> ' : '') + bits.join(' · ') + '</span>' + sourcesHTML(ix, e, rel);
  }

  function rowHTML(ix, i, j, edges, rel, focusable) {
    var n = ix.nodes[j], href = esc(rel + n.href);
    var name = focusable
      ? '<button type="button" class="cx-pick" data-pick="' + esc(n.key) + '">' + esc(n.name) + '</button> <a class="cx-open" href="' + href + '" aria-label="Open the record for ' + esc(n.name) + '">Record</a>'
      : '<a href="' + href + '">' + esc(n.name) + '</a>';
    return '<li data-key="' + esc(n.key) + '">' + name + (n.sub ? ' <span class="cx-sub">' + esc(n.sub) + '</span>' : '') +
      edges.map(function (e) { return relationHTML(ix, e, i, rel); }).join('') + '</li>';
  }
  function groupHTML(id, title, rows, note) {
    if (!rows.length) return '';
    var head = rows.slice(0, 6), rest = rows.slice(6);
    return '<section class="cx-group" data-group="' + id + '"><h3><span class="cx-dot cx-dot-' + id + '" aria-hidden="true"></span>' + title + ' <span class="cx-count">' + rows.length.toLocaleString('en-US') + '</span></h3>' +
      (note ? '<p class="cx-note">' + note + '</p>' : '') + '<ul>' + head.join('') + '</ul>' +
      (rest.length ? '<details class="cx-more"><summary>' + rest.length.toLocaleString('en-US') + ' more · ' + title.toLowerCase() + '</summary><ul>' + rest.join('') + '</ul></details>' : '') + '</section>';
  }

  // The accessible list. opts: { filters, focusable, graph } — graph adds the two-step nodes on screen.
  function listHTML(ix, i, rel, opts) {
    opts = opts || {};
    var map = neighbours(ix, i, opts.filters), order = ranked(ix, map), html = '', inferred = [];
    TYPES.forEach(function (t) {
      var rows = [];
      order.forEach(function (j) {
        if (ix.nodes[j].type !== t[0]) return;
        var sure = map.get(j).filter(function (e) { return e.status !== 'inferred'; });
        if (sure.length) rows.push(rowHTML(ix, i, j, sure, rel, opts.focusable));
      });
      html += groupHTML(t[0], t[1], rows);
    });
    order.forEach(function (j) {
      var guess = map.get(j).filter(function (e) { return e.status === 'inferred'; });
      if (guess.length) inferred.push(rowHTML(ix, i, j, guess, rel, opts.focusable));
    });
    html += groupHTML('served', 'Served in the same decade', inferred, 'Worked out from dated offices at the same institution. It does not show that these people met.');
    if (opts.graph) {
      var far = opts.graph.nodes.filter(function (j) { return opts.graph.hop.get(j) === 2; }).map(function (j) {
        var n = ix.nodes[j];
        return '<li data-key="' + esc(n.key) + '"><button type="button" class="cx-pick" data-pick="' + esc(n.key) + '">' + esc(n.name) + '</button> <a class="cx-open" href="' + esc(rel + n.href) + '" aria-label="Open the record for ' + esc(n.name) + '">Record</a><span class="cx-rel">Through ' + esc(ix.nodes[opts.graph.via.get(j)].name) + '</span></li>';
      });
      html += groupHTML('far', 'Two steps away, as shown in the graph', far);
    }
    return html || '<p class="cx-note">No connections match these choices.</p>';
  }

  function countText(ix, i, filters) {
    var map = neighbours(ix, i, filters), parts = [];
    TYPES.forEach(function (t) {
      var n = Array.from(map.keys()).filter(function (j) { return ix.nodes[j].type === t[0] && map.get(j).some(function (e) { return e.status !== 'inferred'; }); }).length;
      if (n) parts.push(n.toLocaleString('en-US') + ' ' + (n === 1 ? t[2] : t[1]).toLowerCase());
    });
    return parts.join(', ');
  }

  root.KehillotConnections = { TYPES: TYPES, KINDS: KINDS, FIRST: FIRST, LAST: LAST, esc: esc, createIndex: createIndex, neighbours: neighbours,
    ranked: ranked, subgraph: subgraph, listHTML: listHTML, countText: countText, relationHTML: relationHTML, edgeVisible: edgeVisible };
})(globalThis);
