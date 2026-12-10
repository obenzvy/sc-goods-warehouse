// SC Goods warehouse portal: printing FBA labels directly through QZ Tray (FNSKU labels to the Zebra, box labels to
// the Rollo), without the print window. Used by fba-packing.js and by print-setup.html.
// Only a browser that the SC Goods set-up file prepared on its own computer prints directly. The set-up gave this browser
// a signing key that the browser made itself, for this web address only, and that cannot be read out of it; QZ Tray on
// that computer trusts only the certificate the set-up made for it. Without that key nothing here talks to QZ Tray and
// the packing screen uses the print window as before.
// A label is sent as an exact picture: the label program's own drawing at the printers' 203 dots per inch, reduced to
// pure black and white, one picture dot per printer dot, nothing scaled. A print counts as printed only when Windows
// reports every job of it complete; a job that was only handed over is never called printed.
const QZ_SRC = new URL("./qz-tray.js", import.meta.url).href;
const SAVED = { item: "scg.portal.directPrint.item.v1", box: "scg.portal.directPrint.box.v1" };
const WANT = { item: /zebra|zdesigner|gx420/i, box: /rollo/i };
const OTHER = { item: "box", box: "item" };
const WHAT = { item: "FNSKU label", box: "box label" };
const PER_JOB = 50;                                                   // labels per print job
// said with every NOT CONFIRMED (one label or many): the job may still come out, so Reprint only once nothing is coming
const CHECK = " Look at the printer and the Windows print queue: the job may still print. Use the labels that came out; press Reprint only when nothing more is coming.";
const HANDOFF_SEC = 60;                                               // longest wait for QZ Tray to take one job
const LABEL_CSS = ".lbl{position:relative;box-sizing:border-box;background:#fff;color:#000;overflow:hidden;font-family:Arial,Helvetica,sans-serif}";
const st = { phase: "", key: null, cert: null, printers: [], details: {}, pstatus: {}, listening: false, error: "" };
const subs = new Set(), watch = {};
let initP = null, qzP = null, connP = null, readyP = null, seq = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
function notify() { subs.forEach(f => { try { f(); } catch (e) {} }); }
export function onChange(f) { subs.add(f); return () => subs.delete(f); }

// ---------------------------------------------------------------- the key kept in this browser
// Read only when the set-up made it: a browser that was never set up gets no new storage from this.
// Where the browser cannot list its databases without making one, it counts as not set up (print window).
async function hasDb() { try { if (!indexedDB.databases) return false; return (await indexedDB.databases()).some(d => d.name === "scg-direct-print"); } catch (e) { return false; } }
function db() {
  return new Promise((ok, no) => {
    const r = indexedDB.open("scg-direct-print", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("k");
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
}
async function dbGet() {
  if (!(await hasDb())) return null;
  const d = await db();
  return new Promise((ok, no) => { const q = d.transaction("k").objectStore("k").get("this"); q.onsuccess = () => ok(q.result || null); q.onerror = () => no(q.error); });
}
async function dbPut(v) {
  const d = await db();
  return new Promise((ok, no) => { const t = d.transaction("k", "readwrite"); t.objectStore("k").put(v, "this"); t.oncomplete = () => ok(); t.onerror = () => no(t.error); });
}
function b64(buf) { let s = ""; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }

// One-time set-up, started by the set-up file on this computer (print-setup.html): this browser makes the key pair; the
// set-up file's helper on this computer (127.0.0.1 only, one-time token) answers with a certificate for the public half.
// The private half is made non-extractable and never leaves the browser.
export async function setUp(port, token) {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-512" }, false, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const r = await fetch("http://127.0.0.1:" + port + "/", { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ t: token, n: jwk.n, e: jwk.e }) });
  if (!r.ok) throw new Error("the set-up helper answered " + r.status);
  const a = await r.json();
  if (!a || typeof a.cert !== "string" || a.cert.indexOf("BEGIN CERTIFICATE") < 0) throw new Error("no certificate came back");
  await dbPut({ key: pair.privateKey, cert: a.cert, made: new Date().toISOString() });
  // a connection made with the old key is closed: the next check connects afresh, signed with the NEW key
  st.key = st.cert = null; st.phase = "";
  try { if (window.qz && window.qz.websocket.isActive()) await window.qz.websocket.disconnect(); } catch (e) {}
  initP = null;
  // never confirm the new set-up over a connection made with the old key
  if (window.qz && window.qz.websocket.isActive()) throw new Error("the earlier QZ Tray connection could not be closed; close the browser and run the set-up file again");
}

// ---------------------------------------------------------------- QZ Tray
function loadQz() {
  if (!qzP) qzP = new Promise((ok, no) => {
    if (window.qz) { ok(window.qz); return; }
    const s = document.createElement("script"); s.src = QZ_SRC;
    s.onload = () => window.qz ? ok(window.qz) : no(new Error("the QZ Tray program file did not load"));
    s.onerror = () => no(new Error("the QZ Tray program file could not be loaded"));
    document.head.appendChild(s);
  }).then(qz => {
    qz.security.setCertificatePromise((resolve, reject) => { st.cert ? resolve(st.cert) : reject("not set up"); });
    qz.security.setSignatureAlgorithm("SHA512");
    qz.security.setSignaturePromise(toSign => (resolve, reject) => {
      if (!st.key) { reject("not set up"); return; }
      crypto.subtle.sign("RSASSA-PKCS1-v1_5", st.key, new TextEncoder().encode(toSign)).then(sig => resolve(b64(sig)), reject);
    });
    qz.websocket.setClosedCallbacks(() => { st.listening = false; if (st.phase === "ready") { st.phase = "noqz"; notify(); } });
    qz.printers.setPrinterCallbacks(onPrinterEvent);
    return qz;
  }).catch(e => { qzP = null; throw e; });
  return qzP;
}
async function connect() {
  const qz = await loadQz();
  if (qz.websocket.isActive()) return qz;
  if (!connP) {
    const o = { retries: 0, delay: 0 }, p = window.SCG_QZ_TEST_PORTS;          // set only by the developer's tests (separate QZ Tray copies)
    if (Array.isArray(p) && p.length === 2) o.port = { secure: [Number(p[0])], insecure: [Number(p[1])] };
    connP = qz.websocket.connect(o).finally(() => { connP = null; });
  }
  await connP;
  return qz;
}
// The printers and their states as Windows reports them through QZ Tray. The state reports arrive a moment after they are
// asked for, so this waits briefly for them.
async function loadPrinters(qz) {
  const names = await qz.printers.find();
  st.printers = (Array.isArray(names) ? names : names ? [names] : []).slice().sort();
  let all = []; try { all = await qz.printers.details(); } catch (e) { all = []; }
  st.details = {}; (Array.isArray(all) ? all : [all]).forEach(p => { if (p && p.name) st.details[p.name] = p; });
  st.pstatus = {}; st.listening = false;
  if (!st.printers.length) return;
  try {
    await qz.printers.stopListening().catch(() => {});
    await qz.printers.startListening(st.printers); st.listening = true;
    await qz.printers.getStatus();
  } catch (e) { st.error = String(e && e.message || e); }
  await sleep(1500);
}
// Connects (again) and reads the printers. Never throws: the phase says how it went.
function ready() {
  if (!readyP) readyP = (async () => {
    try { const qz = await connect(); await loadPrinters(qz); st.phase = "ready"; st.error = ""; }
    catch (e) { st.phase = "noqz"; st.error = String(e && e.message || e); }
  })().finally(() => { readyP = null; notify(); });
  return readyP;
}
// First look: is this browser set up, and is QZ Tray there? Nothing is asked of QZ Tray when the browser is not set up.
export function init() {
  if (!initP) initP = (async () => {
    let v = null; try { v = await dbGet(); } catch (e) { v = null; }
    if (!v || !v.key || !v.cert) { st.phase = "off"; st.key = st.cert = null; notify(); return; }
    st.key = v.key; st.cert = v.cert;
    await ready();
  })();
  return initP.then(status);
}
// "Check again" / "Change printers": reads QZ Tray and the printers again.
export async function recheck() { initP = null; await init(); return status(); }   // reads the key again too (a new set-up replaces it)

// ---------------------------------------------------------------- what is known about a printer
// From what QZ Tray passes on from Windows: the printer's port and its latest state report. Nothing else is assumed.
const STOP = { PAUSED: 1, PAPER_OUT: 1, PAPER_PROBLEM: 1, DOOR_OPEN: 1, USER_INTERVENTION: 1, PENDING_DELETION: 1 };
const WHY = { OFFLINE: "not connected or switched off", NOT_AVAILABLE: "not connected or switched off", ERROR: "in error", PAUSED: "paused in Windows",
  PAPER_OUT: "out of labels", PAPEROUT: "out of labels", PAPER_PROBLEM: "having a label feed problem", PAPER_JAM: "jammed", DOOR_OPEN: "open (lid or door)",
  USER_INTERVENTION: "waiting for someone to fix it (lid, labels or a jam)", PENDING_DELETION: "being removed from Windows", NO_TONER: "out of ribbon or toner", TONER_LOW: "low on ribbon or toner" };
const plainState = t => WHY[t] || String(t || "not reported").replace(/_/g, " ").toLowerCase();
export function facts(name, details = st.details, pstatus = st.pstatus) {
  const d = details[name] || {}, s = pstatus[name], port = String(d.connection || "");
  const livePort = /^USB/i.test(port) || /^(WSD|IP_|\d+\.\d+\.)/i.test(port);
  const bad = !!s && (s.severity === "FATAL" || s.severity === "ERROR" || (s.severity === "WARN" && !!STOP[s.text]));
  const ready = !!s && !bad && s.severity !== "WARN";
  return { name, livePort, bad, ready, state: s ? s.text : "", isDefault: d["default"] === true, word: s ? plainState(s.text) : "not reported" };
}
// The printer to pre-select when none was chosen: it must fit by name, be reported ready and sit on a live kind of port
// (USB or network). One such printer: that one. Several: the Windows default among them, else none.
export function autoPick(kind, names = st.printers, details = st.details, pstatus = st.pstatus) {
  const fit = names.map(n => facts(n, details, pstatus)).filter(f => WANT[kind].test(f.name) && !WANT[OTHER[kind]].test(f.name) && f.ready && f.livePort);
  if (fit.length === 1) return fit[0].name;
  const def = fit.filter(f => f.isDefault);
  return def.length === 1 ? def[0].name : "";
}
// The printers that may be chosen for a kind of label: only those Windows reports ready, and never the other kind's printer.
export function choices(kind, names = st.printers, details = st.details, pstatus = st.pstatus) {
  return names.filter(n => facts(n, details, pstatus).ready && !(WANT[OTHER[kind]].test(n) && !WANT[kind].test(n)));
}
// "-" = the employee chose the print window for this kind: never replaced by a pre-selection.
const WINDOW = "-";
function saved(kind) { try { return localStorage.getItem(SAVED[kind]) || ""; } catch (e) { return ""; } }
// The printer a kind of label goes to: the one chosen in this browser, else the one pre-selected (then remembered).
export function printerFor(kind) {
  const n = saved(kind);
  if (n === WINDOW) return "";
  if (n) return n;                                                   // a chosen printer that is gone is named and refused, never silently replaced
  const pick = st.phase === "ready" ? autoPick(kind) : "";
  if (pick) { try { localStorage.setItem(SAVED[kind], pick); } catch (e) {} }
  return pick;
}
// The employee's choice, remembered in this browser. Refused: the same printer for both kinds, a printer not reported
// ready, the other kind's printer.
export function choose(item, box) {
  if (item && box && item === box) return "Choose a different printer for FNSKU labels and for box labels.";
  if (item && WANT.box.test(item) && !WANT.item.test(item)) return item + " is a box label printer: not for FNSKU labels.";
  if (box && WANT.item.test(box) && !WANT.box.test(box)) return box + " is a FNSKU label printer: not for box labels.";
  // a printer already chosen may be kept as it is (also while it is not ready); a new choice must be ready
  if (item && item !== saved("item") && !choices("item").includes(item)) return item + " is not ready for FNSKU labels.";
  if (box && box !== saved("box") && !choices("box").includes(box)) return box + " is not ready for box labels.";
  try { localStorage.setItem(SAVED.item, item || WINDOW); localStorage.setItem(SAVED.box, box || WINDOW); }
  catch (e) { return "This browser cannot remember the choice (its storage is full or switched off)."; }
  notify(); return "";
}
export function status() {
  const one = kind => { const n = st.phase === "ready" ? printerFor(kind) : ""; return { name: n, facts: n ? facts(n) : null, choices: st.phase === "ready" ? choices(kind) : [] }; };
  return { phase: st.phase, item: one("item"), box: one("box") };
}

// Where a print goes. { direct: false, why } = the print window (why: "off" not set up, "noqz" QZ Tray not running,
// "nochoice" no printer chosen). { direct: true, printer, refuse } = this printer; with refuse, nothing may be sent.
export async function route(kind) {
  await init();
  if (st.phase === "off") return { direct: false, why: "off" };
  if (st.phase !== "ready" || !window.qz || !window.qz.websocket.isActive()) await ready();
  if (st.phase !== "ready") return { direct: false, why: "noqz" };
  const name = printerFor(kind); if (!name) return { direct: false, why: "nochoice" };
  const other = OTHER[kind], f = facts(name);
  if (!st.printers.includes(name)) return { direct: true, printer: name, refuse: `Windows does not list ${name} any more. Nothing was sent. Press Change printers.` };
  if (name === printerFor(other)) return { direct: true, printer: name, refuse: `the same printer (${name}) is chosen for FNSKU labels and box labels. Nothing was sent. Press Change printers.` };
  if (WANT[other].test(name) && !WANT[kind].test(name)) return { direct: true, printer: name, refuse: `${name} is a ${WHAT[other]} printer. Nothing was sent. Press Change printers.` };
  if (f.bad) return { direct: true, printer: name, refuse: `Windows reports ${name} as ${f.word}. Nothing was sent. Fix the printer, then press Reprint.` };
  return { direct: true, printer: name };
}

// ---------------------------------------------------------------- reports from Windows
// QZ Tray passes on each printer's state and each print job's state as Windows reports them.
const FAILED = { ERROR: 1, ABORTED: 1, OFFLINE: 1, PAPEROUT: 1, USER_INTERVENTION: 1, CANCELED: 1 };
const JOBWHY = { ERROR: "failed with an error", ABORTED: "was stopped", OFFLINE: "could not reach the printer (not connected or switched off)", PAPEROUT: "stopped: the printer is out of labels",
  USER_INTERVENTION: "is waiting: the printer needs attention (lid, labels or a jam)", CANCELED: "was cancelled" };
function onPrinterEvent(evt) {
  (Array.isArray(evt) ? evt : [evt]).forEach(e => {
    if (!e) return;
    if (e.eventType !== "JOB" && e.printerName) { st.pstatus[e.printerName] = { text: e.statusText || "", severity: e.severity || "" }; notify(); }
    if (e.eventType === "JOB" && e.jobName && watch[e.jobName] && e.printerName === watch[e.jobName].printer) watch[e.jobName].events.push(e);
    else if (e.eventType !== "JOB") Object.keys(watch).forEach(k => { if (watch[k].printer === e.printerName) watch[k].printerEvents.push(e); });
  });
}
// One job's outcome from the reports so far: printed (Windows reported it complete), failed, or still open.
export function outcome(list) {
  const bad = list.filter(e => FAILED[e.statusText])[0];
  if (bad) return { kind: "failed", state: bad.statusText, message: bad.message || "" };
  if (list.some(e => e.statusText === "COMPLETE")) return { kind: "printed" };
  return { kind: "open", last: list.length ? list[list.length - 1].statusText : "" };
}
// Waits until every job is complete, one failed, or the time is up. A job with no report, or one that left the queue
// without "complete", is NOT CONFIRMED, never printed.
export function waitFor(names, printer, labels, limitSec) {
  const limit = limitSec || Math.min(600, 25 + 3 * labels), t0 = Date.now();
  return new Promise(done => {
    (function look() {
      const res = names.map(n => outcome(watch[n] ? watch[n].events : []));
      const failed = res.filter(r => r.kind === "failed")[0], open = res.filter(r => r.kind === "open");
      if (!failed && open.length && (Date.now() - t0) / 1000 < limit) { setTimeout(look, 400); return; }
      // what the printer itself reported during the wait, and its latest state
      const said = []; names.forEach(n => (watch[n] ? watch[n].printerEvents : []).forEach(e => { if (e.severity === "WARN" || e.severity === "FATAL" || e.severity === "ERROR") said.push(e.statusText); }));
      const now = st.pstatus[printer]; if (now && (now.severity === "WARN" || now.severity === "FATAL" || now.severity === "ERROR")) said.push(now.text);
      const extra = said.filter((v, i, a) => v && a.indexOf(v) === i).map(plainState);
      names.forEach(n => { delete watch[n]; });
      if (failed) done({ kind: "failed", why: "Windows reports the job " + (JOBWHY[failed.state] || plainState(failed.state)) + (failed.message ? " (" + failed.message + ")" : ""), extra });
      else if (!open.length) done({ kind: "printed" });
      else { const last = open[0].last; done({ kind: "unknown", why: !last ? "Windows gave no report for the job" : last === "DELETED" || last === "DELETING" ? "the job left the Windows queue without a \"complete\" report" : `after ${limit} seconds the job is still ${plainState(last)}`, extra }); }
    })();
  });
}

// ---------------------------------------------------------------- a label as an exact picture
// The label program's own HTML drawn by this browser at the printer's 203 dots per inch and reduced to pure black and
// white. turn = true gives a sideways (6 x 4 in) label as a 4 x 6 in picture, turned a quarter clockwise.
export function picture(html, wDots, hDots, turn, DPI) {
  return new Promise((ok, no) => {
    const holder = document.createElement("div"); holder.innerHTML = html;
    const wPx = wDots * 96 / DPI, hPx = hDots * 96 / DPI;
    const xhtml = new XMLSerializer().serializeToString(holder.firstChild);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + wDots + '" height="' + hDots + '" viewBox="0 0 ' + wPx + " " + hPx + '">' +
      '<foreignObject x="0" y="0" width="' + wPx + '" height="' + hPx + '"><div xmlns="http://www.w3.org/1999/xhtml" style="width:' + wPx + "px;height:" + hPx + 'px;background:#fff"><style>' + LABEL_CSS + "</style>" + xhtml + "</div></foreignObject></svg>";
    const img = new Image();
    img.onload = () => {
      try {
        let c = document.createElement("canvas"); c.width = wDots; c.height = hDots;
        const g = c.getContext("2d", { willReadFrequently: true }); g.fillStyle = "#fff"; g.fillRect(0, 0, wDots, hDots); g.drawImage(img, 0, 0, wDots, hDots);
        const d = g.getImageData(0, 0, wDots, hDots), p = d.data;
        for (let i = 0; i < p.length; i += 4) { const v = (p[i] * 299 + p[i + 1] * 587 + p[i + 2] * 114) / 1000 < 128 ? 0 : 255; p[i] = p[i + 1] = p[i + 2] = v; p[i + 3] = 255; }
        g.putImageData(d, 0, 0);
        if (turn) { const r = document.createElement("canvas"); r.width = hDots; r.height = wDots; const h = r.getContext("2d"); h.imageSmoothingEnabled = false; h.translate(hDots, 0); h.rotate(Math.PI / 2); h.drawImage(c, 0, 0); c = r; }
        ok({ png: c.toDataURL("image/png").split(",")[1], w: c.width, h: c.height });
      } catch (e) { no(e); }
    };
    img.onerror = () => no(new Error("the label picture could not be drawn"));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
}
// The size of a label's picture: FNSKU labels 2.25 x 1.25 in; box labels upright 4 x 6 in, sideways ones drawn 6 x 4 in
// and turned to 4 x 6 in (the Rollo's stock runs 4 in wide).
export function dotsOf(kind, html, L) {
  if (kind === "item") return { w: L.ITEM.w, h: L.ITEM.h, turn: false };
  return html.includes('data-page="up"') ? { w: L.UPRIGHT.w, h: L.UPRIGHT.h, turn: false } : { w: L.BOX.w, h: L.BOX.h, turn: true };
}
// What QZ Tray is told for every job: the true page size (FNSKU 2.25 x 1.25 in; box 4 x 6 in), no margins, no scaling,
// no offset, the printers' 203 dots per inch, portrait. The picture is placed at the page's top-left corner as it is.
export function settings(kind, jobName, L) {
  const size = kind === "item" ? { width: L.ITEM.w / L.DPI, height: L.ITEM.h / L.DPI } : { width: 4, height: 6 };
  return { units: "in", size, margins: 0, density: L.DPI, scaleContent: false, rasterize: false, interpolation: "nearest-neighbor", colorType: "blackwhite", orientation: "portrait", rotation: 0, copies: 1, jobName };
}

// ---------------------------------------------------------------- sending
// Sends the labels to the printer and waits for Windows. Answers { kind: "printed" | "failed" | "unknown", text }.
// progress(text) is told what is happening while it waits.
export async function print(kind, htmlList, printer, L, progress) {
  const n = htmlList.length, what = plural(n, WHAT[kind]), names = [], cache = new Map(), qz = window.qz;
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, "0")).join("");
  const base = `SC Goods ${kind === "item" ? "FNSKU" : "box"} labels ${Date.now().toString(36)}-${++seq}-${rnd}`;   // unique: reports are matched by job name
  const again = n > 1 ? ` (Reprint prints all ${n} again.)` : "";
  let sent = 0;
  try {
    return await sendAndWait();
  } finally { names.forEach(x => { delete watch[x]; }); }
  async function sendAndWait() {
  try {
    if (!qz || !qz.websocket.isActive()) throw new Error("QZ Tray is not connected");
    for (let i = 0; i < n; i += PER_JOB) {
      const part = htmlList.slice(i, i + PER_JOB), data = [];
      if (progress) progress(`Sending ${what} to ${printer}…`);
      for (const h of part) {
        let p = cache.get(h);
        if (!p) { const d = dotsOf(kind, h, L); p = await picture(h, d.w, d.h, d.turn, L.DPI); cache.set(h, p); }
        data.push({ type: "pixel", format: "image", flavor: "base64", data: p.png });
      }
      const name = n > PER_JOB ? `${base} #${i / PER_JOB + 1}` : base, cfg = settings(kind, name, L);
      // a part already reported failed: the rest is not sent
      const early = names.map(x => outcome(watch[x] ? watch[x].events : [])).filter(o => o.kind === "failed")[0];
      if (early) break;
      names.push(name); watch[name] = { printer, events: [], printerEvents: [] };   // watched before it is handed over: no report is missed
      diagnose(kind, printer, cfg, cache.get(part[0]), part.length);
      await Promise.race([qz.print(qz.configs.create(printer, cfg), data), sleep(HANDOFF_SEC * 1000).then(() => { throw new Error(`no answer within ${HANDOFF_SEC} seconds`); })]);
      sent += part.length;
      if (kind !== "item") cache.clear();                               // box labels are all different: keep memory small
    }
  } catch (e) {
    const why = String(e && e.message || e);
    // nothing handed over yet (no connection, picture not drawn): certainly not printed. Once a job was being handed over,
    // labels may come out although QZ Tray reported a problem: not confirmed.
    if (!names.length) return { kind: "failed", text: `${what} NOT PRINTED on ${printer}: ${why}. Nothing was sent.` };
    const known = names.map(x => outcome(watch[x] ? watch[x].events : [])).filter(o => o.kind === "failed")[0];
    if (known) return { kind: "failed", text: `${what} NOT PRINTED on ${printer}: Windows reports the job ${JOBWHY[known.state] || plainState(known.state)}.${again}` };
    return { kind: "unknown", text: `${what} NOT CONFIRMED on ${printer}: QZ Tray reported a problem while taking the job (${why}). ${CHECK}${again}` };
  }
  if (!st.listening) return { kind: "unknown", text: `${what} NOT CONFIRMED on ${printer}: Windows gives no job reports for this printer.${CHECK}${again}` };
  if (progress) progress(`${what} sent to ${printer}. Waiting for Windows to confirm…`);
  const r = await waitFor(names, printer, n);
  const extra = r.extra && r.extra.length ? ` The printer reports: ${r.extra.join(", ")}.` : "";
  console.info("[SC Goods direct print] result", { printer, labels: n, jobs: names, result: r });
  if (r.kind === "printed") return { kind: "printed", text: `Printed ${what} on ${printer}: Windows confirmed the job.` };
  if (r.kind === "failed") return { kind: "failed", text: `${what} NOT PRINTED on ${printer}: ${r.why}.${extra}${again}` };
  return { kind: "unknown", text: `${what} NOT CONFIRMED on ${printer}: ${r.why}.${extra}${CHECK}${again}` };
  }
}
// For diagnosis only, in the browser console (nothing on screen): what was sent, and the page sizes the printer's driver
// offers. QZ Tray does not report which page the driver actually used for a job.
function diagnose(kind, printer, cfg, pic, count) {
  try {
    const d = st.details[printer] || {};
    console.info("[SC Goods direct print] job", { printer, kind, labels: count, jobName: cfg.jobName, pageSent: cfg.size.width + " x " + cfg.size.height + " in", margins: cfg.margins, scaleContent: cfg.scaleContent,
      density: cfg.density, picture: pic ? pic.w + " x " + pic.h + " dots" : "", driverPages: (Array.isArray(d.sizes) ? d.sizes : []).map(s => s && s.name + (s["in"] ? " (" + (+s["in"].width.toFixed(3)) + " x " + (+s["in"].height.toFixed(3)) + " in)" : "")),
      driverDensity: d.density, note: "QZ Tray does not report which page size the driver used for this job" });
  } catch (e) {}
}

// for the developer's tests only
export const _test = { st, watch, onPrinterEvent, sleep };
