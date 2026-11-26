/* Verty homepage mirror bridge.
 *
 * Runs inside every mirrored page. It does nothing unless the page is shown in
 * a frame of the review app (the "shell") whose origin is listed exactly in
 * window.__VM_CFG.parents (set by __mirror/config.js, loaded before this file).
 * All state (opinions, proposals, people) lives in the shell; the bridge only
 * reports what was clicked and draws what the shell asks for.
 * See docs/CONTRACT.md section 5.
 */
(function () {
  'use strict';
  if (window.parent === window) return;
  if (window.__VM_BRIDGE__) return;

  // Apps Script web app frames are served from
  // https://n-<hash>-<k>lu-script.googleusercontent.com where k can change with
  // the order of signed-in accounts. A listed origin of that form allows every
  // k from 0 to 9 (CONTRACT 11.5, GAS-02). Same function as in stage.html.
  function expandParents(list) {
    var out = [];
    var re = /^(https:\/\/n-[a-z0-9]+-)\d+(lu-script\.googleusercontent\.com)$/;
    if (!list || typeof list.length !== 'number') return out;
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (typeof o !== 'string' || !o) continue;
      if (out.indexOf(o) < 0) out.push(o);
      var m = re.exec(o);
      if (!m) continue;
      for (var k = 0; k < 10; k++) {
        var v = m[1] + k + m[2];
        if (out.indexOf(v) < 0) out.push(v);
      }
    }
    return out;
  }

  var CFG = window.__VM_CFG || {};
  var PARENTS = expandParents(CFG.parents);
  if (!PARENTS.length) return;
  window.__VM_BRIDGE__ = 1;

  var script = document.currentScript;
  var STAGE = !!(script && script.getAttribute('data-stage') && window.__VM_STAGE);
  var ROOT = (function () {
    try { return new URL('..', script.src).href; } catch (e) { return location.origin + '/'; }
  })();
  var INLINE = { SPAN: 1, EM: 1, STRONG: 1, B: 1, I: 1, U: 1, SMALL: 1, MARK: 1, SUP: 1, SUB: 1, BR: 1, WBR: 1 };
  var MEDIA = { IMG: 1, VIDEO: 1, CANVAS: 1, SVG: 1, PICTURE: 1 };
  var COLORS = {
    'new': '#D97706', hold: '#6B7280', accepted: '#0075BE', doing: '#7C3AED',
    shipped: '#059669', rejected: '#9CA3AF', dup: '#9CA3AF', withdrawn: '#9CA3AF'
  };

  var parentOrigin = null;
  var mode = 'view';
  var initDone = false;    // the shell's init has come (CONTRACT 11.12 S-01)
  var pins = [];
  var pinEls = {};
  var resolved = {};
  var previewed = [];
  var syncScroll = false;
  var layer = null;
  var hl = null;
  var flash = null;
  var pickBtn = null;
  var pending = null;      // touch pick waiting for the confirm button: {el, x, y}
  var lastTouchAt = 0;
  var lastStates = '';
  var applying = null;     // scroll position set from the other frame: {target, moved, since}
  var scrollTimer = 0;

  function allowed(origin) {
    return PARENTS.indexOf(origin) >= 0;
  }

  // Where may a message go before the shell has written to us? Only to an
  // allowed origin. Chrome and Safari tell us the parent origin directly;
  // elsewhere the message is offered to each allowed origin and the browser
  // delivers it only to the one that matches.
  function targets() {
    if (parentOrigin) return [parentOrigin];
    var anc = location.ancestorOrigins;
    if (anc && anc.length && anc[0] && anc[0] !== 'null') return allowed(anc[0]) ? [anc[0]] : [];
    return PARENTS;
  }

  function post(msg) {
    msg.vm = 1;
    var list = targets();
    for (var i = 0; i < list.length; i++) {
      try { window.parent.postMessage(msg, list[i]); } catch (e) { /* parent gone */ }
    }
  }

  /* ---------- text and path helpers ---------- */

  // Same as VMCore.normText. JS \s has no U+0085, so it is named (CONTRACT 11.13 T-04).
  function normText(s) {
    return String(s == null ? '' : s)
      .replace(/ /g, ' ')
      .replace(/[⁠​﻿]/g, '')
      .replace(/[\s\u0085]+/g, ' ')
      .replace(/^ | $/g, '');
  }

  // Same as VMCore.normForMatch (CONTRACT 11.3): normText, then typographic
  // quotes, dashes, ellipsis and the ideographic space folded to plain forms.
  // A folded ideographic space can sit next to another space or at an end,
  // so normText runs again afterwards, as in core.
  function normForMatch(s) {
    return normText(normText(s)
      .replace(/[“”„‟]/g, '"')
      .replace(/[‘’‚‛]/g, "'")
      .replace(/[‐‑‒–—―]/g, '-')
      .replace(/…/g, '...')
      .replace(/　/g, ' '));
  }

  // Same as VMCore.similar (CONTRACT 11.10 INT-04): normForMatch, drop all
  // spaces, split into characters (code points, Array.from), then the Dice
  // coefficient of the two bigram multisets. Shorter than 2 characters: 1 when
  // equal, else 0. The bridge does not load core, so the calculation lives
  // here too; tests/bridge_check.mjs compares the two.
  function similar(a, b) {
    var x = Array.from(normForMatch(a).replace(/[\s\u0085]+/g, ''));
    var y = Array.from(normForMatch(b).replace(/[\s\u0085]+/g, ''));
    if (x.length < 2 || y.length < 2) return x.join('') === y.join('') ? 1 : 0;
    var grams = Object.create(null);
    var i, g;
    for (i = 0; i < x.length - 1; i++) { g = x[i] + x[i + 1]; grams[g] = (grams[g] || 0) + 1; }
    var hit = 0;
    for (i = 0; i < y.length - 1; i++) {
      g = y[i] + y[i + 1];
      if (grams[g] > 0) { grams[g]--; hit++; }
    }
    return (2 * hit) / ((x.length - 1) + (y.length - 1));
  }

  function textWithBreaks(el) {
    var out = '';
    (function walk(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1) {
          if (c.tagName === 'BR') out += '\n';
          else if (c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE') walk(c);
        }
      }
    })(el);
    return out.split('\n').map(normText).join('\n').replace(/^\n+|\n+$/g, '');
  }

  function sitePath(href) {
    var u;
    try { u = new URL(href, location.href); } catch (e) { return null; }
    var rootUrl = new URL(ROOT);
    if (u.origin !== rootUrl.origin) return null;
    if (u.pathname.indexOf(rootUrl.pathname) !== 0) return null;
    var p = '/' + u.pathname.slice(rootUrl.pathname.length);
    p = p.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
    return p;
  }

  function currentPath() {
    if (STAGE && window.__VM_STAGE && window.__VM_STAGE.path) return window.__VM_STAGE.path;
    return sitePath(location.href) || '/';
  }

  function tagOf(el) { return (el.tagName || '').toLowerCase(); }

  function isOurs(el) {
    return !!(el && el.closest && el.closest('.vm-layer, .vm-toast'));
  }

  /* ---------- anchors ---------- */

  function uniqueId(el) {
    var id = el.getAttribute && el.getAttribute('id');
    if (!id) return null;
    try {
      if (document.querySelectorAll('#' + CSS.escape(id)).length === 1) return id;
    } catch (e) { /* bad id */ }
    return null;
  }

  function buildSelector(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1) {
      var tag = tagOf(node);
      var id = uniqueId(node);
      if (id) { parts.unshift('#' + CSS.escape(id)); break; }
      if (tag === 'main' || tag === 'header' || tag === 'footer' || tag === 'body') { parts.unshift(tag); break; }
      var parent = node.parentElement;
      var part = tag;
      if (parent) {
        var same = 0, index = 0;
        for (var c = parent.firstElementChild; c; c = c.nextElementSibling) {
          if (c.tagName === node.tagName) { same++; if (c === node) index = same; }
        }
        if (same > 1) part += ':nth-of-type(' + index + ')';
      }
      parts.unshift(part);
      node = parent;
      if (parts.length > 14) break;
    }
    return parts.join(' > ');
  }

  function sectionOf(el) {
    var node = el;
    var fallback = null;
    while (node && node.nodeType === 1) {
      var id = uniqueId(node);
      if (id) {
        var tag = tagOf(node);
        if (tag === 'section' || tag === 'main' || tag === 'header' || tag === 'footer' || tag === 'article') return id;
        if (!fallback && node !== el) fallback = id;
      }
      node = node.parentElement;
    }
    return fallback;
  }

  function mediaKey(el) {
    var tag = el.tagName;
    var src = '';
    if (tag === 'IMG') src = el.getAttribute('src') || el.currentSrc || '';
    else if (tag === 'VIDEO') src = el.getAttribute('data-v43-src') || el.getAttribute('poster') || el.currentSrc || '';
    else return null;
    if (!src || /^(data|blob):/.test(src)) return null;
    var p = sitePath(src);
    return p ? p.replace(/^\//, '') : src.slice(-120);
  }

  function pickTarget(el) {
    if (!el || el.nodeType !== 1 || isOurs(el)) return null;
    if (el.tagName === 'HTML' || el.tagName === 'BODY') return null;
    var svg = el.closest && el.closest('svg');
    if (svg) el = svg;
    if (el.tagName === 'SOURCE' && el.parentElement) el = el.parentElement;
    if (el.tagName === 'PICTURE') el = el.querySelector('img') || el;
    if (MEDIA[el.tagName.toUpperCase()]) return el;
    while (INLINE[el.tagName] && el.parentElement && el.parentElement.tagName !== 'BODY') el = el.parentElement;
    return el;
  }

  function buildAnchor(el, clientX, clientY) {
    var rect = el.getBoundingClientRect();
    var exact = normText(el.textContent || '').slice(0, 200);
    var prefix = '', suffix = '';
    var section = sectionOf(el);
    if (exact) {
      var root = (section && document.getElementById(section)) || document.body;
      var whole = normText(root.textContent || '');
      var at = whole.indexOf(exact);
      if (at >= 0) {
        prefix = whole.slice(Math.max(0, at - 40), at);
        suffix = whole.slice(at + exact.length, at + exact.length + 40);
      }
    }
    var vw = window.innerWidth;
    var px = rect.width ? (clientX - rect.left) / rect.width : 0.5;
    var py = rect.height ? (clientY - rect.top) / rect.height : 0.5;
    return {
      sel: buildSelector(el),
      tag: tagOf(el),
      section: section,
      text: { exact: exact, prefix: prefix, suffix: suffix },
      media: mediaKey(el),
      point: { x: Math.min(1, Math.max(0, +px.toFixed(3))), y: Math.min(1, Math.max(0, +py.toFixed(3))) },
      vw: vw,
      device: vw < 600 ? 'mobile' : (vw < 1000 ? 'tablet' : 'desktop')
    };
  }

  // Text of an element for matching anchors. While a preview has replaced an
  // element's text, the text from before the preview is used, so the pin of the
  // item being previewed keeps its state (CONTRACT 11.5, MY-10).
  function textOf(el) {
    for (var i = 0; i < previewed.length; i++) {
      if (previewed[i].el === el) return previewed[i].text;
    }
    return normText(el.textContent || '').slice(0, 200);
  }

  function sameText(have, want) {
    return have === want || normForMatch(have) === normForMatch(want);
  }

  function wantText(anchor) {
    return anchor.text && typeof anchor.text.exact === 'string' ? anchor.text.exact : '';
  }

  function findByText(root, anchor) {
    var want = wantText(anchor);
    if (!want || typeof anchor.tag !== 'string' || !anchor.tag) return null;
    var list;
    try { list = root.querySelectorAll(anchor.tag); } catch (e) { return null; }
    for (var i = 0; i < list.length; i++) {
      if (isOurs(list[i])) continue;
      if (sameText(textOf(list[i]), want)) return list[i];
    }
    return null;
  }

  function findByMedia(anchor) {
    if (!anchor.media) return null;
    var list = document.querySelectorAll('img, video');
    for (var i = 0; i < list.length; i++) {
      var key = mediaKey(list[i]);
      if (key && key === anchor.media) return list[i];
    }
    return null;
  }

  // Re-find an anchor (CONTRACT 11.5, SHIP-11):
  //   selector element with the same tag and the same text -> ok
  //   same tag and similar text (similar >= 0.5)           -> fuzzy, on that element
  //   same tag and same text inside the section, then the whole page -> fuzzy
  //   pictures by their media key                           -> fuzzy
  //   otherwise lost. A selector element that only shares the tag is not used.
  function resolveAnchor(anchor) {
    if (!anchor || typeof anchor !== 'object') return { el: null, state: 'lost' };
    var want = wantText(anchor);
    var el = null;
    try { el = typeof anchor.sel === 'string' && anchor.sel ? document.querySelector(anchor.sel) : null; } catch (e) { el = null; }
    if (el && isOurs(el)) el = null;
    if (el && tagOf(el) === anchor.tag) {
      if (anchor.media) {
        if (mediaKey(el) === anchor.media) return { el: el, state: 'ok' };
      } else {
        var have = textOf(el);
        if (!want || sameText(have, want)) return { el: el, state: 'ok' };
        if (similar(have, want) >= 0.5) return { el: el, state: 'fuzzy' };
      }
    }
    var scope = typeof anchor.section === 'string' && anchor.section && document.getElementById(anchor.section);
    var found = (scope && findByText(scope, anchor)) || findByText(document.body, anchor);
    if (found) return { el: found, state: 'fuzzy' };
    var byMedia = findByMedia(anchor);
    if (byMedia) return { el: byMedia, state: 'fuzzy' };
    return { el: null, state: 'lost' };
  }

  /* ---------- overlay ---------- */

  function ensureLayer() {
    if (layer && layer.isConnected) return layer;
    var style = document.createElement('style');
    style.setAttribute('data-vm', '1');
    style.textContent =
      '.vm-layer{position:absolute;left:0;top:0;width:100%;height:0;pointer-events:none;z-index:2147483000;font:600 12px/1 system-ui,-apple-system,"Segoe UI",sans-serif}' +
      '.vm-hl{position:absolute;box-sizing:border-box;border:2px solid #0075BE;background:rgba(0,117,190,.10);border-radius:3px;display:none}' +
      '.vm-flash{position:absolute;box-sizing:border-box;border:3px solid #F59E0B;border-radius:4px;display:none;animation:vm-blink .5s ease-in-out 3}' +
      '@keyframes vm-blink{50%{opacity:.25}}' +
      '.vm-pin{position:absolute;min-width:24px;height:24px;padding:0 6px;box-sizing:border-box;border-radius:12px;color:#fff;display:flex;align-items:center;justify-content:center;pointer-events:auto;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.35);border:2px solid #fff;user-select:none}' +
      '.vm-pin[data-state="fuzzy"]{border-style:dashed}' +
      // CONTRACT 11.11 R-03: placeBadge sets transform-origin, so a chosen pin grows away from its element.
      '.vm-pin.vm-on{transform:scale(1.25);z-index:2}' +
      // CONTRACT 11.12 S-02: in a row of two or more pins the chosen one keeps its size and place;
      // only its mark changes, all inside its own box (yellow border, dark inner ring).
      '.vm-pin.vm-row.vm-on{transform:none;border-color:#FBBF24;box-shadow:inset 0 0 0 2px #111827,0 1px 4px rgba(0,0,0,.35)}' +
      '@media (max-width:599px){.vm-pin{min-width:20px;height:20px;padding:0 4px;border-radius:10px;font-size:11px}}' +
      '.vm-pickbtn{position:absolute;display:none;pointer-events:auto;cursor:pointer;background:#0075BE;color:#fff;border:0;border-radius:18px;padding:0 14px;height:36px;font:600 14px/36px system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);white-space:nowrap;z-index:3}' +
      '.vm-edit{outline:2px dashed #7C3AED!important;outline-offset:2px}' +
      'html.vm-pick, html.vm-pick *{cursor:crosshair!important}' +
      'html.vm-pick .vm-pickbtn{cursor:pointer!important}' +
      '.vm-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#111827;color:#fff;padding:10px 14px;border-radius:8px;font:500 13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;z-index:2147483001;box-shadow:0 4px 16px rgba(0,0,0,.3);max-width:80vw}';
    (document.head || document.documentElement).appendChild(style);
    layer = document.createElement('div');
    layer.className = 'vm-layer';
    layer.setAttribute('aria-hidden', 'true');
    hl = document.createElement('div');
    hl.className = 'vm-hl';
    flash = document.createElement('div');
    flash.className = 'vm-flash';
    pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'vm-pickbtn';
    pickBtn.textContent = '이 자리에 의견';
    pickBtn.addEventListener('click', onPickButton);
    layer.appendChild(hl);
    layer.appendChild(flash);
    layer.appendChild(pickBtn);
    document.documentElement.appendChild(layer);
    return layer;
  }

  function boxAt(box, el) {
    var r = el.getBoundingClientRect();
    box.style.left = (r.left + window.scrollX) + 'px';
    box.style.top = (r.top + window.scrollY) + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
    box.style.display = 'block';
  }

  function toast(text) {
    var t = document.createElement('div');
    t.className = 'vm-toast';
    t.textContent = text;
    document.documentElement.appendChild(t);
    setTimeout(function () { t.remove(); }, 2600);
  }

  // The badge sits outside the element's top-left corner: the circle (white
  // border included) is moved left and up by 85% of its diameter from the
  // corner, so its edge just meets the corner and does not overlap the
  // element box or the first letters (CONTRACT 11.10 INT-03). A wider capsule
  // (two or more digits) puts its right end where the circle would be. If that
  // would leave the visible page on the left, it is lined up with the
  // element's left edge and lifted fully above the element instead (11.5, MY-04).
  //
  // CONTRACT 11.11 R-03: several pins of one element are laid side by side in
  // number order. From the second on, each moves left by (its width + 2px).
  // When the row does not fit on the left, the whole row takes the left-edge
  // rule and runs to the right instead. A chosen single pin (.vm-on, scale
  // 1.25) grows from the point of its outline nearest the element, so it does
  // not come closer to the element box. CONTRACT 11.12 S-02: a chosen pin in a
  // row of two or more does not grow (only its mark changes), and a chosen
  // single pin never grows past the left edge of the screen.
  var PIN_SHIFT = 0.85;
  var PIN_GAP = 2;
  function placeRow(row, r) {
    var elLeft = r.left + window.scrollX;
    var elTop = r.top + window.scrollY;
    var sizes = [];
    var total = 0;
    for (var i = 0; i < row.length; i++) {
      var w = row[i].offsetWidth || 24;
      var h = row[i].offsetHeight || 24;
      sizes.push({ w: w, h: h });
      total += (i ? w + PIN_GAP : 0);
    }
    var first = sizes[0];
    var x = elLeft + (1 - PIN_SHIFT) * first.h - first.w;
    var y = elTop - PIN_SHIFT * first.h;
    var edge = x - total < window.scrollX;
    if (edge) {
      x = Math.max(window.scrollX, elLeft);
      y = elTop - first.h - 1;
    }
    var maxRight = document.documentElement.scrollWidth;
    for (var k = 0; k < row.length; k++) {
      var s = sizes[k];
      if (k) x = edge ? x + sizes[k - 1].w + PIN_GAP : x - s.w - PIN_GAP;
      var badge = row[k];
      // S-02: a pin in a row of two or more does not grow when chosen (.vm-row)
      badge.classList.toggle('vm-row', row.length > 1);
      // floor: whole pixels away from the corner, never towards it
      var left = Math.floor(Math.max(0, Math.min(maxRight - s.w, x)));
      badge.style.left = left + 'px';
      badge.style.top = Math.floor(Math.max(0, edge ? elTop - s.h - 1 : y)) + 'px';
      if (edge) {
        // above the element: grow up and to the right from the bottom-left corner
        badge.style.transformOrigin = '0 100%';
      } else {
        // the point of the right end circle nearest the element's corner (45 degrees)
        var rad = s.h / 2;
        var o = rad + rad * Math.SQRT1_2;
        var ox = s.w - s.h + o;
        var oy = o;
        // S-02: grown 1.25 times, the pin's left side is at left - ox / 4. Keep it on
        // the screen (x >= 0): move the origin left by d and, so the grown pin does
        // not come closer to the element, down by the same d (it then grows upwards).
        var room = (left - window.scrollX) * 4;
        if (ox > room) {
          var d = ox - Math.max(0, room);
          ox -= d;
          oy += d;
        }
        badge.style.transformOrigin = ox.toFixed(2) + 'px ' + oy.toFixed(2) + 'px';
      }
    }
  }

  // CONTRACT 11.11 R-04: an element that was found but is not drawn (inside a
  // closed details, a display:none parent, a later step of a form) has no box.
  function drawn(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    if (!el.getClientRects().length) return false;
    var r = el.getBoundingClientRect();
    return !!(r.width || r.height);
  }

  function shownState(hit) {
    if (hit.el && !drawn(hit.el)) return 'hidden';
    return hit.state;
  }

  var STATE_RANK = { ok: 4, fuzzy: 3, hidden: 2, lost: 1 };

  // CONTRACT 11.11 R-05: a text edit pin may carry alt, the other text
  // (before or after the edit). Find by the anchor; unless that is ok, try
  // again with alt in place of anchor.text.exact and keep the better result
  // (ok > fuzzy > hidden > lost; the first wins a tie).
  function resolvePin(pin) {
    if (!pin.anchor) return { el: null, state: 'none' };
    var a = resolveAnchor(pin.anchor);
    var sa = shownState(a);
    if (sa === 'ok') return a;
    var alt = typeof pin.alt === 'string' ? normText(pin.alt).slice(0, 200) : '';
    if (!alt || !pin.anchor || typeof pin.anchor !== 'object') return a;
    var text = pin.anchor.text && typeof pin.anchor.text === 'object' ? pin.anchor.text : {};
    var other = {};
    for (var k in pin.anchor) if (Object.prototype.hasOwnProperty.call(pin.anchor, k)) other[k] = pin.anchor[k];
    other.text = { exact: alt, prefix: text.prefix || '', suffix: text.suffix || '' };
    var b = resolveAnchor(other);
    return (STATE_RANK[shownState(b)] || 0) > (STATE_RANK[sa] || 0) ? b : a;
  }

  function pinOrder(a, b) {
    var na = Number(a.pin.n), nb = Number(b.pin.n);
    var fa = isFinite(na), fb = isFinite(nb);
    if (fa && fb && na !== nb) return na - nb;
    if (fa !== fb) return fa ? -1 : 1;
    return a.order - b.order;
  }

  function placePins() {
    ensureLayer();
    var states = {};
    var seen = {};
    var groups = [];
    for (var i = 0; i < pins.length; i++) {
      var pin = pins[i];
      if (!pin || pin.id == null) continue;
      var id = String(pin.id).slice(0, 40);
      seen[id] = 1;
      var hit = resolved[id];
      if (!hit || (hit.el && !hit.el.isConnected)) hit = resolved[id] = resolvePin(pin);
      var state = shownState(hit);
      if (pin.anchor) states[id] = state;
      var el = pinEls[id];
      if (!hit.el || state === 'hidden') {
        if (el) { el.style.display = 'none'; el.setAttribute('data-state', state); }
        continue;
      }
      if (!el) {
        el = pinEls[id] = document.createElement('div');
        el.className = 'vm-pin';
        el.setAttribute('data-id', id);
        el.addEventListener('click', onPinClick, true);
        layer.appendChild(el);
      }
      el.style.display = 'flex';
      el.style.background = COLORS[pin.status] || '#0075BE';
      el.setAttribute('data-state', state);
      el.textContent = String(pin.n == null ? '' : pin.n).slice(0, 8);
      var g = null;
      for (var j = 0; j < groups.length; j++) if (groups[j].el === hit.el) { g = groups[j]; break; }
      if (!g) groups.push(g = { el: hit.el, items: [] });
      g.items.push({ pin: pin, badge: el, order: i });
    }
    for (var gi = 0; gi < groups.length; gi++) {
      var items = groups[gi].items.sort(pinOrder);
      var row = [];
      for (var m = 0; m < items.length; m++) row.push(items[m].badge);
      placeRow(row, groups[gi].el.getBoundingClientRect());
    }
    for (var key in pinEls) {
      if (!seen[key]) { pinEls[key].remove(); delete pinEls[key]; delete resolved[key]; }
    }
    var packed = JSON.stringify(states);
    if (packed !== lastStates) { lastStates = packed; post({ type: 'pins', states: states }); }
  }

  function onPinClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var id = ev.currentTarget.getAttribute('data-id');
    markPin(id);
    post({ type: 'pin', id: id });
  }

  function markPin(id) {
    for (var key in pinEls) pinEls[key].classList.toggle('vm-on', key === String(id));
  }

  function focusPin(id) {
    var hit = resolved[String(id)];
    if (!hit || !hit.el) return;
    // R-04: a hidden element has nothing to show; its state stays hidden in 'pins'.
    if (!drawn(hit.el)) return;
    markPin(id);
    try { hit.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { hit.el.scrollIntoView(); }
    var tries = 0;
    var timer = setInterval(function () {
      if (!hit.el.isConnected || tries++ > 12) { clearInterval(timer); flash.style.display = 'none'; return; }
      boxAt(flash, hit.el);
    }, 150);
  }

  /* ---------- preview of text edits ---------- */

  function clearPreview() {
    for (var i = 0; i < previewed.length; i++) {
      var p = previewed[i];
      if (p.el.isConnected) { p.el.innerHTML = p.html; p.el.classList.remove('vm-edit'); }
    }
    previewed = [];
  }

  function applyPreview(ops) {
    clearPreview();
    if (!ops || !ops.length) return;
    for (var i = 0; i < ops.length && i < 50; i++) {
      var op = ops[i];
      if (!op || op.op !== 'text') continue;
      var hit = resolveAnchor(op.anchor);
      if (!hit.el) continue;
      previewed.push({ el: hit.el, html: hit.el.innerHTML, text: textOf(hit.el) });
      var lines = String(op.value == null ? '' : op.value).slice(0, 4000).split('\n');
      hit.el.textContent = '';
      for (var j = 0; j < lines.length; j++) {
        if (j) hit.el.appendChild(document.createElement('br'));
        hit.el.appendChild(document.createTextNode(lines[j]));
      }
      hit.el.classList.add('vm-edit');
      if (i === 0) { try { hit.el.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ } }
    }
  }

  /* ---------- pick mode and links ---------- */

  function hidePickUi() {
    pending = null;
    if (hl) hl.style.display = 'none';
    if (pickBtn) pickBtn.style.display = 'none';
  }

  function setMode(next) {
    mode = next === 'pick' ? 'pick' : 'view';
    document.documentElement.classList.toggle('vm-pick', mode === 'pick');
    hidePickUi();
  }

  // CONTRACT 11.11 R-12: the text of the first h1 to h4 inside the section
  // element, spaces folded, one line, at most 60 characters. '' when none.
  function sectionTitle(section) {
    if (typeof section !== 'string' || !section) return '';
    var root = document.getElementById(section);
    if (!root) return '';
    var list = root.querySelectorAll('h1, h2, h3, h4');
    for (var i = 0; i < list.length; i++) {
      if (isOurs(list[i])) continue;
      var t = normText(String(list[i].textContent || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
      if (t) return Array.from(t).slice(0, 60).join('').replace(/ $/, '');
    }
    return '';
  }

  function sendPicked(el, x, y) {
    if (!el || !el.isConnected) return;
    var rect = el.getBoundingClientRect();
    var anchor = buildAnchor(el, x, y);
    var msg = {
      type: 'picked',
      anchor: anchor,
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
      text: textWithBreaks(el).slice(0, 2000),
      html_head: (el.outerHTML || '').slice(0, 300)
    };
    var st = sectionTitle(anchor.section);
    if (st) msg.section_title = st;
    post(msg);
  }

  // Touch: the first tap only marks the element and shows the confirm button.
  function offerTouchPick(el, x, y) {
    ensureLayer();
    pending = { el: el, x: x, y: y };
    boxAt(hl, el);
    var r = el.getBoundingClientRect();
    pickBtn.style.display = 'block';
    var bw = pickBtn.offsetWidth || 130;
    var bh = pickBtn.offsetHeight || 36;
    var left = r.left + window.scrollX;
    left = Math.max(window.scrollX + 6, Math.min(left, window.scrollX + window.innerWidth - bw - 6));
    var top = r.bottom + window.scrollY + 6;
    if (r.bottom + bh + 12 > window.innerHeight) top = Math.max(window.scrollY + 6, r.top + window.scrollY - bh - 6);
    pickBtn.style.left = left + 'px';
    pickBtn.style.top = top + 'px';
  }

  function onPickButton(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (mode !== 'pick' || !pending) return;
    var p = pending;
    hidePickUi();
    sendPicked(p.el, p.x, p.y);
  }

  document.addEventListener('mousemove', function (ev) {
    if (mode !== 'pick' || pending) return;
    if (Date.now() - lastTouchAt < 1000) return;
    var el = pickTarget(ev.target);
    ensureLayer();
    if (el) boxAt(hl, el); else hl.style.display = 'none';
  }, true);

  ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].forEach(function (name) {
    document.addEventListener(name, function (ev) {
      if ((name === 'pointerdown' && ev.pointerType === 'touch') || name === 'touchstart') lastTouchAt = Date.now();
      if (mode === 'pick' && !isOurs(ev.target)) ev.stopPropagation();
    }, { capture: true, passive: true });
  });

  function linkOf(ev) {
    var t = ev.target;
    return t && t.closest ? t.closest('a[href]') : null;
  }

  // The absolute address of a link (SVG links keep theirs in href.baseVal).
  function hrefOf(link) {
    var h = link.href;
    if (typeof h !== 'string') h = h && typeof h.baseVal === 'string' ? h.baseVal : link.getAttribute('href') || '';
    try { return new URL(h, document.baseURI).href; } catch (e) { return ''; }
  }

  // What a link leads to (CONTRACT 11.12 S-01):
  //   out  - outside the copy
  //   file - inside the copy, not a page: the last path part has an extension other than .html
  //   frag - the page shown now, with a fragment (#id, '#', or this path + #id)
  //   same - the page shown now, without a fragment
  //   page - another page of the copy
  function linkKind(link) {
    var href = hrefOf(link);
    var path = href ? sitePath(href) : null;
    if (path === null) return { type: 'out', href: href };
    var u = new URL(href);
    var last = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
    var ext = /^[^.].*\.([A-Za-z0-9]+)$/.exec(last);
    if (ext && ext[1].toLowerCase() !== 'html') return { type: 'file', href: href };
    if (path === currentPath()) {
      if (href.indexOf('#') >= 0) return { type: 'frag', href: href, hash: u.hash, path: path };
      return { type: 'same', href: href, path: path };
    }
    return { type: 'page', href: href, path: path };
  }

  // Stage mode: bring the element of a fragment into view, without a history
  // entry (the drawn document must not be left). '#' or '#top' goes to the top.
  function showFragment(hash) {
    var id = String(hash || '').replace(/^#/, '');
    try { id = decodeURIComponent(id); } catch (e) { /* keep as written */ }
    var el = id ? document.getElementById(id) : null;
    if (!el && id) el = document.getElementsByName(id)[0] || null;
    if (el) { el.scrollIntoView(); return; }
    if (!id || id.toLowerCase() === 'top') window.scrollTo(0, 0);
  }

  document.addEventListener('click', function (ev) {
    if (isOurs(ev.target)) return;
    if (mode === 'pick') {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      var el = pickTarget(ev.target);
      if (!el) { hidePickUi(); return; }
      var touch = (ev.pointerType === 'touch') || (Date.now() - lastTouchAt < 1000);
      if (touch) offerTouchPick(el, ev.clientX, ev.clientY);
      else sendPicked(el, ev.clientX, ev.clientY);
      return;
    }
    var link = linkOf(ev);
    if (!link) return;
    var raw = link.getAttribute('href') || '';
    if (/^(mailto|tel):/i.test(raw)) {
      ev.preventDefault();
      ev.stopPropagation();
      toast('수정용 미러에서는 메일·전화 링크를 열지 않습니다.');
      return;
    }
    // Stage mode (CONTRACT 11.13 T-03): the stage frame cannot open a new tab,
    // so no target is added here; the window listener below stops these links.
    if (STAGE) return;
    var kind = linkKind(link);
    if (kind.type === 'out' || kind.type === 'file') {
      // outside links and files (pdf, zip, pictures) open in a new tab (CONTRACT 11.12 S-01)
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener');
    }
  }, true);

  // CONTRACT 11.13 T-03: a file or outside link in a stage frame. Only web
  // addresses count (http, https); javascript:, data: and the like are left to
  // the page.
  function stageBlocked(kind) {
    if (kind.type === 'file') return true;
    if (kind.type !== 'out') return false;
    return /^https?:/i.test(kind.href || '');
  }

  // CONTRACT 11.12 S-01: moving to another page is always the shell's job.
  // The decision is made after the page's own handlers (window, bubble phase):
  // a click the page already handled (preventDefault, e.g. a link that opens a
  // dialog) is left alone. A click with a modifier key keeps the browser's
  // own action (new tab or window), except a file or outside link in a stage
  // frame (CONTRACT 11.13 T-03). In view mode nothing is stopped before the
  // shell's init, so a copy opened without the shell keeps working links.
  window.addEventListener('click', function (ev) {
    if (mode === 'pick' || ev.defaultPrevented) return;
    if (!STAGE && !initDone) return;
    var link = linkOf(ev);
    if (!link || isOurs(link)) return;
    var kind = linkKind(link);
    // CONTRACT 11.13 T-03: in a stage frame a file or outside link is stopped
    // with a notice, modifier keys or not (the frame cannot open a new tab).
    if (STAGE && stageBlocked(kind)) {
      ev.preventDefault();
      toast('이 화면에서는 파일·바깥 링크를 열지 않습니다.');
      return;
    }
    if (ev.button || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    if (kind.type === 'frag') {
      ev.preventDefault();
      if (STAGE) showFragment(kind.hash);
      else location.replace(kind.href);
    } else if (kind.type === 'same' && !STAGE) {
      ev.preventDefault();
      location.replace(kind.href);
    } else if (kind.type === 'page' || kind.type === 'same') {
      ev.preventDefault();
      post({ type: 'nav', path: kind.path, href: kind.href.slice(0, 400) });
    }
  }, false);

  document.addEventListener('submit', function (ev) {
    if (mode === 'pick') { ev.preventDefault(); ev.stopPropagation(); }
  }, true);

  window.addEventListener('error', function (ev) {
    var t = ev.target;
    if (!t || t === window || !t.tagName) return;
    var url = t.currentSrc || t.src || t.href || '';
    if (url && !/^(data|blob):/.test(url) && sitePath(url) !== null) post({ type: 'reserr', url: String(url).slice(0, 400) });
  }, true);

  /* ---------- side-by-side scroll sync (CONTRACT 11.5, FLOW-06) ---------- */

  // Top of an element in page coordinates from the offset chain (not affected
  // by transforms such as reveal animations). null for hidden elements and for
  // elements inside a fixed box, which do not move with the page.
  function pageTop(el) {
    if (!el || typeof el.offsetTop !== 'number') return null;
    var top = 0;
    var node = el;
    var last = el;
    while (node) {
      top += node.offsetTop;
      last = node;
      node = node.offsetParent;
    }
    if (last !== document.body && last !== document.documentElement) {
      // offsetParent is null for display:none and position:fixed boxes.
      return null;
    }
    if (!el.offsetWidth && !el.offsetHeight) return null;
    return top;
  }

  function isStuck(el) {
    for (var n = el; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
      var pos = window.getComputedStyle(n).position;
      if (pos === 'fixed' || pos === 'sticky') return true;
    }
    return false;
  }

  // The element with an id that straddles the top edge of the window or starts
  // just above it (the closest such start), and the distance from its top to
  // the top edge.
  function scrollMark() {
    var y = window.scrollY;
    var list = document.querySelectorAll('[id]');
    var cands = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var id = el.id;
      if (!id || id.length > 200 || isOurs(el)) continue;
      var top = pageTop(el);
      if (top === null || top > y) continue;
      cands.push({ el: el, id: id, top: top });
    }
    cands.sort(function (a, b) { return b.top - a.top; });
    for (var k = 0; k < cands.length && k < 40; k++) {
      var c = cands[k];
      if (document.getElementById(c.id) !== c.el || isStuck(c.el)) continue;
      return { id: c.id, off: Math.max(0, Math.floor(y - c.top)) };
    }
    return null;
  }

  function maxScroll() {
    return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  }

  function sendScroll() {
    scrollTimer = 0;
    if (!syncScroll || applying) return;
    var max = maxScroll();
    var msg = { type: 'scroll', ratio: max > 0 ? +Math.min(1, Math.max(0, window.scrollY / max)).toFixed(4) : 0 };
    var mark = scrollMark();
    if (mark) { msg.id = mark.id; msg.off = mark.off; }
    post(msg);
  }

  // Jump without the page's smooth scrolling (html { scroll-behavior: smooth }).
  function jumpTo(y) {
    var root = document.documentElement;
    var body = document.body;
    var keepRoot = root.style.scrollBehavior;
    var keepBody = body ? body.style.scrollBehavior : '';
    root.style.scrollBehavior = 'auto';
    if (body) body.style.scrollBehavior = 'auto';
    try {
      window.scrollTo({ top: y, left: window.scrollX, behavior: 'instant' });
    } catch (e) {
      window.scrollTo(window.scrollX, y);
    }
    root.style.scrollBehavior = keepRoot;
    if (body) body.style.scrollBehavior = keepBody;
  }

  // Our own scroll messages stay quiet until the target is reached or the page
  // has not moved for 400 ms, so the two frames never push each other around.
  function watchApplying() {
    if (!applying) return;
    var now = Date.now();
    if (Math.abs(window.scrollY - applying.target) <= 1 || now - applying.moved >= 400 || now - applying.since > 3000) {
      applying = null;
      return;
    }
    setTimeout(watchApplying, 100);
  }

  function applyScroll(d) {
    var max = maxScroll();
    var target = null;
    if (typeof d.id === 'string' && d.id && d.id.length <= 200) {
      var el = document.getElementById(d.id);
      var top = el && !isOurs(el) ? pageTop(el) : null;
      if (top !== null) {
        var off = typeof d.off === 'number' && isFinite(d.off) ? d.off : 0;
        target = top + Math.max(0, off);
      }
    }
    if (target === null && typeof d.ratio === 'number' && isFinite(d.ratio)) {
      target = max * Math.min(1, Math.max(0, d.ratio));
    }
    if (target === null) return;
    target = Math.round(Math.max(0, Math.min(max, target)));
    if (Math.abs(window.scrollY - target) <= 1) return;
    var now = Date.now();
    applying = { target: target, moved: now, since: now };
    jumpTo(target);
    setTimeout(watchApplying, 100);
  }

  window.addEventListener('scroll', function () {
    if (applying) {
      if (Math.abs(window.scrollY - applying.target) <= 1) applying = null;
      else applying.moved = Date.now();
      return;
    }
    if (!syncScroll || scrollTimer) return;
    scrollTimer = setTimeout(sendScroll, 100);
  }, { passive: true });

  /* ---------- stage: serve replaced files from memory ---------- */

  if (STAGE && window.__VM_STAGE.map) {
    (function () {
      var map = window.__VM_STAGE.map;
      function swap(value) {
        if (value == null) return value;
        var s = String(value);
        if (/^(data|blob|javascript):/i.test(s)) return value;
        var abs;
        try { abs = new URL(s, document.baseURI); } catch (e) { return value; }
        abs.hash = '';
        var hit = map[abs.href] || map[abs.origin + abs.pathname];
        return hit || value;
      }
      function swapSet(value) {
        if (value == null) return value;
        return String(value).split(',').map(function (part) {
          var bits = part.trim().split(/\s+/);
          if (bits[0]) bits[0] = swap(bits[0]);
          return bits.join(' ');
        }).join(', ');
      }
      function wrap(proto, prop, fn) {
        var desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || !desc.set) return;
        Object.defineProperty(proto, prop, {
          configurable: true, enumerable: desc.enumerable,
          get: desc.get,
          set: function (v) { desc.set.call(this, fn(v)); }
        });
      }
      wrap(window.HTMLImageElement && HTMLImageElement.prototype, 'src', swap);
      wrap(window.HTMLImageElement && HTMLImageElement.prototype, 'srcset', swapSet);
      wrap(window.HTMLMediaElement && HTMLMediaElement.prototype, 'src', swap);
      wrap(window.HTMLVideoElement && HTMLVideoElement.prototype, 'poster', swap);
      wrap(window.HTMLSourceElement && HTMLSourceElement.prototype, 'src', swap);
      wrap(window.HTMLSourceElement && HTMLSourceElement.prototype, 'srcset', swapSet);
      wrap(window.HTMLScriptElement && HTMLScriptElement.prototype, 'src', swap);
      wrap(window.HTMLLinkElement && HTMLLinkElement.prototype, 'href', swap);
      var setAttr = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        var n = String(name).toLowerCase();
        if (!isOurs(this)) {
          if (n === 'src' || n === 'poster' || (n === 'href' && this.tagName === 'LINK')) value = swap(value);
          else if (n === 'srcset' || n === 'imagesrcset') value = swapSet(value);
        }
        return setAttr.call(this, name, value);
      };
      if (window.fetch) {
        var realFetch = window.fetch;
        window.fetch = function (input, init) {
          if (typeof input === 'string' || (window.URL && input instanceof URL)) {
            input = swap(String(input));
          } else if (input && typeof input.url === 'string') {
            var to = swap(input.url);
            if (to !== input.url) input = to;
          }
          return realFetch.call(this, input, init);
        };
      }
      if (window.XMLHttpRequest) {
        var realOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (method, url) {
          var args = Array.prototype.slice.call(arguments);
          if (args.length > 1) args[1] = swap(url);
          return realOpen.apply(this, args);
        };
      }
    })();
  }

  /* ---------- messages ---------- */

  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    if (!allowed(ev.origin)) return;
    var d = ev.data;
    if (!d || d.vm !== 1 || typeof d.type !== 'string') return;
    parentOrigin = ev.origin;
    if (d.type === 'init') {
      initDone = true;
      setMode(d.mode);
      pins = Array.isArray(d.pins) ? d.pins.slice(0, 500) : [];
      resolved = {};
      syncScroll = !!d.scroll;
      placePins();
      if (d.focus) focusPin(d.focus);
    } else if (d.type === 'mode') {
      setMode(d.mode);
    } else if (d.type === 'pins') {
      pins = Array.isArray(d.pins) ? d.pins.slice(0, 500) : [];
      resolved = {};
      placePins();
    } else if (d.type === 'focus') {
      placePins();
      focusPin(d.id);
    } else if (d.type === 'preview') {
      applyPreview(Array.isArray(d.ops) ? d.ops : []);
      resolved = {};
      placePins();
    } else if (d.type === 'scroll') {
      if (typeof d.on === 'boolean') syncScroll = d.on;
      if (typeof d.ratio === 'number' || typeof d.id === 'string') applyScroll(d);
    } else if (d.type === 'ping') {
      hello();
    }
    // 'stage' is handled only by stage.html's first document, never here.
  });

  function hello() {
    post({
      type: 'hello',
      path: currentPath(),
      lang: (document.documentElement.getAttribute('lang') || '').slice(0, 5),
      title: (document.title || '').slice(0, 200),
      stage: STAGE,
      href: String(location.href).slice(0, 400)
    });
    if (STAGE) post({ type: 'staged', ok: true, path: currentPath() });
  }

  function start() {
    ensureLayer();
    hello();
    window.addEventListener('resize', placePins);
    window.addEventListener('scroll', function () { if (pins.length) placePins(); }, { passive: true });
    setInterval(function () { if (pins.length) placePins(); }, 600);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
