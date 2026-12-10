// FBA Packing for the warehouse portal (Stages 4a and 4b): choose a shipment, scan and verify a product, print FNSKU labels,
// confirm the cartons, save the boxes and print their labels, reprint a label; mixed-product boxes, correcting and voiding
// a box, closing a product as packed short; phone layout. Since 11/30: compact product screen, several cartons of one
// product in one save, relabel popup after an ASIN scan.
// Packing boxes never changes inventory. The one inventory change this file can ask for is Change pallet
// (fba_pallet_change_v1), which corrects an existing deduction of a confirmed shipment list. Only fba_* functions are called. Labels are drawn by
// fba-labels.js (kept separate from the packing logic) and need no Amazon request.
const LIB = [new URL("./bwip-js-min.js", import.meta.url).href, new URL("./fba-labels.js", import.meta.url).href];
const DP_SRC = new URL("./fba-print.js", import.meta.url).href;    // direct printing through QZ Tray (12/09)
const PENDING = "scg.portal.fbaPendingSave.v2";   // one unanswered save per browser, whichever shipment or account
const MAX_ITEM_LABELS = 2000;
const esc = v => String(v ?? "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
const fmt = v => Number(v).toLocaleString("en-US");
const plural = (n, one, many) => n === 1 ? one : (many || one + "s");

let ctx = null, gen = 0, view = "list", ships = null, detail = null, look = {}, sel = null, ver = null, cfg = null, saved = null,
  note = null, busy = false, pending = null, libP = null, choice = null, scanTimer = null, lastPrint = null, styled = false, boundHost = null, sess = 0, printBusy = false, printCount = 0, staleDetail = false, storageBound = false, printSeq = 0, itemMsg = "", itemQty = null, mix = null, boxSel = null, showBoxes = false, workBase = null, warnLeft = null;
let dpP = null, dpMod = null, dpOpen = false, dpMsg = "", dpWait = "", dpPick = null, lastWhy = "", againSeq = 0;
const agains = new Map();                                          // Reprint buttons of direct prints that were not confirmed

// ---------------------------------------------------------------- pure helpers (also used by the tests)
// A whole number of 1 or more, or null.
export function whole(s) { const t = String(s ?? "").trim(); if (!/^\d{1,6}$/.test(t)) return null; const n = Number(t); return n >= 1 ? n : null; }
// A measurement: above 0, at most `max`, at most two decimals; null when blank or not valid.
export function measure(s, max) { const t = String(s ?? "").trim(); if (!/^\d{1,4}(\.\d{1,2})?$/.test(t)) return null; const n = Number(t); return n > 0 && n <= max ? n : null; }
// "24x18x12" as recorded in the warehouse: three figures, or null when it is not exactly that. Nothing is guessed.
export function parseDims(text) {
  const p = String(text ?? "").trim().split(/\s*[x×*]\s*/i);
  if (p.length !== 3) return null;
  return p.map(v => measure(v.replace(/\s*(in|inch|inches|")$/i, ""), 999));   // a side that cannot be read stays empty
}
// UPC / EAN: digits-only codes are compared without their leading zeros (a 12-digit UPC and its 13- or 14-digit form are
// the same product code); the stored values are never altered.
export function sameUpc(a, b) {
  const x = String(a ?? "").trim(), y = String(b ?? "").trim();
  if (!/^\d+$/.test(x) || !/^\d+$/.test(y)) return false;
  return x.replace(/^0+/, "") === y.replace(/^0+/, "") && x.replace(/^0+/, "") !== "";
}
// FNSKU and ASIN: the exact code, capitals ignored.
export function sameCode(a, b) { const x = String(a ?? "").trim().toUpperCase(), y = String(b ?? "").trim().toUpperCase(); return !!x && x === y; }
// Which products of the shipment a scanned code fits, and by what. An FNSKU fits only the listing that carries it.
export function matchScan(code, items, lookup) {
  const out = [];
  for (const it of items) {
    let kind = null;
    if (sameCode(code, it.fnsku)) kind = "FNSKU";
    else if (it.asin && sameCode(code, it.asin)) kind = "ASIN";
    else {
      const codes = (lookup[it.item_id] && lookup[it.item_id].codes) || [];
      if (codes.some(c => c.type === "upc" && sameUpc(code, c.value))) kind = "UPC";
      else if (codes.some(c => c.type === "asin" && sameCode(code, c.value))) kind = "ASIN";
    }
    if (kind) out.push({ item: it, kind });
  }
  return out;
}
// The pallets a product is packed from: the confirmed shipment list when it names any, otherwise the warehouse record.
export function palletsOf(entry) {
  const all = (entry && entry.pallets) || [], listed = all.filter(p => p.source === "list");
  return listed.length ? listed : all.filter(p => p.source === "record");
}
const cartonKey = p => [p.casepack ?? "", String(p.box_dimensions ?? "").trim().toLowerCase(), p.box_weight_lb ?? ""].join("|");
// Distinct carton records among the pallets (same units per carton, size and weight count as one).
export function cartonChoices(pallets) {
  const seen = new Map();
  for (const p of pallets) { const k = cartonKey(p); if (!seen.has(k)) seen.set(k, { key: k, pallets: [] }); seen.get(k).pallets.push(p); }
  return [...seen.values()];
}
// Amazon's carton rules (approved): a carton holding several units may not weigh over 50 lb, its longest side may not
// be over 36 in, no other side over 25 in. One unit: Team Lift over 50 lb, Mechanical Lift over 100 lb, never blocked.
export function cartonCheck(units, weight, dims) {
  const s = [...dims].sort((a, b) => b - a);
  if (units > 1) {
    if (weight > 50) return { level: "red", title: "CARTON TOO HEAVY", text: `Weight ${weight} lb. Amazon's limit is 50 lb for a carton holding more than one unit. This carton holds ${fmt(units)} units. Correct the weight if it is wrong, or pack fewer units per carton.` };
    if (s[0] > 36) return { level: "red", title: "CARTON TOO LARGE", text: `Longest side ${s[0]} in. Amazon's limit is 36 in for a carton holding more than one unit. Correct the size if it is wrong, or use a smaller carton.` };
    if (s[1] > 25) return { level: "red", title: "CARTON TOO LARGE", text: `Second longest side ${s[1]} in. Amazon's limit is 25 in for every side but the longest, for a carton holding more than one unit. Correct the size if it is wrong, or use a smaller carton.` };
    return { level: "ok" };
  }
  if (weight > 100) return { level: "amber", text: `Mechanical Lift label required. This carton holds one unit and weighs ${weight} lb.` };
  if (weight > 50) return { level: "amber", text: `Team Lift label required. This carton holds one unit and weighs ${weight} lb.` };
  return { level: "ok" };
}
// The packing figures. q = quantity to pack, u = units per carton (texts as typed). Full cartons are identical boxes;
// what is left over is one partial carton.
export function plan(q, u, remaining) {
  const Q = whole(q), U = whole(u);
  if (!Q || !U) return { Q, U, ready: false };
  const full = Math.floor(Q / U), part = Q % U;
  return { Q, U, ready: true, full, part, total: full + (part ? 1 : 0), left: remaining - Q, over: Q > remaining };
}
// The lowest box numbers not held by a live box: vacant numbers first, then new ones (the database issues the real ones).
export function nextNumbers(boxes, count) {
  const used = new Set(boxes.filter(b => b.status === "active").map(b => Number(b.box_number))), out = [];
  for (let n = 1; out.length < count; n++) if (!used.has(n)) out.push(n);
  return out;
}
export function ranges(nums) {
  const out = []; let a = null, b = null;
  for (const n of [...nums].sort((x, y) => x - y)) { if (a == null) { a = b = n; } else if (n === b + 1) b = n; else { out.push([a, b]); a = b = n; } }
  if (a != null) out.push([a, b]);
  return out.map(r => r[0] === r[1] ? String(r[0]) : `${r[0]} to ${r[1]}`).join(", ");
}
// Title text the item label can print: plain printable characters only (the label refuses anything else).
export function labelTitle(s) {
  return String(s ?? "").replace(/[‘’′]/g, "'").replace(/[“”″]/g, '"').replace(/[–—]/g, "-").replace(/ /g, " ")
    .replace(/[^\x20-\x7e\xa1-\xff]/g, "").replace(/\s+/g, " ").trim();
}
const cleanError = m => String(m || "").replace(/^(CARTON_RULE|OVER_EXPECTED|CLOSED_SHORT|ALREADY_RELEASED):\s*/, "");

// ---------------------------------------------------------------- data
const itemsOf = () => (detail && detail.items) || [];
const liveBoxes = () => ((detail && detail.boxes) || []).filter(b => b.status === "active");
const itemById = id => itemsOf().find(i => Number(i.item_id) === Number(id));
const remainingOf = it => Math.max(0, Number(it.expected_units) - Number(it.packed_units));
const doneOf = it => it.closed_short || remainingOf(it) === 0;
const boxesOfItem = id => liveBoxes().filter(b => (b.items || []).some(x => Number(x.item_id) === Number(id)));
function shipmentForLabel() {
  const s = detail.shipment;
  return { id: s.amazon_shipment_id, name: s.shipment_name, created: s.amazon_created, fc: s.destination_code, shipFrom: s.ship_from, shipTo: s.ship_to };
}
function boxForLabel(b, number) {
  return { number: number ?? Number(b.box_number), weightLb: Number(b.weight_lb), items: (b.items || []).map(x => {
    const it = itemById(x.item_id); if (!it) throw new Error("A product of box " + b.box_number + " is not in the shipment data. Refresh and try again.");
    const o = { msku: it.msku, fnsku: it.fnsku, qty: Number(x.units) }; if (it.expiration_date) o.exp = String(it.expiration_date).slice(0, 10); return o; }) };
}
async function rpc(name, params, sb) {   // sb: the client captured when the action started (pallet saves), else the current one
  const { data, error, status } = await (sb || ctx.sb).rpc(name, params || {});
  if (error) { const e = new Error(cleanError(error.message)); e.raw = String(error.message || ""); e.code = error.code; e.status = status; e.refused = /^[0-9A-Z]{5}$/.test(String(error.code || "")); throw e; }
  return data;
}
function libs() {
  if (!libP) libP = (async () => {
    for (const src of LIB) await new Promise((ok, no) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => no(new Error("The label program could not be loaded. Check the connection and try again.")); document.head.appendChild(s); });
    if (!window.FBALabels || !window.bwipjs) throw new Error("The label program could not be loaded. Check the connection and try again.");
    return window.FBALabels;
  })().catch(e => { libP = null; throw e; });
  return libP;
}
async function loadShipments() {
  const g = gen; const data = await rpc("fba_shipments_v1"); if (g !== gen) return false;
  ships = (data || []).filter(s => s.status === "released"); return true;
}
async function loadDetail(id) {
  const g = gen; const [d, l] = await Promise.all([rpc("fba_shipment_detail_v1", { p_shipment_id: id }), rpc("fba_packing_lookup_v1", { p_shipment_id: id })]);
  if (g !== gen) return false;
  detail = d; look = {}; for (const e of l || []) look[e.item_id] = e; staleDetail = false; return true;
}

// ---------------------------------------------------------------- printing
// Direct printing (12/09): when this browser was set up for it (fba-print.js), the labels go through QZ Tray to the
// printer chosen for their kind and this answers only once Windows confirmed the job; a job that failed or was not
// confirmed is an error marked direct, with the reason. Otherwise (not set up, QZ Tray not running, no printer chosen)
// the print window opens exactly as before. Answers the number of labels. One print at a time.
let lastUnsure = false;                       // the last direct print was NOT CONFIRMED: its Reprint asks first
const dpError = (text, unsure) => { const e = new Error(text); e.direct = true; lastUnsure = !!unsure; return e; };
function printLabels(kind, htmlList, my) {
  if (printBusy) return Promise.reject(new Error("Another print is being opened. Wait for it, then try again."));
  if (my !== sess) return Promise.reject(new Error("the packing section was closed"));
  const token = ++printSeq; printBusy = token;
  const release = () => { if (printBusy === token) printBusy = false; };
  return dp().then(m => m ? m.route(kind) : { direct: false, why: "off" }).catch(() => ({ direct: false, why: "off" })).then(async r => {
    if (!r.direct || my !== sess) { release(); const n = await windowLabels(kind, htmlList, my); lastWhy = r.why; return n; }   // the reason kept apart: lastPrint keeps its live shape
    try {
      const what = `${fmt(htmlList.length)} ${plural(htmlList.length, kind === "item" ? "FNSKU label" : "box label")}`;
      if (r.refuse) throw dpError(`${what} NOT PRINTED: ${r.refuse}`);
      const res = await dpMod.print(kind, htmlList, r.printer, window.FBALabels, t => { dpWait = t; dpDraw(); });
      if (my !== sess) throw new Error("the packing section was closed");
      if (res.kind !== "printed") throw dpError(res.text, res.kind === "unknown");
      lastWhy = ""; printCount++; lastPrint = { kind, count: htmlList.length, size: kind === "item" ? "2.25 x 1.25 in" : "4 x 6 in", direct: r.printer };
      return htmlList.length;
    } finally { dpWait = ""; dpDraw(); release(); }
  });
}
// How the last print went, for the result wording: printed by a named printer (Windows confirmed it), or the print window.
const printedText = (n, what) => lastPrint && lastPrint.direct ? `Printed ${fmt(n)} ${what} on ${lastPrint.direct} (Windows confirmed the job)` : `Print window opened for ${fmt(n)} ${what}`;
const fallbackText = () => !lastPrint || lastPrint.direct ? "" : ({ off: " Direct printing is not set up on this computer.", noqz: " QZ Tray is not running on this computer, so the print window was used.",
  nochoice: ` No ${lastPrint.kind === "item" ? "FNSKU" : "box"} label printer is chosen for direct printing, so the print window was used.` })[lastWhy] || "";
const againReg = fn => { const id = ++againSeq; agains.set(id, { fn, ask: lastUnsure }); return id; };
const againHtml = id => ` <button data-fbaagain="${id}" class="primary">Reprint</button>`;
// The browser's print window with the labels, one per page; answers once the window was opened (or says why it was not).
// Nothing is ever recorded as printed. (The printing of every label before 12/09, unchanged.)
function windowLabels(kind, htmlList, my) {
  if (printBusy) return Promise.reject(new Error("Another print is being opened. Wait for it, then try again."));
  if (my !== sess) return Promise.reject(new Error("the packing section was closed"));
  const token = ++printSeq; printBusy = token;
  const release = () => { if (printBusy === token) printBusy = false; };
  return new Promise((done, fail) => {
    let f = null;
    try {
      const L = window.FBALabels, U = L.UPRIGHT || L.BOX, side = `${L.inch(L.BOX.w)} ${L.inch(L.BOX.h)}`, up = `${L.inch(U.w)} ${L.inch(U.h)}`, ups = kind === "item" ? 0 : htmlList.filter(h => h.includes('data-page="up"')).length,
        page = kind === "item" ? `${L.inch(L.ITEM.w)} ${L.inch(L.ITEM.h)}` : ups === htmlList.length ? up : side, size = ups && ups < htmlList.length ? `${side} and ${up}` : page;
      document.getElementById("fbaPrintFrame")?.remove();
      f = document.createElement("iframe"); f.id = "fbaPrintFrame"; f.setAttribute("aria-hidden", "true"); f.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0";
      document.body.appendChild(f);
      const doc = f.contentDocument; doc.open();
      doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${kind === "item" ? "FNSKU labels" : "Box labels"}</title><style>@page{size:${page};margin:0}@page fbaup{size:${up};margin:0}@page fbaside{size:${side};margin:0}.lbl.box{page:fbaside}.lbl.box[data-page="up"]{page:fbaup}html,body{margin:0;padding:0}.lbl{position:relative;box-sizing:border-box;background:#fff;color:#000;overflow:hidden;font-family:Arial,Helvetica,sans-serif;break-after:page;page-break-after:always}</style></head><body>${htmlList.join("")}</body></html>`);
      doc.close();
      setTimeout(() => {
        try {
          if (my !== sess || !f.isConnected) throw new Error("the packing section was closed");
          f.contentWindow.focus(); f.contentWindow.print(); printCount++; lastPrint = { kind, count: htmlList.length, size };
          release(); done(htmlList.length);
        } catch (e) { release(); if (f.isConnected && my !== sess) f.remove(); fail(new Error("The print window could not be opened (" + (e && e.message || e) + ").")); }
      }, 200);
    } catch (e) { release(); fail(new Error("The labels could not be prepared (" + (e && e.message || e) + ").")); }
  });
}
// The label data is taken from the shipment as it is at this moment, before any wait.
async function printBoxes(boxes, my) {
  const ship = shipmentForLabel(), data = boxes.map(b => boxForLabel(b));
  const L = await libs(); if (my !== sess) throw new Error("the packing section was closed");
  const labels = L.boxLabels(ship, data);
  await printLabels("box", labels.map(l => l.html), my);
  return labels.length;
}
// After a print window was opened: the shipment is read again. A box that changed in the meantime has a label that must
// not be used (it is named); for the others, a replacement label that was due is recorded now.
async function afterPrint(printed, my, id) {
  const out = { changed: [], reissued: [], unchecked: [] }, nums = printed.map(b => Number(b.box_number));
  let read = false;
  try { ++gen; read = await loadDetail(id); } catch (e) { read = false; }
  if (my !== sess) return null;
  if (!read) { out.unchecked = nums; staleDetail = true; return out; }       // could not be checked at all
  for (const b of printed) {
    const n = Number(b.box_number), now = liveBoxes().find(x => Number(x.box_id) === Number(b.box_id));
    if (!now || Number(now.row_version) !== Number(b.row_version)) { out.changed.push(n); continue; }
    if (!b.label_stale) continue;
    try { await rpc("fba_box_label_reissued_v1", { p_box_id: b.box_id, p_expected_version: b.row_version }); out.reissued.push(n); } catch (e) { out.changed.push(n); }
    if (my !== sess) return null;
  }
  // the screen is brought up to date; if that read fails, what was found above is still reported
  if (out.changed.length || out.reissued.length) {
    let again = false;
    try { ++gen; again = await loadDetail(id); } catch (e) { again = false; }
    if (my !== sess) return null;
    if (!again) staleDetail = true;
    else for (const b of printed) {
      // what this last read shows counts as well: a box changed since its replacement was recorded has an obsolete label
      const n = Number(b.box_number); if (out.changed.includes(n)) continue;
      const now = liveBoxes().find(x => Number(x.box_id) === Number(b.box_id)), expect = Number(b.row_version) + (out.reissued.includes(n) ? 1 : 0);
      if (!now || Number(now.row_version) !== expect || now.label_stale) { out.changed.push(n); out.reissued = out.reissued.filter(x => x !== n); }
    }
  }
  return out;
}
const afterPrintText = r => (r.reissued.length ? ` Replacement ${plural(r.reissued.length, "label")} opened for Box ${ranges(r.reissued)}: remove every old label from the ${plural(r.reissued.length, "box", "boxes")} (also a separate contents label, if a box had one).` : "")
  + (r.changed.length ? ` Box ${ranges(r.changed)} changed while ${plural(r.changed.length, "its label was", "their labels were")} being opened: do NOT use ${plural(r.changed.length, "that label", "those labels")} (for a box with two labels: neither of them); reprint ${plural(r.changed.length, "it", "them")}.` : "")
  + (r.unchecked.length ? ` The shipment could not be read again afterwards, so the ${plural(r.unchecked.length, "label", "labels")} of Box ${ranges(r.unchecked)} could not be checked: do NOT use ${plural(r.unchecked.length, "it", "them")} (for a box with two labels: neither of them). Press Refresh, then reprint Box ${ranges(r.unchecked)} and use the new ${plural(r.unchecked.length, "label", "labels")}.` : "");
// The warning of a save result: only the boxes whose label is still not to be used. A box leaves it once its reprint was
// opened and checked.
const warnOf = s => s && s.warn && (s.warn.changed.length || s.warn.unchecked.length) ? afterPrintText({ reissued: [], changed: s.warn.changed, unchecked: s.warn.unchecked }).trim() : "";
const afterPrintBad = r => r.changed.length > 0 || r.unchecked.length > 0;

// ---------------------------------------------------------------- messages
function say(level, text, title) { note = text ? { level, text, title } : null; const el = ctx && ctx.host.querySelector("#fbaNote"); if (el) el.innerHTML = noteHtml(); }
const block = (level, title, text, extra) => `<div class="fbaBlock fba-${level}" role="${level === "red" ? "alert" : "status"}">${title ? `<b>${esc(title)}</b> ` : ""}${esc(text)}${extra || ""}</div>`;
const noteHtml = () => note ? block(note.level, note.title, note.text, note.again ? againHtml(note.again) : "") : "";

// ---------------------------------------------------------------- direct printing: one line in the shipment header (12/09)
// Shown only on a computer set up for direct printing: the two printers in use and Change printers; the choice offers only
// printers Windows reports ready and is remembered in this browser.
function dp() { if (!dpP) dpP = import(DP_SRC).then(m => { dpMod = m; m.onChange(() => { if (!dpOpen) dpDraw(); }); m.init(); return m; }, () => null); return dpP; }
const dpLink = (act, text) => `<button type="button" data-dp="${act}" style="background:none;border:0;padding:0 2px;color:#1769aa;text-decoration:underline;cursor:pointer;font:inherit">${text}</button>`;
function dpHtml() {
  const s = dpMod && dpMod.status();
  if (!s || !s.phase || s.phase === "off") return "";
  if (dpWait) return `<span class="muted">${esc(dpWait)}</span>`;
  if (s.phase !== "ready") return `<span class="warn">Direct printing is off: QZ Tray is not running on this computer. Labels open in the print window.</span> ${dpLink("again", "Check again")}`;
  if (dpOpen) {
    const sel = (k, lab) => `<label style="margin:0;font-size:13px;display:inline">${lab} <select id="fbaDp_${k}"><option value="">Print window</option>${s[k].name && !s[k].choices.includes(s[k].name) ? `<option value="${esc(s[k].name)}"${(dpPick ? dpPick[k] : s[k].name) === s[k].name ? " selected" : ""}>${esc(s[k].name)} (not ready now)</option>` : ""}${s[k].choices.map(n => `<option value="${esc(n)}"${n === (dpPick ? dpPick[k] : s[k].name) ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>`;
    return `${sel("item", "FNSKU labels")} ${sel("box", "Box labels")} <button type="button" data-dp="save" class="primary">Save</button> <button type="button" data-dp="cancel">Cancel</button>${dpMsg ? ` <span class="warn">${esc(dpMsg)}</span>` : ""}`;
  }
  const one = (k, lab) => { const p = s[k]; return `${lab}: ${!p.name ? `<span class="warn">print window (none chosen)</span>` : `<b>${esc(p.name)}</b>${p.facts && p.facts.bad ? ` <span class="warn">${esc(p.facts.word)}</span>` : ""}`}`; };
  return `Printing directly · ${one("item", "FNSKU labels")} · ${one("box", "Box labels")} · ${dpLink("change", "Change printers")}`;
}
const dpDiv = () => { const h = dpHtml(); return `<div id="fbaDp" style="flex-basis:100%;font-size:13px${h ? "" : ";display:none"}">${h}</div>`; };
function dpDraw() { const el = ctx && ctx.host.querySelector("#fbaDp"); if (!el) return; const h = dpHtml(); el.innerHTML = h; el.style.display = h ? "" : "none"; dpBind(el); }
function dpBind(el) {
  if (!el) return;
  el.querySelectorAll("[data-dp]").forEach(b => b.addEventListener("click", () => {
    if (busy || printBusy || !dpMod) return; const act = b.dataset.dp;
    if (act === "cancel") { dpOpen = false; dpMsg = ""; dpPick = null; dpDraw(); return; }
    if (act === "save") { const item = el.querySelector("#fbaDp_item").value, box = el.querySelector("#fbaDp_box").value, err = dpMod.choose(item, box); dpMsg = err; dpPick = err ? { item, box } : null; if (!err) dpOpen = false; dpDraw(); return; }   // a refused choice stays on screen to correct
    dpMsg = ""; dpPick = null; dpWait = "Looking for QZ Tray and the printers…"; dpDraw();
    dpMod.recheck().then(() => { dpWait = ""; if (act === "change") dpOpen = true; dpDraw(); });
  }));
}

// ---------------------------------------------------------------- views
function style() {
  if (styled) return; styled = true;
  const s = document.createElement("style");
  s.textContent = `
#fbaView{font-size:15px}#fbaView h2{margin:0 0 8px;font-size:20px}#fbaView h3{margin:0 0 8px;font-size:16px}
.fbaHead{display:flex;gap:14px;align-items:center;flex-wrap:wrap}.fbaHead .id{font-size:22px;font-weight:700}.fbaHead .sp{flex:1}
.fbaStep{display:flex;gap:12px;align-items:flex-start}.fbaStep>.n{flex:none;width:30px;height:30px;border-radius:50%;background:#17365d;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center}.fbaStep>.b{flex:1;min-width:0}
.fbaScan{font-size:22px!important;padding:14px!important;border:3px solid #1769aa!important}.fbaScan:focus{outline:3px solid #17365d;outline-offset:2px}
.fbaBlock{border-radius:8px;padding:10px 12px;margin:8px 0;border:1px solid #cbd5e1;background:#eef0f3;color:#1f2937}.fbaBlock b{letter-spacing:.02em}
.fba-red{background:#fdecea;border-color:#a43322;color:#7a1f12;font-weight:700}.fba-amber{background:#fff4d6;border-color:#8a5a00;color:#5c3c00}.fba-green{background:#e7f5ec;border-color:#16733c;color:#0f5129;font-weight:700}.fba-grey{background:#eef0f3;border-color:#65758b;color:#1f2937}
.fbaGrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.fbaGrid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}.fbaGrid5{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin:10px 0}
.fbaFig{background:#f5f7fa;border:1px solid #d8dee8;border-radius:8px;padding:8px 10px}.fbaFig .k{font-size:12px;color:#53657a;font-weight:700}.fbaFig .v{font-size:22px;font-weight:700}.fbaFig .s{font-size:12px;color:#53657a}
#fbaView input.big{font-size:20px;font-weight:700}.fbaHint{font-size:12px;color:#53657a;margin-top:3px}
.fbaBig{font-size:18px;font-weight:700;padding:14px 18px}.fbaBig:disabled,#fbaView button:disabled{opacity:.5;cursor:not-allowed}
.fbaTable th:nth-child(n),.fbaTable td:nth-child(n){width:auto}.fbaTable td{padding:8px 6px;white-space:normal;overflow-wrap:anywhere}.fbaTable th{position:static}
.fbaTable th.img,.fbaTable td.img{width:64px}.fbaTable .img img,.fbaPic img{width:48px;height:48px;object-fit:contain;display:block}.fbaNoPic{width:48px;height:48px;border:1px dashed #9aa4b2;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:9px;line-height:1.1;color:#65758b;text-align:center}
.fbaTable th.num,.fbaTable td.num{text-align:right;width:100px;font-weight:700}.fbaTable th.loc,.fbaTable td.loc{width:230px}.fbaTable th.act,.fbaTable td.act{width:150px;text-align:right}
.fbaPic img,.fbaPic .fbaNoPic{width:96px;height:96px}.fbaProd{display:flex;gap:14px;align-items:flex-start}
.fbaBoxes{display:flex;flex-wrap:wrap;gap:8px}.fbaBoxes .bx{border:1px solid #d8dee8;border-radius:8px;padding:6px 8px;display:flex;gap:8px;align-items:center;background:#fff}
.fbaRow{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.fbaPallet{border:1px solid #d8dee8;border-radius:8px;padding:10px;display:flex;gap:12px;align-items:center;margin:6px 0}
.fbaPhoneOnly{display:none}
@media(max-width:900px){.fbaGrid,.fbaGrid4,.fbaGrid5{grid-template-columns:repeat(2,minmax(0,1fr))}.fbaTable .loc{width:auto}}
@media(max-width:700px){#fbaView{font-size:16px}.fbaHead{gap:8px}.fbaHead .id{font-size:18px}.fbaHead .sp{display:none}.fbaStep{gap:8px}.fbaStep>.n{width:26px;height:26px;font-size:13px}
#fbaView button{min-height:44px}#fbaView input,#fbaView select{font-size:16px}.fbaScan{font-size:18px!important;padding:12px!important}.fbaBig{width:100%}.fbaPic{display:none}
.fbaTable,.fbaTable tbody{display:block;width:100%}.fbaTable thead{display:none}.fbaTable tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 8px;padding:10px;border-bottom:1px solid #d8dee8}
.fbaTable td,.fbaTable td.num,.fbaTable td.loc,.fbaTable td.act{display:block;width:auto!important;padding:0;border:0;text-align:left}.fbaTable td.img{display:none}.fbaTable td.wide,.fbaTable td.act{grid-column:1/-1}
.fbaTable td.num[data-l]::before{content:attr(data-l) " ";font-weight:400;color:#53657a;font-size:12px}.fbaTable td.act{display:flex;gap:8px}.fbaTable td.act button{flex:1}.fbaTable td.num input{width:100%!important}
button.fbaPhoneOnly{display:inline-block}div.fbaPhoneOnly{display:flex}.fbaBoxesCard.closed .fbaBoxesBody{display:none}.fbaBoxes .bx{flex:1 1 100%;justify-content:space-between}.fbaPallet{flex-direction:column;align-items:stretch}}
.fbaC .card{padding:8px 12px;margin-bottom:8px}#fbaView .fbaC h3{margin:0}.fbaC .fbaBlock{margin:6px 0 0;padding:5px 10px}.fbaC .fbaHead .id{font-size:18px}.fbaC .fbaBig{font-size:17px;padding:10px 18px}.fbaTop{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:8px}.fbaTop .fbaPic img,.fbaTop .fbaPic .fbaNoPic{width:72px;height:72px}.fbaScan.fbaScanSm{font-size:17px!important;padding:6px 10px!important;border-width:2px!important}.fbaCfg{border:1px solid #d8dee8;border-radius:8px;padding:6px 10px 8px;margin-top:6px;display:flex;gap:14px;align-items:flex-start}.fbaCfg .nm{width:74px;flex:none;font-weight:700;padding-top:20px}.fbaCfg .rows{flex:none}.fbaCfg .side{flex:1;min-width:0;padding-top:14px}.fbaCfg .side .sp{flex:1}.fbaR{display:grid;gap:8px;grid-template-columns:repeat(4,130px)}.fbaR+.fbaR{margin-top:5px}.fbaR label,.fbaPart label{margin-bottom:1px;font-size:11px}#fbaView .fbaR input,#fbaView .fbaPart input,#fbaView .fbaPart select{font-size:16px;font-weight:700;padding:4px 8px}#fbaView input.req:placeholder-shown{border:2px solid #8a5a00;background:#fffaf0}.fbaPart{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-top:6px;padding-top:6px;border-top:1px dashed #cbd5e1}.fbaPart .t{padding-bottom:6px;min-width:130px;white-space:nowrap}.fbaPart .f{width:130px}.fbaPart .f.w{width:268px}.fbaFoot{display:flex;gap:22px;align-items:center;flex-wrap:wrap;margin-top:8px}.fbaFoot b.v{font-size:19px;margin-left:5px}.fbaAdd{font-weight:700;border:1px solid #1769aa!important;color:#0f4f80}.fbaRelabel{max-width:560px;text-align:center;padding:26px 26px 22px;border:4px solid #8a5a00;height:auto!important;max-height:92vh!important;border-radius:12px!important;margin:12px}.fbaRelabel h2{font-size:26px;margin:0 0 10px;color:#5c3c00;letter-spacing:.02em}.fbaRelabel .fn{font:700 44px/1.1 Consolas,monospace;letter-spacing:.06em;border:2px solid #1f2937;border-radius:8px;padding:12px 8px;margin:14px 0 6px}.fbaRelabel .ok{font-size:22px;font-weight:700;padding:14px 60px;margin-top:16px}@media(max-width:900px){.fbaTop{grid-template-columns:1fr}}@media(max-width:700px){.fbaCfg{flex-direction:column;gap:6px}.fbaCfg .nm{padding-top:0;width:auto}.fbaCfg .rows,.fbaCfg .side{width:100%;padding-top:0}.fbaR{grid-template-columns:repeat(3,minmax(0,1fr))}.fbaR+.fbaR{grid-template-columns:repeat(4,minmax(0,1fr))}.fbaPart .t,.fbaPart .f,.fbaPart .f.w{width:100%}.fbaFoot{gap:10px 16px}.fbaRelabel .fn{font-size:32px}}`;
  document.head.appendChild(s);
}
const pic = it => /^https:\/\/[^\s"'<>]+$/i.test(String(it.image_url || "")) ? `<img src="${esc(it.image_url)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : `<div class="fbaNoPic">No picture</div>`;
function locText(it) {
  if ((look[it.item_id] || {}).list_exhausted) return `<span class="muted">No pallet is assigned by the shipment list any more (pallet change)</span>`;
  const p = palletsOf(look[it.item_id]); if (!p.length) return `<span class="muted">No pallet record</span>`;
  const seen = new Set(), out = [];
  for (const x of p) { const k = x.pallet_number + "|" + (x.location || ""); if (seen.has(k)) continue; seen.add(k); out.push(`<div><b>${esc(x.location || "Unassigned")}</b> <span class="muted">Pallet ${esc(x.pallet_number)}</span></div>`); }
  return out.join("");
}
function headHtml(back, backText) {
  const s = detail.shipment, items = itemsOf(), packed = items.reduce((a, i) => a + Number(i.packed_units), 0), exp = items.reduce((a, i) => a + Number(i.expected_units), 0);
  return `<div class="card fbaHead"><button id="fbaBack">${esc(backText)}</button><div><div class="id">${esc(s.amazon_shipment_id)}</div><div class="muted">${esc(s.shipment_name)} · Ship to ${esc(s.destination_code)}</div></div>
    <div class="sp"></div><div><b>${fmt(packed)} of ${fmt(exp)} units packed</b> · ${fmt(items.filter(doneOf).length)} of ${fmt(items.length)} products complete</div><div class="pill" style="font-size:14px">${fmt(liveBoxes().length)} ${plural(liveBoxes().length, "box", "boxes")}</div><button id="fbaRefresh">Refresh</button>${dpDiv()}</div>`;
}
const scanHtml = label => `<label for="fbaScan" style="font-size:16px">${esc(label)}</label><div class="fbaRow"><input id="fbaScan" class="fbaScan" autocomplete="off" autocapitalize="off" spellcheck="false" style="flex:1"><button id="fbaCam" type="button">Use camera</button></div>
  <div class="fbaHint">The cursor is always in this field. Pull the scanner trigger: no mouse click and no Enter key.</div>`;

function render() {
  if (!ctx) return; style();
  if (relabel && !relabelHere()) closeRelabel();
  if (pc && !pcHere()) closePc();
  reconcileWork();
  const h = ctx.host, typed = h.querySelector("#fbaScan")?.value || "";      // a scan being typed survives a redraw
  if (view === "list") h.innerHTML = listHtml();
  else if (view === "ship") h.innerHTML = shipHtml();
  else if (view === "pallets") h.innerHTML = oplHtml();
  else if (view === "mixed") h.innerHTML = mixedHtml();
  else if (view === "box") h.innerHTML = boxHtml();
  else h.innerHTML = workHtml();
  pcAfterDraw(h);
  bind();
  if (typed) { const el = h.querySelector("#fbaScan"); if (el) el.value = typed; }
  if (busy) h.querySelectorAll("input,select,button").forEach(e => { e.disabled = true; });
  focusScan();
}
function listHtml() {
  const rows = (ships || []).map(s => { const pct = Number(s.expected_units) ? Math.floor(100 * Number(s.packed_units) / Number(s.expected_units)) : 0;
    return `<tr><td class="wide"><b>${esc(s.amazon_shipment_id)}</b></td><td class="wide">${esc(s.shipment_name)}</td><td class="wide">${esc(s.destination_code)}</td><td class="num" data-l="Products">${fmt(s.products)}</td><td class="num" data-l="Units">${fmt(s.expected_units)}</td><td class="num" data-l="Packed">${fmt(s.packed_units)}</td><td class="num" data-l="Boxes">${fmt(s.boxes)}</td><td class="num" data-l="Progress">${pct}%</td><td class="act"><button class="primary" data-pack="${esc(s.shipment_id)}">Pack</button></td></tr>`; }).join("");
  return `${pendingHtml()}<div class="card"><div class="fbaRow"><h2 style="flex:1">Shipments to pack</h2><button id="fbaRefresh">Refresh</button></div><div id="fbaNote">${noteHtml()}</div>
    ${ships == null ? `<p class="muted">Loading…</p>` : rows ? `<div class="tablewrap" style="display:block"><table class="fbaTable"><thead><tr><th>Shipment</th><th>Name</th><th>Ship to</th><th class="num">Products</th><th class="num">Units</th><th class="num">Packed</th><th class="num">Boxes</th><th class="num">Progress</th><th class="act"></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">No shipment is waiting to be packed.</p>`}
    <p class="muted">A shipment appears here after the Owner releases it to the warehouse. Several employees can pack the same shipment at once.</p></div>`;
}
// Consecutive boxes with the same contents, size and weight are shown as one row.
function boxGroups() {
  const groups = [];
  for (const b of liveBoxes().slice().sort((x, y) => x.box_number - y.box_number)) {
    const key = JSON.stringify([b.items, b.weight_lb, b.length_in, b.width_in, b.height_in]), g = groups[groups.length - 1];
    if (g && g.key === key && g.to + 1 === Number(b.box_number)) { g.to = Number(b.box_number); g.boxes.push(b); } else groups.push({ key, from: Number(b.box_number), to: Number(b.box_number), boxes: [b] });
  }
  return groups.reverse();
}
function boxLine(b) {
  const its = b.items || [], one = its.length === 1 ? itemById(its[0].item_id) : null;
  const what = one ? esc(one.title || one.msku) : `Mixed: ${fmt(its.length)} products`;
  const units = its.reduce((a, x) => a + Number(x.units), 0);
  return { what, units, size: `${Number(b.length_in)} × ${Number(b.width_in)} × ${Number(b.height_in)} in · ${Number(b.weight_lb)} lb` };
}
function shipHtml() {
  const items = itemsOf().slice().sort((a, b) => (doneOf(a) ? 1 : 0) - (doneOf(b) ? 1 : 0));
  const rows = items.map(it => `<tr><td class="img">${pic(it)}</td><td class="wide"><b>${esc(it.title || it.msku)}</b><div class="displaySub">MSKU ${esc(it.msku)} · FNSKU ${esc(it.fnsku)}${it.asin ? " · ASIN " + esc(it.asin) : ""}</div></td><td class="loc wide">${locText(it)}</td>
    <td class="num" data-l="Expected">${fmt(it.expected_units)}</td><td class="num" data-l="Packed">${fmt(it.packed_units)}</td><td class="num" data-l="Left">${fmt(remainingOf(it))}</td>
    <td class="act">${it.closed_short ? `<span class="muted">Closed short</span> <button data-select="${esc(it.item_id)}">Open</button>` : doneOf(it) ? `<span class="good">Complete</span> <button data-select="${esc(it.item_id)}">Open</button>` : `<button data-select="${esc(it.item_id)}">Select</button>`}</td></tr>`).join("");
  const groups = boxGroups(), stale = liveBoxes().filter(b => b.label_stale);
  const boxRows = groups.map(g => { const l = boxLine(g.boxes[0]), n = g.boxes.length;
    return `<tr><td class="num" style="text-align:left;width:110px">${g.from === g.to ? g.from : g.from + "–" + g.to}</td><td class="wide">${l.what}</td><td class="wide">${n > 1 ? `${fmt(n)} boxes · ${fmt(l.units)} each` : `${fmt(l.units)} ${plural(l.units, "unit")}`} · ${esc(l.size)}</td><td class="act"><button data-reprint="${g.from}" data-to="${g.to}">Reprint</button> <button data-more="${g.from}" data-to="${g.to}">More</button></td></tr>`; }).join("");
  // numbers below the highest live box that no live box holds: they are given to the next boxes packed
  const usedNums = new Set(liveBoxes().map(b => Number(b.box_number))), top = Math.max(0, ...usedNums), free = [];
  for (let n = 1; n < top; n++) if (!usedNums.has(n)) free.push(n);
  const freeRows = free.length ? `<tr><td class="num" style="text-align:left;width:110px">${esc(ranges(free))}</td><td class="wide" colspan="3"><span class="muted">Free. Used for the next ${plural(free.length, "box", "boxes")}.</span></td></tr>` : "";
  return `${headHtml("list", "Back to shipments")}${oplSeg(false)}<div id="fbaNote">${noteHtml()}</div>${pendingHtml()}
    <div class="card">${scanHtml("Scan product barcode")}<div class="fbaHint">Scanning a product selects it and verifies it in one step.</div>
      <div class="fbaRow" style="margin-top:10px"><button id="fbaMixed">Mixed box</button><button id="fbaBoxesBtn" class="fbaPhoneOnly">Boxes (${fmt(liveBoxes().length)})</button></div></div>${choiceHtml()}
    <div class="tablewrap" style="display:block;margin-bottom:14px"><table class="fbaTable"><thead><tr><th class="img"></th><th>Product</th><th class="loc">Location</th><th class="num">Expected</th><th class="num">Packed</th><th class="num">Remaining</th><th class="act"></th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted">Select only chooses a product; it is verified when its barcode is scanned. Complete products are at the bottom.</p>
    <div class="card fbaBoxesCard${showBoxes ? "" : " closed"}"><div class="fbaRow"><h3 style="flex:1">Boxes · ${fmt(liveBoxes().length)} <span class="muted">next number: ${nextNumbers(liveBoxes(), 1)[0]}</span></h3></div><div class="fbaBoxesBody">
      <div class="fbaRow" style="margin-bottom:8px"><label style="margin:0" for="fbaOne">Reprint one box label</label><input id="fbaOne" inputmode="numeric" style="width:110px" placeholder="Box number"><button id="fbaOneBtn">Reprint</button></div>
      ${stale.length ? block("amber", "", `${fmt(stale.length)} ${plural(stale.length, "box has", "boxes have")} a label that is out of date (${ranges(stale.map(b => Number(b.box_number)))}). Reprint ${plural(stale.length, "it", "them")} and replace every old label of ${plural(stale.length, "the box", "those boxes")} (also a separate contents label).`) : ""}
      ${boxRows ? `<div class="tablewrap" style="display:block"><table class="fbaTable fbaBoxTable"><tbody>${boxRows}${freeRows}</tbody></table></div><p class="muted">Reprint asks which box when a row holds several. More: correct or void a box.</p>` : `<p class="muted">No boxes yet.</p>`}</div></div>`;
}
const choiceHtml = () => !choice ? "" : `<div class="card"><b>This barcode fits ${choice.matches.length} listings in this shipment. Which one is it?</b>${choice.matches.map((m, i) => `<div class="fbaPallet"><div style="flex:1"><b>${esc(m.item.title || m.item.msku)}</b><div class="displaySub">MSKU ${esc(m.item.msku)} · FNSKU ${esc(m.item.fnsku)}</div></div><button class="primary" data-choice="${i}">This one</button></div>`).join("")}</div>`;
const pendingHtml = () => !pending ? "" : Array.isArray(pending.confirmed) ? `<div class="fbaBlock fba-amber"><b>Boxes saved, labels not opened yet</b> (shipment ${esc(pending.amazonId)}, Box ${esc(ranges(pending.confirmed.map(Number).filter(Number.isFinite)))}). Nothing else can be saved until their labels were opened. Press Open the labels: nothing is saved twice. <button id="fbaPending" class="primary">Open the labels</button></div>` : `<div class="fbaBlock fba-amber"><b>The last save of boxes on this computer had no answer</b> (shipment ${esc(pending.amazonId)}, ${fmt(pending.cartons.reduce((a, k) => a + Number(k.count), 0))} ${plural(pending.cartons.reduce((a, k) => a + Number(k.count), 0), "box", "boxes")}). It is not known whether the boxes were saved. Nothing else can be saved until this is checked. Press Check last save: it cannot create the boxes twice. <button id="fbaPending" class="primary">Check last save</button></div>`;

function verHtml(it) {
  if (!ver || ver.state === "none") return block("grey", "NOT VERIFIED YET", "Scan one unit from the pallet.");
  if (ver.state === "ok") return block("green", "VERIFIED", `${ver.kind} ${ver.code} matches this product.`);
  if (ver.state === "asin") return block("amber", "VERIFIED · RELABEL WITH FNSKU", `ASIN ${ver.code} matches this product. Cover it with the FNSKU label ${it.fnsku} before packing.`);
  if (ver.state === "unknown") return block("grey", "COULD NOT BE VERIFIED", `Barcode ${ver.code} is not on file for this product. Check the unit against the picture and title. If it is the right product, continue: this does not stop you.`);
  return `<div class="fbaBlock fba-red" role="alert"><b>WRONG PRODUCT</b><div>You scanned ${esc(ver.kind)} ${esc(ver.code)}: ${esc(ver.other.title || ver.other.msku)}</div><div>You are packing ${esc(it.title || it.msku)} · FNSKU ${esc(it.fnsku)}</div><div>Scan the correct product to continue. Nothing is saved and no label prints.</div><div class="fbaPhoneOnly fbaRow" style="margin-top:8px"><button id="fbaScanAgain">Scan again</button><button id="fbaBack2">Back to the packing list</button></div></div>`;
}
const verified = () => !choice && !!ver && (ver.state === "ok" || ver.state === "asin" || ver.state === "unknown");

// The carton record the screen is filled from: one distinct record fills it; several ask the employee; none leaves blanks.
// The product screen holds one or more cartons (approved 11/30): the first one is filled from the record and lives in cfg
// itself; each further one, added by the employee, lives in cfg.extra and starts empty.
const blankCarton = () => ({ q: "", u: "", n: "", l: "", w: "", h: "", wt: "", pm: "same", pl: "", pw: "", ph: "", pwt: "", nBad: false });
const cartonsOf = c => [c, ...((c && c.extra) || [])];
const sfx = i => i ? String(i + 1) : "";                    // element ids: the first carton keeps the plain ids
function newCfg(it) {
  const pallets = palletsOf(look[it.item_id]), choices = cartonChoices(pallets);
  const c = { item: it.item_id, choices, chosen: choices.length === 1 ? 0 : null, q: "", u: "", n: "", l: "", w: "", h: "", wt: "", pm: "same", pl: "", pw: "", ph: "", pwt: "", src: "", extra: [] };
  if (choices.length <= 1) fillCfg(c, it);
  return c;
}
function fillCfg(c, it) {
  const ch = c.chosen == null ? null : c.choices[c.chosen], p = ch && ch.pallets[0], rem = remainingOf(it);
  c.q = rem ? String(rem) : ""; c.u = ""; c.l = c.w = c.h = c.wt = ""; c.rec = { u: false, dims: false, wt: false }; c.oneForOne = (look[it.item_id] || {}).one_for_one === true;
  c.pm = "same"; c.pl = c.pw = c.ph = c.pwt = ""; c.nBad = false; c.extra = []; c.noNote = false;
  if (p) {
    // Units per carton is filled in only for a listing V3 marked as one-for-one with the warehouse unit. For any other
    // listing (marked "no", or not known) the field stays empty and the employee enters it: nothing is converted or guessed.
    const cp = Number(p.casepack); c.oneForOne = (look[it.item_id] || {}).one_for_one === true;
    if (c.oneForOne && Number.isInteger(cp) && cp >= 1) { c.u = String(cp); c.rec.u = true; }
    const d = parseDims(p.box_dimensions); if (d) { [c.l, c.w, c.h] = d.map(v => v == null ? "" : String(v)); c.rec.dims = d.every(v => v != null); }
    const wt = measure(p.box_weight_lb == null ? "" : String(Number(p.box_weight_lb)), 999); if (wt != null) { c.wt = String(wt); c.rec.wt = true; }
    const nums = [...new Set(ch.pallets.map(x => x.pallet_number))];
    c.src = `Pallet ${nums.join(", ")} · ${p.source === "list" ? "confirmed list " + shortDate(p.list_date) : "warehouse record"}`;
  } else c.src = "No pallet record";
  const pl = plan(c.q, c.u, rem); c.n = pl.ready ? String(pl.full) : "";
}
const shortDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || "")); return m ? `${Number(m[2])}/${Number(m[3])}` : ""; };
const palletLine = p => `${p.casepack != null ? fmt(p.casepack) + " warehouse units per carton" : "Units per carton not recorded"} · ${p.box_dimensions ? esc(p.box_dimensions) + " in" : "size not recorded"} · ${p.box_weight_lb != null ? Number(p.box_weight_lb) + " lb" : "weight not recorded"}`;

// One carton on its own. `of` is "" for a single carton, " of carton 2" when there are several.
function evalCarton(c, rem, of) {
  const pl = plan(c.q, c.u, rem), out = { pl, hold: null, early: false, blocks: [], cartons: [] };
  if (!whole(c.u)) { out.hold = `Enter the units per carton${of} first.`; out.early = true; return out; }
  if (!whole(c.q)) { out.hold = `Enter the quantity to pack${of} first.`; out.early = true; return out; }
  if (c.nBad) { out.hold = `Correct the number of boxes${of} first.`; out.early = true; return out; }
  const dims = [measure(c.l, 999), measure(c.w, 999), measure(c.h, 999)], wt = measure(c.wt, 999), missing = [];
  const needFull = pl.full > 0 || (pl.part > 0 && c.pm === "same");
  if (needFull && dims.some(v => v == null)) missing.push("the carton size (each side up to 999 in, at most two decimals)");
  if (pl.full > 0 && wt == null) missing.push("the carton weight (up to 999 lb, at most two decimals)");
  if (pl.full > 0 && !dims.some(v => v == null) && wt != null) out.cartons.push({ kind: "full", count: pl.full, units: pl.U, dims, wt });
  if (pl.part > 0) {
    const pd = c.pm === "same" ? dims : [measure(c.pl, 999), measure(c.pw, 999), measure(c.ph, 999)], pwt = measure(c.pwt, 999);
    if (c.pm !== "same" && pd.some(v => v == null)) missing.push("the size of the partial carton's box");
    if (pwt == null) missing.push("the weight of the partial carton (up to 999 lb, at most two decimals)");
    if (!pd.some(v => v == null) && pwt != null) out.cartons.push({ kind: "part", count: 1, units: pl.part, dims: pd, wt: pwt });
  }
  for (const k of out.cartons) { k.check = cartonCheck(k.units, k.wt, k.dims); if (k.check.level === "red") { out.blocks.push(k.check); out.red = `Correct ${of ? of.slice(4) : "the carton"} first. There is no override.`; } else if (k.check.level === "amber") out.blocks.push(k.check); }
  if (missing.length) out.hold = "Enter " + missing.join(" and ") + of + " first.";
  return out;
}
// What the cartons say together and whether saving is held. Reads cfg only. `per` holds each carton's own result, `top` the
// alerts about all of them together, `cartons` the boxes to save in order: carton 1's full boxes, its partial, carton 2's ...
function evaluate(it) {
  const rem = remainingOf(it), c = cfg, list = cartonsOf(c), many = list.length > 1;
  const out = { pl: plan(c.q, c.u, rem), hold: null, blocks: [], top: [], cartons: [], per: [], ready: false, boxes: 0, units: 0 };
  out.per = list.map((k, i) => evalCarton(k, rem, many ? ` of carton ${i + 1}` : ""));
  out.ready = out.per.every(p => p.pl.ready);
  for (const p of out.per) if (p.pl.ready) { out.boxes += p.pl.total; out.units += p.pl.Q; }
  if (staleDetail) { out.hold = "The shipment could not be read again. Press Refresh first."; return out; }
  if (it.closed_short) { out.hold = "This product is closed as packed short."; return out; }
  if (c.chosen == null && c.choices.length > 1) { out.hold = "Choose the cartons first."; return out; }
  if (!rem) { out.hold = "Nothing is left to pack for this product."; return out; }
  const early = out.per.find(p => p.early); if (early) { out.hold = early.hold; return out; }
  if (out.units > rem) { out.top.push({ level: "red", title: "MORE THAN THE SHIPMENT EXPECTS", text: many ? `${fmt(out.units)} units entered in ${fmt(list.length)} cartons; ${fmt(rem)} remain for this product. Lower a quantity.` : `${fmt(out.units)} units entered; ${fmt(rem)} remain for this product. Lower the quantity to pack.` }); out.hold = "Correct the quantity first."; }
  if (out.boxes > 1000) { out.top.push({ level: "red", title: "TOO MANY BOXES AT ONCE", text: "No more than 1,000 boxes can be saved in one press. Lower the quantity to pack and save the rest afterwards." }); out.hold = "Correct the quantity first."; }
  const red = out.per.find(p => p.red); if (red) out.hold = red.red;
  if (!out.hold) { const miss = out.per.find(p => p.hold); if (miss) out.hold = miss.hold; }
  out.blocks = out.top.concat(...out.per.map(p => p.blocks));
  for (const p of out.per) out.cartons.push(...p.cartons);
  return out;
}
const lineOf = p => !p.pl.ready ? "" : `${fmt(p.pl.total)} ${plural(p.pl.total, "box", "boxes")}${p.pl.part ? ` (${fmt(p.pl.full)} full, 1 partial)` : ""} · ${fmt(p.pl.Q)} ${plural(p.pl.Q, "unit")}`;
function sumHtml(it, ev) {
  const v = x => `<b class="v">${ev.ready ? fmt(x) : "–"}</b>`;
  return `<span>Total boxes${v(ev.boxes)}</span><span>Total units${v(ev.units)}</span><span>Remaining after this${v(Math.max(0, remainingOf(it) - ev.units))}</span>`;
}
function checksHtml(ev) { return ev.blocks.map(b => block(b.level, b.title, b.text)).join("") + (ev.fine ? `<div class="fbaBlock fba-green" style="font-weight:400">Within Amazon's limits: ${esc(ev.fine)}.</div>` : ""); }
const blocksHtml = list => list.map(b => block(b.level, b.title, b.text)).join("");
function saveHtml(it, ev) {
  const n = ev.ready ? ev.boxes : 0, label = `Save &amp; Print ${n ? fmt(n) + " " : ""}Box ${plural(n || 2, "Label")}`;
  let hold = ev.hold;
  if (!hold && ver && ver.state === "wrong") hold = "Scan the correct product first.";
  if (!hold && choice) hold = "Choose which listing the scanned barcode belongs to first.";
  if (!hold && !verified()) hold = "Scan the product first.";
  if (!hold && pending) hold = "Check the last save first (above).";
  return `<div class="fbaRow" style="margin-top:8px"><button id="fbaSave" class="primary fbaBig" ${hold || busy ? "disabled" : ""}>${busy ? "Saving…" : label}</button>${hold ? `<span class="warn">${esc(hold)}</span>` : n ? `<span class="muted" style="font-size:13px">Box ${esc(ranges(nextNumbers(liveBoxes(), n)))}</span>` : ""}</div>`;
}
function partialHtml(c, i, p) {
  const pl = p.pl, s = sfx(i); if (!pl.ready || !pl.part) return "";
  const inp = (id, key, label) => `<div class="f"><label for="${id}${s}">${label}</label><input id="${id}${s}" class="req" placeholder=" " inputmode="decimal" value="${esc(c[key])}"></div>`;
  return `<div class="fbaPart"><b class="t">Partial carton · ${fmt(pl.part)} ${plural(pl.part, "unit")}</b>
    <div class="f w"><label for="fbaPm${s}">Box used</label><select id="fbaPm${s}"><option value="same"${c.pm === "same" ? " selected" : ""}>Same carton${measure(c.l, 999) && measure(c.w, 999) && measure(c.h, 999) ? `: ${esc(c.l)} × ${esc(c.w)} × ${esc(c.h)} in` : ""}</option><option value="diff"${c.pm === "diff" ? " selected" : ""}>A different box: enter its size</option></select></div>
    ${c.pm === "diff" ? inp("fbaPl", "pl", "Length (in)") + inp("fbaPw", "pw", "Width (in)") + inp("fbaPh", "ph", "Height (in)") : ""}${inp("fbaPwt", "pwt", "Weight (lb)")}</div>`;
}
// The note of the first carton when its units per carton could not be taken from the record. Nothing is estimated.
const recNote = c => c.noNote ? "" : !c.oneForOne ? block("grey", "UNITS PER CARTON NOT CALCULATED", "This listing is not one-for-one with the warehouse unit. Enter the sellable units in each carton.") : !c.rec.u ? block("grey", "UNITS PER CARTON NOT RECORDED", "Count one carton and enter the number. Nothing is estimated for you.") : "";
function cartonHtml(c, i, many, p) {
  const s = sfx(i), inp = (id, key, mode, label) => `<div><label for="${id}${s}">${label}</label><input id="${id}${s}" class="req" placeholder=" " data-ci="${i}" data-ck="${key}" inputmode="${mode}" value="${esc(c[key])}"></div>`;
  return `<div class="fbaCfg" data-cfg="${i}">${many ? `<div class="nm">Carton ${i + 1}</div>` : ""}<div class="rows">
      <div class="fbaR">${inp("fbaN", "n", "numeric", "Boxes")}${inp("fbaU", "u", "numeric", "Units per carton")}${inp("fbaQ", "q", "numeric", "Quantity to pack")}</div>
      <div class="fbaR">${inp("fbaL", "l", "decimal", "Length (in)")}${inp("fbaW", "w", "decimal", "Width (in)")}${inp("fbaH", "h", "decimal", "Height (in)")}${inp("fbaWt", "wt", "decimal", "Weight (lb)")}</div>
      <div id="fbaPartial${s}">${partialHtml(c, i, p)}</div></div>
    <div class="side">${many ? `<div class="fbaRow"><span id="fbaLine${s}">${lineOf(p)}</span><span class="sp"></span><button data-rmcarton="${i}">Remove</button></div>` : ""}${i === 0 ? recNote(c) : ""}<div id="fbaCk${s}">${blocksHtml(p.blocks)}</div></div></div>`;
}
function cartonsHtml(it) {
  const c = cfg;
  if (it.closed_short && !saved) return `<div class="card"><h3>Closed as packed short</h3><p style="margin:6px 0">${fmt(it.packed_units)} of ${fmt(it.expected_units)} units were packed. Nothing more is packed for this product.</p><button id="fbaReopen">Reopen this product</button></div>`;
  if (saved) {
    const s = saved, lines = s.cartons.map(k => `<div>${k.kind === "full" ? `${fmt(k.count)} identical ${plural(Number(k.count), "carton")} · ${fmt(k.units)} ${plural(Number(k.units), "unit")} each` : `1 partial carton · ${fmt(k.units)} ${plural(Number(k.units), "unit")}`} · ${esc(k.dims.map(Number).join(" × "))} in · ${esc(Number(k.wt))} lb</div>`).join("");
    return `<div class="card"><h3>Cartons saved</h3>${lines}<div class="fbaBlock fba-green">${fmt(s.numbers.length)} ${plural(s.numbers.length, "box", "boxes")} saved · Box ${esc(ranges(s.numbers))} · ${fmt(s.units)} ${plural(s.units, "unit")}</div>
      <div id="fbaPrintMsg" style="margin-top:6px">${s.printed ? `${s.via ? `Printed ${fmt(s.printed)} box ${plural(s.printed, "label")} on ${esc(s.via)} (Windows confirmed the job).` : `The print window was opened for ${fmt(s.printed)} box ${plural(s.printed, "label")}.`} Collect ${plural(s.printed, "it", "them")} at the Rollo and check that ${s.printed === 1 ? "it" : "all " + fmt(s.printed)} came out. If one is missing or damaged, reprint it below.${esc(s.fallback || "")}` : block("red", "", s.printError || "The labels could not be opened. Use Reprint below.", s.again ? againHtml(s.again) : "")}</div>
      ${s.partial ? block("amber", "", s.partial) : ""}${warnOf(s) ? block("red", "", warnOf(s)) : ""}${remainingOf(it) && !staleDetail && !it.closed_short ? `<div class="fbaRow" style="margin-top:8px"><button id="fbaMore" class="primary">Pack more of this product</button><span class="muted">${fmt(remainingOf(it))} still to pack.</span></div>` : ""}</div>`;
  }
  const ev = evaluate(it);
  if (c.chosen == null && c.choices.length > 1) {
    return `<div class="card"><h3>Which cartons are you packing?</h3><p style="margin:6px 0">This product is on pallets with different cartons. Choose the ones in front of you.</p>
      ${c.choices.map((ch, i) => `<div class="fbaPallet"><div style="flex:1">${ch.pallets.map(p => `<div><b>${esc(p.location || "Unassigned")}</b> Pallet ${esc(p.pallet_number)}</div>`).join("")}<div class="muted">${palletLine(ch.pallets[0])}</div></div><button class="primary" data-carton="${i}">I am packing these</button></div>`).join("")}
      <div id="fbaSaveBox">${saveHtml(it, ev)}</div></div>`;
  }
  const list = cartonsOf(c), many = list.length > 1;
  return `<div class="card"><div class="fbaRow"><h3 style="flex:1">Cartons</h3><span class="muted">${esc(c.src)}</span>${c.choices.length > 1 ? `<button id="fbaRechoose">Other cartons</button>` : ""}</div>
      ${list.map((k, i) => cartonHtml(k, i, many, ev.per[i])).join("")}
      <div id="fbaChecks">${blocksHtml(ev.top)}</div>
      <div class="fbaFoot"><button id="fbaAddCarton" class="fbaAdd">+ Add carton</button><span class="fbaFoot" id="fbaSum" style="margin-top:0">${sumHtml(it, ev)}</span></div>
      <div id="fbaSaveBox">${saveHtml(it, ev)}</div></div>`;
}
function workHtml() {
  const it = itemById(sel), rem = remainingOf(it), mine = boxesOfItem(it.item_id).sort((a, b) => a.box_number - b.box_number);
  const wrong = ver && ver.state === "wrong";
  return `<div class="fbaC">${headHtml("ship", "Back to the packing list")}<div id="fbaNote">${noteHtml()}</div>${warnLeftHtml()}${pendingHtml()}
    <div class="fbaTop"><div class="card"><div class="fbaProd"><div class="fbaPic">${pic(it)}</div><div style="flex:1;min-width:0"><b style="font-size:16px;line-height:1.2">${esc(it.title || it.msku)}</b><div class="displaySub" style="font-size:12px">MSKU ${esc(it.msku)} · FNSKU ${esc(it.fnsku)}</div><div style="margin-top:4px">${locText(it)}${pcButton(it)}</div>
        <div style="margin-top:4px;font-size:15px">Expected <b>${fmt(it.expected_units)}</b> · Packed <b>${fmt(it.packed_units)}</b> · Remaining <b>${fmt(rem)}</b>${it.expiration_date ? ` · Expires <b>${esc(String(it.expiration_date).slice(0, 10))}</b>` : ""}</div></div></div></div>
      <div class="card"><div class="fbaRow"><input id="fbaScan" class="fbaScan fbaScanSm" autocomplete="off" autocapitalize="off" spellcheck="false" style="flex:1" placeholder="${saved || !rem ? "Scan the next product" : "Scan product barcode"}" aria-label="${saved || !rem ? "Scan the next product" : "Scan product barcode"}"><button id="fbaCam" type="button">Use camera</button></div>
        <div id="fbaVer">${saved && ver && ver.state !== "wrong" && ver.state !== "none" ? `<div class="muted" style="margin-top:6px">${ver.state === "unknown" ? "This product could not be verified by its barcode." : `This product was verified by ${esc(ver.kind)} ${esc(ver.code)}.`}</div>` : verHtml(it)}</div>
        <div class="fbaRow" style="margin-top:6px"><label for="fbaItemQty" style="margin:0;font-size:14px;color:inherit">FNSKU labels</label><input id="fbaItemQty" inputmode="numeric" style="width:90px;font-size:16px;font-weight:700;padding:5px 8px" value="${esc(itemQty != null ? itemQty : (rem || ""))}"><button id="fbaItemPrint" class="primary" ${wrong ? "disabled" : ""}>Print FNSKU Labels</button></div><div id="fbaItemMsg">${itemMsg}</div></div></div>${choiceHtml()}
    ${cartonsHtml(it)}
    <div class="card"><div class="fbaRow"><b>Boxes of this product</b>${mine.length ? `<div class="fbaBoxes">${mine.map(b => `<div class="bx"><b>Box ${esc(b.box_number)}</b>${b.label_stale ? `<span class="warn">label out of date</span>` : ""}<button data-reprint="${esc(b.box_number)}" data-to="${esc(b.box_number)}" ${wrong ? "disabled" : ""}>Reprint</button><button data-more="${esc(b.box_number)}" data-to="${esc(b.box_number)}" ${wrong ? "disabled" : ""}>More</button></div>`).join("")}</div>${mine.length > 1 ? `<button id="fbaAll" ${wrong ? "disabled" : ""}>Reprint all ${fmt(mine.length)}</button>` : ""}` : `<span class="muted">None yet</span>`}
      <span class="sp"></span>${rem && !it.closed_short ? `<button id="fbaShort" ${wrong ? "disabled" : ""}>Close as packed short</button>` : ""}</div></div></div>`;
}

// ---------------------------------------------------------------- relabel popup (approved 11/30)
// A matching ASIN barcode was scanned: the unit must be relabelled with its FNSKU. The popup stays until OK is really
// clicked or tapped. A scanner types like a keyboard, so no key closes it and every keystroke is swallowed while it is open.
let relabel = null, relabelBound = false;
function relabelKeys(e) {
  if (!relabel) return;
  // every key, also function keys and Ctrl / Alt / Meta combinations (a scanner can be set to send them): nothing reaches
  // the page, and the browser's own action is cancelled wherever the browser lets a page cancel it
  e.preventDefault(); e.stopImmediatePropagation();
}
function closeRelabel() { if (relabel) relabel.el.remove(); relabel = null; document.getElementById("fbaRelabel")?.remove(); }
// The popup belongs to the screen it was opened on: that product's screen, or that mixed box. render() closes it as soon
// as that screen is no longer the one shown, whatever caused the change (Back, Refresh, a save settled in another tab, ...).
const relabelHere = () => !!relabel && !!detail && (relabel.where === "mixed" ? view === "mixed" && !!mix && mix === relabel.mix : view === "work" && Number(sel) === relabel.item && !!itemById(sel));
function showRelabel(it, code) {
  closeRelabel(); style();
  const el = document.createElement("div"); el.id = "fbaRelabel"; el.className = "modal open";
  el.innerHTML = `<div class="modalbox fbaRelabel" role="alertdialog" aria-modal="true" aria-label="Relabel this product"><h2>RELABEL THIS PRODUCT</h2>
    <div style="font-size:17px">You scanned an <b>ASIN</b> barcode (${esc(code)}). It is the right product, but Amazon needs the FNSKU label on every unit.</div>
    <div style="font-size:15px;margin-top:12px;font-weight:700">Cover the ASIN barcode with this FNSKU label:</div><div class="fn">${esc(it.fnsku)}</div><div class="muted" style="font-size:13px">${esc(it.title || it.msku)}</div>
    <button type="button" id="fbaRelabelOk" class="primary ok" tabindex="-1">OK</button><div class="muted" style="margin-top:8px">Click or tap OK to continue. A scan does not close this message.</div></div>`;
  document.body.appendChild(el); relabel = { el, item: Number(it.item_id), code: String(code), where: view === "mixed" ? "mixed" : "work", mix: view === "mixed" ? mix : null };
  // only a real click or tap: a click made by a key (Enter, Space) or by a program carries no pointer press
  el.querySelector("#fbaRelabelOk").addEventListener("click", e => { if (!e.isTrusted || e.detail === 0) return; if (relabel && relabel.el === el) { closeRelabel(); focusScan(); } });
  if (!relabelBound) { relabelBound = true; for (const t of ["keydown", "keypress", "keyup", "beforeinput", "paste"]) window.addEventListener(t, relabelKeys, true); }
  const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur();
}

// ---------------------------------------------------------------- change pallet (approved 11/30)
// The units of a product are taken from another pallet than the one the confirmed shipment list deducted them from, or
// are missing from that pallet. The database corrects the existing deduction (fba_pallet_change_v1): nothing is deducted
// twice, units still on the original pallet go back onto its record, missing units never do. The popup shows the
// deductions the database itself names for this product (fba_pallet_change_options_v1). When it names none that can be
// relied on, no inventory is changed: the employee can only choose which pallet's carton figures the screen uses.
// Quantities are warehouse cases and units as the pallet records hold them: nothing is converted to or from the units
// of the Amazon shipment, and packed boxes are not used for anything here.
//
// One request ID per change, kept in this browser together with the exact request from before it is sent until its
// outcome is known (as box saves are): a change whose answer was lost is only ever sent again unchanged, which the
// database records once, and until then no other pallet change can be made from this browser.
const PC_PENDING = "scg.portal.fbaPendingPalletChange.v1";
let pc = null, pcStyled = false, pcPending = null, pcStorageBound = false;
const pcHere = () => !!pc && !!detail && view === "work" && Number(sel) === pc.item && !!itemById(sel);
function closePc() { if (pc) pc.el.remove(); pc = null; document.getElementById("fbaPc")?.remove(); }
const pcButton = it => palletsOf(look[it.item_id]).length || (look[it.item_id] || {}).list_exhausted ? `<button id="fbaChgPallet" type="button" style="padding:2px 8px;font-size:12px;min-height:0;margin-top:3px"${ver && ver.state === "wrong" ? " disabled" : ""}>Change pallet</button>` : "";
const pcInt = s => { const t = String(s ?? "").trim(); if (t === "") return 0; return /^\d{1,6}$/.test(t) ? Number(t) : null; };
const pcPack = p => { const n = Number(p && p.casepack); return Number.isInteger(n) && n >= 1 ? n : null; };
// A quantity in the pallet's own terms: whole cases when it is a whole number of them, otherwise units.
const pcQty = (n, pack) => pack && n > 0 && n % pack === 0 ? `${fmt(n / pack)} ${plural(n / pack, "case")} (${fmt(n)} ${plural(n, "unit")})` : `${fmt(n)} ${plural(n, "unit")}`;
const pcWhere = p => `${esc(p.location || "Unassigned")} · Pallet ${esc(p.pallet_number)}`;
const pcSame = (a, b) => (a ?? null) === (b ?? null);

// ---- the request kept in this browser
const PC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function validPcPending(p) {
  const q = p && p.params;
  return !!p && !!q && typeof p.requestId === "string" && PC_UUID.test(p.requestId) && q.p_request_id === p.requestId && Number.isSafeInteger(p.shipmentId) && typeof p.amazonId === "string" && typeof p.text === "string"
    && Number.isSafeInteger(q.p_item_id) && typeof q.p_movement_id === "string" && PC_UUID.test(q.p_movement_id) && Number.isSafeInteger(q.p_units) && q.p_units >= 1 && (q.p_reason === "present" || q.p_reason === "missing")
    && (q.p_to_line_id === null || Number.isSafeInteger(q.p_to_line_id)) && Number.isSafeInteger(q.p_from_version) && (q.p_to_version === null || Number.isSafeInteger(q.p_to_version)) && (q.p_to_line_id === null) === (q.p_to_version === null);
}
function readPcPending() { try { const p = JSON.parse(localStorage.getItem(PC_PENDING) || "null"); return validPcPending(p) ? p : null; } catch (e) { return null; } }
// Throws when the browser cannot keep the record: then nothing is sent.
function keepPcPending(p) { const text = JSON.stringify(p); localStorage.setItem(PC_PENDING, text); if (localStorage.getItem(PC_PENDING) !== text) throw new Error("not kept"); pcPending = p; }
function dropPcPending(requestId) { try { const p = readPcPending(); if (!p || p.requestId === requestId) localStorage.removeItem(PC_PENDING); } catch (e) {} if (pcPending && pcPending.requestId === requestId) pcPending = null; }
// Only one tab of this browser can be inside a pallet change at a time (the browser's own lock), as for box saves.
async function pcExclusive(work) {
  if (!navigator.locks || !navigator.locks.request) return "unsupported";
  return navigator.locks.request("scg-portal-fba-pallet-change", { ifAvailable: true }, async lock => { if (!lock) return false; await work(); return true; });
}
// The database function refuses with code P0001. The refusals in this list are raised BEFORE it looks for the record of
// the request, so they say nothing about an earlier attempt. Every other P0001 refusal comes after that look and proves
// that this request recorded nothing. Any other error (sign-in, lock wait, connection, server) proves nothing.
const PC_BEFORE_RECEIPT = /access required|isolation level|Request ID, product and pallet entry are required/i;
const pcSettles = err => err.code === "P0001" && err.status === 400 && !PC_BEFORE_RECEIPT.test(err.raw || err.message);
function pcOnOpen() {
  pcPending = readPcPending();
  if (!pcStorageBound) { pcStorageBound = true; window.addEventListener("storage", e => { if (e.key === PC_PENDING && ctx) { pcPending = readPcPending(); if (!busy) render(); } }); }
}
const pcPendingHtml = () => !pcPending ? "" : `<div class="fbaBlock fba-amber" id="fbaPcPending"><b>The last pallet change on this computer had no answer</b> (shipment ${esc(pcPending.amazonId)}: ${esc(pcPending.text)}). It is not known whether it was recorded. No other pallet change can be made until this is checked. Press Check pallet change: it cannot be recorded twice. <button id="fbaPcCheck" class="primary" type="button">Check pallet change</button></div>`;
// Called by render() after the screen was drawn: the note about an unanswered pallet change sits above every screen.
function pcAfterDraw(h) {
  if (!pcPending) return;
  h.insertAdjacentHTML("afterbegin", pcPendingHtml());
  const b = h.querySelector("#fbaPcCheck"); if (b) { b.tabIndex = -1; b.addEventListener("click", e => { if (!e.isTrusted || e.detail === 0) return; checkPcPending(); }); }   // it can record the change: a real click or tap only, as Confirm
}
const pcDoneText = (p, res) => { const fr = res && res.from || {}, t2 = res && res.to, n = p.params.p_units;
  if (!res || !res.from) return "It is on record.";                 // a repeat answered without the pallet details (the caller may not see that shipment now)
  return `${fmt(n)} warehouse ${plural(n, "unit")} ${p.params.p_reason === "present" ? `put back onto Pallet ${fr.pallet_number}${fr.reinstated ? " (active again)" : ""}` : `reported missing from Pallet ${fr.pallet_number} (not put back)`}${t2 ? ` and taken from Pallet ${t2.pallet_number}${t2.archived ? " (now empty, archived)" : ""}` : ""}.`; };
// Sends the kept request exactly as it is. Returns { res } when recorded (now or earlier), { refused } when the database
// proved that it recorded nothing, { open } when the outcome is still not known. The kept record is dropped only in the
// first two cases.
async function pcSend(p) {
  let res = null, err = null;
  try { res = await rpc("fba_pallet_change_v1", p.params); } catch (e) { err = e; }
  if (!err) { dropPcPending(p.requestId); return { res }; }
  if (pcSettles(err)) { dropPcPending(p.requestId); return { refused: err }; }
  return { open: err };
}
async function afterPc(my, shipId) {
  const same = !!detail && Number(detail.shipment.shipment_id) === shipId; let read = true;
  if (same) read = await reread(my, shipId);
  if (my !== sess) return false;
  if (same && view === "work") { const now = itemById(sel); if (!now) { view = "ship"; sel = null; ver = null; cfg = null; saved = null; } else if (!saved) { cfg = newCfg(now); markWork(); } }   // the cartons now come from the pallet actually used
  return read;
}
async function checkPcPending() {
  if (busy || printBusy || pc) return;
  if (scanWaiting()) return;
  const my = sess; busy = true; note = null; ++gen; render();
  let got = false;
  try {
    got = await pcExclusive(async () => {
      if (my !== sess) return;
      const p = readPcPending(); pcPending = p;
      if (!p) { await afterPc(my, detail ? Number(detail.shipment.shipment_id) : -1); if (my !== sess) return; busy = false; note = { level: "grey", text: "The pallet change was already checked in another tab." }; render(); return; }
      const r = await pcSend(p); if (my !== sess) return;
      if (r.open) { busy = false; note = { level: "red", text: `Still no answer (${r.open.message}). It is not known whether the pallet change was recorded. Press Check pallet change again.` }; render(); return; }
      const read = await afterPc(my, p.shipmentId); if (my !== sess) return;
      busy = false;
      note = r.res ? { level: read ? "green" : "amber", title: "PALLET CHANGED", text: "The pallet change was recorded, once: " + pcDoneText(p, r.res) + (read ? "" : " The shipment could not be read again: press Refresh.") }
        : { level: "red", title: "NOT CHANGED", text: "The pallet change was not recorded: " + r.refused.message };
      render();
    });
  } catch (e) { if (my === sess) { busy = false; pcPending = readPcPending(); note = { level: "red", text: "The check stopped unexpectedly (" + (e && e.message || e) + "). Press Check pallet change again." }; render(); } return; }
  if (got !== true && my === sess) { busy = false; pcPending = readPcPending(); note = got === "unsupported" ? { level: "red", title: "NOT CHECKED", text: "This browser cannot protect a pallet change against a second tab. Use a current version of Chrome or Edge." } : { level: "red", title: "NOT CHECKED", text: "Another tab of this browser is recording a pallet change right now. Wait for it to finish and press Refresh." }; render(); }
}

function pcStyle() {
  if (pcStyled) return; pcStyled = true;
  const s = document.createElement("style");
  s.textContent = `.fbaPcBox{max-width:860px;padding:14px 18px;font-size:14px}.fbaPcBox h2{margin:0 0 4px;font-size:19px}.fbaPcBox .sec{font-weight:700;margin:12px 0 5px}
.fbaPcBox .from{border:1px solid #d8dee8;border-radius:8px;padding:8px 10px;background:#f5f7fa;display:flex;gap:8px;align-items:flex-start;margin-top:5px;font-size:14px;color:inherit;font-weight:400}.fbaPcBox .from.on{border:2px solid #1769aa}.fbaPcBox .from.off{color:#65758b}
.fbaPcBox .q{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap}.fbaPcBox .q label{margin-bottom:1px;font-size:11px}.fbaPcBox .q input{width:100px;font-size:18px;font-weight:700;padding:5px 8px}.fbaPcBox .q .eq{padding-bottom:7px}
.fbaPcBox .opt{display:flex;gap:8px;align-items:flex-start;border:1px solid #d8dee8;border-radius:8px;padding:7px 10px;margin-top:5px;font-size:14px;color:inherit;font-weight:400}.fbaPcBox .opt.on{border:2px solid #1769aa;background:#f2f8fd}
.fbaPcBox input[type=radio]{width:auto;margin-top:3px}.fbaPcBox .opt small{display:block;color:#53657a}
.fbaPcBox table{width:100%;border-collapse:collapse;table-layout:auto}.fbaPcBox th,.fbaPcBox td{padding:5px 8px;text-align:left;border-bottom:1px solid #edf0f4;width:auto!important;white-space:normal}.fbaPcBox th{position:static}.fbaPcBox tr.on td{background:#f2f8fd;font-weight:700}
.fbaPcBox .res{border-top:2px solid #17365d;margin-top:12px;padding-top:8px}.fbaPcBox .res div{margin:2px 0}.fbaPcBox .btns{display:flex;gap:10px;justify-content:flex-end;margin-top:12px}.fbaPcBox .btns button{padding:9px 18px;font-size:15px}
.fbaPcBox button:disabled{opacity:.5;cursor:not-allowed}@media(max-width:700px){.fbaPcBox{height:auto!important;max-height:100vh!important}.fbaPcBox .q input{width:100%}.fbaPcBox .btns button{flex:1;min-height:44px}}`;
  document.head.appendChild(s);
}
// The replacement must be another PALLET holding the same warehouse product as the pallet line the units were taken from.
const pcOthers = f => !f ? [] : pc.opt.to.filter(p => Number(p.pallet_id) !== Number(f.pallet_id) && Number(p.product_id) === Number(f.product_id));
// What the popup says and whether Confirm is held. Reads pc only.
function pcEval() {
  const f = pc.from == null ? null : pc.opt.from[pc.from], pack = pcPack(f), out = { f, pack, N: 0, to: null, hold: null, lines: [] };
  if (!f || f.count_changed) { out.hold = "Choose the pallet the units were to come from."; return out; }
  const c = pack ? pcInt(pc.cases) : 0, u = pcInt(pc.units);
  if (c == null || u == null) { out.hold = "Enter whole numbers only."; return out; }
  const N = c * (pack || 0) + u; out.N = N;
  if (N < 1) { out.hold = pack ? "Enter the cases or units that are not coming from this pallet." : "Enter the units that are not coming from this pallet."; return out; }
  if (N > Number(f.units)) { out.hold = `Only ${pcQty(Number(f.units), pack)} were taken from this pallet. Enter that or less.`; return out; }
  if (pc.reason !== "present" && pc.reason !== "missing") { out.hold = "Say whether the units are still on the pallet or missing."; return out; }
  if (pc.to == null) { out.hold = "Choose where the units are taken from instead."; return out; }
  const to = pc.to === "none" ? null : pcOthers(f).find(p => Number(p.line_id) === Number(pc.to)); out.to = to;
  if (pc.to !== "none" && !to) { out.hold = "Choose where the units are taken from instead."; return out; }
  if (to && N > Number(to.available_units)) { out.hold = `Pallet ${to.pallet_number} only has ${pcQty(Number(to.available_units), pcPack(to))} available.`; return out; }
  const av = Number(f.available_units), arch = f.status === "archived";
  if (pc.reason === "present") out.lines.push(`Pallet ${esc(f.pallet_number)} (${esc(f.location || "Unassigned")}): available units ${fmt(av)} → <b>${fmt(av + N)}</b>${arch ? ", brought back from Archived to Active" : ""}.`);
  else out.lines.push(`Pallet ${esc(f.pallet_number)} (${esc(f.location || "Unassigned")}): <b>no change</b>. The ${fmt(N)} missing ${plural(N, "unit")} stay deducted and are never put back${arch ? "; the pallet stays archived" : ""}.`);
  if (to) { const left = Number(to.available_units) - N; out.lines.push(`Pallet ${esc(to.pallet_number)} (${esc(to.location || "Unassigned")}): available units ${fmt(Number(to.available_units))} → <b>${fmt(left)}</b>${left === 0 ? " (archived only if nothing at all is left on the pallet)" : ""}.`); }
  else out.lines.push(`The ${fmt(N)} warehouse ${plural(N, "unit")} are not taken from another pallet.`);
  if (pc.reason === "present" && to) out.lines.push("Total warehouse inventory of this product: unchanged.");
  out.lines.push("The packing figures of the Amazon shipment are not changed by this.");
  out.text = `${fmt(N)} warehouse ${plural(N, "unit")} ${pc.reason === "present" ? "still on" : "missing from"} Pallet ${f.pallet_number}${to ? `, taken from Pallet ${to.pallet_number}` : ", not taken from another pallet"}`;
  return out;
}
function pcResHtml(ev) {
  return `${ev.hold ? `<div class="warn">${esc(ev.hold)}</div>` : `<b>What will be recorded</b>${ev.lines.map(l => `<div>${l}</div>`).join("")}`}${pc.msg ? `<div class="fbaBlock fba-${pc.msg.level}" role="alert">${esc(pc.msg.text)}</div>` : ""}`;
}
// Only the result lines and the Confirm button follow each keystroke: the fields keep the cursor.
function pcUpdate() {
  if (!pc || pc.mode === "carton") return; const ev = pcEval(), el = pc.el;
  const eq = el.querySelector("#fbaPcEq"); if (eq) eq.innerHTML = ev.f && pcInt(pc.cases) != null && pcInt(pc.units) != null && ev.N > 0 ? `= <b>${fmt(ev.N)} ${plural(ev.N, "unit")}</b>` : "";
  el.querySelector("#fbaPcRes").innerHTML = pcResHtml(ev);
  const ok = el.querySelector("#fbaPcOk"); if (ok) ok.disabled = !!ev.hold || pc.sending;
  el.querySelectorAll("input,#fbaPcAll").forEach(x => { x.disabled = pc.sending || x.dataset.off === "1"; });
  const cancel = el.querySelector("#fbaPcCancel"); if (cancel) cancel.disabled = pc.sending;
}
const pcHead = it => `<h2>Change pallet</h2><div class="muted" style="font-size:13px">${esc(it.title || it.msku)} · FNSKU ${esc(it.fnsku)}</div>`;
// Enter does nothing in the popup, in a field or on a button (a scanner ends every scan with Enter)
const pcNoEnter = el => { if (el.dataset.noEnter) return; el.dataset.noEnter = "1"; el.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); } }, true); };
function pcDraw() {
  if (pc.mode === "carton") { pcDrawCarton(); return; }
  const it = itemById(pc.item), o = pc.opt, f = pc.from == null ? null : o.from[pc.from], pack = pcPack(f), el = pc.el, many = o.from.length > 1;
  const others = pcOthers(f);
  if (pc.to != null && pc.to !== "none" && !others.some(p => Number(p.line_id) === Number(pc.to))) pc.to = null;
  const fromRow = (e, i) => { const pk = pcPack(e);
    return `<label class="from${many && pc.from === i ? " on" : ""}${e.count_changed ? " off" : ""}">${many ? `<input type="radio" name="fbaPcFrom" value="${i}"${pc.from === i ? " checked" : ""}${e.count_changed ? ' disabled data-off="1"' : ""}>` : ""}<span><b>${pcWhere(e)}</b> · <b>${pcQty(Number(e.units), pk)}</b> taken${pk ? `, ${fmt(pk)} per case` : ""}${e.list_date ? ` · confirmed list ${esc(shortDate(e.list_date))}` : ""} · available now: ${fmt(Number(e.available_units))} ${plural(Number(e.available_units), "unit")}${e.status === "archived" ? ", archived" : ""}${e.count_changed ? `<br><b>Cannot be changed here:</b> the count of this pallet was changed after these units were deducted. No inventory is changed for it.` : ""}</span></label>`; };
  el.innerHTML = `<div class="modalbox fbaPcBox" role="dialog" aria-modal="true" aria-label="Change pallet">${pcHead(it)}
    <div class="sec">Taken by the confirmed shipment list <span class="muted" style="font-weight:400">(warehouse units, as on the pallet records)</span></div>${o.from.map(fromRow).join("")}
    ${f ? `<div class="sec">How much of this is NOT coming from Pallet ${esc(f.pallet_number)}?</div>
    <div class="q">${pack ? `<div><label for="fbaPcCases">Cases</label><input id="fbaPcCases" inputmode="numeric" maxlength="6" autocomplete="off" value="${esc(pc.cases)}"></div>` : ""}<div><label for="fbaPcUnits">${pack ? "Loose units" : "Units"}</label><input id="fbaPcUnits" inputmode="numeric" maxlength="6" autocomplete="off" value="${esc(pc.units)}"></div><span class="eq" id="fbaPcEq"></span><button type="button" id="fbaPcAll">All ${pcQty(Number(f.units), pack)}</button></div>
    <div class="sec">Why?</div>
    <label class="opt${pc.reason === "present" ? " on" : ""}"><input type="radio" name="fbaPcWhy" value="present"${pc.reason === "present" ? " checked" : ""}><span><b>They are still on Pallet ${esc(f.pallet_number)}</b><small>Hard to reach, or taken from another pallet instead. They go back onto Pallet ${esc(f.pallet_number)}'s record.</small></span></label>
    <label class="opt${pc.reason === "missing" ? " on" : ""}"><input type="radio" name="fbaPcWhy" value="missing"${pc.reason === "missing" ? " checked" : ""}><span><b>They are missing from Pallet ${esc(f.pallet_number)}</b><small>Not physically there. They are NOT put back onto any record.</small></span></label>
    <div class="sec">Take them from</div>
    <table><thead><tr><th></th><th>Location</th><th>Pallet</th><th>Available units</th><th>Carton on record</th></tr></thead><tbody>
      ${others.map(p => `<tr class="${Number(pc.to) === Number(p.line_id) ? "on" : ""}"><td><input type="radio" name="fbaPcTo" value="${esc(p.line_id)}" aria-label="Pallet ${esc(p.pallet_number)}"${Number(pc.to) === Number(p.line_id) ? " checked" : ""}></td><td>${esc(p.location || "Unassigned")}</td><td>${esc(p.pallet_number)}</td><td>${pcQty(Number(p.available_units), pcPack(p))}</td><td>${palletLine(p)}</td></tr>`).join("")}
      <tr class="${pc.to === "none" ? "on" : ""}"><td><input type="radio" name="fbaPcTo" value="none" aria-label="No other pallet"${pc.to === "none" ? " checked" : ""}></td><td colspan="4"><span class="muted" style="font-size:13px">No other pallet: they are not taken from anywhere else</span></td></tr></tbody></table>` : ""}
    <div class="res" id="fbaPcRes"></div>
    <div class="btns">${!saved && cfg && !it.closed_short ? `<button type="button" id="fbaPcCartons" style="margin-right:auto">Carton figures only</button>` : ""}<button type="button" id="fbaPcCancel">Cancel</button><button type="button" id="fbaPcOk" class="primary" tabindex="-1" style="font-weight:700">Confirm change</button></div></div>`;
  const q = s => el.querySelector(s);
  el.querySelectorAll("[name=fbaPcFrom]").forEach(r => r.addEventListener("change", () => { if (pc.sending) return; pc.from = Number(r.value); pc.cases = ""; pc.units = ""; pc.to = null; pc.msg = null; pcDraw(); }));
  for (const [id, key] of [["#fbaPcCases", "cases"], ["#fbaPcUnits", "units"]]) { const inp = q(id); if (inp) inp.addEventListener("input", () => { pc[key] = inp.value; pc.msg = null; pcUpdate(); }); }
  const all = q("#fbaPcAll"); if (all) all.addEventListener("click", () => { if (pc.sending) return; const n = Number(f.units); pc.cases = pack ? String(Math.floor(n / pack)) : ""; pc.units = pack ? (n % pack ? String(n % pack) : "") : String(n); pc.msg = null; pcDraw(); });
  el.querySelectorAll("[name=fbaPcWhy]").forEach(r => r.addEventListener("change", () => { if (pc.sending) return; pc.reason = r.value; pc.msg = null; pcDraw(); }));
  el.querySelectorAll("[name=fbaPcTo]").forEach(r => r.addEventListener("change", () => { if (pc.sending) return; pc.to = r.value === "none" ? "none" : Number(r.value); pc.msg = null; pcDraw(); }));
  q("#fbaPcCancel").addEventListener("click", () => { if (!pc || pc.sending) return; closePc(); focusScan(); });
  const onlyCartons = q("#fbaPcCartons"); if (onlyCartons) onlyCartons.addEventListener("click", () => { if (!pc || pc.sending) return;
    const blocked = o.from.filter(e => e.count_changed);
    pc = { el, item: pc.item, mode: "carton", pallets: pcCartonPallets(o, pc.item), pick: null, canPick: true,
      why: (blocked.length ? `The count of Pallet ${[...new Set(blocked.map(e => e.pallet_number))].join(", ")} was changed after these units were deducted, so that deduction can no longer be corrected. ` : "") + "Choose the pallet whose carton figures the screen should use." };
    pcDrawCarton(); });
  // only a real click or tap confirms: a click made by a key carries no pointer press
  q("#fbaPcOk").addEventListener("click", e => { if (!e.isTrusted || e.detail === 0) return; pcConfirm(); });
  pcNoEnter(el);
  pcUpdate();
}
// Carton figures only: the pallets of the product on record, and the ones the screen already shows.
function pcCartonPallets(opt, id) {
  const seen = new Set(), pallets = [];
  for (const p of [...opt.to.map(p => ({ source: "record", line_id: p.line_id, pallet_number: p.pallet_number, location: p.location, casepack: p.casepack, box_dimensions: p.box_dimensions, box_weight_lb: p.box_weight_lb })), ...palletsOf(look[id])]) { const k = Number(p.line_id); if (seen.has(k)) continue; seen.add(k); pallets.push(p); }
  return pallets;
}
// The only thing chosen here is which pallet's carton figures the screen uses. This changes no inventory and calls no
// inventory function. Shown by itself when no deduction can be corrected, and from the popup's "Carton figures only"
// whenever the employee packs from a pallet whose deduction cannot be corrected (or wants no inventory change).
function pcDrawCarton() {
  const it = itemById(pc.item), el = pc.el, ps = pc.pallets;
  el.innerHTML = `<div class="modalbox fbaPcBox" role="dialog" aria-modal="true" aria-label="Change pallet">${pcHead(it)}
    <div class="fbaBlock fba-grey" style="margin-top:10px">${esc(pc.why)} <b>No inventory is changed here.</b></div>
    ${ps.length && pc.canPick ? `<div class="sec">Use the carton figures of the pallet you are packing from</div>
    <table><thead><tr><th></th><th>Location</th><th>Pallet</th><th>Carton on record</th></tr></thead><tbody>
      ${ps.map((p, i) => `<tr class="${pc.pick === i ? "on" : ""}"><td><input type="radio" name="fbaPcPick" value="${i}" aria-label="Pallet ${esc(p.pallet_number)}"${pc.pick === i ? " checked" : ""}></td><td>${esc(p.location || "Unassigned")}</td><td>${esc(p.pallet_number)}</td><td>${palletLine(p)}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">${ps.length ? "The boxes of this product are already saved or it is closed; nothing is left to choose." : "No pallet of this product is on record. Enter the carton figures of the pallet in front of you."}</p>`}
    <div class="btns"><button type="button" id="fbaPcCancel">Cancel</button>${ps.length && pc.canPick ? `<button type="button" id="fbaPcUse" class="primary" style="font-weight:700"${pc.pick == null ? " disabled" : ""}>Use these carton figures</button>` : ""}</div></div>`;
  el.querySelectorAll("[name=fbaPcPick]").forEach(r => r.addEventListener("change", () => { pc.pick = Number(r.value); pcDrawCarton(); }));
  el.querySelector("#fbaPcCancel").addEventListener("click", () => { closePc(); focusScan(); });
  const use = el.querySelector("#fbaPcUse"); if (use) use.addEventListener("click", e => {
    if (!e.isTrusted || e.detail === 0 || !pc || pc.pick == null || busy || saved || !cfg) return;
    const p = pc.pallets[pc.pick], now = itemById(pc.item); closePc(); if (!now) return;
    cfg.choices = cartonChoices([p]); cfg.chosen = 0; fillCfg(cfg, now); markWork();
    note = { level: "grey", text: `The carton figures are now those of Pallet ${p.pallet_number}. No inventory was changed.` }; render(); });
  pcNoEnter(el);
}
async function openPalletChange() {
  if (busy || printBusy || pc || relabel || view !== "work" || !detail) return;
  if (scanWaiting()) return;
  if (pcPending) { say("red", "Check the last pallet change first (above)."); return; }
  const it = itemById(sel); if (!it || (ver && ver.state === "wrong")) return;
  const my = sess, id = Number(it.item_id), shipId = Number(detail.shipment.shipment_id); busy = true; note = null; render();
  let opt = null, err = null;
  try { opt = await rpc("fba_pallet_change_options_v1", { p_item_id: id }); } catch (e) { err = e; }
  if (my !== sess) return;
  if (!err && opt && !pcSame(opt.list_key, (look[id] || {}).list_key)) {
    // The deductions that stand for this product are not the ones this screen was drawn from (a newer confirmed list, or a
    // pallet change made elsewhere). The screen is read again; nothing is opened on the old picture.
    const read = await reread(my, shipId); if (my !== sess) return;
    busy = false; const now = itemById(sel); if (!now) { view = "ship"; sel = null; ver = null; cfg = null; saved = null; render(); return; }
    if (!saved) { cfg = newCfg(now); markWork(); }
    note = { level: "amber", text: read ? "The pallets of this product were changed since this screen was opened (a newer shipment list, or a pallet change by someone else). The screen now shows them as they are. Check the pallet shown, then press Change pallet again." : "The pallets of this product could not be read again. Press Refresh, then Change pallet again." };
    render(); return;
  }
  busy = false;
  if (view !== "work" || Number(sel) !== id || !itemById(sel)) { render(); return; }
  if (err) { note = { level: "red", text: "The pallets could not be read: " + err.message }; render(); return; }
  if (!opt || !Array.isArray(opt.from) || !Array.isArray(opt.to)) { note = { level: "red", text: "The pallets could not be read. Press Refresh and try again." }; render(); return; }
  render(); pcStyle(); closePc();
  const el = document.createElement("div"); el.id = "fbaPc"; el.className = "modal open"; document.body.appendChild(el);
  const usable = opt.from.map((e, i) => e.count_changed ? -1 : i).filter(i => i >= 0);
  if (!usable.length) {
    const blocked = opt.from.filter(e => e.count_changed);
    pc = { el, item: id, mode: "carton", pallets: pcCartonPallets(opt, id), pick: null, canPick: !saved && !!cfg && !it.closed_short,
      why: blocked.length ? `The count of Pallet ${[...new Set(blocked.map(e => e.pallet_number))].join(", ")} was changed after these units were deducted, so that deduction can no longer be corrected.`
        : "No deduction of a confirmed shipment list can be identified for this product's pallets, so there is nothing to correct." };
  } else pc = { el, item: id, opt, from: opt.from.length === 1 ? usable[0] : null, cases: "", units: "", reason: null, to: null, sending: false, msg: null };
  const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur();
  pcDraw();
}
async function pcConfirm() {
  if (!pc || pc.mode === "carton" || pc.sending || busy || printBusy) return;
  const ev = pcEval(); if (ev.hold) return;
  const my = sess, me = pc, shipId = Number(detail.shipment.shipment_id), f = ev.f, to = ev.to, rid = crypto.randomUUID();
  const rec = { requestId: rid, shipmentId: shipId, amazonId: String(detail.shipment.amazon_shipment_id), text: ev.text,
    params: { p_request_id: rid, p_item_id: me.item, p_movement_id: f.movement_request_id, p_units: ev.N, p_reason: me.reason, p_to_line_id: to ? Number(to.line_id) : null, p_from_version: Number(f.row_version), p_to_version: to ? Number(to.row_version) : null } };
  me.sending = true; me.msg = null; busy = true; ++gen; pcUpdate(); render();
  let got = false, done = null;
  try {
    got = await pcExclusive(async () => {
      if (my !== sess) return;
      pcPending = readPcPending(); if (pcPending) { done = { held: true }; return; }                 // left by another tab or an earlier visit
      if (!validPcPending(rec)) { done = { bad: "The request could not be prepared. Nothing was sent." }; return; }
      try { keepPcPending(rec); } catch (e) { done = { bad: "This browser cannot keep a record of the pallet change (its storage is full or switched off), so nothing was sent." }; return; }
      done = await pcSend(rec);
    });
  } catch (e) { done = { open: e }; pcPending = readPcPending(); }
  if (my !== sess) return;
  if (!done) done = { bad: got === "unsupported" ? "This browser cannot protect a pallet change against a second tab, so nothing was sent. Use a current version of Chrome or Edge." : "Another tab of this browser is recording a pallet change right now. Nothing was sent from here." };
  if (pc !== me) { await afterPc(my, shipId); if (my === sess) { busy = false; render(); } return; }      // the popup was taken away meanwhile: show what is on record
  if (done.res) {
    closePc(); const read = await afterPc(my, shipId); if (my !== sess) return;
    busy = false; note = { level: read ? "green" : "amber", title: "PALLET CHANGED", text: pcDoneText(rec, done.res) + (read ? "" : " The shipment could not be read again: press Refresh.") }; render(); return;
  }
  if (done.open || done.held) {
    // not known whether it was recorded: the request stays kept, the note above every screen offers the check
    closePc(); busy = false;
    note = done.held ? { level: "red", text: "An earlier pallet change from this computer still has no answer. Nothing was sent. Check it first (above)." }
      : { level: "red", text: `No answer (${done.open && done.open.message || done.open}). It is not known whether the pallet change was recorded. Press Check pallet change (above): it cannot be recorded twice.` };
    render(); return;
  }
  // refused by the database (nothing was recorded), or not sent at all: the pallets are read again
  const text = done.refused ? done.refused.message : done.bad;
  let opt = null; try { opt = await rpc("fba_pallet_change_options_v1", { p_item_id: me.item }); } catch (e) { opt = null; }
  if (my !== sess) return;
  if (pc !== me) { busy = false; render(); return; }
  me.sending = false; busy = false;
  const usable = opt && Array.isArray(opt.from) && Array.isArray(opt.to) ? opt.from.filter(e => !e.count_changed) : [];
  if (!usable.length || !pcSame(opt.list_key, (look[me.item] || {}).list_key)) { closePc(); note = { level: "red", title: "NOT CHANGED", text }; busy = true; await afterPc(my, shipId); if (my !== sess) return; busy = false; render(); return; }
  const key = f.movement_request_id; me.opt = opt; me.from = opt.from.findIndex(x => x.movement_request_id === key && !x.count_changed); if (me.from < 0) { me.from = usable.length === 1 ? opt.from.indexOf(usable[0]) : null; me.cases = ""; me.units = ""; }
  me.msg = { level: "red", text }; pcDraw(); render();
}

// ---------------------------------------------------------------- behaviour
const coarse = () => !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
function focusScan() { if (coarse()) return; const a = document.activeElement; if (a && ctx.host.contains(a) && /^(INPUT|SELECT)$/.test(a.tagName) && a.id !== "fbaScan") return; const el = ctx && ctx.host.querySelector("#fbaScan"); if (el && !document.querySelector(".modal.open,#scanBox.open")) el.focus({ preventScroll: true }); }
function on(sel, ev, fn) { const el = ctx.host.querySelector(sel); if (el) el.addEventListener(ev, fn); return el; }
function bind() {
  const h = ctx.host;
  on("#fbaRefresh", "click", () => { if (!busy) refresh(); });
  h.querySelectorAll("[data-fbaagain]").forEach(b => b.addEventListener("click", () => { const a = agains.get(Number(b.dataset.fbaagain)); if (!a || busy || printBusy) return;
    if (a.ask && !window.confirm("The earlier print may still come out.\n\nPress OK only if you looked at the printer and the Windows print queue and nothing more is coming. Otherwise press Cancel and wait.")) return;
    a.fn(); }));
  dpBind(h.querySelector("#fbaDp"));
  on("#fbaBack", "click", () => { if (busy) return;
    if (view === "mixed") { leaveMixed(); return; }
    if (view === "box") { if (boxSel && boxSel.mode !== "menu") { boxSel.mode = "menu"; boxSel.f = null; note = null; render(); return; } leaveBox(false); note = null; render(); return; }
    if (view === "work") { openShip(); } else { view = "list"; detail = null; note = null; choice = null; render(); refresh(); } });
  on("#fbaMixed", "click", () => openMixed());
  on("#fbaBoxesBtn", "click", () => { showBoxes = !showBoxes; render(); });
  h.querySelectorAll("[data-more]").forEach(b => b.addEventListener("click", () => moreRange(Number(b.dataset.more), Number(b.dataset.to))));
  on("#fbaShort", "click", () => closeShort(true));
  on("#fbaReopen", "click", () => closeShort(false));
  on("#fbaScanAgain", "click", () => { const my = sess; ctx.scanCamera(code => { if (my === sess) onScan(code); }); });
  on("#fbaBack2", "click", () => { if (!busy) openShip(); });
  if (view === "mixed") bindMixed();
  if (view === "box") bindBox();
  h.querySelectorAll("[data-pack]").forEach(b => b.addEventListener("click", () => openShipment(Number(b.dataset.pack))));
  h.querySelectorAll("[data-select]").forEach(b => b.addEventListener("click", () => openItem(Number(b.dataset.select), null)));
  h.querySelectorAll("[data-choice]").forEach(b => b.addEventListener("click", () => { if (busy || !choice) return; const m = choice.matches[Number(b.dataset.choice)], code = choice.code; choice = null;
    if (view === "mixed") { mixAdd(m.item, m.kind, code); return; }
    // the listing already on screen keeps the figures typed for it; it is now verified
    if (view === "work" && Number(m.item.item_id) === Number(sel) && !saved) { ver = { state: m.kind === "ASIN" ? "asin" : "ok", kind: m.kind, code }; if (m.kind === "ASIN") showRelabel(m.item, code); render(); return; }
    openItem(m.item.item_id, { kind: m.kind, code }); }));
  h.querySelectorAll("[data-reprint]").forEach(b => b.addEventListener("click", () => reprintRange(Number(b.dataset.reprint), Number(b.dataset.to))));
  h.querySelectorAll("[data-carton]").forEach(b => b.addEventListener("click", () => { cfg.chosen = Number(b.dataset.carton); fillCfg(cfg, itemById(sel)); render(); }));
  on("#fbaRechoose", "click", () => { cfg.chosen = null; render(); });
  on("#fbaOneBtn", "click", () => { const n = whole(h.querySelector("#fbaOne").value); if (!n) { say("red", "Enter the box number to reprint."); return; } reprintRange(n, n); });
  on("#fbaOne", "keydown", e => { if (e.key === "Enter") { e.preventDefault(); h.querySelector("#fbaOneBtn").click(); } });
  on("#fbaAll", "click", () => reprint(boxesOfItem(sel).sort((a, b) => a.box_number - b.box_number)));
  on("#fbaItemPrint", "click", () => printItemLabels());
  on("#fbaSave", "click", () => save());
  on("#fbaMore", "click", () => { if (busy || staleDetail) return; saved = null; cfg = newCfg(itemById(sel)); markWork(); render(); });
  on("#fbaPending", "click", () => checkPending());
  on("#fbaChgPallet", "click", () => openPalletChange());
  if (view === "ship" || view === "pallets") bindOpl();
  on("#fbaCam", "click", () => { const my = sess; ctx.scanCamera(code => { if (my === sess) onScan(code); }); });
  const scan = on("#fbaScan", "keydown", e => { if (e.key === "Enter" || e.key === "Tab") { if (scan.value.trim()) { e.preventDefault(); finishScan(); } } });
  if (scan) scan.addEventListener("input", () => { clearTimeout(scanTimer); scanTimer = setTimeout(() => { if (scan.value.trim().length >= 8) finishScan(); }, 350); });
  if (view === "work" && cfg && !saved) bindCartons();
}
function bindCartons() {
  const h = ctx.host;
  h.querySelectorAll("[data-ck]").forEach(el => el.addEventListener("input", () => cartonInput(Number(el.dataset.ci), el.dataset.ck, el.value)));
  cartonsOf(cfg || {}).forEach((k, i) => bindPartial(i));
  on("#fbaAddCarton", "click", () => {
    if (busy || saved || !cfg) return;
    if (scanWaiting()) return;
    // a new carton starts with what is not yet allocated; everything else is entered by the employee
    const it = itemById(sel), used = cartonsOf(cfg).reduce((a, k) => a + (whole(k.q) || 0), 0), left = remainingOf(it) - used, k = blankCarton();
    k.q = left > 0 ? String(left) : ""; cfg.extra.push(k); render();      // the cursor goes back to the scan field, as after any drawing
  });
  h.querySelectorAll("[data-rmcarton]").forEach(b => b.addEventListener("click", () => {
    if (busy || !cfg) return; const i = Number(b.dataset.rmcarton);
    if (cartonsOf(cfg).length < 2) return;
    // the first carton lives in cfg itself: removing it moves the next one into its place. That one was entered by hand, so no pallet record is named for it any more.
    if (i === 0) { Object.assign(cfg, cfg.extra.shift()); cfg.rec = { u: false, dims: false, wt: false }; cfg.noNote = true; cfg.src = ""; } else cfg.extra.splice(i - 1, 1);
    render();
  }));
}
function bindPartial(i) {
  const s = sfx(i), c = cartonsOf(cfg || {})[i]; if (!c) return;
  on("#fbaPm" + s, "change", e => { if (busy) return; c.pm = e.target.value; c.pwt = ""; recalc(i, true); });
  for (const [id, key] of [["#fbaPwt", "pwt"], ["#fbaPl", "pl"], ["#fbaPw", "pw"], ["#fbaPh", "ph"]]) on(id + s, "input", e => { if (busy) return; c[key] = e.target.value;
    if (key !== "pwt" && c.pwt) { c.pwt = ""; const el = ctx.host.querySelector("#fbaPwt" + s); if (el) el.value = ""; }     // a different box: weigh it again
    recalc(i, false); });
}
// Boxes, units per carton and quantity to pack of one carton work together (approved): a change to the quantity or the
// units per carton recalculates the boxes; a direct change to the number of boxes removes the partial carton.
function cartonInput(i, key, value) {
  const it = itemById(sel), h = ctx.host, c = cartonsOf(cfg || {})[i], s = sfx(i);
  if (busy || !c || !it) return;
  const rem = remainingOf(it), before = plan(c.q, c.u, rem);
  c[key] = value;
  if (key === "n") { const N = whole(value), U = whole(c.u); c.nBad = !(N && U); if (N && U) { c.q = String(N * U); h.querySelector("#fbaQ" + s).value = c.q; } }
  else if (key === "q" || key === "u") { const pl = plan(c.q, c.u, rem); c.n = pl.ready ? String(pl.full) : ""; c.nBad = false; h.querySelector("#fbaN" + s).value = c.n; }
  const after = plan(c.q, c.u, rem), partOf = x => x.ready ? x.part : 0;
  // a different partial carton is a different box: its weight is entered again
  if (partOf(before) !== partOf(after) || ((key === "l" || key === "w" || key === "h") && c.pm === "same")) c.pwt = "";
  recalc(i, partOf(before) !== partOf(after) || (key === "l" || key === "w" || key === "h"));
}
// Redraws what follows from the figures, never the fields being typed in. `i` is the carton that changed.
function recalc(i, redrawPartial) {
  const it = itemById(sel), h = ctx.host, ev = evaluate(it), set = (id, html) => { const el = h.querySelector(id); if (el) el.innerHTML = html; };
  cartonsOf(cfg).forEach((c, k) => {
    const s = sfx(k), p = ev.per[k], line = h.querySelector("#fbaLine" + s); if (line) line.textContent = lineOf(p);
    set("#fbaCk" + s, blocksHtml(p.blocks));
    if (k !== i) return;
    const part = h.querySelector("#fbaPartial" + s);
    if (part && (redrawPartial || !part.innerHTML)) { part.innerHTML = partialHtml(c, k, p); bindPartial(k); }
    else if (part) { const b = part.querySelector("b"); if (b && p.pl.ready && p.pl.part) b.textContent = `Partial carton · ${fmt(p.pl.part)} ${plural(p.pl.part, "unit")}`; }
  });
  set("#fbaChecks", blocksHtml(ev.top)); set("#fbaSum", sumHtml(it, ev));
  set("#fbaSaveBox", saveHtml(it, ev)); on("#fbaSave", "click", () => save());
}
// True when a scan was waiting in the field: it has now been processed and the pressed action is NOT carried out, so the
// employee sees the result of the scan first.
function scanWaiting() { const el = ctx && ctx.host.querySelector("#fbaScan"); if (!el || !el.value.trim()) return false; finishScan(); return true; }
function finishScan() { clearTimeout(scanTimer); const el = ctx.host.querySelector("#fbaScan"); if (!el) return; const code = el.value.trim(); el.value = ""; if (code) onScan(code); }
function onScan(raw) {
  if (!detail || busy || relabel || pc) return;
  const code = String(raw || "").trim(); if (!code) return;
  choice = null;
  const matches = matchScan(code, itemsOf(), look), shown = code.toUpperCase();
  if (view === "box") return;
  if (view === "mixed") {
    // the same checks as everywhere: a barcode that is not a product of this shipment adds nothing
    if (!matches.length) { mixWrong("WRONG PRODUCT", `Barcode ${shown} is not a product of this shipment. It was not added to the box.`); return; }
    mix.rescan = false;                                            // a product was scanned again, in the scan field this time (a wrong-product alert stays)
    if (matches.length > 1) { choice = { code: shown, matches }; note = null; render(); return; }
    mixAdd(matches[0].item, matches[0].kind, shown); return;
  }
  if (view === "work") {
    const it = itemById(sel), me = matches.find(m => Number(m.item.item_id) === Number(sel));
    if (me && matches.length > 1) { choice = { code: shown, matches }; note = null; render(); return; }
    if (me) { ver = { state: me.kind === "ASIN" ? "asin" : "ok", kind: me.kind, code: shown }; note = null; if (me.kind === "ASIN") showRelabel(it, shown); render(); return; }
    // boxes just saved, or nothing left: the next product's barcode opens that product directly
    if (matches.length && (saved || !remainingOf(it) || it.closed_short)) { openMatches(matches, shown); return; }
    if (matches.length) { ver = { state: "wrong", kind: matches[0].kind, code: shown, other: matches[0].item }; render(); return; }
    if (saved || !remainingOf(it) || it.closed_short) { say("grey", `Barcode ${shown} is not on file for any product in this shipment. Check the product against its picture and title, then choose it from the list.`, "COULD NOT BE VERIFIED"); return; }
    ver = { state: "unknown", code: shown }; render(); return;
  }
  if (!matches.length) { say("grey", `Barcode ${shown} is not on file for any product in this shipment. Check the product against its picture and title, then choose it from the list.`, "COULD NOT BE VERIFIED"); return; }
  openMatches(matches, shown);
}
function openMatches(matches, code) {
  if (matches.length === 1) { openItem(matches[0].item.item_id, { kind: matches[0].kind, code }); return; }
  choice = { code, matches }; note = null; render();
}
function openItem(id, scan) {
  const it = itemById(id); if (!it || busy) return;
  sel = it.item_id; view = "work"; saved = null; note = null; choice = null; itemMsg = ""; itemQty = null;
  ver = scan ? { state: scan.kind === "ASIN" ? "asin" : "ok", kind: scan.kind, code: scan.code } : { state: "none" };
  cfg = newCfg(it); warnLeft = null; markWork(); if (scan && scan.kind === "ASIN") showRelabel(it, scan.code); render(); window.scrollTo(0, 0);
}
function openShip() { view = "ship"; sel = null; ver = null; cfg = null; saved = null; note = null; choice = null; mix = null; boxSel = null; render(); refresh(); }
async function openShipment(id) {
  if (busy) return; const g = ++gen; note = null;
  try { if (!(await loadDetail(id))) return; } catch (e) { if (g === gen) say("red", e.message); return; }
  pending = readPending(); view = "ship"; sel = null; ver = null; cfg = null; saved = null; choice = null; mix = null; boxSel = null; showBoxes = false; render(); libs().catch(() => {});
}
async function refresh() {
  if (busy) return; const g = ++gen;
  try {
    if (view === "list") { if (!(await loadShipments())) return; render(); return; }
    const id = detail.shipment.shipment_id; if (!(await loadDetail(id))) return;
    if (view === "pallets" && !(await loadOpl(id))) return;
    if (note && note.readFail) note = null;
    if (view === "work") {
      // figures on screen stay as typed; only the facts around them are refreshed
      if (!itemById(sel)) { openShip(); return; }
      render();
    } else render();
  } catch (e) { if (g === gen) { if (view === "pallets") { oplStale = true; note = { level: "red", readFail: true, text: "Could not refresh: " + e.message }; render(); } else say("red", "Could not refresh: " + e.message); } }
}
async function printItemLabels() {
  if (busy || printBusy) return;
  if (scanWaiting()) return;
  const it = itemById(sel), n = whole(ctx.host.querySelector("#fbaItemQty").value);
  if (ver && ver.state === "wrong") return;
  itemQty = ctx.host.querySelector("#fbaItemQty").value;
  if (!n) { itemMsg = block("red", "", "Enter how many FNSKU labels to print."); render(); return; }
  await openItemLabels(it, n, html => { itemMsg = html; });
}
// Opens the print window with n FNSKU labels of one product. Locked from the press until the print window was opened:
// no scan or product change can slip in between.
async function openItemLabels(it, n, tell) {
  if (busy || printBusy) return;
  if (scanWaiting()) return;
  if (n > MAX_ITEM_LABELS) { tell(block("red", "", `No more than ${fmt(MAX_ITEM_LABELS)} labels in one print. Print the rest afterwards.`)); render(); return; }
  const my = sess; busy = true; tell(""); const fnsku = it.fnsku, title = labelTitle(it.title) || it.msku; render();
  try {
    const L = await libs(); if (my !== sess) return;
    await printLabels("item", Array(n).fill(L.itemLabel({ fnsku, title }).html), my); if (my !== sess) return;
    tell(`<p>${esc(printedText(n, `item ${plural(n, "label")}`))} (FNSKU ${esc(fnsku)}). Collect ${plural(n, "it", "them")} at the Zebra.${esc(fallbackText())}</p>`);
  } catch (e) { if (my === sess) tell(e.direct ? block("red", "", e.message, againHtml(againReg(() => openItemLabels(it, n, tell)))) : block("red", "", "The FNSKU labels could not be opened: " + e.message)); }
  finally { if (my === sess) { busy = false; render(); } }
}
// Reprint: the same number and the same contents again, read from the database at that moment. A box whose printed
// information changed since its label was issued (the Owner changed an expiration date) gets its replacement label
// here; the replacement is recorded only after its print window was opened.
async function reprintRange(from, to) {
  let n = from;
  if (from !== to) { const a = prompt(`Which box number (${from} to ${to})?`, String(from)); if (a == null) return; n = whole(a); if (!n || n < from || n > to) { say("red", `Enter a box number from ${from} to ${to}.`); return; } }
  const b = liveBoxes().find(x => Number(x.box_number) === n);
  if (!b) { say("red", `There is no box ${n} in this shipment.`); return; }
  await reprint([b]);
}
async function reprint(refs) {
  if (busy || printBusy || !refs.length || !detail) return;
  if (scanWaiting()) return;
  if (view === "work" && ver && ver.state === "wrong") return;
  ++gen;                                   // an earlier refresh still on its way must not draw over this
  const my = sess, id = detail.shipment.shipment_id, want = refs.map(b => ({ id: Number(b.box_id), n: Number(b.box_number) }));
  busy = true; note = null; render();
  try {
    ++gen; if (!(await loadDetail(id)) || my !== sess) return;
    const fresh = want.map(w => liveBoxes().find(b => Number(b.box_id) === w.id && Number(b.box_number) === w.n));
    if (fresh.some(b => !b)) throw new Error("A box was changed or voided meanwhile. The list is refreshed; try again.");
    const count = await printBoxes(fresh, my); if (my !== sess) return;
    const nums = fresh.map(b => Number(b.box_number)), opened = `${printedText(count, `box ${plural(count, "label")}`)} (Box ${ranges(nums)}).${fallbackText()}`;
    note = { level: "grey", text: opened + " Reprinting changes nothing in the shipment." };
    const r = await afterPrint(fresh, my, id);
    if (!r) return;
    // the saved cartons card whose direct print was not confirmed: now printed, it says so (and no longer NOT PRINTED)
    if (saved && saved.again && lastPrint && lastPrint.direct && saved.numbers.every(x => nums.includes(x))) { saved.printError = ""; saved.again = 0; saved.printed = count; saved.via = lastPrint.direct; saved.fallback = ""; }
    if (saved && saved.warn) {      // a label opened and checked now replaces the one the earlier warning was about
      const good = nums.filter(n => !r.changed.includes(n) && !r.unchecked.includes(n));
      saved.warn.changed = saved.warn.changed.filter(n => !good.includes(n)); saved.warn.unchecked = saved.warn.unchecked.filter(n => !good.includes(n));
    }
    clearWarn(warnLeft, nums.filter(n => !r.changed.includes(n) && !r.unchecked.includes(n)));
    if (afterPrintBad(r)) note = { level: "red", text: opened + afterPrintText(r) };
    else if (r.reissued.length) note = { level: "amber", text: opened + afterPrintText(r) };
  } catch (e) { if (my === sess) note = e.direct ? { level: "red", text: e.message, again: againReg(() => reprint(refs)) } : { level: "red", text: "The label could not be reprinted: " + e.message }; }
  finally { if (my === sess) { busy = false; render(); } }
}

// ---- saving boxes. One press = one request ID, taken before anything is sent and kept in this browser until the
// outcome is known. A save whose answer was lost is only ever sent again unchanged, which cannot create boxes twice;
// until then nothing else can be saved from this browser, whichever shipment, account or tab.
function validPending(p) {
  return !!p && typeof p.requestId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.requestId) && Number.isSafeInteger(p.shipmentId) && Number.isSafeInteger(p.itemId)
    && typeof p.amazonId === "string" && Array.isArray(p.boxes) && p.boxes.length > 0 && Array.isArray(p.cartons) && p.cartons.length === p.boxes.length
    && p.cartons.every(k => k && Number.isSafeInteger(k.count) && Number.isSafeInteger(k.units) && Array.isArray(k.dims) && k.dims.length === 3 && k.dims.every(Number.isFinite) && Number.isFinite(k.wt));
}
function readPending() { try { const p = JSON.parse(localStorage.getItem(PENDING) || "null"); return validPending(p) ? p : null; } catch (e) { return null; } }
// Throws when the browser cannot keep the record: then nothing is sent.
function keepPending(p) { const text = JSON.stringify(p); localStorage.setItem(PENDING, text); if (localStorage.getItem(PENDING) !== text) throw new Error("not kept"); pending = p; }
function dropPending(requestId) { try { const p = readPending(); if (!p || p.requestId === requestId) localStorage.removeItem(PENDING); } catch (e) {} if (pending && pending.requestId === requestId) pending = null; }
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Only one tab of this browser can be inside a save at a time: the browser's own lock is held from before the pending
// record is looked at until the save is settled, so two tabs can never both find "nothing pending" and both send.
// Returns false when another tab holds the lock.
async function exclusive(work) {
  if (!navigator.locks || !navigator.locks.request) return "unsupported";
  return navigator.locks.request("scg-portal-fba-save", { ifAvailable: true }, async lock => { if (!lock) return false; await work(); return true; });
}
const NO_LOCK = { level: "red", title: "NOT SAVED", text: "This browser cannot protect a save against a second tab, so boxes cannot be saved from it. Nothing was sent. Use a current version of Chrome or Edge." };
const OTHER_TAB = { level: "red", title: "NOT SAVED", text: "Another tab of this browser is saving boxes right now. Nothing was sent from here. Wait for it to finish, press Refresh and try again." };
async function save() {
  if (busy || printBusy || saved || !detail) return;
  if (scanWaiting()) return;
  const it = itemById(sel), ev = evaluate(it);
  if (ev.hold || !verified() || !ev.cartons.length) return;
  const s = detail.shipment, cartons = ev.cartons.map(k => ({ kind: k.kind === "full" ? "full" : "part", count: k.count, units: k.units, dims: k.dims.slice(), wt: k.wt }));
  const req = { requestId: crypto.randomUUID(), shipmentId: Number(s.shipment_id), amazonId: String(s.amazon_shipment_id), itemId: Number(it.item_id), cartons,
    boxes: cartons.map(k => ({ count: k.count, weight_lb: k.wt, length_in: k.dims[0], width_in: k.dims[1], height_in: k.dims[2], items: [{ item_id: Number(it.item_id), units: k.units }] })) };
  // the labels must be printable before anything is saved: a dry run with the widest box number there is
  await startSave(req, cartons.map(k => boxForLabel({ box_number: 999999, weight_lb: k.wt, items: [{ item_id: it.item_id, units: k.units }] })));
}
// Locked from here, before the first wait; everything the save needs was taken by the caller in the same step.
async function startSave(req, probes) {
  const my = sess; busy = true; note = null; ++gen;
  const shipLabel = shipmentForLabel();
  render();
  let got = false;
  try {
    got = await exclusive(async () => {
      if (my !== sess) return;
      pending = readPending(); if (pending) { busy = false; render(); return; }           // left by another tab or an earlier visit
      try { const L = await libs(); if (my !== sess) return; for (const b of probes) L.boxLabelSet(shipLabel, b); }
      catch (e) { if (my === sess) { busy = false; note = { level: "red", title: "LABEL", text: "The box label cannot be made, so nothing was saved: " + e.message }; render(); } return; }
      try { keepPending(req); }
      catch (e) { busy = false; note = { level: "red", title: "NOT SAVED", text: "This browser cannot keep a record of the save (its storage is full or switched off), so nothing was sent. Free the storage or use another browser." }; render(); return; }
      await send(req, my);
    });
  } catch (e) { if (my === sess && busy) { busy = false; note = { level: "red", text: "The save stopped unexpectedly (" + (e && e.message || e) + "). If the note about an unanswered save is shown, press Check last save." }; pending = readPending(); render(); } return; }
  if (got !== true && my === sess) { busy = false; pending = readPending(); note = got === "unsupported" ? NO_LOCK : OTHER_TAB; render(); }
}
// The database function raises its own refusals with code P0001. The ones in this list are raised BEFORE it looks for the
// receipt of the request, so they say nothing about an earlier attempt. Every other P0001 refusal comes after that look
// and so proves that this request created nothing. Any other error (lock wait, connection, sign-in, server) proves nothing.
const BEFORE_RECEIPT = /access required|isolation level|Request ID is required|No boxes to save|Shipment not found|already used for a different save/i;
const settles = err => err.code === "P0001" && err.status === 400 && !BEFORE_RECEIPT.test(err.raw || err.message);
async function send(req, my) {
  busy = true; note = null; ++gen; render();
  let data = null, err = null;
  try { data = await rpc("fba_box_create_v1", { p_request_id: req.requestId, p_shipment_id: req.shipmentId, p_boxes: req.boxes }); } catch (e) { err = e; }
  if (err) {
    const settled = settles(err);
    if (settled) dropPending(req.requestId);
    if (my !== sess) return;
    if (settled && mix && mix.requestId === req.requestId) mix.requestId = null;
    if (settled && detail && Number(detail.shipment.shipment_id) === req.shipmentId) { try { ++gen; await loadDetail(req.shipmentId); } catch (e) { staleDetail = true; } if (my !== sess) return; }
    busy = false; pending = readPending();
    note = settled ? { level: "red", title: "NOT SAVED", text: err.message + " Nothing was saved." }
      : { level: "red", text: `No answer (${err.message}). It is not known whether the boxes were saved. Press Check last save: it cannot create the boxes twice.` };
    render(); return;
  }
  // Saved. The record of the request is kept until its labels were opened (or the reason they were not is on screen): if
  // the section is closed before that, Check last save shows the boxes and opens their labels without saving anything again.
  if (my !== sess) return;
  const numbers = (data.boxes || []).map(b => Number(b.box_number));
  const result = { numbers, units: req.cartons.reduce((a, k) => a + k.count * k.units, 0), cartons: req.cartons, printed: 0, repeated: !!data.repeated };
  // read the shipment again (the saved boxes come from the database, not from this screen); a failed read is tried again
  let read = false;
  for (let i = 0; i < 3 && !read; i++) { try { ++gen; read = await loadDetail(req.shipmentId); } catch (e) { read = false; } if (my !== sess) return; if (!read) await sleep(700); if (my !== sess) return; }
  if (!read) {
    // Confirmed saved, but its shipment cannot be shown: the record stays, so the labels are opened by Check last save
    // (which saves nothing again). Nothing here points the employee to a box list, which may be another shipment's.
    try { keepPending(Object.assign({}, req, { confirmed: numbers })); } catch (e) {}
    busy = false; pending = readPending();
    note = { level: "red", title: "SAVED, LABELS NOT OPENED", text: `Shipment ${req.amazonId}: ${fmt(numbers.length)} ${plural(numbers.length, "box is", "boxes are")} saved (Box ${ranges(numbers)}), but the shipment could not be read again, so ${plural(numbers.length, "its label was", "their labels were")} not opened. Press Open the labels (above): nothing is saved twice.` };
    render(); return;
  }
  // the screen shows the shipment (and product) the labels belong to before they are opened
  if (!(view === "work" && Number(sel) === req.itemId && itemById(sel))) { view = "ship"; sel = null; ver = null; cfg = null; saved = null; choice = null; mix = null; boxSel = null; }
  render();
  {
    const mine = liveBoxes().filter(b => (data.boxes || []).some(x => Number(x.box_id) === Number(b.box_id) && Number(x.box_number) === Number(b.box_number)));
    try {
      if (!mine.length) throw new Error("these boxes were changed since they were saved.");
      result.printed = await printBoxes(mine, my); if (my !== sess) return;
      result.via = lastPrint && lastPrint.direct || ""; result.fallback = fallbackText();
      if (mine.length !== numbers.length) result.partial = `Some of these boxes were changed since they were saved: ${fmt(mine.length)} of ${fmt(numbers.length)} labels were opened.`;
      const r = await afterPrint(mine, my, req.shipmentId);
      if (!r) return;
      if (r.reissued.length) result.partial = ((result.partial || "") + afterPrintText({ reissued: r.reissued, changed: [], unchecked: [] })).trim();
      result.warn = { changed: r.changed.slice(), unchecked: r.unchecked.slice() };     // per box, so each is cleared by its own reprint
    } catch (e) { result.printError = e.direct ? "The boxes are saved. " + e.message : "The boxes are saved, but their labels could not be opened: " + e.message + " Use Reprint."; if (e.direct && mine.length) result.again = againReg(() => reprint(mine)); }
    if (my !== sess) return;
  }
  dropPending(req.requestId); busy = false;
  if (detail && Number(detail.shipment.shipment_id) === req.shipmentId && view === "work" && Number(sel) === req.itemId && itemById(sel)) { saved = result; markWork(); note = null; render(); window.scrollTo(0, 0); return; }
  const warnText = warnOf(result);
  note = result.printed ? { level: warnText ? "red" : result.partial ? "amber" : "green", text: `${fmt(numbers.length)} ${plural(numbers.length, "box", "boxes")} saved (Box ${ranges(numbers)}). ${result.via ? `Printed ${fmt(result.printed)} box ${plural(result.printed, "label")} on ${result.via} (Windows confirmed the job).` : `The print window was opened for ${fmt(result.printed)} box ${plural(result.printed, "label")}.`}${result.fallback}${result.partial ? " " + result.partial : ""}${warnText ? " " + warnText : ""}` } : { level: "red", text: result.printError, again: result.again };
  render();
}
async function checkPending() {
  if (busy || printBusy) return;
  if (scanWaiting()) return;
  const my = sess; busy = true; note = null; ++gen;
  // the labels of the checked save are opened from the packing list, never under another product's screen
  if (view !== "list" && view !== "ship") { view = "ship"; sel = null; ver = null; cfg = null; saved = null; choice = null; mix = null; boxSel = null; }
  render();
  let got = false;
  try {
    got = await exclusive(async () => {
      if (my !== sess) return;
      const p = readPending(); if (!p) { pending = null; busy = false; render(); return; }
      pending = p; await send(p, my);
    });
  } catch (e) { if (my === sess && busy) { busy = false; pending = readPending(); note = { level: "red", text: "The check stopped unexpectedly (" + (e && e.message || e) + "). Press Check last save again." }; render(); } return; }
  if (got !== true && my === sess) { busy = false; pending = readPending(); note = Object.assign({}, got === "unsupported" ? NO_LOCK : OTHER_TAB, { title: "CHECK NOT PERFORMED" }); render(); }
}

// ================================================================ Stage 4b: mixed-product box, correcting and voiding a box,
// closing a product as packed short. All of it uses database functions that exist since Stage 2; nothing here changes inventory.

// ---------------------------------------------------------------- mixed-product box
let mixTimer = null, swallowTimer = null;
function openMixed() {
  if (busy || !detail) return;
  if (scanWaiting()) return;
  view = "mixed"; sel = null; ver = null; cfg = null; saved = null; choice = null; note = null; boxSel = null;
  clearTimeout(mixTimer); clearTimeout(swallowTimer); mix = { rows: [], l: "", w: "", h: "", wt: "", msg: "", wrong: null, rescan: false, requestId: null }; render(); window.scrollTo(0, 0);
}
// A product enters a mixed box only through a scan that fits it, so every row is verified.
function mixAdd(item, kind, code) {
  const name = item.title || item.msku;
  if (kind === "ASIN") showRelabel(item, code);          // every matching ASIN scan, also one that is then not added
  if (item.closed_short) { mixWrong("NOT ADDED", `${name} was closed as packed short. It was not added to the box.`); return; }
  if (!remainingOf(item)) { mixWrong("NOT ADDED", `Nothing is left to pack for ${name}. It was not added to the box.`); return; }
  if (mix.rows.some(r => Number(r.id) === Number(item.item_id))) { note = { level: "grey", text: `${name} is already in this box. Change its units in its row.` }; render(); return; }
  mix.rows.push({ id: Number(item.item_id), kind, code, units: "" }); note = null; render();      // the cursor stays in the scan field
}
// A scan that must not go into this box. Saving and item labels are held until the employee confirms the item is out.
function mixWrong(title, text) { mix.wrong = { title, text }; note = null; choice = null; render(); }
const mixWrongHtml = () => (!mix.wrong ? "" : `<div class="fbaBlock fba-red" role="alert"><b>${esc(mix.wrong.title)}</b> ${esc(mix.wrong.text)}<div>Take it out of the box. Nothing is saved and no label prints until then.</div><div class="fbaRow" style="margin-top:8px"><button id="fbaMixWrongOk">It is out of the box</button></div></div>`)
  + (!mix.rescan ? "" : `<div class="fbaBlock fba-red" role="alert"><b>SCAN AGAIN</b> A barcode was scanned into a units field. It was not checked and nothing was added; the field was emptied. Enter its units again.<div>Scan that product again. Nothing is saved and no label prints until it was scanned.</div><div class="fbaRow" style="margin-top:8px"><button id="fbaMixRescanOk">It was a product already in the list</button></div></div>`);
const mixHeld = () => !!(mix && (mix.wrong || mix.rescan));
function evaluateMix() {
  const out = { hold: null, blocks: [], total: 0, items: [], labels: null, dims: null, wt: null };
  if (staleDetail) { out.hold = "The shipment could not be read again. Press Refresh first."; return out; }
  if (mix.requestId) { out.hold = "This box was sent. Check the last save first (above)."; return out; }
  if (mix.wrong) { out.hold = "Take the wrong product out of the box first (red alert above)."; return out; }
  if (mix.rescan) { out.hold = "Scan the product again first (red alert above)."; return out; }
  if (!mix.rows.length) { out.hold = "Scan the first product that goes into this box."; return out; }
  let blank = false;
  for (const r of mix.rows) {
    const it = itemById(r.id), u = whole(r.units);
    if (!it) { out.hold = "A product of this box is no longer in the shipment data. Remove it."; return out; }
    if (it.closed_short) out.blocks.push({ level: "red", title: "CLOSED SHORT", text: `${it.title || it.msku} was closed as packed short. Remove it from this box.` });
    if (!u) { blank = true; continue; }
    if (u > remainingOf(it)) out.blocks.push({ level: "red", title: "MORE THAN THE SHIPMENT EXPECTS", text: `${it.title || it.msku}: ${fmt(u)} entered; ${fmt(remainingOf(it))} remain.` });
    out.total += u; out.items.push({ item_id: Number(r.id), units: u });
  }
  if (out.blocks.length) out.hold = "Correct the products of this box first.";
  else if (blank) out.hold = "Enter the units of each product in this box.";
  const dims = [measure(mix.l, 999), measure(mix.w, 999), measure(mix.h, 999)], wt = measure(mix.wt, 999), measured = !dims.some(v => v == null) && wt != null;
  if (!out.hold && !measured) out.hold = "Measure and weigh the box: enter its size and weight (up to 999, at most two decimals).";
  if (measured && out.total) {
    out.dims = dims; out.wt = wt;
    const c = cartonCheck(out.total, wt, dims);
    if (c.level === "red") { out.blocks.push(c); out.hold = out.hold || "Correct the box first. There is no override."; } else if (c.level === "amber") out.blocks.push(c);
  }
  // how many labels this box needs (one, or the box ID label plus the contents label), once the label program is loaded
  if (!out.hold && window.FBALabels && window.bwipjs) {
    try { out.labels = window.FBALabels.boxLabelSet(shipmentForLabel(), boxForLabel({ box_number: 999999, weight_lb: wt, items: out.items })).length; }
    catch (e) { out.blocks.push({ level: "red", title: "LABEL", text: e.message }); out.hold = "This box cannot be labelled as entered."; }
  }
  if (!out.hold && choice) out.hold = "Choose which listing the scanned barcode belongs to first.";
  if (!out.hold && pending) out.hold = "Check the last save first (above).";
  if (measured && !out.blocks.some(b => b.level === "red" || b.level === "amber")) out.fine = `${dims.join(" × ")} in, ${wt} lb`;
  return out;
}
const fig = (k, v, s) => `<div class="fbaFig"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
function mixSumHtml(ev) {
  const n = mix.rows.length;
  return fig("Products in this box", fmt(n), n > 1 ? 'Label reads "Mixed"' : "Label shows the MSKU") + fig("Units in this box", fmt(ev.total), "Each FNSKU and quantity goes into the 2D barcode") + fig("Box number", fmt(nextNumbers(liveBoxes(), 1)[0]), "Next free number");
}
function mixSaveHtml(ev) {
  const n = ev.labels, num = nextNumbers(liveBoxes(), 1)[0];
  const info = ev.hold ? "" : `<div><b>${n ? n + " box " + plural(n, "label") : "Box label"}</b> · Box ${num} · ${fmt(ev.total)} ${plural(ev.total, "unit")} · Rollo, 4 × 6 in. Saving opens the print window.${n === 2 ? " This box needs two labels: the box ID label and the contents label. Both open together." : ""}</div>`;
  return `${info}<div class="fbaRow" style="margin-top:8px"><button id="fbaMixCancel">Cancel</button><button id="fbaMixSave" class="primary fbaBig" ${ev.hold || busy ? "disabled" : ""}>${busy ? "Saving…" : n ? `Save &amp; Print ${n} Box ${plural(n, "Label")}` : "Save &amp; Print Box Label"}</button><span class="${ev.hold ? "warn" : "muted"}">${esc(ev.hold || "")}</span></div>`;
}
function mixedHtml() {
  const ev = evaluateMix();
  const rows = mix.rows.map((r, i) => { const it = itemById(r.id) || { msku: "?", fnsku: "" }, u = whole(r.units) || 0;
    return `<tr><td class="img">${pic(it)}</td><td class="wide"><b>${esc(it.title || it.msku)}</b><div class="displaySub">MSKU ${esc(it.msku)} · FNSKU ${esc(it.fnsku)}${it.asin ? " · ASIN " + esc(it.asin) : ""}</div></td>
      <td class="wide"><span class="good">Verified · ${esc(r.kind)}</span>${r.kind === "ASIN" ? `<div class="warn">Relabel with FNSKU ${esc(it.fnsku)}</div>` : ""}</td>
      <td class="num" data-l="Units in this box"><input class="big" data-mixu="${i}" inputmode="numeric" value="${esc(r.units)}" style="width:110px;text-align:right" aria-label="Units in this box"></td>
      <td class="num" data-l="Left to pack" id="fbaMixLeft${i}">${fmt(Math.max(0, remainingOf(it) - u))}</td>
      <td class="act"><button data-mixprint="${i}" id="fbaMixPrint${i}" ${u && !mixHeld() ? "" : "disabled"}>Print ${u ? fmt(u) + " " : ""}item ${plural(u || 2, "label")}</button> <button data-mixrm="${i}">Remove</button></td></tr>`; }).join("");
  return `${headHtml("ship", "Back to the packing list")}<div id="fbaNote">${noteHtml()}</div>${pendingHtml()}
    <div class="card"><h3>Mixed box · Box ${nextNumbers(liveBoxes(), 1)[0]}</h3>${scanHtml("Scan each product that goes into this box, then enter how many")}
      <div class="fbaHint">The same checks apply to every scan: a product that is not in this shipment shows the red WRONG PRODUCT alert and is not added.</div></div><div id="fbaMixWrong">${mixWrongHtml()}</div>${choiceHtml()}
    ${rows ? `<div class="tablewrap" style="display:block;margin-bottom:14px"><table class="fbaTable"><thead><tr><th class="img"></th><th>Product</th><th class="loc">Check</th><th class="num" style="width:140px">Units in this box</th><th class="num">Left to pack</th><th class="act" style="width:260px">Item labels</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
    <div id="fbaMixMsg">${mix.msg}</div>
    <div class="card"><div class="fbaGrid" id="fbaMixSum">${mixSumHtml(ev)}</div>
      <h3 style="margin-top:12px">This box</h3>
      <div class="fbaGrid4"><div><label for="fbaMl">Length (in)</label><input id="fbaMl" class="big" inputmode="decimal" value="${esc(mix.l)}"></div><div><label for="fbaMw">Width (in)</label><input id="fbaMw" class="big" inputmode="decimal" value="${esc(mix.w)}"></div><div><label for="fbaMh">Height (in)</label><input id="fbaMh" class="big" inputmode="decimal" value="${esc(mix.h)}"></div><div><label for="fbaMwt">Weight (lb)</label><input id="fbaMwt" class="big" inputmode="decimal" value="${esc(mix.wt)}"></div></div>
      <div class="fbaHint">Nothing is on record for a mixed box. Measure and weigh it. Both are required before saving.</div>
      <div id="fbaMixChecks">${checksHtml(ev)}</div><div id="fbaMixSaveBox">${mixSaveHtml(ev)}</div></div>`;
}
function recalcMix() {
  const h = ctx.host, ev = evaluateMix(), set = (id, html) => { const el = h.querySelector(id); if (el) el.innerHTML = html; };
  mix.rows.forEach((r, i) => { const it = itemById(r.id), u = whole(r.units) || 0, left = h.querySelector("#fbaMixLeft" + i), pb = h.querySelector("#fbaMixPrint" + i);
    if (left && it) left.textContent = fmt(Math.max(0, remainingOf(it) - u));
    if (pb) { pb.disabled = !u || mixHeld(); pb.textContent = `Print ${u ? fmt(u) + " " : ""}item ${plural(u || 2, "label")}`; } });
  set("#fbaMixWrong", mixWrongHtml()); bindMixWrong();
  set("#fbaMixSum", mixSumHtml(ev)); set("#fbaMixChecks", checksHtml(ev)); set("#fbaMixSaveBox", mixSaveHtml(ev)); bindMixSave();
}
function leaveMixed() {
  if (busy) return;
  // a box that was sent and is still unanswered (or saved and waiting for its labels): the note at the top is the way on, and
  // nothing may claim it was not saved. Any other started box is only left after the employee agrees.
  if (mix && !mix.requestId && mix.rows.length && !confirm("Leave this mixed box? Nothing of it was saved.")) return;
  clearTimeout(mixTimer); clearTimeout(swallowTimer); mix = null; openShip();
}
function bindMixWrong() {
  on("#fbaMixWrongOk", "click", () => { if (busy) return; mix.wrong = null; render(); });
  on("#fbaMixRescanOk", "click", () => { if (busy) return; mix.rescan = false; render(); });
}
function bindMixSave() { on("#fbaMixSave", "click", () => saveMixed()); on("#fbaMixCancel", "click", () => leaveMixed()); }
function bindMixed() {
  const h = ctx.host;
  h.querySelectorAll("[data-mixu]").forEach(el => {
    // A barcode typed here by the scanner is not a number of units. From its 7th digit on the whole burst is swallowed
    // (the field is emptied, nothing reaches the scan field half-way) and the employee is asked to scan again.
    const draft = mix, my = sess, mine = () => my === sess && mix === draft && view === "mixed";
    // the burst is over (Enter, or 400 ms without a key): the alert, already in force, is drawn
    const endSwallow = () => { clearTimeout(swallowTimer); if (!mine()) return; delete el.dataset.swallow; note = null; render(); };
    el.addEventListener("input", () => { if (busy) return; const r = mix.rows[Number(el.dataset.mixu)];
      if (el.dataset.swallow || el.value.replace(/\D/g, "").length >= 7) {
        // in force at once: saving and item labels are held from this keystroke on, whatever is typed elsewhere meanwhile
        el.dataset.swallow = "1"; el.value = ""; r.units = ""; mix.rescan = true;
        clearTimeout(swallowTimer); swallowTimer = setTimeout(endSwallow, 400); recalcMix(); return; }
      r.units = el.value; recalcMix();
      clearTimeout(mixTimer); mixTimer = setTimeout(() => { if (mine() && document.activeElement === el && !coarse()) { const sc = ctx && ctx.host.querySelector("#fbaScan"); if (sc) sc.focus({ preventScroll: true }); } }, 1500); });
    el.addEventListener("keydown", e => { if (e.key !== "Enter") return; e.preventDefault(); if (el.dataset.swallow) { endSwallow(); return; } const sc = ctx.host.querySelector("#fbaScan"); if (sc) sc.focus({ preventScroll: true }); });
  });
  h.querySelectorAll("[data-mixrm]").forEach(b => b.addEventListener("click", () => { if (busy) return; mix.rows.splice(Number(b.dataset.mixrm), 1); note = null; render(); }));
  h.querySelectorAll("[data-mixprint]").forEach(b => b.addEventListener("click", () => { const r = mix.rows[Number(b.dataset.mixprint)], it = r && itemById(r.id), n = r && whole(r.units); if (it && n && !mixHeld()) openItemLabels(it, n, html => { if (mix) mix.msg = html; }); }));
  bindMixWrong();
  for (const [id, key] of [["#fbaMl", "l"], ["#fbaMw", "w"], ["#fbaMh", "h"], ["#fbaMwt", "wt"]]) on(id, "input", e => { if (busy) return; mix[key] = e.target.value; recalcMix(); });
  bindMixSave();
}
async function saveMixed() {
  if (busy || printBusy || !detail || !mix) return;
  if (scanWaiting()) return;
  const ev = evaluateMix(); if (ev.hold) return;
  const s = detail.shipment;
  const req = { requestId: crypto.randomUUID(), shipmentId: Number(s.shipment_id), amazonId: String(s.amazon_shipment_id), itemId: 0,
    cartons: [{ kind: "mixed", count: 1, units: ev.total, dims: ev.dims.slice(), wt: ev.wt }],
    boxes: [{ count: 1, weight_lb: ev.wt, length_in: ev.dims[0], width_in: ev.dims[1], height_in: ev.dims[2], items: ev.items.map(x => ({ item_id: Number(x.item_id), units: x.units })) }] };
  mix.requestId = req.requestId;                    // from here this draft belongs to that request: it is never sent again as a new one
  await startSave(req, [boxForLabel({ box_number: 999999, weight_lb: ev.wt, items: ev.items })]);
  // not sent after all (label refused, another tab saving, storage refused): the draft is the employee's again
  if (mix && mix.requestId === req.requestId && !(pending && pending.requestId === req.requestId)) mix.requestId = null, render();
}

// The unanswered save this tab was waiting for was settled in another tab of this browser. Whatever was sent from here is
// done with: a mixed-box draft is dropped, a product screen starts again from what is on record. Nothing is re-sent.
function settledElsewhere(had) {
  if (mix && mix.requestId === had.requestId) { clearTimeout(mixTimer); clearTimeout(swallowTimer); mix = null; view = "ship"; }
  const text = `The save that had no answer (shipment ${had.amazonId}) was checked in another tab of this browser. Nothing was sent again from here.`;
  note = { level: "amber", text };
  if (view === "list" || !detail) { render(); return; }
  const g = ++gen, my = sess, id = detail.shipment.shipment_id;
  staleDetail = true;                      // nothing can be saved from this screen until the shipment was read again
  render();
  // a successful read lifts the hold; the product screen then compares its facts as it does on every drawing
  loadDetail(id).then(ok => { if (!ok || my !== sess || g !== gen) return; if (view === "work" && !itemById(sel)) { openShip(); return; } render(); },
    () => { if (my !== sess || g !== gen) return; note = { level: "red", readFail: true, text: text + " The shipment could not be read again: press Refresh before packing on." }; render(); });
}

// ---------------------------------------------------------------- box options: reprint, correct, void
const boxOf = () => boxSel && liveBoxes().find(b => Number(b.box_id) === boxSel.id);
function openBox(n) {
  if (busy || !detail) return;
  if (scanWaiting()) return;
  if (view === "work" && ver && ver.state === "wrong") return;
  const b = liveBoxes().find(x => Number(x.box_number) === n);
  if (!b) { say("red", `There is no box ${n} in this shipment.`); return; }
  boxSel = { id: Number(b.box_id), number: n, mode: "menu", back: view === "work" ? "work" : "ship", f: null };
  view = "box"; note = null; choice = null; render(); window.scrollTo(0, 0);
}
function moreRange(from, to) {
  if (busy || scanWaiting()) return;
  let n = from;
  if (from !== to) { const a = prompt(`Which box number (${from} to ${to})?`, String(from)); if (a == null) return; n = whole(a); if (!n || n < from || n > to) { say("red", `Enter a box number from ${from} to ${to}.`); return; } }
  openBox(n);
}
// Back from the box options, without drawing. After a change the product screen starts again from the new remaining quantity.
// What the figures of a product screen rest on: what the shipment expects of the product, what is packed, whether it is
// closed, and which live boxes hold how many of it. (Label versions and box sizes are not part of it.)
function factsOf(id) {
  const it = itemById(id); if (!it) return "";
  return JSON.stringify([Number(it.expected_units), Number(it.packed_units), !!it.closed_short,
    boxesOfItem(id).map(b => [Number(b.box_id), Number(((b.items || []).find(x => Number(x.item_id) === Number(id)) || {}).units)]).sort((x, y) => x[0] - y[0])]);
}
// The product screen remembers the product and the facts it was built from ...
function markWork() { workBase = sel != null && itemById(sel) ? { id: Number(sel), facts: factsOf(sel) } : null; }
// ... and whenever it is drawn, compares them with the record. If someone else packed, corrected, voided or closed in the
// meantime, the saved summary and the typed figures no longer describe the product: the screen starts again from the
// record (the verification of the product stays). It never happens for another product, nor while an own operation runs.
function reconcileWork() {
  if (view !== "work" || busy || staleDetail || !workBase || workBase.id !== Number(sel) || !itemById(sel)) return;
  if (workBase.facts === factsOf(sel)) return;
  // Only the carton figures and the saved summary are rebuilt. What must still be done stays: an open "which listing?"
  // question (B: it holds saving), and the labels named as not to be used until each was reprinted and checked.
  if (saved && saved.warn) { warnLeft = warnLeft || { changed: [], unchecked: [] }; for (const k of ["changed", "unchecked"]) for (const n of saved.warn[k]) if (!warnLeft[k].includes(n)) warnLeft[k].push(n); }
  if (choice && !choice.matches.every(m => itemById(m.item.item_id))) { choice = null; ver = { state: "none" }; }     // the listings asked about are gone: scan again
  saved = null; cfg = newCfg(itemById(sel)); markWork();
  const reset = "This product was changed by someone else meanwhile. The figures below start again from what is on record.";
  note = note ? { level: note.level, title: note.title, text: note.text + " " + reset } : { level: "amber", text: reset };
}
// Labels named as not to be used on a saved summary that has since been rebuilt: they stay named until reprinted and checked.
const warnLeftHtml = () => warnOf({ warn: warnLeft }) ? block("red", "", warnOf({ warn: warnLeft })) : "";
function clearWarn(w, good) { if (!w) return; w.changed = w.changed.filter(n => !good.includes(n)); w.unchecked = w.unchecked.filter(n => !good.includes(n)); }
// Back from the box options, without drawing. After an own change the product screen starts again from the new remaining quantity.
function leaveBox(changed) {
  const back = boxSel && boxSel.back; boxSel = null;
  if (back === "work" && itemById(sel)) { view = "work"; if (changed) { saved = null; cfg = newCfg(itemById(sel)); markWork(); } }
  else { view = "ship"; sel = null; ver = null; cfg = null; saved = null; choice = null; }
}
function startCorrect() {
  const b = boxOf(); if (!b || busy) return;
  boxSel.mode = "correct"; boxSel.f = { version: Number(b.row_version), units: (b.items || []).map(x => String(Number(x.units))), l: String(Number(b.length_in)), w: String(Number(b.width_in)), h: String(Number(b.height_in)), wt: String(Number(b.weight_lb)) };
  note = null; render();
}
function evaluateCorrect(b) {
  const f = boxSel.f, out = { hold: null, blocks: [], items: [], total: 0, changed: false, printed: false, dims: null, wt: null };
  if (staleDetail) { out.hold = "The shipment could not be read again. Press Refresh first."; return out; }
  // the form was filled from an earlier state of the box: its figures must not be sent over what someone else saved since
  if (Number(b.row_version) !== f.version || (b.items || []).length !== f.units.length) { out.blocks.push({ level: "red", title: "BOX CHANGED", text: "This box was changed by someone else since you opened Correct. Its current figures are shown above. Press Cancel and start the correction again." }); out.hold = "Press Cancel and start again."; return out; }
  let blank = false;
  (b.items || []).forEach((x, i) => {
    const it = itemById(x.item_id), u = whole(f.units[i]), was = Number(x.units);
    if (!it || !u) { blank = true; return; }
    const room = remainingOf(it) + was;                       // what the shipment still expects, plus what this box holds now
    if (u > room) out.blocks.push({ level: "red", title: "MORE THAN THE SHIPMENT EXPECTS", text: `${it.title || it.msku}: ${fmt(u)} entered; this box can hold at most ${fmt(room)}.` });
    if (it.closed_short && u > was) out.blocks.push({ level: "red", title: "CLOSED SHORT", text: `${it.title || it.msku} was closed as packed short. Its units can be lowered, not raised.` });
    if (u !== was) out.printed = true;
    out.total += u; out.items.push({ item_id: Number(x.item_id), units: u });
  });
  if (blank) { out.hold = "Enter the units in this box (1 or more). To take everything out, void the box."; return out; }
  const dims = [measure(f.l, 999), measure(f.w, 999), measure(f.h, 999)], wt = measure(f.wt, 999);
  if (dims.some(v => v == null) || wt == null) { out.hold = "Enter the size and the weight of the box (up to 999, at most two decimals)."; return out; }
  out.dims = dims; out.wt = wt;
  if (wt !== Number(b.weight_lb)) out.printed = true;
  out.changed = out.printed || dims[0] !== Number(b.length_in) || dims[1] !== Number(b.width_in) || dims[2] !== Number(b.height_in);
  const c = cartonCheck(out.total, wt, dims); if (c.level !== "ok") out.blocks.push(c);
  if (out.blocks.some(x => x.level === "red")) { out.hold = "Correct the figures first. There is no override."; return out; }
  if (!out.changed) { out.hold = "Nothing was changed."; return out; }
  if (out.printed && window.FBALabels && window.bwipjs) {
    try { window.FBALabels.boxLabelSet(shipmentForLabel(), boxForLabel({ box_number: Number(b.box_number), weight_lb: wt, items: out.items })); }
    catch (e) { out.blocks.push({ level: "red", title: "LABEL", text: e.message }); out.hold = "This box cannot be labelled as entered."; }
  }
  return out;
}
function correctSaveHtml(ev) {
  return `<div class="fbaRow" style="margin-top:10px"><button id="fbaCCancel">Cancel</button><button id="fbaCSave" class="primary fbaBig" ${ev.hold || busy ? "disabled" : ""}>${busy ? "Saving…" : ev.printed || ev.hold ? "Save and print replacement label" : "Save"}</button><span class="${ev.hold ? "warn" : "muted"}">${esc(ev.hold || (ev.printed ? "The print window opens with the replacement label." : "Only the size changed: the label stays as it is."))}</span></div>`;
}
function boxHtml() {
  const b = boxOf(), head = `${headHtml("ship", "Back")}<div id="fbaNote">${noteHtml()}</div>${pendingHtml()}`;
  if (!b) return `${head}<div class="card"><p>This box is no longer in the shipment: it was voided or changed meanwhile.</p></div>`;
  const n = Number(b.box_number), its = b.items || [], units = its.reduce((a, x) => a + Number(x.units), 0), mixed = its.length > 1;
  const lines = its.map(x => { const it = itemById(x.item_id) || { msku: "?", fnsku: "" }; return `<div><b>${esc(it.title || it.msku)}</b> <span class="muted">FNSKU ${esc(it.fnsku)}</span> · ${fmt(x.units)} ${plural(Number(x.units), "unit")}</div>`; }).join("");
  const about = `<div class="card"><h3>Box ${n}${mixed ? " · mixed" : ""}</h3>${lines}<div class="muted" style="margin-top:4px">${Number(b.length_in)} × ${Number(b.width_in)} × ${Number(b.height_in)} in · ${Number(b.weight_lb)} lb</div>${b.label_stale ? block("amber", "", "The label of this box is out of date. Reprint it and replace every old label of the box (also a separate contents label, if it has one).") : ""}</div>`;
  if (boxSel.mode === "void") return `${head}${about}<div class="card"><h3>Void box ${n}</h3><p>Remove the label from the box and discard it${mixed ? " (and its separate contents label, if it has one)" : ""}.</p>
      <p>Its ${fmt(units)} ${plural(units, "unit")} ${units === 1 ? "goes" : "go"} back to "remaining"${mixed ? " for each of its products" : " for this product"}.</p>
      <p>Number ${n} becomes free and is given to the next box packed. No other box is renumbered.</p>
      ${Number(b.row_version) !== boxSel.voidVersion ? block("red", "BOX CHANGED", "This box was changed by someone else since you opened Void. Its current figures are shown above. Press Cancel and decide again.") : ""}
      <div class="fbaRow"><button id="fbaVCancel">Cancel</button><button id="fbaVoidBtn" class="primary fbaBig" ${Number(b.row_version) !== boxSel.voidVersion ? "disabled" : ""}>${busy ? "Voiding…" : "Void box " + n}</button></div></div>`;
  if (boxSel.mode === "correct") { const f = boxSel.f, ev = evaluateCorrect(b);
    return `${head}${about}<div class="card"><h3>Correct box ${n}</h3>
      ${its.map((x, i) => { const it = itemById(x.item_id) || { msku: "?" }; return `<div style="margin-bottom:8px"><label for="fbaCu${i}">Units in this box${mixed ? " · " + esc(it.title || it.msku) : ""}</label><input id="fbaCu${i}" data-cu="${i}" class="big" inputmode="numeric" style="max-width:220px" value="${esc(f.units[i])}"><div class="fbaHint">Was ${fmt(x.units)}</div></div>`; }).join("")}
      <div class="fbaGrid4"><div><label for="fbaCl">Length (in)</label><input id="fbaCl" class="big" inputmode="decimal" value="${esc(f.l)}"></div><div><label for="fbaCw">Width (in)</label><input id="fbaCw" class="big" inputmode="decimal" value="${esc(f.w)}"></div><div><label for="fbaCh">Height (in)</label><input id="fbaCh" class="big" inputmode="decimal" value="${esc(f.h)}"></div><div><label for="fbaCwt">Weight (lb)</label><input id="fbaCwt" class="big" inputmode="decimal" value="${esc(f.wt)}"><div class="fbaHint">Was ${Number(b.weight_lb)} lb</div></div></div>
      <p class="muted" style="margin:10px 0 0">A replacement label prints when the units or the weight change: both are printed on the label, so the old label must come off the box${mixed ? " (and its separate contents label, if it has one)" : ""}. The box number stays ${n}.</p>
      <p class="muted" style="margin:4px 0 0">A change to the size alone needs no new label. The same carton checks apply. The change is logged. Units taken out go back to "remaining".</p>
      <div id="fbaCChecks">${checksHtml(ev)}</div><div id="fbaCSaveBox">${correctSaveHtml(ev)}</div></div>`; }
  return `${head}${about}<div class="card"><div class="fbaRow"><button id="fbaBoxReprint" class="primary">Reprint label for box ${n}</button><button id="fbaBoxCorrect">Correct this box</button><button id="fbaBoxVoid">Void this box</button></div>
      <p class="muted">Reprint prints the same label again: the same box number and the same contents. Reprinting changes nothing in the shipment.</p></div>`;
}
function recalcCorrect() {
  const b = boxOf(); if (!b) return; const ev = evaluateCorrect(b), set = (id, html) => { const el = ctx.host.querySelector(id); if (el) el.innerHTML = html; };
  set("#fbaCChecks", checksHtml(ev)); set("#fbaCSaveBox", correctSaveHtml(ev)); bindCorrectSave();
}
function bindCorrectSave() { on("#fbaCSave", "click", () => correctBox()); on("#fbaCCancel", "click", () => { if (busy) return; boxSel.mode = "menu"; boxSel.f = null; note = null; render(); }); }
function bindBox() {
  const h = ctx.host;
  on("#fbaBoxReprint", "click", () => { const b = boxOf(); if (b) reprint([b]); });
  on("#fbaBoxCorrect", "click", () => startCorrect());
  on("#fbaBoxVoid", "click", () => { const b = boxOf(); if (busy || !b) return; boxSel.mode = "void"; boxSel.voidVersion = Number(b.row_version); note = null; render(); });
  on("#fbaVCancel", "click", () => { if (busy) return; boxSel.mode = "menu"; note = null; render(); });
  on("#fbaVoidBtn", "click", () => voidBox());
  h.querySelectorAll("[data-cu]").forEach(el => el.addEventListener("input", () => { if (busy) return; boxSel.f.units[Number(el.dataset.cu)] = el.value; recalcCorrect(); }));
  for (const [id, key] of [["#fbaCl", "l"], ["#fbaCw", "w"], ["#fbaCh", "h"], ["#fbaCwt", "wt"]]) on(id, "input", e => { if (busy) return; boxSel.f[key] = e.target.value; recalcCorrect(); });
  bindCorrectSave();
}
// Correcting and voiding carry the version of the box the employee was looking at: the database refuses the change if the
// box was changed meanwhile. A refusal raised by the database itself (P0001) means nothing was changed; any other error
// leaves the outcome open, and the screen then shows what is on record.
async function reread(my, shipId) { let ok = false; try { ++gen; ok = await loadDetail(shipId); } catch (e) { ok = false; } if (my === sess && !ok) staleDetail = true; return ok; }
async function correctBox() {
  if (busy || printBusy || !boxSel || boxSel.mode !== "correct") return;
  const b = boxOf(); if (!b) return; const ev = evaluateCorrect(b); if (ev.hold) return;
  const my = sess, shipId = Number(detail.shipment.shipment_id), n = Number(b.box_number), id = Number(b.box_id), version = boxSel.f.version;
  const shipLabel = shipmentForLabel(), probe = boxForLabel({ box_number: n, weight_lb: ev.wt, items: ev.items });
  busy = true; note = null; ++gen; render();
  try {
    let r = null;
    // a correction that changes the label must be printable before it is saved
    if (ev.printed) { try { const L = await libs(); if (my !== sess) return; L.boxLabelSet(shipLabel, probe); } catch (e) { if (my === sess) note = { level: "red", title: "LABEL", text: "The replacement label cannot be made, so nothing was changed: " + e.message }; return; } }
    try { r = await rpc("fba_box_correct_v1", { p_box_id: id, p_expected_version: version, p_box: { weight_lb: ev.wt, length_in: ev.dims[0], width_in: ev.dims[1], height_in: ev.dims[2], items: ev.items } }); }
    catch (e) {
      if (my !== sess) return; await reread(my, shipId); if (my !== sess) return;
      note = e.code === "P0001" && e.status === 400 ? { level: "red", title: "NOT SAVED", text: e.message + " Nothing was changed." }
        : { level: "red", text: `No answer (${e.message}). It is not known whether box ${n} was corrected. Look at the figures of the box below${staleDetail ? " after pressing Refresh" : ""}: correct it again only if they are still the old ones.` };
      if (boxOf()) { boxSel.mode = "menu"; boxSel.f = null; } return;
    }
    if (my !== sess) return;
    const read = await reread(my, shipId); if (my !== sess) return;
    if (!read) { note = { level: "red", text: `Box ${n} is corrected, but the shipment could not be read again${r.label_stale ? ", so its replacement label was not opened. Press Refresh, then reprint box " + n : ""}.` }; leaveBox(true); return; }
    if (!r.label_stale) { note = { level: "green", text: `Box ${n} corrected. Its label stays as it is.` }; leaveBox(true); return; }
    const fresh = liveBoxes().find(x => Number(x.box_id) === id);
    try {
      if (!fresh) throw new Error("the box was changed again meanwhile.");
      const count = await printBoxes([fresh], my); if (my !== sess) return;
      const ar = await afterPrint([fresh], my, shipId); if (!ar) return;
      note = afterPrintBad(ar) ? { level: "red", text: `Box ${n} corrected. ${lastPrint && lastPrint.direct ? "Its replacement label was printed on " + lastPrint.direct + "." : "Print window opened for its replacement label."}` + afterPrintText(ar) }
        : { level: "amber", text: `Box ${n} corrected. ${printedText(count, `replacement ${plural(count, "label")}`)}: remove every old label from the box (also a separate contents label, if it had one) and put on the new ${plural(count, "one", "ones")}. The box number stays ${n}.${fallbackText()}` };
    } catch (e) { if (my !== sess) return; note = e.direct ? { level: "red", text: `Box ${n} is corrected. ${e.message} The box is shown as "label out of date" until its new label is printed.`, again: fresh ? againReg(() => reprint([fresh])) : 0 }
      : { level: "red", text: `Box ${n} is corrected, but its replacement label could not be opened: ${e.message} The box is shown as "label out of date": reprint it.` }; }
    leaveBox(true);
  } finally { if (my === sess) { busy = false; render(); } }
}
async function voidBox() {
  if (busy || printBusy || !boxSel || boxSel.mode !== "void") return;
  const b = boxOf(); if (!b || Number(b.row_version) !== boxSel.voidVersion) return;
  const my = sess, shipId = Number(detail.shipment.shipment_id), n = Number(b.box_number), id = Number(b.box_id), units = (b.items || []).reduce((a, x) => a + Number(x.units), 0);
  busy = true; note = null; ++gen; render();
  try {
    let err = null;
    try { await rpc("fba_box_void_v1", { p_box_id: id, p_expected_version: boxSel.voidVersion }); } catch (e) { err = e; }
    if (my !== sess) return;
    const read = await reread(my, shipId); if (my !== sess) return;
    const done = `Box ${n} is voided. Remove every label of it from the box (also a separate contents label, if it had one) and discard them. Its ${fmt(units)} ${plural(units, "unit")} ${units === 1 ? "is" : "are"} back in "remaining". Number ${n} is free and is given to the next box packed.`;
    if (err && err.code === "P0001" && err.status === 400) { note = { level: "red", title: "NOT VOIDED", text: err.message }; if (boxOf()) boxSel.mode = "menu"; else leaveBox(true); return; }
    if (err) {
      const still = read && liveBoxes().some(x => Number(x.box_id) === id);
      note = !read ? { level: "red", text: `No answer (${err.message}). It is not known whether box ${n} was voided. Press Refresh and look at the box list before doing anything else with this box.` }
        : still ? { level: "red", text: `No answer (${err.message}). Box ${n} is still shown in the shipment. Press Refresh in a moment and look again before voiding it once more.` } : { level: "amber", text: done };
      if (still) boxSel.mode = "menu"; else leaveBox(true); return;
    }
    note = read ? { level: "amber", text: done } : { level: "red", text: done + " The shipment could not be read again: press Refresh." };
    leaveBox(true);
  } finally { if (my === sess) { busy = false; render(); } }
}

// ---------------------------------------------------------------- close a product as packed short (and reopen it)
async function closeShort(closed) {
  if (busy || printBusy || view !== "work" || !detail) return;
  if (scanWaiting()) return;
  const it = itemById(sel); if (!it || (ver && ver.state === "wrong")) return;
  const my = sess, shipId = Number(detail.shipment.shipment_id), name = it.title || it.msku;
  busy = true; note = null; ++gen; render();
  try {
    let err = null;
    try { await rpc("fba_item_close_short_v1", { p_item_id: Number(it.item_id), p_closed: closed, p_expected_version: it.row_version }); } catch (e) { err = e; }
    if (my !== sess) return;
    const read = await reread(my, shipId); if (my !== sess) return;
    const now = itemById(sel); if (!now) { leaveBox(false); view = "ship"; sel = null; ver = null; cfg = null; saved = null; return; }
    saved = null; cfg = newCfg(now); choice = null; markWork();
    if (!read) note = { level: "red", text: (err ? `No answer (${err.message}). ` : (closed ? "The product is closed as packed short" : "The product is open again") + ", but ") + "The shipment could not be read again, so the screen may show the earlier state. Press Refresh." };
    else if (err) note = { level: "red", text: err.code === "P0001" && err.status === 400 ? err.message : `No answer (${err.message}). The product is shown as it is on record now.` };
    else note = closed ? { level: "grey", text: `${name} is closed as packed short: ${fmt(now.packed_units)} of ${fmt(now.expected_units)} units packed. Scan the next product.` } : { level: "grey", text: `${name} is open again.` };
  } finally { if (my === sess) { busy = false; render(); } }
}

// ---------------------------------------------------------------- outbound pallets (working shipments, Stage 2)
// Employees record each finished shipping pallet of a released shipment: length, width, height (in), weight (lb) and
// stackable. These are shipping pallets only, not storage pallets: nothing here touches inventory, boxes or labels.
// A pallet can be changed or deleted until it is locked (a later stage locks it when it is used for the shipment).
//  - A change carries the pallet version seen when Edit was pressed. A later read (Refresh) never moves that version on
//    silently: if the pallet was changed meanwhile, the form is filled with the latest figures and the employee is told;
//    if it was deleted or locked, the form is closed and the employee is told.
//  - A save carries a request id that is kept in this browser (with the exact figures) until its outcome is known, also
//    over a reload: after a lost answer, Retry sends the same request, so a pallet is never saved twice. Each record has its
//    own storage key (user, shipment, request id), so tabs never overwrite each other's records; one at a time per user and
//    shipment (a browser lock per user and shipment is taken first; only while it is held is the save checked, kept, sent):
//    a user only ever sees and resends their own, and a shipment with an unanswered save takes no other pallet change until
//    it is settled. When another tab settles it, this tab closes the form and reads the pallets again before any change.
//    Under the lock only the save itself is awaited (at most 30 seconds, then "NOT CONFIRMED", kept; a later answer is ignored, Retry settles it); the pallets are read
//    again after the lock was given back (at most 20 seconds). A save still waiting for the lock is refused if the sign-in
//    or the shipment changed, or another tab settled a save of this shipment meanwhile; it uses the client it was pressed with.
//  - Whenever an expected read of the pallets fails (after a change, a refusal, Refresh, Read again), the screen is marked
//    out of date and changes are paused until a read succeeds. A change makes older reads still on their way count for
//    nothing.
//  - A definite refusal (HTTP 400/409 with a database code, as in V3) is "NOT SAVED". "COULD NOT CONFIRM" is a request id
//    already used for something else, or an account that may no longer use the shipment: the pallets are read again before
//    anything else can be saved. Anything else is "NOT CONFIRMED" (kept, Retry).
//  - Delete needs a second press within 8 seconds, of the same pallet at the same version; a read that shows the pallet
//    changed or gone cancels it.
//  - The form stays closed until the pallets have been read; a background read never resets what is being typed.
let opl = null, oplEdit = null, oplEditVer = null, oplDel = null, oplForm = null, oplPend = null, oplStyled = false, oplDelTimer = null, oplStale = false, oplNeedsReread = false, oplSettle = 0, oplSeen = null;
const OPL_MAX = { l: 120, w: 120, h: 120, wt: 5000 }, OPL_PFX = "scg.portal.fbaOpl.pend.", OPL_LOCK = "scg-ws:";
// Deadlines (ms): a save or delete waits at most mut for its answer (then it is "no answer": NOT CONFIRMED), a read at most read.
const OPL_T = { mut: 30000, read: 20000 };
function oplTimed(p, ms) { let t; const lim = new Promise((_, no) => { t = setTimeout(() => { const e = new Error(`no answer within ${Math.round(ms / 1000)} seconds`); e.timedOut = true; e.status = 0; no(e); }, ms); });
  return Promise.race([Promise.resolve(p), lim]).finally(() => clearTimeout(t)); }
const oplNum = v => { const n = Number(v); return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : ""; };
const oplTime = v => { const d = new Date(String(v || "")); return isNaN(d.getTime()) ? "" : d.toLocaleString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit" }); };
const oplFormOf = p => ({ l: oplNum(p.length_in), w: oplNum(p.width_in), h: oplNum(p.height_in), wt: oplNum(p.weight_lb), st: p.stackable ? "yes" : "no" });
// unanswered pallet saves, one storage key each: "<prefix><user id>.<shipment id>.<request id>" = { id, user, shipmentId, params, label, ... }
const oplUser = () => { try { const u = ctx && typeof ctx.userId === "function" ? ctx.userId() : null; return typeof u === "string" && u ? u : null; } catch (e) { return null; } };
const oplKeyOf = p => `${OPL_PFX}${p.user}.${Number(p.shipmentId)}.${p.id}`;
const oplValid = p => !!p && typeof p.id === "string" && !!p.id && !!p.params && Number(p.shipmentId) > 0 && typeof p.user === "string" && !!p.user;
function oplRead(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } }
// the user's unanswered saves (all shipments, oldest first), and the one of the open shipment
function oplMine(u = oplUser()) { const out = []; if (!u) return out;
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(`${OPL_PFX}${u}.`)) { const p = oplRead(k); if (oplValid(p) && p.user === u && oplKeyOf(p) === k) out.push(p); } } } catch (e) {}
  return out.sort((a, b) => String(a.at || "").localeCompare(String(b.at || ""))); }
function oplReadPend() { if (!detail) return null; return oplMine().find(p => Number(p.shipmentId) === Number(detail.shipment.shipment_id)) || null; }
// Throws when the record cannot be kept (then nothing is sent). Called only while the shipment's browser lock is held.
function oplKeepPend(p) { const k = oplKeyOf(p), text = JSON.stringify(p);
  localStorage.setItem(k, text); if (localStorage.getItem(k) !== text) { localStorage.removeItem(k); throw new Error("not kept"); }
  oplPend = p; }
// A settlement token per lock scope ("scg-ws-settle:<user>:fba:<shipment>"), kept in this browser: it goes up BEFORE a settled
// save is removed, and the save is removed only if that worked (else it stays kept and the storage problem is shown; it is
// never reported as settled). Before anything is sent the token is written once, so it can be stored. The list remembers its
// value at its last successful read (oplSeen); a fresh save takes that value when it is pressed and compares it under the
// lock, so a settlement in another tab is noticed even before its storage event has arrived here.
const oplTokKey = (u, sid) => `scg-ws-settle:${u}:fba:${Number(sid)}`;
const oplTok = (u, sid) => { const v = Number(oplRead(oplTokKey(u, sid))); return Number.isFinite(v) ? v : 0; };
function oplTokSet(u, sid, n) { try { const k = oplTokKey(u, sid), v = JSON.stringify(n); localStorage.setItem(k, v); return localStorage.getItem(k) === v; } catch (e) { return false; } }
const oplTokReady = (u, sid) => oplTokSet(u, sid, oplTok(u, sid));
// false: not settled here (the token could not be stored): the save stays kept
function oplDropPend(pd) { const k = oplKeyOf(pd), p = oplRead(k);
  if (p && p.id === pd.id) { if (!oplTokSet(pd.user, pd.shipmentId, oplTok(pd.user, pd.shipmentId) + 1)) return false; try { localStorage.removeItem(k); } catch (e) { return false; } }
  if (oplPend && oplPend.id === pd.id) oplPend = null; return true; }
const OPL_NOSETTLE = "The database answered, but this browser could not record that the save is settled (site storage is full or blocked). The save is still kept here: allow or free site storage for this page, then press Retry (the pallet cannot be saved twice).";
// a save was settled in another tab: every open entry of the list is closed and the list is out of date until it is read again
function oplCloseEditors() { oplSettle++; oplStale = true; oplEdit = null; oplEditVer = null; oplForm = null; oplDel = null; oplPend = oplReadPend(); }
// One pallet save per user and shipment at a time across the tabs of this browser: the browser lock "scg-ws:<user>:fba:<shipment>"
// (Web Locks, exclusive, only if free) is taken first; only while it is held is the save checked against kept saves, kept
// and sent. Nothing is kept before the lock is held, so another tab never sees (or retries) a save that is not sent, and a
// kept save is only ever removed when it was settled. Without Web Locks nothing can be saved here (fail closed).
const oplHasLocks = () => { try { return !!(navigator.locks && typeof navigator.locks.request === "function"); } catch (e) { return false; } };
async function oplWithLock(u, sid, fn) { if (!oplHasLocks()) return "nolock";
  try { return await navigator.locks.request(`${OPL_LOCK}${u}:fba:${Number(sid)}`, { mode: "exclusive", ifAvailable: true }, l => l ? fn() : "busy"); } catch (e) { return "nolock"; } }
const OPL_NOLOCK = "Nothing was sent: this browser cannot keep its other tabs from saving at the same time (no Web Locks), so pallets cannot be saved here. Use a current Chrome, Edge or Safari.";
const OPL_BUSY = "Nothing was sent: another tab of this browser is saving a pallet of this shipment right now. Wait until it has finished, then check the list and save again if needed.";
const OPL_CHANGED = "The shipment changed in another tab - check and try again. Nothing was sent.";
const OPL_MOVED = "Nothing was sent: the sign-in or the open shipment changed while this save was waiting. Check the pallet list and save again if needed.";
// still the same sign-in (sess, client, user) and the same open shipment as when the save or Retry was pressed
const oplSame = (my, sb, u, id) => my === sess && !!ctx && ctx.sb === sb && oplUser() === u && view === "pallets" && !!detail && Number(detail.shipment.shipment_id) === Number(id);
// Every end of a save or Retry, after the lock was given back: the pallets are read again if that is owed (an answer came, or
// a settlement in another tab was seen meanwhile), then what depends on that read is done (after), then busy ends.
async function oplUnbusy(my, id, n, after) { if (my !== sess) return; let read = false;
  while (oplNeedsReread && my === sess) { oplNeedsReread = false; read = await oplReread(id, my, after ? after.fail : "The pallets could not be read again: press Read again."); }
  if (my !== sess) return;
  if (after) after.done(read);
  busy = false; if (n) note = n; render(); }
// definite refusal (as V3: HTTP 400/409 with a database code), "could not confirm", or unknown
const oplKind = e => /^(REQUEST_ID_USED|ACCESS_LOST)/.test(String(e.raw || e.message || "")) || String(e.code || "") === "42501" ? "unconfirmed"
  : (Number(e.status) === 400 || Number(e.status) === 409) && /^[0-9A-Z]{5}$/.test(String(e.code || "")) ? "refused" : "unknown";
// a read of the pallets that this screen expects; if it fails the screen is out of date until a read succeeds
async function oplReread(id, my, failText) {
  try { const ok = await loadOpl(id); return my === sess && ok; }   // false without an answer: a later read (it decides) was started
  catch (e) { if (my !== sess) return false; oplStale = true; if (failText) note = { level: note && note.level === "green" ? "amber" : (note ? note.level : "red"), title: note && note.title, text: `${note && note.text ? note.text + " " : ""}${failText}` }; return false; } }
const oplPendHere = () => { oplPend = oplReadPend(); return oplPend; };
const oplLocked = () => busy || opl == null || oplStale || !!oplPendHere() || !oplHasLocks();
function oplNext() { const used = new Set((opl || []).map(p => Number(p.pallet_number))); let n = 1; while (used.has(n)) n++; return n; }
function oplBlank() { const last = (opl || []).slice().sort((a, b) => Number(b.pallet_number) - Number(a.pallet_number))[0];
  return { l: last ? oplNum(last.length_in) : "48", w: last ? oplNum(last.width_in) : "40", h: "", wt: "", st: "yes" }; }
// Reads the pallets. The pallet being changed is checked against the version captured when Edit was pressed.
async function loadOpl(id) {
  const g = gen, u0 = oplUser(), t0 = u0 ? oplTok(u0, id) : null;   // t0: the settlement token when this read started
  const r = await oplTimed(rpc("fba_outbound_pallets_v1", { p_fba_shipment_id: id, p_working_shipment_id: null }), OPL_T.read); if (g !== gen) return false;
  opl = (r && r.pallets) || []; oplStale = false; oplSeen = u0 ? { user: u0, id: Number(id), tok: t0 } : null;
  if (oplDel) { const p = opl.find(x => Number(x.pallet_id) === Number(oplDel.id));
    if (!p || p.locked || Number(p.row_version) !== Number(oplDel.v)) { oplDel = null; clearTimeout(oplDelTimer);
      note = { level: "amber", title: "NOT DELETED", text: p ? `Pallet ${p.pallet_number} was changed meanwhile, so it was not deleted. Check it, then press Delete again if needed.` : "The pallet was deleted meanwhile." }; } }
  if (oplEdit) { const p = opl.find(x => Number(x.pallet_id) === Number(oplEdit));
    if (!p || p.locked) { oplEdit = null; oplEditVer = null; oplForm = null;
      note = { level: "amber", title: "NOT SAVED", text: p ? `Pallet ${p.pallet_number} was locked meanwhile, so it can no longer be changed. Your changes were not saved.` : "The pallet you were changing was deleted meanwhile. Your changes were not saved." }; }
    else if (Number(p.row_version) !== Number(oplEditVer)) { oplEditVer = Number(p.row_version); oplForm = oplFormOf(p);
      note = { level: "amber", title: "CHANGED MEANWHILE", text: `Pallet ${p.pallet_number} was changed by someone else meanwhile. The form now shows its latest figures: check them and save again if needed.` }; } }
  return true;
}
function oplStyle() {
  if (oplStyled) return; oplStyled = true;
  const s = document.createElement("style");
  s.textContent = `.fbaSeg{display:flex;gap:4px;margin:0 0 12px;flex-wrap:wrap}.fbaSeg button.on{background:#1769aa;color:#fff;border-color:#1769aa}
.fbaOplForm .fbaGrid5 label{font-size:12px;font-weight:700;color:#53657a;margin-bottom:4px;display:block}#fbaView .fbaOplForm input,#fbaView .fbaOplForm select{font-size:20px;padding:12px;width:100%}
.fbaOplTable td.num{width:90px}.fbaOplTable tr.tot td{font-weight:700;background:#f5f7fa}.fbaOplTable td.act{width:170px}
@media(max-width:700px){.fbaSeg button{flex:1}.fbaOplForm .fbaGrid5{grid-template-columns:repeat(2,minmax(0,1fr))}.fbaOplForm .fbaGrid5>div:last-child{grid-column:1/-1}.fbaOplTable tr.tot{grid-template-columns:1fr 1fr}}`;
  document.head.appendChild(s);
}
const oplSeg = on => { oplStyle(); return `<div class="fbaSeg" role="tablist"><button type="button" id="fbaSegList" class="${on ? "" : "on"}" aria-selected="${!on}">Shipment list</button><button type="button" id="fbaSegPallets" class="${on ? "on" : ""}" aria-selected="${!!on}">Outbound pallets</button></div>`; };
function oplPendHtml(pd) {
  const x = pd.params.p_pallet || {};
  return `<div class="fbaBlock" id="fbaOplPend" style="background:#fff8e6;border-color:#8a5a00"><b>The last pallet save of this shipment did not get an answer</b> (${pd.label ? esc(pd.label) : "pallet"}: ${esc(oplNum(x.length_in))} x ${esc(oplNum(x.width_in))} x ${esc(oplNum(x.height_in))} in, ${esc(oplNum(x.weight_lb))} lb). It may have been saved.
    Press <b>Retry</b>: it sends the same request, so the pallet cannot be saved twice. <div class="fbaRow" style="margin-top:8px"><button id="fbaOplRetry" class="primary fbaBig" type="button"${busy ? " disabled" : ""}>Retry</button></div></div>`;
}
function oplHtml() {
  const s = detail.shipment, items = itemsOf(), exp = items.reduce((a, i) => a + Number(i.expected_units), 0), live = opl || [], ready = opl != null, pd = oplPendHere();
  if (!oplForm) oplForm = oplBlank();
  const f = oplForm, editing = oplEdit ? live.find(p => Number(p.pallet_id) === Number(oplEdit)) : null, total = live.reduce((a, p) => a + Number(p.weight_lb), 0), off = !ready || !!pd || busy || oplStale || !oplHasLocks() ? " disabled" : "", rowOff = pd || oplStale || busy || !oplHasLocks() ? " disabled" : "";
  const elsewhere = oplMine().filter(p => !detail || Number(p.shipmentId) !== Number(s.shipment_id)), delOn = p => !!oplDel && Number(oplDel.id) === Number(p.pallet_id) && Number(oplDel.v) === Number(p.row_version);
  const rows = live.map(p => `<tr><td class="wide"><b>Pallet ${esc(p.pallet_number)}</b></td><td class="num" data-l="L">${esc(oplNum(p.length_in))}</td><td class="num" data-l="W">${esc(oplNum(p.width_in))}</td><td class="num" data-l="H">${esc(oplNum(p.height_in))}</td><td class="num" data-l="lb">${esc(fmt(Number(p.weight_lb)))}</td><td class="num" data-l="Stackable">${p.stackable ? "Yes" : "No"}</td><td class="wide"><span class="muted">${esc(p.updated_by || p.entered_by || "")} · ${esc(oplTime(p.updated_at || p.created_at))}</span></td>
    <td class="act">${p.locked ? `<span class="muted">Locked</span>` : `<button type="button" data-opl-edit="${esc(p.pallet_id)}"${rowOff}>Edit</button> <button type="button" data-opl-del="${esc(p.pallet_id)}"${rowOff}${delOn(p) ? ' class="primary"' : ""}>${delOn(p) ? "Press again to delete" : "Delete"}</button>`}</td></tr>`).join("");
  const field = (k, label, ph) => `<div><label for="fbaOpl_${k}">${label}</label><input id="fbaOpl_${k}" data-opl-f="${k}" inputmode="decimal" autocomplete="off" value="${esc(f[k])}" placeholder="${ph}"${!ready || pd ? " disabled" : ""}></div>`;
  return `${headHtml("list", "Back to shipments")}${oplSeg(true)}<div id="fbaNote">${noteHtml()}</div>${pendingHtml()}
    <div class="card"><div class="fbaRow"><div style="flex:1"><h2>Outbound pallets · ${esc(s.shipment_name)}</h2><span class="muted">Shipment ${esc(s.amazon_shipment_id)} | ${fmt(items.length)} ${plural(items.length, "product")} | ${fmt(liveBoxes().length)} ${plural(liveBoxes().length, "box", "boxes")} | ${fmt(exp)} Amazon units</span></div><span class="pill">${ready ? `${fmt(live.length)} ${plural(live.length, "pallet")} entered` : "Not read yet"}</span></div>
    <div class="fbaBlock" style="background:#eef6ff;border-color:#1769aa">These are shipping pallets for this shipment only, not storage pallets.</div>
    ${!ready ? `<p class="muted" id="fbaOplWait">Loading…</p>` : rows ? `<div class="tablewrap" style="display:block"><table class="fbaTable fbaOplTable"><thead><tr><th>Pallet</th><th class="num">Length (in)</th><th class="num">Width (in)</th><th class="num">Height (in)</th><th class="num">Weight (lb)</th><th class="num">Stackable</th><th>Entered by · time</th><th class="act"></th></tr></thead><tbody>${rows}<tr class="tot"><td class="wide">Total</td><td class="wide" colspan="3"></td><td class="num" data-l="lb">${esc(fmt(total))}</td><td colspan="3"></td></tr></tbody></table></div>` : `<p class="muted">No pallet entered yet.</p>`}</div>
    ${oplStale ? `<div class="fbaBlock" id="fbaOplStale" style="background:#fdecea;border-color:#b3261e"><b>The pallet list could not be read again.</b> What is shown may be out of date, so pallet changes are paused until it is read again. <div class="fbaRow" style="margin-top:8px"><button id="fbaOplReload" class="fbaBig" type="button"${busy ? " disabled" : ""}>Read again</button></div></div>` : ""}
    ${pd ? oplPendHtml(pd) : ""}
    ${oplHasLocks() ? "" : `<div class="fbaBlock" id="fbaOplNoLocks" style="background:#fdecea;border-color:#b3261e"><b>Pallets cannot be saved in this browser.</b> It cannot keep its other tabs from saving at the same time (no Web Locks). The list can be read; use a current Chrome, Edge or Safari to save pallets.</div>`}
    ${elsewhere.length ? `<div class="fbaBlock" id="fbaOplElsewhere" style="background:#fff8e6;border-color:#8a5a00">${elsewhere.map(p => `A pallet save for shipment <b>${esc(p.shipmentLabel || p.shipmentId)}</b> did not get an answer yet.`).join(" ")} Open that shipment's Outbound pallets and press Retry there.</div>` : ""}
    <div class="card fbaOplForm"><h2>${editing ? `Change pallet ${esc(editing.pallet_number)}` : ready ? `Add pallet ${oplNext()}` : "Add pallet"}</h2><span class="muted">${ready ? "Measure the finished pallet including the pallet itself." : "The form opens when the pallets have been read. If they could not be read, press Refresh."}</span>
    <div class="fbaGrid5">${field("l", "Length (inches)", "Enter")}${field("w", "Width (inches)", "Enter")}${field("h", "Height (inches)", "Enter")}${field("wt", "Weight (lb)", "Enter")}
      <div><label for="fbaOpl_st">Stackable</label><select id="fbaOpl_st" data-opl-f="st"${!ready || pd ? " disabled" : ""}><option value="yes"${f.st === "yes" ? " selected" : ""}>Yes</option><option value="no"${f.st === "no" ? " selected" : ""}>No</option></select></div></div>
    <div class="fbaRow" style="margin-top:12px"><button id="fbaOplSave" class="primary fbaBig" type="button"${off}>${editing ? "Save changes" : "Save pallet"}</button>${editing ? `<button id="fbaOplCancel" type="button">Cancel</button>` : ""}<span class="muted">Saved pallets show in the list above with your name and the time.</span></div></div>`;
}
function openOpl() {
  if (busy || !detail) return; const my = sess, id = Number(detail.shipment.shipment_id);
  view = "pallets"; note = null; choice = null; opl = null; oplEdit = null; oplEditVer = null; oplDel = null; oplForm = null; oplStale = false; oplPend = oplReadPend(); render();
  // the form was closed while reading, so nothing typed is lost when it is set up from the pallets read
  loadOpl(id).then(ok => { if (ok && my === sess && view === "pallets") { if (!oplEdit) oplForm = null; render(); } }, e => { if (my === sess && view === "pallets") { note = { level: "red", text: "The pallets could not be read: " + e.message + " Press Refresh." }; render(); } });
}
function bindOpl() {
  const h = ctx.host;
  on("#fbaSegPallets", "click", () => { if (view !== "pallets") openOpl(); });
  on("#fbaSegList", "click", () => { if (view === "pallets" && !busy) openShip(); });
  if (view !== "pallets") return;
  h.querySelectorAll("[data-opl-f]").forEach(el => el.addEventListener(el.tagName === "SELECT" ? "change" : "input", () => { oplForm[el.dataset.oplF] = el.value; }));
  h.querySelectorAll("[data-opl-f]").forEach(el => el.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); oplSave(); } }));
  on("#fbaOplSave", "click", () => oplSave());
  on("#fbaOplRetry", "click", () => oplRetry());
  on("#fbaOplReload", "click", () => { if (busy || !detail) return; const my = sess, id = Number(detail.shipment.shipment_id), g = ++gen;
    note = null;   // cleared BEFORE the read: a warning the read gives (pallet changed or deleted meanwhile) stays
    loadOpl(id).then(ok => { if (ok && my === sess && view === "pallets") { if (!oplEdit) oplForm = null; render(); } }, e => { if (my === sess && g === gen && view === "pallets") { oplStale = true; note = { level: "red", text: "The pallets could not be read: " + e.message }; render(); } }); });
  on("#fbaOplCancel", "click", () => { if (busy) return; oplEdit = null; oplEditVer = null; oplForm = null; note = null; render(); });
  h.querySelectorAll("[data-opl-edit]").forEach(b => b.addEventListener("click", () => { if (oplLocked()) return; const p = (opl || []).find(x => Number(x.pallet_id) === Number(b.dataset.oplEdit)); if (!p) return;
    oplEdit = Number(p.pallet_id); oplEditVer = Number(p.row_version); oplDel = null; note = null; oplForm = oplFormOf(p); render(); }));
  h.querySelectorAll("[data-opl-del]").forEach(b => b.addEventListener("click", () => oplDelete(Number(b.dataset.oplDel))));
}
async function oplSave() {
  if (!detail || oplLocked()) return; const user = oplUser(); const f = oplForm || {}, names = { l: "Length", w: "Width", h: "Height", wt: "Weight" }, v = {};
  for (const k of ["l", "w", "h", "wt"]) { v[k] = measure(f[k], OPL_MAX[k]); if (v[k] == null) { note = { level: "red", text: `${names[k]} must be above 0 and at most ${fmt(OPL_MAX[k])}${k === "wt" ? " lb" : " inches"} (up to 2 decimals).` }; render(); return; } }
  const editing = oplEdit ? (opl || []).find(p => Number(p.pallet_id) === Number(oplEdit)) : null;
  if (oplEdit && !editing) { oplEdit = null; oplEditVer = null; note = { level: "red", title: "NOT SAVED", text: "This pallet is no longer on record. Nothing was saved." }; render(); return; }
  const params = { p_pallet_id: editing ? Number(editing.pallet_id) : null, p_fba_shipment_id: Number(detail.shipment.shipment_id), p_working_shipment_id: null, p_expected_version: editing ? Number(oplEditVer) : null,
    p_pallet: { length_in: v.l, width_in: v.w, height_in: v.h, weight_lb: v.wt, stackable: f.st !== "no" } };
  if (!user) { note = { level: "red", title: "NOT SAVED", text: "Nothing was sent: the signed-in user could not be identified. Sign in again." }; render(); return; }
  const pd = { id: crypto.randomUUID(), user, params, shipmentId: params.p_fba_shipment_id, shipmentLabel: String(detail.shipment.amazon_shipment_id || detail.shipment.shipment_name || ""), label: editing ? `pallet ${editing.pallet_number}` : "new pallet", editing: !!editing, at: new Date().toISOString() };
  if (!oplHasLocks()) { note = { level: "red", title: "NOT SAVED", text: OPL_NOLOCK }; render(); return; }
  const my = sess, id = pd.shipmentId, sb = ctx.sb, st = oplSettle, sn = oplSeen; let after = null; busy = true; render();   // no second press while the lock is asked for; sn: the read this save was entered on
  // under the lock: the sign-in and the shipment are checked again, and a settlement in another tab while the lock was asked
  // for refuses this save (the screen it was made on may be out of date); then it is kept before anything is sent; after a
  // lost answer (also after a reload) Retry sends exactly this request again
  const out = await oplWithLock(user, id, async () => {
    if (!oplSame(my, sb, user, id)) return "moved";
    if (oplSettle !== st) { oplNeedsReread = true; return "changed"; }
    // settled in another tab, its storage event not here yet: the same closing of the entries, then read again
    if (!sn || sn.user !== user || sn.id !== Number(id) || oplTok(user, id) !== sn.tok) { oplCloseEditors(); oplNeedsReread = true; gen++; render(); return "changed"; }
    if (oplMine(user).some(x => Number(x.shipmentId) === Number(id))) return "another";
    pd.sent = { at: Date.now() };   // this attempt: a Retry waits until its deadline has passed
    if (!oplTokReady(user, id)) return "store"; try { oplKeepPend(pd); } catch (e) { return "store"; }
    after = await oplSend(pd, sb); return "sent"; });
  return oplUnbusy(my, id, out === "sent" ? null : { level: "red", title: "NOT SAVED", text: out === "busy" ? OPL_BUSY : out === "moved" ? OPL_MOVED : out === "changed" ? OPL_CHANGED : out === "another" ? "Nothing was sent. Another pallet save of this shipment (in another tab) has no answer yet: settle it first (Retry)." : out === "store" ? "Nothing was sent. This browser could not keep the request, so a retry after a lost answer would not be safe. Allow site storage for this page." : OPL_NOLOCK }, after);
}
// Retry takes the same lock and reads the kept save again under it (another tab may have settled it meanwhile). It is
// allowed on an out-of-date list (it sends exactly the request that was made), not after a sign-in change. It is never sent
// while an earlier attempt of the same save may still be under way: an attempt that did not end in this browser (the page was
// closed or reloaded while it was sent, or ended early without a certain answer) blocks Retry until its deadline has passed
// since it was sent. The database ends any statement after 8 seconds, so after that the answer to a Retry is the answer for
// the save.
async function oplRetry() { const pd = oplPendHere(), u = oplUser(); if (busy || !pd || pd.user !== u) return;
  if (!oplHasLocks()) { note = { level: "red", title: "NOT SENT", text: OPL_NOLOCK }; render(); return; }
  const my = sess, id = pd.shipmentId, sb = ctx.sb; let after = null, wait = 0; busy = true; render();
  const out = await oplWithLock(u, id, async () => { if (!oplSame(my, sb, u, id)) return "moved"; const q = oplRead(oplKeyOf(pd)); if (!(oplValid(q) && q.id === pd.id && q.user === u)) return "gone";
    const left = q.sent ? Number(q.sent.at) + OPL_T.mut - Date.now() : 0; if (left > 0) { wait = Math.ceil(left / 1000); return "early"; }
    q.sent = { at: Date.now() }; if (!oplTokReady(u, id)) return "store"; try { oplKeepPend(q); } catch (e) { return "store"; }
    after = await oplSend(q, sb); return "sent"; });
  return oplUnbusy(my, id, out === "gone" || out === "sent" ? null : { level: "red", title: "NOT SENT", text: out === "busy" ? OPL_BUSY : out === "moved" ? OPL_MOVED
    : out === "early" ? `Not sent: the last attempt of this save was sent less than ${Math.round(OPL_T.mut / 1000)} seconds ago and may still reach the database. Press Retry again in ${wait} ${wait === 1 ? "second" : "seconds"}.`
    : out === "store" ? "Nothing was sent. This browser could not keep the request, so a retry after a lost answer would not be safe. Allow site storage for this page." : OPL_NOLOCK }, after); }
// Under the lock only the save itself is awaited, at most OPL_T.mut, with the client captured when it was pressed; the read
// that follows is done by oplUnbusy after the lock was given back.
async function oplSend(pd, sb) {
  const my = sess; gen++; busy = true; note = null; render();   // older reads still on their way count for nothing
  const call = rpc("fba_outbound_pallet_save_v1", Object.assign({ p_request_id: pd.id }, pd.params), sb);
  try { return oplOutcome(pd, my, true, await oplTimed(call, OPL_T.mut)); }
  catch (e) { if (e && e.timedOut) call.catch(() => {}); return oplOutcome(pd, my, false, e); }   // a late answer is ignored
}
// The answer to a save. No answer: kept; an answer that comes later is ignored (nothing is removed, shown or read because of
// it), only Retry (same request id: the database answers it with the first answer) settles it. Otherwise the save is settled;
// returns what to do after the pallets were read again (outside the lock), or null.
function oplOutcome(pd, my, ok, x) {
  if (!ok && oplKind(x) === "unknown") {
    if (my === sess) note = { level: "amber", title: "NOT CONFIRMED", text: `No answer from the database (${x.message}). The pallet may have been saved. Press Retry once ${Math.round(OPL_T.mut / 1000)} seconds have passed since it was sent: it sends the same request, so the pallet cannot be saved twice.` }; return null; }
  if (!oplDropPend(pd)) { if (my !== sess) return null; oplNeedsReread = true; note = { level: "red", title: "STORAGE PROBLEM", text: OPL_NOSETTLE }; return { fail: "The list could not be read again: press Read again.", done: () => {} }; }   // not settled here: kept, Retry
  if (my !== sess) return null;
  if (ok) {
    if (pd.editing) { oplEdit = null; oplEditVer = null; } const n = x && x.pallet ? x.pallet.pallet_number : "";
    note = { level: "green", text: `Pallet ${n} ${pd.editing ? "changed" : "saved"}${x && (x.replayed || x.repeated) ? " (it was already saved by the first press)" : ""}.` };
    oplNeedsReread = true;
    return { fail: "The list could not be read again: changes are paused until it is read again.", done: () => { if (!oplEdit) oplForm = null; } }; }
  if (oplKind(x) === "unconfirmed") {
    // the database does not say whether this save was recorded: the entry is closed and the pallets are read again; nothing
    // can be saved until that read succeeded, so the employee checks the list before entering the pallet again
    oplEdit = null; oplEditVer = null; oplForm = null; oplDel = null; oplStale = true; oplNeedsReread = true;
    note = { level: "red", title: "COULD NOT CONFIRM", text: `Whether ${pd.label} was saved could not be confirmed (${x.message}). Nothing more was saved. Check the pallet list before entering this pallet again.` };
    return { fail: "The pallet list could not be read again: press Read again.", done: read => { if (read) note = { level: "red", title: "COULD NOT CONFIRM", text: note.text + " The list was read again and shows what is on record." }; if (!oplEdit) oplForm = null; } }; }
  // refused by the database: nothing of this entry was saved; the request is settled
  if (/changed by someone else|no longer on record|LOCKED/i.test(x.raw || x.message)) {
    const was = oplEdit; oplNeedsReread = true; note = { level: "red", title: "NOT SAVED", text: x.message };
    return { fail: "", done: latest => {
      // loadOpl has put the latest figures into the form (or closed it); a stale form of this entry is not left behind
      if (latest && was && oplEdit) { const p = opl.find(y => Number(y.pallet_id) === Number(oplEdit)); if (p) { oplEditVer = Number(p.row_version); oplForm = oplFormOf(p); } }
      note = { level: "red", title: "NOT SAVED", text: latest ? `${x.message.replace(/\s*Refresh[^.]*\.?$/, "")} The latest figures are shown now: check them and save again if needed.` : x.message + (oplStale ? " The pallet list could not be read again: changes are paused until it is read again." : "") }; } }; }
  note = { level: "red", title: "NOT SAVED", text: x.message + (oplStale ? " The pallet list could not be read again: changes are paused until it is read again." : "") };
  return null;
}
async function oplDelete(pid) {
  if (!detail || oplLocked()) return; const p = (opl || []).find(x => Number(x.pallet_id) === pid); if (!p) return;
  // the first press captures the pallet and its version; the second deletes exactly that version
  if (!(oplDel && Number(oplDel.id) === pid && Number(oplDel.v) === Number(p.row_version))) { const mine = { id: pid, v: Number(p.row_version) }; oplDel = mine; clearTimeout(oplDelTimer); oplDelTimer = setTimeout(() => { if (oplDel === mine) { oplDel = null; if (view === "pallets") render(); } }, 8000); render(); return; }
  const dv = oplDel.v; oplDel = null; clearTimeout(oplDelTimer); const my = sess, id = Number(detail.shipment.shipment_id); gen++; busy = true; note = null; render();
  try {
    await oplTimed(rpc("fba_outbound_pallet_delete_v1", { p_pallet_id: pid, p_expected_version: dv }), OPL_T.mut); if (my !== sess) return;
    if (Number(oplEdit) === pid) { oplEdit = null; oplEditVer = null; oplForm = null; }
    note = { level: "green", text: `Pallet ${p.pallet_number} deleted.` };
    await oplReread(id, my, "The list could not be read again: changes are paused until it is read again."); if (my !== sess) return;
    if (!oplEdit) oplForm = null;
  } catch (e) { if (my !== sess) return; const kind = oplKind(e);
    if (kind === "unknown") { oplStale = true; note = { level: "amber", title: "NOT CONFIRMED", text: `No answer from the database (${e.message}). The pallet may have been deleted. Changes are paused until the list is read again (Read again).` }; }
    else if (kind === "unconfirmed") { oplStale = true; oplEdit = null; oplEditVer = null; oplForm = null;
      note = { level: "red", title: "COULD NOT CONFIRM", text: `Whether pallet ${p.pallet_number} was deleted could not be confirmed (${e.message}). Changes are paused until the list is read again.` };
      await oplReread(id, my, "The pallet list could not be read again: press Read again."); }
    else { let latest = false;
      if (/changed by someone else|not on record|LOCKED/i.test(e.raw || e.message)) { latest = await oplReread(id, my, ""); if (my !== sess) return; }
      note = { level: "red", title: "NOT DELETED", text: latest ? `${e.message.replace(/\s*Refresh[^.]*\.?$/, "")} The latest list is shown now.` : e.message + (oplStale ? " The pallet list could not be read again: changes are paused until it is read again." : "") }; } }
  finally { if (my === sess) { if (oplNeedsReread) { oplNeedsReread = false; await oplReread(id, my, "The pallets could not be read again: press Read again."); } if (my === sess) { busy = false; render(); } } }
}

// ---------------------------------------------------------------- entry points for the portal page
export function open(c) {
  ctx = c; closeRelabel(); closePc(); pcOnOpen(); gen++; sess++; view = "list"; ships = null; detail = null; look = {}; sel = null; ver = null; cfg = null; saved = null; note = null; busy = false; printBusy = false; staleDetail = false; choice = null; mix = null; boxSel = null; showBoxes = false;
  opl = null; oplEdit = null; oplEditVer = null; oplDel = null; oplForm = null; oplStale = false; oplPend = null; oplNeedsReread = false; oplSeen = null;
  pending = readPending(); agains.clear(); dpOpen = false; dpPick = null; dp();
  render(); refresh();
  if (boundHost !== ctx.host) { boundHost = ctx.host; ctx.host.addEventListener("click", e => { if (!e.target.closest("input,select,textarea,button,a,label")) focusScan(); }); }
  if (!storageBound) { storageBound = true; window.addEventListener("storage", e => { if (e.key === PENDING && ctx && !busy) { const had = pending; pending = readPending(); if (had && !(pending && pending.requestId === had.requestId)) settledElsewhere(had); else render(); }
    // a pallet save kept or settled in another tab: this tab's pause and Retry follow it here
    else if (e.key === null || String(e.key).startsWith(OPL_PFX)) oplStorage(e); }); }
}
// Another tab kept or settled a pallet save. Settled there (this user, this shipment): the pallets this tab shows may be out
// of date, so the form is closed (its figures may be the pallet just saved there), changes are paused and the pallets are
// read again; only a successful read that started after the settlement lifts the pause (gen: a read already on its way
// counts for nothing; while this tab is saving, the read is done before it unlocks). Nothing is sent again from here.
function oplStorage(e) {
  if (!ctx || view !== "pallets" || !detail) return; const u = oplUser(); let had = null; try { had = e.oldValue ? JSON.parse(e.oldValue) : null; } catch (x) {}
  const here = p => oplValid(p) && p.user === u && Number(p.shipmentId) === Number(detail.shipment.shipment_id);
  if (!(e.key === null || (e.newValue == null && here(had)))) { if (!busy) { oplPend = oplReadPend(); render(); } return; }
  oplCloseEditors();
  note = { level: "amber", text: `The pallet save that had no answer${had && had.label ? ` (${had.label})` : ""} was settled in another tab of this browser. Nothing was sent again from here. The pallets are read again before any other change.` };
  gen++; render(); if (busy) { oplNeedsReread = true; return; }
  const my = sess, id = Number(detail.shipment.shipment_id), g = ++gen;
  loadOpl(id).then(ok => { if (ok && my === sess && view === "pallets") { oplForm = null; render(); } }, er => { if (my === sess && g === gen && view === "pallets") { oplStale = true; note = { level: "red", text: `${note ? note.text + " " : ""}The pallets could not be read again (${er.message}): press Read again.` }; render(); } });
}
// Leaving the section: refused while a save or a reprint is being settled.
export function leave() { return !busy; }
export function close() { closeRelabel(); closePc(); gen++; sess++; busy = false; printBusy = false; clearTimeout(scanTimer); clearTimeout(mixTimer); clearTimeout(swallowTimer); if (ctx) ctx.host.replaceChildren(); document.getElementById("fbaPrintFrame")?.remove(); ctx = null; detail = null; ships = null; }
export const _test = { opl: () => ({ opl, oplEdit, oplEditVer, oplDel, oplForm, oplPend: oplReadPend(), oplStale, oplNeedsReread, oplSettle, oplSeen, oplMine: oplMine() }),
  oplDeadlines: (m, r) => { OPL_T.mut = Number(m) > 0 ? Number(m) : 30000; OPL_T.read = Number(r) > 0 ? Number(r) : 20000; return Object.assign({}, OPL_T); }, state: () => ({ view, sel, ver, cfg, saved, pending, busy, note, lastPrint, choice, printCount, staleDetail, mix, boxSel, relabel: relabel ? { item: relabel.item, code: relabel.code } : null, pc: pc ? { item: pc.item, mode: pc.mode || "change", from: pc.from, reason: pc.reason, to: pc.to, sending: pc.sending, msg: pc.msg, pick: pc.pick } : null, pcPending: pcPending ? { requestId: pcPending.requestId, params: pcPending.params } : null }), scan: code => onScan(code), evaluate: () => evaluate(itemById(sel)) };
_test.dp = () => ({ mod: dpMod, open: dpOpen, wait: dpWait });
