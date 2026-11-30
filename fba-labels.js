/* FBA Packing - Stage 1 label proof. Standalone: reads nothing, sends nothing.
   Builds FNSKU item labels (Zebra GX420D) and unified 4 x 6 in box labels (Rollo).
   Barcodes are drawn by bwip-js 4.11.4 (window.bwipjs) and laid out on the printer's dot grid.
   A label is refused (an error is thrown) rather than produced when anything does not fit or is not valid. */
(function (root) {
  'use strict';

  var DPI = 203;                                        // Rollo and Zebra GX420D print heads
  var SPEC = Object.freeze({                            // Amazon's published figures for the PDF417 content barcode
    minModuleIn: 0.020, minRowModules: 3, minEcLevel: 6, maxProducts: 100 });
  var BOX = Object.freeze({ w: 1218, h: 812, margin: 30 });      // 6 x 4 in, in printer dots
  var ITEM = Object.freeze({ w: 457, h: 254, margin: 14 });      // 2.25 x 1.25 in, in printer dots
  var CONTENT = Object.freeze({ moduleDots: 5, columns: 9, rowModules: 3, ecLevel: 6, top: 351 });
  // For measuring only: 4-dot modules are 0.0197 in, below Amazon's 0.020 in. Never used for a real label.
  var BELOW_SPEC = Object.freeze({ moduleDots: 4, columns: 12, rowModules: 3, ecLevel: 6, top: 351 });
  var LIMIT = Object.freeze({ qty: 99999, weightLb: 999, msku: 40, mskuLines: 3, name: 40, created: 32, fc: 12, addrLines: 5, condition: 24, expFrom: 2020, expTo: 2099 });
  var FONT = 'Arial, Helvetica, sans-serif';
  var ITEM_DOWN = 24;                                   // item label: content this many dots below its first position (0.12 in)
  var FIT_ALLOWANCE = 4;                                // dots kept spare in every measured text fit, for ink beyond the measured width

  function inch(dots) { return (dots / DPI).toFixed(5) + 'in'; }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fail(msg) { throw new Error(msg); }
  function text(v, max, what) {
    if (typeof v !== 'string' || !v.trim()) fail(what + ' is missing.');
    if (v.length > max) fail(what + ' is longer than ' + max + ' characters and would not fit the label.');
    // plain printable characters only: no control, combining or uncommon characters whose printed width cannot be relied on
    if (!/^[\x20-\x7E\xA1-\xFF]+$/.test(v)) fail(what + ' has a character that cannot be printed reliably: ' + v);
    return v;
  }

  // Printed width of a piece of text in printer dots, measured with the label's own font.
  var ctx = null;
  function widthDots(s, pt, bold) {
    if (!ctx) ctx = root.document.createElement('canvas').getContext('2d');
    ctx.font = (bold ? '700 ' : '') + (pt * 96 / 72) + 'px ' + FONT;
    return ctx.measureText(s).width * DPI / 96;
  }
  function mustFit(s, pt, bold, maxDots, what) {
    if (widthDots(s, pt, bold) + FIT_ALLOWANCE > maxDots) fail(what + ' is too wide for its place on the label: ' + s);
    return s;
  }
  // Breaks text into lines no wider than maxDots (it may break anywhere, as an MSKU has no spaces).
  function wrap(s, pt, bold, maxDots) {
    var lines = [], cur = '';
    for (var i = 0; i < s.length; i++) {
      if (cur && widthDots(cur + s[i], pt, bold) + FIT_ALLOWANCE > maxDots) { lines.push(cur); cur = ''; }
      cur += s[i];
      if (widthDots(cur, pt, bold) + FIT_ALLOWANCE > maxDots) fail('A character is too wide for its place on the label: ' + s);
    }
    lines.push(cur);
    return lines;
  }

  // In the tested Chrome print output, a barcode picture is placed on whole CSS pixels (1/96 in), and one
  // pixel is 2.11 printer dots. snap() returns the nearest position that is a whole pixel AND within 0.06 of
  // a whole dot, so the picture starts on the dot grid. This is an alignment aid found by test, not a
  // guarantee: what the printer driver does is only known from a printed label.
  function snap(dots) {
    var want = dots * 96 / DPI, best = 0, bestGap = 1e9;
    for (var k = Math.max(0, Math.floor(want) - 12); k <= Math.ceil(want) + 12; k++) {
      var d = k * DPI / 96, off = Math.abs(d - Math.round(d));
      if (off <= 0.06 && Math.abs(k - want) < bestGap) { best = k; bestGap = Math.abs(k - want); }
    }
    return { px: best + 'px', dots: Math.round(best * DPI / 96) };
  }

  // ---------------------------------------------------------------- identifiers and content
  function boxId(shipmentId, boxNumber) {
    if (typeof shipmentId !== 'string' || !/^FBA[A-Z0-9]{6,12}$/.test(shipmentId)) fail('Shipment ID is not in Amazon\'s form: ' + shipmentId);
    if (!Number.isInteger(boxNumber) || boxNumber < 1 || boxNumber > 999999) fail('Box number must be 1 to 999999: ' + boxNumber);
    return shipmentId + 'U' + String(boxNumber).padStart(6, '0');
  }

  function fnskuOk(v) {
    if (typeof v !== 'string' || !/^[A-Z0-9]{10}$/.test(v)) fail('FNSKU is not 10 capital letters or digits: ' + v);
    return v;
  }

  function expParts(exp) {
    var m = typeof exp === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(exp) : null;
    if (!m) fail('Expiration date must be YYYY-MM-DD: ' + exp);
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) fail('Expiration date is not a real date: ' + exp);
    if (+m[1] < LIMIT.expFrom || +m[1] > LIMIT.expTo) fail('Expiration year must be ' + LIMIT.expFrom + ' to ' + LIMIT.expTo + ': ' + exp);
    return m;
  }
  function expCode(exp) { var m = expParts(exp); return m[1].slice(2) + m[2] + m[3]; }            // in the barcode: YYMMDD
  function expPrinted(exp) { var m = expParts(exp); return m[2] + '-' + m[3] + '-' + m[1]; }      // printed: MM-DD-YYYY, Amazon's preferred form
  function hasExp(it) { return it.exp !== undefined && it.exp !== null; }   // anything else must be a valid date

  // AMZN,PO:<shipment>,FNSKU:<code>,QTY:<n>[,EXP:YYMMDD] ...  (uppercase, no spaces, no zero quantities)
  function contentString(shipmentId, items) {
    boxId(shipmentId, 1);
    if (!Array.isArray(items) || items.length === 0) fail('A box needs at least one product.');
    if (items.length > SPEC.maxProducts) fail('More than ' + SPEC.maxProducts + ' products in one box.');
    var seen = {}, out = 'AMZN,PO:' + shipmentId;
    for (var i = 0; i < items.length; i++) {          // a plain loop: an empty slot in the list must be refused, not skipped
      var it = items[i];
      if (!it || typeof it !== 'object') fail('A product entry in the box is empty.');
      fnskuOk(it.fnsku);
      if (seen[it.fnsku]) fail('FNSKU listed twice in one box: ' + it.fnsku);    // also keeps to one expiration date per product per box
      seen[it.fnsku] = true;
      if (!Number.isSafeInteger(it.qty) || it.qty < 1 || it.qty > LIMIT.qty) fail('Quantity must be a whole number from 1 to ' + LIMIT.qty + ': ' + it.fnsku);
      out += ',FNSKU:' + it.fnsku + ',QTY:' + String(it.qty);
      if (hasExp(it)) out += ',EXP:' + expCode(it.exp);
    }
    if (!/^[A-Z0-9,:]+$/.test(out)) fail('Box content text has a character Amazon\'s format does not allow.');
    return out;
  }

  // ---------------------------------------------------------------- barcodes on the dot grid
  function rectsSvg(rects, wDots, hDots, label, rotate) {
    var w = rotate ? hDots : wDots, h = rotate ? wDots : hDots;
    var g = rotate ? '<g transform="translate(0 ' + wDots + ') rotate(-90)">' : '<g>';
    return '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="' + esc(label) + '" width="' + inch(w) + '" height="' + inch(h) +
      '" viewBox="0 0 ' + w + ' ' + h + '" shape-rendering="crispEdges" style="display:block;overflow:visible">' + g + '<path fill="#000000" d="' + rects + '"/></g></svg>';
  }

  function code128(value, moduleDots, heightDots, label) {
    var raw = root.bwipjs.raw({ bcid: 'code128', text: value })[0];
    var x = 0, d = '';
    raw.sbs.forEach(function (n, i) {
      if (i % 2 === 0) d += 'M' + (x * moduleDots) + ' 0h' + (n * moduleDots) + 'v' + heightDots + 'h-' + (n * moduleDots) + 'z';
      x += n;
    });
    return { svg: rectsSvg(d, x * moduleDots, heightDots, label, false), modules: x, wDots: x * moduleDots, hDots: heightDots, moduleDots: moduleDots };
  }

  // fixedeclevel: the library must use exactly the error correction level asked for, never adjust it.
  function pdf417(value, o) {
    var raw = root.bwipjs.raw({ bcid: 'pdf417', text: value, columns: o.columns, eclevel: o.ecLevel, fixedeclevel: true, rowmult: 1 })[0];
    var px = raw.pixx, py = raw.pixy, md = o.moduleDots, rd = o.rowModules * md, d = '';
    if (raw.pixs.length !== px * py) fail('Unexpected barcode data from the library.');
    if (px !== 17 * (o.columns + 4) + 1) fail('The library did not use the number of columns asked for.');
    for (var r = 0; r < py; r++) {
      for (var c = 0; c < px; c++) {
        if (!raw.pixs[r * px + c]) continue;
        var s = c;
        while (c + 1 < px && raw.pixs[r * px + c + 1]) c++;
        d += 'M' + (s * md) + ' ' + (r * rd) + 'h' + ((c - s + 1) * md) + 'v' + rd + 'h-' + ((c - s + 1) * md) + 'z';
      }
    }
    return { svg: rectsSvg(d, px * md, py * rd, o.label, !!o.rotate), modules: px, rows: py, wDots: px * md, hDots: py * rd,
      moduleDots: md, rowModules: o.rowModules, ecLevel: o.ecLevel, columns: o.columns };
  }

  // ---------------------------------------------------------------- FNSKU item label (Zebra)
  // Shortens a title in the middle until it fits two lines of the label, as Amazon's own item labels do.
  function titleLines(s, pt, maxDots) {
    var t = s, keep = s.length;
    while (true) {
      var lines = wrap(t, pt, false, maxDots);
      if (lines.length <= 2) return lines;
      keep -= 2;
      if (keep < 8) fail('Product title cannot be fitted on the item label.');
      var k = Math.floor(keep / 2);
      t = s.slice(0, k).trim() + '...' + s.slice(s.length - k).trim();
    }
  }

  function itemLabel(it) {
    if (!it || typeof it !== 'object') fail('Product is missing.');
    fnskuOk(it.fnsku);
    text(it.title, 500, 'Product title');
    var condition = it.condition === undefined ? 'New' : text(it.condition, LIMIT.condition, 'Condition');
    var inner = ITEM.w - 2 * ITEM.margin;
    mustFit(condition, 7, false, inner, 'Condition');
    var title = titleLines(it.title, 7, inner);
    var bc = code128(it.fnsku, 2, 96, 'FNSKU barcode ' + it.fnsku);
    var left = snap(Math.round((ITEM.w - bc.wDots) / 2)).dots, quiet = 10 * bc.moduleDots;
    // Approved 11/30 after the warehouse print test: everything sits ITEM_DOWN dots lower; sizes are unchanged.
    var down = ITEM_DOWN, top = ITEM.margin + down;
    if (186 + down + 21 > ITEM.h - ITEM.margin || top + bc.hDots > 114 + down) fail('The item label content does not fit the label at its lowered position.');
    if (left < quiet || left + bc.wDots + quiet > ITEM.w) fail('FNSKU barcode does not fit the item label with its clear space.');
    var html = '<div class="lbl item" data-kind="item" style="width:' + inch(ITEM.w) + ';height:' + inch(ITEM.h) + '">' +
      '<div style="position:absolute;left:' + snap(left).px + ';top:' + inch(top) + '">' + bc.svg + '</div>' +
      '<div style="position:absolute;left:0;width:100%;top:' + inch(114 + down) + ';text-align:center;font-size:9pt;line-height:' + inch(26) + '">' + esc(it.fnsku) + '</div>' +
      '<div style="position:absolute;left:' + inch(ITEM.margin) + ';width:' + inch(inner) + ';top:' + inch(142 + down) + ';font-size:7pt;white-space:nowrap;line-height:' + inch(21) + '">' + title.map(esc).join('<br>') + '</div>' +
      '<div style="position:absolute;left:' + inch(ITEM.margin) + ';top:' + inch(186 + down) + ';font-size:7pt;line-height:' + inch(21) + ';white-space:nowrap">' + esc(condition) + '</div>' +
      '</div>';
    return { html: html, facts: { code128ModuleIn: bc.moduleDots / DPI, topDots: top, downDots: down } };
  }

  // ---------------------------------------------------------------- unified box label (Rollo)
  var CAP = { gap: 10, line: 20, list: 18 };     // under the 2D barcode: clear space, caption line, FNSKU lines
  var Y = { notice: 30, head: 52, rule: 96, addr: 102, addrLine: 17, bar: 206, barH: 18, main: 228, mainH: 80, idText: 310, sep: 332 };

  function address(lines, what) {
    if (!Array.isArray(lines) || lines.length < 2 || lines.length > LIMIT.addrLines) fail(what + ' must have 2 to ' + LIMIT.addrLines + ' lines.');
    var out = [];
    for (var i = 0; i < lines.length; i++) out.push(esc(mustFit(text(lines[i], 60, what + ' line'), 6.5, false, 430, what + ' line')));
    return out.join('<br>');
  }

  // One box label.
  //   kind 'unified'  everything on one label (the normal case)
  //   kind 'id'       the FBA box identification label of a two-label box: no 2D content barcode
  //   kind 'content'  the 2D content label of a two-label box: the complete contents in ONE barcode
  // opts: only { belowSpecForMeasuringOnly: true } is accepted, for the capacity comparison. Real labels take none.
  function drawBox(shipment, box, opts, kind) {
    var below = !!opts && opts.belowSpecForMeasuringOnly === true;
    if (opts && opts.belowSpecForMeasuringOnly !== undefined && opts.belowSpecForMeasuringOnly !== true) fail('Unknown label option.');
    if (opts && Object.keys(opts).some(function (k) { return k !== 'belowSpecForMeasuringOnly'; })) fail('Unknown label option.');
    var o = below ? BELOW_SPEC : CONTENT;
    if (!below && (o.moduleDots / DPI < SPEC.minModuleIn || o.ecLevel < SPEC.minEcLevel || o.rowModules < SPEC.minRowModules)) fail('Barcode settings are below Amazon\'s published figures.');
    if (!shipment || !box) fail('Shipment and box are required.');
    var id = boxId(shipment.id, box.number);
    var content = contentString(shipment.id, box.items);
    var w = box.weightLb;
    if (typeof w !== 'number' || !isFinite(w) || w <= 0 || w > LIMIT.weightLb || Math.abs(w * 100 - Math.round(w * 100)) > 1e-6) fail('Box weight must be a number above 0, up to ' + LIMIT.weightLb + ' lb, with at most two decimals.');
    var hasId = kind !== 'content', hasTwo = kind !== 'id';

    var M = BOX.margin, L = 915, inner = BOX.w - 2 * M;              // left block runs from M to L; the second barcode sits right of it
    var name = text(shipment.name, LIMIT.name, 'Shipment name'), created = 'Created: ' + text(shipment.created, LIMIT.created, 'Shipment creation time'), fc = text(shipment.fc, LIMIT.fc, 'Destination code');
    if (widthDots(name, 6, true) + widthDots(created, 6, true) + 30 > L - M - 12) fail('Shipment name and creation time are too wide for their place on the label.');
    var from = address(shipment.shipFrom, 'Ship-from address'), to = address(shipment.shipTo, 'Ship-to address');
    var head = 'Box ' + box.number + ' \u2013 ' + String(w) + ' lb';
    if (widthDots('FBA', 17, true) + 30 + widthDots(head, 15, true) > L - M) fail('Box number and weight are too wide for their place on the label.');
    var units = box.items.reduce(function (a, b) { return a + b.qty; }, 0);
    var single = box.items.length === 1, dated = box.items.some(hasExp);
    function at(x, y, wd, extra) { return 'position:absolute;left:' + inch(x) + ';top:' + inch(y) + (wd ? ';width:' + inch(wd) : '') + (extra ? ';' + extra : ''); }
    var html = '', facts = { place: {} };

    // FNSKU and quantity of each product; a dated product also shows its date
    var cells = box.items.map(function (it) { return it.fnsku + '  ' + it.qty + (hasExp(it) ? '  EXP ' + expPrinted(it.exp) : ''); });
    var cellW = Math.ceil(Math.max.apply(null, cells.map(function (c) { return widthDots(c, 6.5, true); }))) + 18;
    var perLine = Math.max(1, Math.floor(inner / cellW)), textLines = Math.ceil(cells.length / perLine);
    var list = cells.map(function (c) { return '<span style="display:inline-block;white-space:pre;width:' + inch(cellW) + '">' + esc(c) + '</span>'; }).join('');
    var caption = ['Box ' + box.number, fc, shipment.id, 'Units ' + units];
    if (kind === 'id') caption.push('Label 1 of 2');
    if (kind === 'content') caption.push('Label 2 of 2');
    if (caption.reduce(function (a, c) { return a + widthDots(c, 8, true) + 20; }, 0) > inner) fail('The caption line is too wide for the label.');
    var capHtml = caption.map(function (c) { return '<span>' + esc(c) + '</span>'; }).join('');
    var capStyle = 'font-weight:700;font-size:8pt;white-space:nowrap;line-height:' + inch(CAP.line) + ';display:flex;justify-content:space-between';

    // the 2D content barcode: under the upper section on a unified label, near the top of a content label
    var two = null, twoX = 0, twoY = 0, rowsFit = 0;
    if (hasTwo) {
      two = pdf417(content, { columns: o.columns, ecLevel: o.ecLevel, moduleDots: o.moduleDots, rowModules: o.rowModules, label: '2D box content barcode' });
      var quiet2 = 2 * o.moduleDots;
      twoX = snap(Math.round((BOX.w - two.wDots) / 2)).dots;
      twoY = snap(kind === 'content' ? 110 : o.top).dots;
      rowsFit = Math.floor((BOX.h - M - twoY - CAP.gap - (kind === 'content' ? 0 : CAP.line) - CAP.list * textLines) / (o.rowModules * o.moduleDots));
      if (twoX < M + quiet2 || twoX + two.wDots + quiet2 > BOX.w - M) fail('The 2D content barcode is wider than the label.');
      if (kind === 'unified' && twoY - (Y.sep + 4) < quiet2) fail('The 2D content barcode has no clear space above it.');
      if (two.rows > rowsFit) fail('Too many products for ' + (kind === 'content' ? 'one content label' : 'one box label') + ': the 2D content barcode needs ' + two.rows + ' rows and ' + rowsFit + ' fit.');
      facts.contentModuleIn = two.moduleDots / DPI; facts.contentRowModules = two.rowModules; facts.contentEcLevel = two.ecLevel; facts.contentColumns = two.columns;
      facts.contentRows = two.rows; facts.contentRowsAvailable = rowsFit; facts.contentWidthIn = two.wDots / DPI; facts.contentHeightIn = two.hDots / DPI;
      facts.place.twoX = twoX; facts.place.twoY = twoY; facts.place.twoW = two.wDots; facts.place.twoH = two.hDots; facts.place.rowDots = o.rowModules * o.moduleDots; facts.place.columns = o.columns;
    }

    if (hasId) {
      var main = code128(id, 3, Y.mainH, 'Box ID barcode ' + id);
      var side = pdf417(id, { columns: 1, ecLevel: 2, moduleDots: 3, rowModules: 3, rotate: true, label: 'Second barcode of the box ID ' + id });
      // final positions first; every fit check below uses them
      var mainX = snap(M + 30).dots, mainEnd = mainX + main.wDots, mskuX = mainEnd + 10 * main.moduleDots;
      var sideX = snap(BOX.w - M - side.hDots - 4).dots, sideY = snap(74).dots;
      var below2 = hasTwo ? twoY : Y.sep + 30;
      // text beside the box ID barcode: MSKU, quantity and expiration date for one product; "Mixed" otherwise
      var blockW = L - mskuX, right;
      if (mainX < 10 * main.moduleDots) fail('The box ID barcode has no clear space on its left.');
      if (blockW < 150) fail('The box ID barcode leaves no room for the MSKU beside it.');
      if (single) {
        var mskuLines = wrap(text(box.items[0].msku, LIMIT.msku, 'MSKU'), 6.5, true, blockW);
        if (mskuLines.length > LIMIT.mskuLines) fail('MSKU is too wide for its place on the label: ' + box.items[0].msku);
        right = mskuLines.map(function (l) { return '<div>' + esc(l) + '</div>'; }).join('') + '<div>' + mustFit('Qty ' + units, 6.5, true, blockW, 'Quantity') + '</div>' +
          (dated ? '<div>' + mustFit('EXP ' + expPrinted(box.items[0].exp), 6.5, true, blockW, 'Expiration date') + '</div>' : '');
      } else right = '<div>Mixed</div>';
      mustFit(id, 7.5, false, main.wDots, 'Box ID text');
      if (sideX < L + 2 * side.moduleDots || sideX + side.hDots > BOX.w - M || sideY < Y.notice + 20 + 2 * side.moduleDots || sideY + side.wDots + 2 * side.moduleDots > below2) fail('The second box ID barcode does not fit its place.');
      var lh = 'line-height:' + inch(Y.addrLine) + ';font-size:6.5pt;white-space:nowrap';
      html += '<div style="' + at(M, Y.notice, inner, 'text-align:center;font-weight:700;font-size:7pt;line-height:' + inch(20)) + '">PLEASE LEAVE THIS LABEL UNCOVERED</div>' +
        '<div style="' + at(M, Y.head, 0, 'font-weight:700;font-size:17pt;line-height:' + inch(44)) + '">FBA</div>' +
        '<div style="' + at(M, Y.head, L - M, 'text-align:right;font-weight:700;font-size:15pt;white-space:nowrap;line-height:' + inch(44)) + '">' + esc(head) + '</div>' +
        '<div style="' + at(M, Y.rule, L - M, 'border-top:' + inch(4) + ' solid #000000') + '"></div>' +
        '<div style="' + at(M, Y.addr, 430, lh) + '">SHIP FROM:<br>' + from + '</div>' +
        '<div style="' + at(480, Y.addr, 430, lh) + '">SHIP TO:<br>' + to + '</div>' +
        '<div style="' + at(M, Y.bar, L - M, 'border-top:' + inch(Y.barH) + ' solid #000000') + '"></div>' +
        '<div style="' + at(M + 6, Y.bar, L - M - 12, 'color:#ffffff;font-weight:700;font-size:6pt;white-space:nowrap;line-height:' + inch(Y.barH) + ';display:flex;justify-content:space-between') + '"><span>' + esc(name) + '</span><span>' + esc(created) + '</span></div>' +
        '<div style="position:absolute;left:' + snap(mainX).px + ';top:' + inch(Y.main) + '">' + main.svg + '</div>' +
        '<div style="' + at(mainX, Y.idText, main.wDots, 'text-align:center;font-size:7.5pt;white-space:nowrap;line-height:' + inch(18)) + '">' + id + '</div>' +
        '<div style="' + at(mskuX, Y.main, blockW, 'text-align:right;font-weight:700;font-size:6.5pt;white-space:nowrap;line-height:' + inch(19)) + '">' + right + '</div>' +
        '<div style="position:absolute;left:' + snap(sideX).px + ';top:' + snap(sideY).px + '">' + side.svg + '</div>' +
        '<div style="' + at(M, Y.sep, L - M, 'border-top:' + inch(4) + ' solid #000000') + '"></div>';
      facts.boxIdModuleIn = main.moduleDots / DPI; facts.boxIdWidthIn = main.wDots / DPI; facts.sideModuleIn = side.moduleDots / DPI; facts.sideRows = side.rows;
      facts.place.mainX = mainX; facts.place.mainY = Y.main; facts.place.mainW = main.wDots; facts.place.mainH = main.hDots;
      facts.place.sideX = sideX; facts.place.sideY = sideY; facts.place.sideW = side.hDots; facts.place.sideLen = side.wDots;
    }

    if (kind === 'unified') {
      var yCap = twoY + two.hDots + CAP.gap;
      html += '<div style="position:absolute;left:' + snap(twoX).px + ';top:' + snap(twoY).px + '">' + two.svg + '</div>' +
        '<div style="' + at(M, yCap, inner, capStyle) + '">' + capHtml + '</div>' +
        '<div style="' + at(M, yCap + CAP.line, inner, 'font-weight:700;font-size:6.5pt;line-height:' + inch(CAP.list)) + '">' + list + '</div>';
    } else if (kind === 'id') {
      html += '<div style="' + at(M, 380, inner, capStyle) + '">' + capHtml + '</div>' +
        '<div style="' + at(M, 420, inner, 'font-weight:700;font-size:13pt;white-space:nowrap;line-height:' + inch(44)) + '">' + mustFit('THIS BOX HAS 2 LABELS', 13, true, inner, 'Two-label notice') + '</div>' +
        '<div style="' + at(M, 466, inner, 'font-size:9pt;white-space:nowrap;line-height:' + inch(28)) + '">' + mustFit('The box contents barcode is on the second label: "BOX CONTENTS, Box ' + box.number + '".', 9, false, inner, 'Two-label notice') + '</div>';
    } else {
      html += '<div style="' + at(M, 30, inner, 'font-weight:700;font-size:15pt;white-space:nowrap;line-height:' + inch(44)) + '">' + mustFit('BOX CONTENTS, Box ' + box.number, 15, true, inner, 'Contents heading') + '</div>' +
        '<div style="' + at(M, 76, inner, capStyle) + '">' + capHtml + '</div>' +
        '<div style="position:absolute;left:' + snap(twoX).px + ';top:' + snap(twoY).px + '">' + two.svg + '</div>' +
        '<div style="' + at(M, twoY + two.hDots + CAP.gap, inner, 'font-weight:700;font-size:6.5pt;line-height:' + inch(CAP.list)) + '">' + list + '</div>';
    }

    html = '<div class="lbl box" data-kind="box" data-label="' + kind + '" data-box="' + id + '"' + (below ? ' data-below-spec="1"' : '') + ' style="width:' + inch(BOX.w) + ';height:' + inch(BOX.h) + '">' + html + '</div>';
    return { html: html, kind: kind, boxId: id, content: content, belowSpec: below, facts: facts };
  }

  // A unified label, or a refusal when the 2D content barcode does not fit one label.
  function boxLabel(shipment, box, opts) { return drawBox(shipment, box, opts, 'unified'); }

  // The label or labels for one box (approved 11/26): the unified label whenever the complete 2D content
  // barcode fits it; otherwise two labels printed together - the FBA box identification label and one 2D
  // content label holding the complete contents. Contents are never split across barcodes and the barcode
  // figures are never reduced; a box too large even for the content label is refused.
  function boxLabelSet(shipment, box) {
    try { return [drawBox(shipment, box, null, 'unified')]; }
    catch (e) { if (!/^Too many products for one box label/.test(e.message)) throw e; }
    return [drawBox(shipment, box, null, 'id'), drawBox(shipment, box, null, 'content')];
  }

  // All labels for one print, in box order. No number may appear twice. Numbers need not be consecutive here,
  // because vacant numbers are reused before new ones are issued (approved rule); the caller issues the numbers.
  function boxLabels(shipment, boxes) {
    if (!Array.isArray(boxes) || !boxes.length) fail('No boxes to print.');
    var seen = {}, out = [];
    for (var i = 0; i < boxes.length; i++) {
      if (!boxes[i] || typeof boxes[i] !== 'object') fail('A box in the print is empty.');
      if (seen[boxes[i].number]) fail('Box number appears twice in one print: ' + boxes[i].number);
      seen[boxes[i].number] = true;
      out = out.concat(boxLabelSet(shipment, boxes[i]));
    }
    return out;
  }

  // Largest number of products that still fits on one box label, for content like `sample(n)`.
  // Stops only on the "too many products" refusal; any other error is a real fault and is passed on.
  function capacity(shipment, sample, opts) {
    var n = 0;
    for (var k = 1; k <= SPEC.maxProducts; k++) {
      try { boxLabel(shipment, sample(k), opts); n = k; }
      catch (e) { if (/^Too many products/.test(e.message)) break; throw e; }
    }
    return n;
  }

  // Largest number of products one box can hold at all: on the separate 2D content label.
  function contentLabelCapacity(shipment, sample) {
    var n = 0;
    for (var k = 1; k <= SPEC.maxProducts; k++) {
      try { drawBox(shipment, sample(k), null, 'content'); n = k; }
      catch (e) { if (/^Too many products/.test(e.message)) break; throw e; }
    }
    return n;
  }

  root.FBALabels = Object.freeze({ DPI: DPI, SPEC: SPEC, BOX: BOX, ITEM: ITEM, CONTENT: CONTENT, LIMIT: LIMIT, inch: inch, snap: snap, boxId: boxId,
    contentString: contentString, expCode: expCode, expPrinted: expPrinted, itemLabel: itemLabel, boxLabel: boxLabel, boxLabelSet: boxLabelSet, boxLabels: boxLabels, capacity: capacity, contentLabelCapacity: contentLabelCapacity });
})(typeof window !== 'undefined' ? window : globalThis);
