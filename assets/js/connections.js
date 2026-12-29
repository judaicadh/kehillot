/* The interactive graph, and the Connections section on record pages.
   The section works as a plain list without this file; the graph and its data load only when needed. */
(function () {
  'use strict';
  var C = window.KehillotConnections, NS = 'http://www.w3.org/2000/svg';
  var root = document.body.dataset.root || '';
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  var SHAPES = {
    person: function (r) { return 'M' + -r + ',0a' + r + ',' + r + ' 0 1,0 ' + 2 * r + ',0a' + r + ',' + r + ' 0 1,0 ' + -2 * r + ',0'; },
    place: function (r) { r *= .9; return 'M' + -r + ',' + -r + 'h' + 2 * r + 'v' + 2 * r + 'h' + -2 * r + 'z'; },
    institution: function (r) { r *= 1.25; return 'M0,' + -r + 'L' + r + ',0L0,' + r + 'L' + -r + ',0z'; },
    periodical: function (r) { r *= 1.3; return 'M0,' + -r + 'L' + r * .95 + ',' + r * .75 + 'L' + -r * .95 + ',' + r * .75 + 'z'; },
  };
  var typeName = {};
  C.TYPES.forEach(function (t) { typeName[t[0]] = t[2]; });

  var indexPromise, d3Promise;
  function loadIndex() {
    return indexPromise = indexPromise || fetch(root + 'data/connections.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(C.createIndex).catch(function (e) { indexPromise = null; throw e; });
  }
  function loadD3() {
    if (window.d3) return Promise.resolve();
    return d3Promise = d3Promise || new Promise(function (ok, fail) {
      var s = document.createElement('script');
      s.src = root + 'assets/vendor/d3/d3.min.js'; s.onload = ok;
      s.onerror = function () { d3Promise = null; s.remove(); fail(new Error('d3 did not load')); };
      document.head.append(s);
    });
  }
  function el(tag, cls, html) { var n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; }
  function clip(s, n) { return s.length > n ? s.slice(0, n - 1).trim() + '…' : s; }

  // ── the graph ──
  function createGraph(stage, on) {
    var d3 = window.d3, uid = 'cx' + Math.random().toString(36).slice(2, 7);
    stage.innerHTML = '';
    var svg = d3.select(stage).append('svg').attr('class', 'cx-svg').attr('role', 'group').attr('aria-label', 'Interactive graph of connections. Tab moves between records, Enter shows details, Escape clears the selection.');
    svg.append('defs').append('marker').attr('id', uid).attr('viewBox', '0 -4 8 8').attr('refX', 7).attr('markerWidth', 7).attr('markerHeight', 7).attr('markerUnits', 'userSpaceOnUse').attr('orient', 'auto').append('path').attr('d', 'M0,-3.5L8,0L0,3.5z').attr('class', 'cx-arrow');
    var view = svg.append('g'), gEdges = view.append('g'), gNodes = view.append('g'), gLabels = view.append('g').attr('aria-hidden', 'true');
    var bar = el('div', 'cx-zoom', '<button type="button" data-z="in" aria-label="Zoom in">+</button><button type="button" data-z="out" aria-label="Zoom out">−</button><button type="button" data-z="fit">Reset view</button><button type="button" data-z="freeze" aria-pressed="false">Freeze layout</button>');
    stage.append(bar);
    var readout = el('p', 'cx-readout'); stage.after(readout);
    var hint = window.matchMedia('(hover: none)').matches ? 'Tap a record for details. Use two fingers or the buttons to zoom; one finger scrolls the page.' : 'Point to or focus a record to trace its links and sources. Drag a record to pin it. Hold Ctrl or ⌘ and scroll to zoom.';
    readout.textContent = hint;

    var box0 = stage.getBoundingClientRect();
    var ix, nodes = [], lines = [], centre = null, selected = null, hot = null, frozen = false, touched = false, k = 1, w = box0.width || 600, h = box0.height || 400;
    svg.attr('width', w).attr('height', h);
    var sim = d3.forceSimulation([]).stop();
    var zoom = d3.zoom().scaleExtent([.15, 5])
      // Use our own size: a graph that is still hidden measures zero, which breaks zoom transitions.
      .extent(function () { return [[0, 0], [w, h]]; })
      // One finger and the plain wheel always scroll the page.
      .filter(function (e) { return e.type === 'wheel' ? e.ctrlKey || e.metaKey : e.type.indexOf('touch') === 0 ? e.touches.length > 1 : !e.button && !e.ctrlKey; })
      .on('zoom', function (e) { if (e.sourceEvent) touched = true; k = e.transform.k; view.attr('transform', e.transform); size(); })
      .on('end', declutter);
    svg.call(zoom).on('dblclick.zoom', null);
    svg.on('click', function (e) { if (e.target === svg.node()) on.select(null); });

    function size() { stage.style.setProperty('--k', k); }
    function move(t, instant) { (calm.matches || instant ? svg : svg.transition().duration(250)).call(zoom.transform, t); }
    function fit(instant) {
      if (!nodes.length) return;
      var x = d3.extent(nodes, function (n) { return n.x; }), y = d3.extent(nodes, function (n) { return n.y; });
      var s = Math.min(1.6, (w - (w < 500 ? 125 : 170)) / Math.max(1, x[1] - x[0]), (h - 110) / Math.max(1, y[1] - y[0]));
      move(d3.zoomIdentity.translate(w / 2, h / 2 + 12).scale(s).translate(-(x[0] + x[1]) / 2, -(y[0] + y[1]) / 2), instant);
    }
    function place() {
      gEdges.selectAll('g.cx-edge').each(function (l) {
        var dx = l.target.x - l.source.x, dy = l.target.y - l.source.y, d = Math.hypot(dx, dy) || 1, r = (l.target.r + 5) / d;
        d3.select(this).selectAll('line').attr('x1', l.source.x).attr('y1', l.source.y).attr('x2', l.target.x - dx * r).attr('y2', l.target.y - dy * r);
      });
      gNodes.selectAll('g.cx-node').attr('transform', function (n) { return 'translate(' + n.x + ',' + n.y + ')'; });
      gLabels.selectAll('text.cx-name').attr('x', function (n) { return n.x; }).attr('y', function (n) { return n.y; });
      gLabels.selectAll('text.cx-elabel').attr('x', function (l) { return l.source.x * .45 + l.target.x * .55; }).attr('y', function (l) { return l.source.y * .45 + l.target.y * .55; });
    }
    function lit() { return hot != null ? hot : selected; }
    // Show as many labels as fit without overlapping, most relevant first.
    function declutter() {
      var focus = lit(), boxes = [];
      function rank(n) { return n.i === focus ? 0 : n.i === centre ? 1 : focus != null && linked(n.i, focus) ? 2 : 3 + n.hop; }
      function tryBox(x, y, cw, ch) {
        var b = [x - cw / 2, y - ch, x + cw / 2, y + 3];
        if (boxes.some(function (o) { return b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]; })) return false;
        boxes.push(b); return true;
      }
      nodes.forEach(function (n) { var r = n.r * k; boxes.push([n.x * k - r, n.y * k - r, n.x * k + r, n.y * k + r]); });
      var show = new Set();
      nodes.slice().sort(function (a, b) { return rank(a) - rank(b); }).forEach(function (n) {
        if (tryBox(n.x * k, n.y * k + n.r * k + 14, n.label.length * 6.4 + 4, 13)) show.add(n.i);
      });
      gLabels.selectAll('text.cx-name').classed('is-off', function (n) { return !show.has(n.i); });
      var few = lines.length <= 14, spokes = centre != null && lines.filter(function (l) { return l.source.i === centre || l.target.i === centre; }).length <= 16;
      function ends(l, i) { return l.source.i === i || l.target.i === i; }
      var order = lines.slice().sort(function (a, b) { return (ends(b, focus) - ends(a, focus)) || (ends(b, centre) - ends(a, centre)); }), named = new Set();
      order.forEach(function (l) {
        var mine = focus != null && (l.source.i === focus || l.target.i === focus);
        var spoke = spokes && (l.source.i === centre || l.target.i === centre);
        if (!mine && !(focus == null && (few || spoke))) return;
        if (tryBox((l.source.x * .45 + l.target.x * .55) * k, (l.source.y * .45 + l.target.y * .55) * k + 4, l.label.length * 5.8 + 4, 12)) named.add(l.key);
      });
      gLabels.selectAll('text.cx-elabel').classed('is-off', function (l) { return !named.has(l.key); });
    }
    function linked(a, b) { return lines.some(function (l) { return (l.source.i === a && l.target.i === b) || (l.source.i === b && l.target.i === a); }); }
    function paint() {
      var f = lit();
      function off(i) { return f != null && i !== f && !linked(i, f); }
      gNodes.selectAll('g.cx-node').classed('is-dim', function (n) { return off(n.i); }).classed('is-selected', function (n) { return n.i === selected; }).classed('is-centre', function (n) { return n.i === centre; }).attr('aria-pressed', function (n) { return String(n.i === selected); });
      gLabels.selectAll('text.cx-name').classed('is-dim', function (n) { return off(n.i); });
      gEdges.selectAll('g.cx-edge').classed('is-lit', function (l) { return f != null && (l.source.i === f || l.target.i === f); }).classed('is-dim', function (l) { return f != null && l.source.i !== f && l.target.i !== f; });
      declutter();
    }
    function tell(html) { readout.innerHTML = html || C.esc(hint); }
    function describeLine(l) {
      return l.edges.map(function (e) { return '<strong>' + C.esc(ix.nodes[e.s].name) + '</strong> → <strong>' + C.esc(ix.nodes[e.t].name) + '</strong> ' + C.relationHTML(ix, e, e.s, root); }).join('<br>');
    }
    function describeNode(i) {
      if (i !== centre) {
        var toCentre = lines.filter(function (l) { return (l.source.i === i && l.target.i === centre) || (l.target.i === i && l.source.i === centre); })[0];
        if (toCentre) return describeLine(toCentre);
      }
      var n = ix.nodes[i], count = lines.filter(function (l) { return l.source.i === i || l.target.i === i; }).length;
      return '<strong>' + C.esc(n.name) + '</strong> ' + typeName[n.type] + ' · ' + count + ' link' + (count === 1 ? '' : 's') + ' shown';
    }
    function hover(i, html) { hot = i; paint(); if (html) tell(html); }

    var drag = d3.drag().filter(function (e) { return e.type !== 'touchstart' && !e.button; }).clickDistance(4)
      .on('start', function () { this.__moved = false; })
      .on('drag', function (e, n) { this.__moved = true; n.held = false; n.fx = n.x = e.x; n.fy = n.y = e.y; d3.select(this).classed('is-pinned', true); if (!frozen && !calm.matches) sim.alphaTarget(.15).restart(); else place(); })
      .on('end', function () { sim.alphaTarget(0); if (this.__moved) declutter(); });

    function update(index, sub, state) {
      ix = index;
      var old = new Map(nodes.map(function (n) { return [n.i, n]; })), changed = centre !== state.centre;
      centre = state.centre; selected = state.selected == null ? null : state.selected; hot = null;
      if (changed) touched = false;
      nodes = sub.nodes.map(function (i, at) {
        var n = old.get(i) || {}, v = sub.via.get(i), near = old.get(v), src = ix.nodes[i], a = at * 2.4;
        if (n.x == null) { var d = 40 + 14 * Math.sqrt(at); n.x = (near ? near.x : 0) + Math.cos(a) * d; n.y = (near ? near.y : 0) + Math.sin(a) * d; }
        n.i = i; n.type = src.type; n.name = src.name; n.label = clip(src.name, w < 500 ? 18 : 26); n.hop = sub.hop.get(i); n.r = i === centre ? 13 : n.hop === 2 ? 6 : 9;
        // The focus record holds the middle; anything the reader dragged stays where it was put.
        if (n.held) { n.held = false; n.fx = n.fy = null; }
        if (i === centre) { n.held = true; n.fx = n.x = 0; n.fy = n.y = 0; }
        return n;
      });
      var at = new Map(nodes.map(function (n) { return [n.i, n]; })), pairs = new Map();
      sub.edges.forEach(function (e) {
        var key = Math.min(e.s, e.t) + '-' + Math.max(e.s, e.t);
        if (!pairs.has(key)) pairs.set(key, { key: key, source: at.get(e.s), target: at.get(e.t), edges: [] });
        pairs.get(key).edges.push(e);
      });
      lines = Array.from(pairs.values());
      lines.forEach(function (l) {
        l.edges.sort(function (a, b) { return !!a.status - !!b.status; });
        l.label = clip(l.edges[0].fwd, 30) + (l.edges.length > 1 ? ' +' + (l.edges.length - 1) : '');
        l.weak = l.edges.every(function (e) { return e.status; });
      });
      gEdges.selectAll('g.cx-edge').data(lines, function (l) { return l.key; }).join(function (enter) {
        var g = enter.append('g').attr('class', 'cx-edge');
        g.append('line').attr('class', 'cx-line').attr('marker-end', 'url(#' + uid + ')');
        g.append('line').attr('class', 'cx-hit');
        return g;
      }).classed('is-weak', function (l) { return l.weak; })
        .on('mouseenter', function (e, l) { d3.select(this).classed('is-lit', true); tell(describeLine(l)); })
        .on('mouseleave', function () { paint(); });
      gNodes.selectAll('g.cx-node').data(nodes, function (n) { return n.i; }).join(function (enter) {
        var g = enter.append('g').attr('tabindex', 0).attr('role', 'button');
        g.append('circle').attr('class', 'cx-target').attr('r', 14);
        g.append('path');
        return g.call(drag);
      }).attr('class', function (n) { return 'cx-node cx-node-' + n.type + (n.fx != null && !n.held ? ' is-pinned' : ''); }).attr('data-node', function (n) { return ix.nodes[n.i].key; })
        .attr('aria-label', function (n) {
          var l = lines.filter(function (l) { return (l.source.i === n.i && l.target.i === centre) || (l.target.i === n.i && l.source.i === centre); })[0];
          return n.name + ', ' + typeName[n.type].toLowerCase() + (l ? '. ' + l.edges.map(function (e) { return (e.status ? e.status + ': ' : '') + ix.nodes[e.s].name + ', ' + e.fwd.toLowerCase() + ' ' + ix.nodes[e.t].name + (e.when ? ', ' + e.when : ''); }).join('; ') : '');
        })
        .on('mouseenter', function (e, n) { hover(n.i, describeNode(n.i)); on.hover(n.i); })
        .on('mouseleave', function () { hover(null); on.hover(null); })
        .on('focus', function (e, n) {
          if (!this.matches(':focus-visible')) return;
          hover(n.i, describeNode(n.i)); on.hover(n.i);
          var p = d3.zoomTransform(svg.node()).apply([n.x, n.y]);
          if (p[0] < 20 || p[1] < 50 || p[0] > w - 20 || p[1] > h - 20) move(d3.zoomIdentity.translate(w / 2, h / 2).scale(k).translate(-n.x, -n.y));
        })
        .on('blur', function () { hover(null); on.hover(null); })
        .on('click', function (e, n) { on.select(n.i); })
        .on('keydown', function (e, n) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); on.select(n.i); } })
        .select('path').attr('d', function (n) { return SHAPES[n.type](n.r); });
      gLabels.selectAll('text.cx-elabel').data(lines, function (l) { return l.key; }).join('text').attr('class', 'cx-elabel').text(function (l) { return l.label; });
      gLabels.selectAll('text.cx-name').data(nodes, function (n) { return n.i; }).join('text').attr('class', 'cx-name').style('--r', function (n) { return n.r; }).text(function (n) { return n.label; });

      var many = nodes.length > 60, loose = centre == null, tight = w < 500; // prepared views can be several separate clusters
      sim.stop();
      sim = d3.forceSimulation(nodes)
        .force('link', d3.forceLink(lines).distance(function (l) { return many || (loose && tight) ? 60 : l.source.i === centre || l.target.i === centre ? 135 : 105; }).strength(function (l) { return (centre != null && !many && l.source.i !== centre && l.target.i !== centre && l.source.hop < 2 && l.target.hop < 2 ? .12 : .9) / Math.sqrt(Math.min(degree(l.source), degree(l.target)) + 1); }))
        .force('charge', d3.forceManyBody().strength(many ? -190 : loose && tight ? -150 : loose ? -260 : -420).distanceMax(500))
        .force('collide', d3.forceCollide(many || tight ? 22 : 34))
        .force('x', d3.forceX().strength(loose && tight ? .16 : loose ? .08 : .045)).force('y', d3.forceY().strength(loose ? .12 : .075))
        .alphaDecay(.05).stop();
      // Settle most of the way before drawing, so records do not fly across the screen.
      if (!frozen || changed) sim.tick(calm.matches ? 160 : 70);
      sim.on('tick', place).on('end', function () { if (!touched) fit(); declutter(); });
      size(); place(); paint(); tell();
      if (!touched) fit(true);
      if (!frozen && !calm.matches) sim.alpha(.12).restart();
    }
    function degree(n) { return lines.reduce(function (a, l) { return a + (l.source === n || l.target === n); }, 0); }

    stage.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); on.select(null); } });
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      if (b.dataset.z === 'fit') { touched = false; fit(); }
      else if (b.dataset.z === 'freeze') {
        frozen = !frozen; b.setAttribute('aria-pressed', String(frozen));
        if (frozen) sim.stop(); else { nodes.forEach(function (n) { if (!n.held) n.fx = n.fy = null; }); gNodes.selectAll('.is-pinned').classed('is-pinned', false); if (!calm.matches) sim.alpha(.2).restart(); }
      } else { touched = true; (calm.matches ? svg : svg.transition().duration(150)).call(zoom.scaleBy, b.dataset.z === 'in' ? 1.35 : 1 / 1.35); }
    });
    new ResizeObserver(function () {
      var box = stage.getBoundingClientRect();
      if (!box.width || (box.width === w && box.height === h)) return;
      w = box.width; h = box.height; svg.attr('width', w).attr('height', h);
      if (!touched) fit(true);
    }).observe(stage);
    return {
      update: update,
      select: function (i) { selected = i; hot = null; paint(); },
      highlight: function (i) { hot = i; paint(); },
      focusNode: function (i) { var n = gNodes.selectAll('g.cx-node').filter(function (d) { return d.i === i; }).node(); if (n) n.focus({ preventScroll: true }); },
    };
  }

  function pill(name, value, label, on, extra) {
    return '<label class="cx-pill"><input type="checkbox" name="' + name + '" value="' + value + '"' + (on ? ' checked' : '') + '><span>' + (extra || '') + C.esc(label) + '</span></label>';
  }
  function typePills(on) {
    return C.TYPES.map(function (t) { return pill('type', t[0], t[1], !on || on.has(t[0]), '<i class="cx-dot cx-dot-' + t[0] + '" aria-hidden="true"></i>'); }).join('');
  }
  function checked(box, name) { return new Set(Array.from(box.querySelectorAll('input[name=' + name + ']:checked')).map(function (x) { return x.value; })); }

  window.KehillotGraph = { create: createGraph, loadIndex: loadIndex, loadD3: loadD3, typePills: typePills, pill: pill, checked: checked, typeName: typeName, el: el };

  // ── record pages ──
  document.querySelectorAll('.cx').forEach(function (box) {
    var live = box.querySelector('.cx-live'), list = box.querySelector('.cx-list'), countLine = box.querySelector('.cx-count-line'), localData = box.querySelector('.cx-local');
    var home = box.dataset.key, printed = list.innerHTML, printedCount = countLine.textContent;
    var ix, graph, centre, selected = null, started = false;
    live.hidden = false;
    live.innerHTML = '<p class="cx-open-row"><button type="button" class="btn btn-small btn-ghost cx-toggle" aria-expanded="false">Open interactive graph</button> <span class="cx-status" role="status"></span></p>' +
      '<div class="cx-panel" hidden><div class="cx-tools"><fieldset><legend>Show</legend>' + typePills() + '</fieldset>' +
      '<fieldset><legend>Reach</legend><label class="cx-pill"><input type="radio" name="hops" value="1" checked><span>Direct links</span></label><label class="cx-pill"><input type="radio" name="hops" value="2"><span>Two steps</span></label></fieldset>' +
      '<fieldset><legend>Also include</legend>' + pill('extra', 'match', 'Possible matches', true) + pill('extra', 'served', 'Same-decade colleagues', false) + '</fieldset></div>' +
      '<p class="cx-trail" hidden></p><div class="cx-stage"></div><div class="cx-card" aria-live="polite" hidden></div></div>';
    var toggle = live.querySelector('.cx-toggle'), status = live.querySelector('.cx-status'), panel = live.querySelector('.cx-panel');
    var tools = live.querySelector('.cx-tools'), trail = live.querySelector('.cx-trail'), card = live.querySelector('.cx-card');
    if (localData) tools.querySelectorAll('fieldset').forEach(function (f, n) { if (n) f.hidden = true; });

    function filters() {
      var extra = checked(tools, 'extra'), kinds = new Set(Object.keys(C.KINDS));
      ['match', 'served'].forEach(function (x) { if (!extra.has(x)) kinds.delete(x); });
      return { types: checked(tools, 'type'), kinds: kinds };
    }
    function draw() {
      var f = filters(), hops = +tools.querySelector('input[name=hops]:checked').value;
      var sub = C.subgraph(ix, [centre], { hops: hops, limit: 60, filters: f });
      graph.update(ix, sub, { centre: centre, selected: selected });
      list.innerHTML = C.listHTML(ix, centre, root, { filters: f, focusable: true, graph: hops === 2 ? sub : null });
      countLine.textContent = 'Linked to ' + (C.countText(ix, centre, f) || 'no records with these choices') + '.';
      status.textContent = sub.total > sub.nodes.length ? 'The graph shows ' + sub.nodes.length + ' of ' + sub.total.toLocaleString('en-US') + ' records.' + (hops === 1 ? ' The list below has them all.' : '') : '';
      var away = ix.nodes[centre].key !== home;
      trail.hidden = !away;
      if (away) trail.innerHTML = 'Centered on <strong>' + C.esc(ix.nodes[centre].name) + '</strong>. <button type="button" class="link-button" data-home>Back to ' + C.esc(ix.nodes[ix.byKey.get(home)].name) + '</button>';
    }
    function show(i) {
      selected = i;
      if (i == null) { card.hidden = true; card.innerHTML = ''; graph.select(null); return; }
      var n = ix.nodes[i];
      card.hidden = false;
      card.innerHTML = '<p class="cx-kicker"><i class="cx-dot cx-dot-' + n.type + '" aria-hidden="true"></i>' + typeName[n.type] + (n.sub ? ' · ' + C.esc(n.sub) : '') + '</p><h3>' + C.esc(n.name) + '</h3>' +
        (n.summary ? '<p>' + C.esc(n.summary.length > 220 ? n.summary.slice(0, 217).trim() + '…' : n.summary) + '</p>' : '') +
        '<p class="cx-card-actions">' + (i !== centre ? '<button type="button" class="btn btn-small" data-centre>Center the graph here</button> ' : '') +
        (n.key !== home ? '<a class="btn btn-small btn-ghost" href="' + C.esc(root + n.href) + '">Open record</a> ' : '') + '<button type="button" class="btn btn-small btn-ghost" data-close>Close</button></p>';
      graph.select(i);
    }
    function recentre(i) { centre = i; show(null); draw(); }

    function start() {
      if (started) return Promise.resolve();
      started = true; status.textContent = 'Loading the graph…'; panel.hidden = false;
      return Promise.all([localData ? Promise.resolve(C.createIndex(JSON.parse(localData.textContent))) : loadIndex(), loadD3()]).then(function (r) {
        ix = r[0]; centre = ix.byKey.get(home);
        graph = createGraph(live.querySelector('.cx-stage'), { select: show, hover: function (i) {
          list.querySelectorAll('.is-lit').forEach(function (x) { x.classList.remove('is-lit'); });
          if (i != null) list.querySelectorAll('[data-key="' + CSS.escape(ix.nodes[i].key) + '"]').forEach(function (x) { x.classList.add('is-lit'); });
        } });
        draw();
      }).catch(function () { started = false; panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.textContent = 'Open interactive graph'; status.textContent = 'The graph could not load. The list below is complete.'; });
    }
    function open(yes) {
      panel.hidden = !yes; toggle.setAttribute('aria-expanded', String(yes)); toggle.textContent = yes ? 'Close interactive graph' : 'Open interactive graph';
      if (yes) { if (started) draw(); else start(); }
      else { list.innerHTML = printed; countLine.textContent = printedCount; status.textContent = ''; if (ix) { centre = ix.byKey.get(home); show(null); } }
    }
    toggle.addEventListener('click', function () { open(panel.hidden); });
    tools.addEventListener('change', function () { if (ix) { show(null); draw(); } });
    trail.addEventListener('click', function (e) { if (e.target.closest('[data-home]')) { recentre(ix.byKey.get(home)); toggle.focus({ preventScroll: true }); } });
    card.addEventListener('click', function (e) {
      var was = selected;
      if (e.target.closest('[data-centre]')) { recentre(was); graph.focusNode(was); }
      else if (e.target.closest('[data-close]')) { show(null); graph.focusNode(was); }
    });
    list.addEventListener('click', function (e) { var b = e.target.closest('[data-pick]'); if (b && ix) { show(ix.byKey.get(b.dataset.pick)); card.scrollIntoView({ block: 'nearest', behavior: calm.matches ? 'auto' : 'smooth' }); } });
    ['mouseover', 'focusin'].forEach(function (t) { list.addEventListener(t, function (e) { var li = e.target.closest('li[data-key]'); if (graph && !panel.hidden) graph.highlight(li ? ix.byKey.get(li.dataset.key) : null); }); });
    ['mouseleave', 'focusout'].forEach(function (t) { list.addEventListener(t, function () { if (graph && !panel.hidden) graph.highlight(null); }); });

    // Wide screens open the graph as the section comes into view; phones wait for the button.
    if (window.matchMedia('(min-width: 768px)').matches && 'IntersectionObserver' in window) {
      var seen = new IntersectionObserver(function (es) { if (es.some(function (x) { return x.isIntersecting; })) { seen.disconnect(); if (!started) open(true); } }, { rootMargin: '150px' });
      seen.observe(box);
    }
  });
})();
