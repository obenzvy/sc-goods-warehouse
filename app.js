/* SC Goods Warehouse: the phone app's shell. It holds the Scan screen and the four tabs; Pallets, Packing and Count are the
   existing pages, each in its own frame that is opened once and then kept. A scan changes a pallet's rack and nothing else, and
   the database (scan_v1) decides every scan. The card is green only after the database said the scan was saved.
   The Owner account has a fifth tab, Buy, and opens on it: the V3 phone page (phone/index.html) in a frame of its own. */
import {createClient} from "https://esm.sh/@supabase/supabase-js@2";
const SUPABASE_URL="https://szgmxhfnajerpoxqutbk.supabase.co";
const SUPABASE_KEY="sb_publishable_VAfTygDeLYFs5GPautNYzw_wawiklS4";
const sb = createClient(SUPABASE_URL,SUPABASE_KEY);

const $ = s => document.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = k => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
const write = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) {} };

const WAIT_LIMIT = 60000;      // a pallet scan waits this long for its rack sheet
const UNDO_MS = 8000;
const ASK_MS = 5000;           // one try of a request; it is sent twice at most
const WATCH_MS = 4000;
const LOST_MS = 120000;       // after a red "scan again" the same code is sent again under its own scan_id for this long
const CHECK_MS = 4000, CHECK_SLOW_MS = 15000;      // the pace of "Checking save", and the pace after 2 minutes
const NOTICE_MS = 120000;      // a notice that is not red goes after this long in view
const UNDO_LATE_MS = 100000;  // the database refuses an Undo 2 minutes after the save
const KEY_PAUSE = 3000;        // half a code left in the scanner box is dropped after this pause
const IN_VIEW_MS = 2000;       // a label counts as gone from the camera after this long without a read

/* ------------------------------------------------------------------ sounds (the same for the handheld and the camera) */
let ac = null;
function wakeSound() {         // browsers allow sound only after a key or a tap
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state !== "running") ac.resume();
  } catch (e) {}
}
function tone(seq) {
  try {
    wakeSound();
    let t = ac.currentTime + 0.01;
    for (const [f, d, type, vol] of seq) {
      if (f) {
        const o = ac.createOscillator(), g = ac.createGain();
        o.type = type || "sine"; o.frequency.value = f;
        g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol || 0.22, t + 0.008); g.gain.setValueAtTime(vol || 0.22, t + d - 0.02); g.gain.linearRampToValueAtTime(0, t + d);
        o.connect(g).connect(ac.destination); o.start(t); o.stop(t + d + 0.02);
      }
      t += d;
    }
  } catch (e) {}
}
const SOUND = {
  down: () => tone([[1568, 0.11]]),                                   // pallet: one beep
  up: () => tone([[1318, 0.075], [0, 0.025], [1760, 0.11]]),          // put up: two rising beeps
  bad: () => { tone([[196, 0.2, "sawtooth", 0.16], [0, 0.07], [156, 0.3, "sawtooth", 0.16]]); try { navigator.vibrate && navigator.vibrate([120, 60, 160]); } catch (e) {} },
  un: () => tone([[880, 0.07], [0, 0.02], [660, 0.1]]),
  chk: () => tone([[740, 0.17]])                                      // not known yet: one short, lower beep
};

/* ------------------------------------------------------------------ icons */
const IC = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.8l4.4 4.4L19 7.4"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  spin: '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><circle cx="12" cy="12" r="8.5" stroke-opacity=".3"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"><path d="M12 11v7M12 6v.01"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  undoW: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="#16733c" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20V5M5.5 11 12 4.5 18.5 11"/></svg>',
  downA: '<svg viewBox="0 0 24 24" fill="none" stroke="#3a2700" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v15M5.5 13 12 19.5 18.5 13"/></svg>',
  sheet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M7 9v6M9.6 9v6M12.4 9v6M15 9v6M17 9v6"/></svg>',
  cam: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M3 8.5A1.5 1.5 0 0 1 4.5 7h2.6l1.6-2.5h6.6L16.9 7h2.6A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/><circle cx="12" cy="13.2" r="3.8"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>'
};

/* ------------------------------------------------------------------ codes: their shape only; the database knows which exist */
const rackShape = c => { const m = /^([A-Z])-?(\d{1,2})-?([A-D])-?([LR])$/.exec(c.toUpperCase().replace(/\s+/g, "")); return m ? `${m[1]}-${m[2]}-${m[3]}-${m[4]}` : null; };
const palletShape = c => /^#?\d{1,10}$/.test(c);
const isPlainCode = c => /^(#\d+|[A-Z]-\d{1,2}-[A-D]-[LR])$/.test(c);

/* ------------------------------------------------------------------ asking the database */
function once(p) {
  return new Promise((done, fail) => {
    const t = setTimeout(() => fail(new Error("no answer")), ASK_MS);
    sb.rpc("scan_v1", { p }).then(r => {
      clearTimeout(t);
      if (!r.error) return done(r.data);
      const e = new Error(r.error.message || "refused");
      e.refused = /^([0-9A-Z]{5}|PGRST[1-9]\d*)$/.test(r.error.code || "") && !/^(08|57P)/.test(r.error.code);      // the database's own refusal: nothing was saved. A broken connection is not one.
      fail(e);
    }, e => { clearTimeout(t); fail(e); });
  });
}
/* A lost answer is asked for once more with the same scan_id: the database saves that scan once and gives the same answer. */
async function ask(p) {
  try { return await once(p); }
  catch (e) { if (e.refused) throw e; await sleep(300); return once(p).then(r => ({ ...r, second: true }), e => { e.refused = false; throw e; }); }   // the first try may still have been saved
}

/* What became of a scan or Undo? Saved: its answer. Not saved: the database closes it for good ("void"), so a request still on its way can not
   save it later. After an earlier try without an answer nothing is red before this. */
const settle = a => once({ action: "settle", what: a.what, scan_id: a.scan_id, ...(a.try_id ? { try_id: a.try_id } : {}) });

/* ------------------------------------------------------------------ open attempts and notices
   Every scan and Undo that is sent is kept on the phone until its answer is known, also when the app is closed. When it is no longer
   the card (something else was scanned, the app was closed), it is settled in the background and a notice above the card tells the result.
   Nothing here changes the card, the waiting pallet or the Undo button. Both lists belong to the phone: whoever is signed in is told. */
const OPEN = "scg.app.open", NOTES = "scg.app.notices";
const kept = {};               // the same lists, for a phone that does not let the app keep anything
function list(k) { if (kept[k]) return kept[k]; try { const v = JSON.parse(read(k) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function keepList(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); delete kept[k]; } catch (e) { kept[k] = v; } }
const live = new Set(), asked = new Set(), due = new Map();       // by attempt: its own tries are running; it is being settled; when it is asked next
let shownAt = 0;               // the last card or notice: a notice does not sound into it
const attemptId = a => a.try_id || a.scan_id;
const pace = at => Date.now() + (Date.now() - at < LOST_MS ? CHECK_MS : CHECK_SLOW_MS);
/* a = {what, scan_id, try_id, num, rack, at}: num = the pallet, rack = for a sheet */
async function send(p, a) {
  const id = attemptId(a);
  keepList(OPEN, [...list(OPEN).filter(x => attemptId(x) !== id), a]);
  live.add(id);
  try { return await ask(p); } finally { live.delete(id); }
}
function done(a) { const id = attemptId(a); due.delete(id); keepList(OPEN, list(OPEN).filter(x => attemptId(x) !== id)); }
/* A scan has its answer. Notices about the same pallet or rack are out of date. An earlier attempt for that pallet is still settled, but
   "not saved, scan it again" would be wrong now: it is told only if it changed something last. */
function answered(key) {
  if (list(OPEN).some(a => a.num === key)) keepList(OPEN, list(OPEN).map(a => a.num === key ? { ...a, re: 1 } : a));
  dropNotice(n => n.num === key || n.rack === key);
}
const quiet = () => mode === "app" && !document.hidden && !working && Date.now() - shownAt > 800;
const byCard = id => live.has(id) || asking != null && attemptId(asking) === id;
function background() {
  if (!quiet()) return;
  for (const a of list(OPEN)) { const id = attemptId(a); if (!byCard(id) && !asked.has(id) && Date.now() >= (due.get(id) || 0)) settleLate(a, id); }
}
async function settleLate(a, id) {
  asked.add(id);
  const r = await settle(a).catch(() => null);
  asked.delete(id);
  const now = list(OPEN).find(x => attemptId(x) === id);
  if (!now || byCard(id)) return;                      // it became the card again
  due.set(id, pace(a.at));
  if (!r) return;
  if (!quiet()) { due.set(id, 0); return; }            // not now: the same answer comes again
  const n = notice(now, r);
  if (n === undefined) return;
  if (n) addNotice(n);
  done(now);
}
function notice(a, r) {        // what to tell; null = nothing to tell; undefined = no answer yet
  if (r.ok === false && r.why === "void") {
    if (a.re) return null;
    const pallet = a.num ? "#" + a.num : "";
    return { cls: "bad", num: a.num, rack: a.rack, text: a.what === "undo" ? `Undo of ${pallet} not saved.` : !a.rack ? `${pallet} not saved. Scan it again.`
      : `${pallet ? `${pallet} not put up at ${a.rack}` : `${a.rack} not saved`}. Scan the pallet, then the rack sheet.` };
  }
  if (r.ok !== true || !r.pallet || !["up", "down", "undone"].includes(r.kind)) return undefined;
  savedSince = true;
  if (r.stale && a.re) return null;
  const pallet = "#" + r.pallet.number, n = { num: String(r.pallet.number), rack: a.rack };
  if (r.stale) return { ...n, cls: "check", text: `${pallet} saved, then changed since` };
  if (r.kind === "undone") return { ...n, cls: "undone", text: `${pallet} Undo saved` };
  return r.kind === "up" ? { ...n, cls: "ok", text: `${pallet} saved at ${r.rack}` } : { ...n, cls: "wait", text: `${pallet} saved Down` };
}
/* Two notices show, the newest on top. A third puts out the oldest that is not red and was seen; the others wait until there is room. */
function addNotice(n) {
  const all = list(NOTES);
  if (all.length > 1) { const i = all.findLastIndex(x => x.cls !== "bad" && x.ms >= 5000); if (i >= 0) all.splice(i, 1); }
  keepList(NOTES, [{ ...n, id: crypto.randomUUID(), ms: 0 }, ...all]);
  shownAt = Date.now();
  renderNotices();
  SOUND[n.cls === "bad" ? "bad" : "chk"]();
}
function dropNotice(gone) { const all = list(NOTES), left = all.filter(n => !gone(n)); if (left.length < all.length) { keepList(NOTES, left); renderNotices(); } }
const notesEl = document.createElement("div");
notesEl.className = "notes"; notesEl.setAttribute("role", "status");
$("#res").before(notesEl);
notesEl.addEventListener("click", e => { const n = e.target.closest(".note"); freeKeys(); if (n) dropNotice(x => x.id === n.dataset.id); });
function renderNotices() {
  const all = list(NOTES).slice(0, 2);
  $("#sbody").classList.toggle("noted", all.length > 0);
  notesEl.innerHTML = all.map(n => `<div class="note ${esc(n.cls)}" data-id="${esc(n.id)}"><span>${esc(n.text)}</span>${IC.close}</div>`).join("");
}
let seenAt = Date.now(), countedMs = 0;
function noticeTime() {        // only the time in view counts, on the Scan screen
  const now = Date.now(), dt = now - seenAt;
  seenAt = now;
  if (document.hidden || !scanShown()) return;
  countedMs += dt;
  if (countedMs < 1000) return;
  const all = list(NOTES);
  if (all.length) keepList(NOTES, all.map((n, i) => i < 2 ? { ...n, ms: n.ms + countedMs } : n));
  countedMs = 0;
  dropNotice(n => n.cls !== "bad" && n.ms >= NOTICE_MS);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) seenAt = Date.now(); });

/* ------------------------------------------------------------------ the one scan process (handheld and camera both come here)
   Pallet scan = saved as Down right away, then waits about a minute for a rack sheet (amber).
   Rack sheet within the minute = that pallet is up at that rack (green).
   No sheet within the minute = it stays Down and the amber ends quietly.
   Red = nothing saved, always: the database said so and no earlier try is open, or nothing was sent. While that is not known the card says "Checking save".
   A red scan never cancels a waiting pallet; a pallet scan that got no answer does. */
let pending = null;            // the pallet waiting for its sheet: {id, num, token, at}
let last = null;               // what the card shows
let lost = null;               // the last scan, when it got no answer: {key, at, p, a, sent, no}; the same code again is the same scan
let asking = null;             // the scan or Undo that got no answer: the database is asked quietly whether it was saved
let undoRec = null;            // the save the Undo button would put back: {scanId, id, num, token, end, left}
let queue = [], working = false, putting = false, steps = 0, gen = 0, touchedAt = 0, savedSince = false;
let newest = 0;                // the number of the newest scan or Undo of this phone, also when it still waits in the queue
const waiting = () => pending != null && Date.now() - pending.at < WAIT_LIMIT;

function scan(raw) {
  const code = String(raw || "").trim();
  if (!code || mode !== "app") return;
  touchedAt = Date.now();
  enqueue({ code, at: touchedAt });
}
function enqueue(job) { job.no = ++newest; stopAsking(); queue.push(job); work(); }
async function work() {        // strictly one after another: a sheet scanned while its pallet is still saving waits for it
  if (working) return;
  working = true;
  while (queue.length) {
    const job = queue.shift(), g = gen;
    steps++;
    try { await (job.check ? doCheck(job.check) : job.undo ? doUndo(job, g) : doScan(job, g)); }
    catch (e) { console.warn(e); if (g === gen && !job.check) { if (job.unsure) job.unsure(); else fail("offline"); } }
    putting = false; steps++;
  }
  working = false;
}
async function doScan(job, g) {
  const { code, at, no } = job;
  expire(at);
  const rack = rackShape(code), key = rack || code.replace("#", ""), label = rack || "#" + key;
  const was = lost && lost.key === key && (last && last.k === "checking" || at - lost.at < LOST_MS) ? lost : null, again = was && was.p;
  lost = null;
  if (rack && !pending && !again) { fail("first", rack); return; }
  if (!rack && !palletShape(code)) { fail("unknown", code); return; }
  dropUndo();
  putting = !!rack;            // the minute cannot run out while the sheet is being saved
  const p = again || { action: "scan", code, scan_id: crypto.randomUUID(), by: who, waiting: rack ? { pallet_id: pending.id, token: pending.token } : null }, scan_id = p.scan_id, sent = was ? was.sent : Date.now();
  const a = was ? was.a : { what: "scan", scan_id, num: rack ? String(pending.num) : key, rack, at: sent };
  const keep = () => { lost = { key, at: Date.now(), p, a, sent, no: newest }; };
  const end = () => { done(a); answered(key); };
  job.unsure = red => {
    keep();
    if (!rack) pending = null;         // this pallet may be the waiting one now: a sheet must never put the earlier one up
    unsure({ what: "scan", scan_id, sent, no, code: label, red, end });
  };
  let r;
  try { r = await send(p, a); }
  catch (e) {
    console.warn(e);
    if (g !== gen) return;
    if (e.refused && !was) { end(); fail("offline", label); } else job.unsure();
    return;
  }
  if (g !== gen) return;
  if (r && r.again && r.stale) {     // it was saved, but something newer happened to the pallet
    done(a);
    if (was && no > was.no && !r.second) return doScan(job, g);        // scanned again by hand after the card said so: a new scan
    end(); keep(); changed(label);                                       // the phone's own second try never saves anything new
    return;
  }
  if (landed(r, scan_id, sent)) { end(); return; }
  if (r && r.ok === false && r.why === "void") {
    done(a);
    if (was) return doScan(job, g);                                    // the earlier scan is closed, not saved: this is a new scan
    end(); fail("offline", label);
    return;
  }
  let red = null;
  if (r && r.ok === false && r.why === "first") red = () => {
    if (r.superseded) pending = null;
    fail("first", r.rack || rack);
  };
  else if (r && r.ok === false && r.why === "archived") red = () => fail("archived", "#" + r.number);
  else if (r && r.ok === false && r.why === "unknown") red = () => fail("unknown", code);
  if (red && !was && !r.second) { end(); red(); } else job.unsure(red);           // an earlier try is still open: that is closed first, then this red
}
function landed(r, scan_id, sent) {      // a saved scan: green or amber, with its Undo
  if (!r || r.ok !== true || !r.pallet || (r.kind !== "up" && r.kind !== "down")) return false;
  savedSince = true;
  if (r.kind === "up") {
    pending = null;
    show({ k: "up", num: r.pallet.number, title: r.pallet.title, rack: r.rack }, "up");
  } else {
    pending = { id: Number(r.pallet.id), num: r.pallet.number, token: r.token, at: Date.now() };
    show({ k: "down", num: r.pallet.number, title: r.pallet.title }, "down");
  }
  if (!r.again || Date.now() - sent < UNDO_LATE_MS) offerUndo(scan_id, r); else dropUndo();      // again = saved by an earlier try, maybe too long ago for an Undo
  return true;
}
/* No answer: "Checking save". The database is asked quietly until it is known: every 4 seconds, after 2 minutes every 15, as long as it
   takes, while the app is in front. Saved: the real card comes, as if the answer had arrived. Closed as not saved: red, the one the database had asked for if it had said no.
   Saved, but something newer happened to the pallet: the card says that, nothing waits and nothing is sent.
   Only the newest scan or Undo of this phone is asked about here: as soon as a newer one is scanned, also while it waits in the queue,
   the earlier one is settled in the background (above) and never changes the card. */
function unsure(what) {
  dropUndo();
  askLater(what);
  show({ k: "checking", code: what.code }, "chk");
}
function changed(code) {
  pending = null; dropUndo();
  show({ k: "changed", code }, "chk");
}
const current = a => asking === a && a.no === newest;
function askLater(what) {
  due.set(attemptId(what), Date.now() + (what.red ? 0 : CHECK_MS));
  asking = what.no === newest ? { ...what, at: Date.now(), next: Date.now() + (what.red ? 0 : CHECK_MS) } : null;
}
function stopAsking() { if (asking && asking.stop) asking.stop(); asking = null; }      // a new scan does not wait for the question
async function doCheck(a) {
  if (!current(a)) return;
  let r = null;
  try { r = await Promise.race([settle(a), new Promise(done => { a.stop = done; })]); }
  catch (e) {}
  if (!current(a)) return;
  a.next = pace(a.at); due.set(attemptId(a), a.next);
  if (r && r.ok === true && r.pallet) {
    if (r.stale) changed(a.code);
    else if (a.what === "undo") undone(r);
    else if (!landed(r, a.scan_id, a.sent)) return;
    if (!r.stale) lost = null;
    asking = null; a.end();
  } else if (r && r.ok === false && r.why === "void") {
    asking = null; a.end();
    if (a.what === "scan") lost = null;
    if (a.red) a.red(); else if (a.what === "undo") notUndone(a.undo); else fail("offline", a.code);
  }
}
function fail(why, code) {
  dropUndo();
  show({ k: why, code }, "bad");
}
function offerUndo(scanId, r) {
  undoRec = { scanId, id: Number(r.pallet.id), num: r.pallet.number, token: r.token, at: Date.now(), end: Date.now() + UNDO_MS, left: null };
  renderUndo();
}
function dropUndo() { undoRec = null; renderUndo(); }
/* One Undo puts the last scan back, including any pallet it pushed off a rack.
   Undo of a put-up = the pallet is Down and waiting again, so the right sheet can be scanned next. */
function undo() {
  const u = undoRec;
  if (!u || u.left != null) return;
  u.left = Math.max(0, u.end - Date.now());            // the 8 seconds stand still while the Undo is being saved
  renderUndo();
  enqueue({ undo: u });
}
async function doUndo(job, g) {
  const u = job.undo, code = "#" + u.num, try_id = crypto.randomUUID();
  if (undoRec !== u) return;
  const a = { what: "undo", scan_id: u.scanId, try_id, num: String(u.num), at: Date.now() }, end = () => done(a);
  job.unsure = red => unsure({ what: "undo", scan_id: u.scanId, try_id, no: job.no, undo: u, code, red, end });
  let r;
  try { r = await send({ action: "undo", scan_id: u.scanId, try_id, by: who }, a); }
  catch (e) {
    console.warn(e);
    if (g !== gen) return;
    if (e.refused) { end(); notUndone(u); } else job.unsure();
    return;
  }
  if (g !== gen) return;
  if (r && r.ok === true && r.pallet) { end(); if (r.stale) changed(code); else undone(r); }
  else if (r && r.ok === false && r.why === "void") { end(); notUndone(u); }
  else if (r && r.ok === false && r.second) job.unsure(() => fail("notundone", code));
  else if (r && r.ok === false) { end(); fail("notundone", code); }
  else job.unsure();
}
function notUndone(u) {        // the Undo was not saved: its button comes back for the time it had left
  fail("notundone", "#" + u.num);
  if (Date.now() - u.at >= UNDO_LATE_MS) return;
  u.end = Date.now() + u.left; u.left = null;
  undoRec = u; renderUndo();
}
function undone(r) {
  savedSince = true;
  dropUndo();
  if (r.of === "up") {
    pending = { id: Number(r.pallet.id), num: r.pallet.number, token: r.token, at: Date.now() };
    show({ k: "down", num: r.pallet.number, title: r.pallet.title }, "un");
  } else { pending = null; show({ k: "undone", num: r.pallet.number }, "un"); }
}
function expire(at = Date.now()) { if (pending && !putting && at - pending.at >= WAIT_LIMIT) endWait(); }
function endWait() {           // the amber ends quietly: no sound, no message
  const num = pending.num;
  pending = null;
  if (!last) return;
  if (last.k === "down" && last.num === num) { last = null; paint("quiet"); }
  else if (!["up", "undone", "checking", "changed"].includes(last.k)) paint("quiet");
}
function tick() {
  expire();
  if (undoRec && undoRec.left == null && Date.now() >= undoRec.end) dropUndo();
  if (asking && current(asking) && !working && !document.hidden && Date.now() >= asking.next) { queue.push({ check: asking }); work(); }
  background(); noticeTime();
}
setInterval(tick, 250);

/* A newer scan on another phone wins: this phone's wait and Undo for that pallet end quietly. */
let watching = false;
async function watch() {
  const p = pending, u = undoRec, at = steps;
  if (watching || working || document.hidden || mode !== "app" || (!p && !u)) return;
  const pallets = [];
  for (const x of [p, u]) if (x && !pallets.some(y => y.id === x.id)) pallets.push({ id: x.id, token: x.token });
  watching = true;
  try {
    const r = await once({ action: "watch", pallets });
    if (at !== steps || !r || !r.ok) return;           // this phone scanned meanwhile: the answer is about before
    const changed = new Set((r.changed || []).map(Number));
    if (p && pending === p && changed.has(p.id)) endWait();
    if (u && undoRec === u && changed.has(u.id)) dropUndo();
  } catch (e) {} finally { watching = false; }
}
setInterval(watch, WATCH_MS);

/* ------------------------------------------------------------------ the card, the strip, Undo, the scanner box */
function show(r, kind) {
  last = r; shownAt = Date.now();
  paint(kind);
  SOUND[kind]();
}
let outT = null;
function paint(flash) {
  const el = $("#res"), r = last;
  clearTimeout(outT);
  if (!r) {                    // no card until something is scanned; a quiet end fades the card away
    const clear = () => { el.className = "res empty"; el.innerHTML = ""; };
    if (flash === "quiet" && !el.classList.contains("empty")) { el.classList.add("out"); outT = setTimeout(() => { if (!last) clear(); }, 520); }
    else clear();
    return;
  }
  let cls = "", body = "", strip = "";
  if (r.k === "down") { cls = "wait"; body = `<div class="pn">#${esc(r.num)}</div><div class="pt">${esc(r.title)}</div><div class="rk dn">${IC.downA}Down</div>`; strip = stripHtml(null); }
  else if (r.k === "up") { cls = "ok"; body = `<div class="ic">${IC.check}</div><div class="pn">#${esc(r.num)}</div><div class="pt">${esc(r.title)}</div><div class="rk">${IC.up}${esc(r.rack)}</div>`; }
  else if (r.k === "undone") { cls = "undone"; body = `<div class="ic">${IC.undoW}</div><div class="msg">Undone</div><div class="code">#${esc(r.num)}</div>`; }
  else if (r.k === "checking" || r.k === "changed") {
    cls = "check";
    body = `<div class="ic">${r.k === "checking" ? IC.spin : IC.info}</div><div class="msg">${r.k === "checking" ? "Checking save\u2026" : 'Saved, then changed since. <span>Scan again if needed.</span>'}</div><div class="code rkc">${esc(r.code)}</div>`;
  } else {
    cls = "bad";
    const msg = { first: "Scan the pallet first", unknown: "Not found", archived: "Archived pallet", offline: "Not saved,<br>scan again", notundone: "Not undone" }[r.k];
    body = `<div class="ic">${IC.x}</div><div class="msg">${msg}</div>${r.code ? `<div class="code${isPlainCode(r.code) ? " rkc" : ""}">${esc(r.code.slice(0, 40))}</div>` : ""}`;
    if (waiting()) strip = stripHtml(pending.num);
  }
  el.className = "res " + cls;
  el.innerHTML = `<div class="rb">${body}</div>${strip}`;
  if (flash) { void el.offsetWidth; el.classList.add({ up: "f-ok", down: "f-wait", bad: "f-bad", un: "f-un", chk: "f-un", quiet: "quiet" }[flash]); }
}
/* the amber strip: "Scan the rack sheet", with a bar that runs down over the minute */
function stripHtml(num) {
  const left = Math.max(0, pending ? WAIT_LIMIT - (Date.now() - pending.at) : 0);
  return `<div class="strip">${num != null ? `<b class="sn">#${esc(num)}</b>` : IC.sheet}<span>Scan the rack sheet</span><i class="tb" style="--f:${Math.min(1, left / WAIT_LIMIT).toFixed(3)};--d:${left}ms"></i></div>`;
}
function renderUndo() {
  const s = $("#uslot"), u = undoRec;
  if (!u) { if (s.firstChild) s.replaceChildren(); return; }
  const left = u.left ?? Math.max(0, u.end - Date.now());
  s.innerHTML = `<button type="button" class="undo${u.left != null ? " held" : ""}" id="undoBtn">${IC.undo}Undo<span class="tm" style="--past:${left - UNDO_MS}ms"></span></button>`;
  $("#undoBtn").onclick = () => { wakeSound(); freeKeys(); undo(); };
}
/* the Barcode scanner box: shows Ready; a handheld code shows in it while it comes in and for a moment after it lands */
let echoT = null;
function boxShow(text, landed) {
  const b = $("#hbox"), v = $("#hv");
  clearTimeout(echoT);
  if (!text) {
    const was = b.classList.contains("got");
    b.classList.remove("got", "back"); v.className = "hv"; v.innerHTML = "<i></i>Ready";
    if (was) { void b.offsetWidth; b.classList.add("back"); }
    return;
  }
  b.classList.remove("back");
  if (!b.classList.contains("got") || landed) { b.classList.remove("got"); void b.offsetWidth; b.classList.add("got"); }
  v.className = "hv code"; v.textContent = text;
  echoT = landed ? setTimeout(() => boxShow(""), 1500) : setTimeout(() => { buf = ""; boxShow(""); }, KEY_PAUSE);
}

/* ------------------------------------------------------------------ handheld scanner
   It types the code and sends Enter. On the Scan screen the whole page takes the keys: there is no field, so no tap is needed,
   nothing tapped last can hold the keys, and the phone's own keyboard never opens. */
let buf = "", keyAt = 0;
const scanShown = () => mode === "app" && tab === "scan";
const buyShown = () => mode === "app" && tab === "buy";
function freeKeys() {
  const a = document.activeElement;
  if (a && a !== document.body) { a.blur(); window.focus(); }          // also when a frame of another tab still holds them
}
document.addEventListener("keydown", e => {
  if (buyShown()) return buyKey(e);
  if (!scanShown()) return;
  wakeSound(); freeKeys();
  if (Date.now() - keyAt > KEY_PAUSE) buf = "";
  if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); const c = buf.trim(); buf = ""; if (c) { boxShow(rackShape(c) || c, true); scan(c); } return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Backspace") { e.preventDefault(); buf = buf.slice(0, -1); }
  else if (e.key === "Escape") buf = "";
  else if (e.key.length === 1) { e.preventDefault(); if (buf.length < 80) buf += e.key; }
  else return;
  keyAt = Date.now();
  boxShow(buf, false);
}, true);
/* On the Buy tab the code goes to the Buy page, never to scan(). The focus stays where it is; keys typed inside the page are its own. */
function buyKey(e) {
  if (Date.now() - keyAt > KEY_PAUSE) buf = "";
  if (e.key === "Enter" || e.key === "Tab") { const c = buf.trim(); buf = ""; if (c) { e.preventDefault(); try { buyPage()?.code(c); } catch (x) { console.warn(x); } } return; }
  if (e.ctrlKey || e.metaKey || e.altKey || (e.key === " " && !buf)) return;
  if (e.key === "Backspace") buf = buf.slice(0, -1);
  else if (e.key === "Escape") buf = "";
  else if (e.key.length === 1) { e.preventDefault(); if (buf.length < 80) buf += e.key; }
  else return;
  keyAt = Date.now();
  clearTimeout(echoT); echoT = setTimeout(() => { buf = ""; }, KEY_PAUSE);
}
document.addEventListener("pointerdown", () => { touchedAt = Date.now(); if (scanShown()) wakeSound(); });
$("#hbox").addEventListener("pointerdown", e => e.preventDefault());   // tapping the box does nothing: no cursor, no keyboard
window.addEventListener("blur", () => setTimeout(() => { if (scanShown()) freeKeys(); }, 0));
setInterval(() => { if (scanShown()) freeKeys(); }, 500);

/* ------------------------------------------------------------------ camera (on the same Scan screen)
   The reader of the other portal pages, kept running. Only what is inside the white corners is read, and only a barcode that lies
   across the middle: a rack sheet has eight barcodes close together. A code counts after two frames in a row show it, and the same
   label is not read again until it has been out of view for 2 seconds. */
let camOn = false, camTicket = 0, camCtl = null, camFrame = "", camSeen = new Map(), hitT = null;
function camButton() {
  const b = $("#camBtn");
  b.classList.toggle("on", camOn);
  b.innerHTML = camOn ? `${IC.close}Close camera` : `${IC.cam}Scan with phone camera`;
  $("#sbody").classList.toggle("cam", camOn);
}
function camStop() {
  camTicket++; camOn = false;
  try { camCtl && camCtl.stop(); } catch (e) {}
  camCtl = null; clearTimeout(hitT); $("#vf").classList.remove("hit"); $("#vmsg").textContent = "";
  camButton();
}
async function camStart() {
  const ticket = ++camTicket;
  camOn = true; camFrame = ""; camSeen = new Map();
  $("#vmsg").textContent = "Starting camera\u2026";
  camButton();
  try {
    const { BrowserMultiFormatReader } = await import("https://esm.sh/@zxing/browser@0.1.5?deps=@zxing/library@0.21.3");
    if (ticket !== camTicket) return;
    // hint 2 = the formats to look for: Code 128, UPC-A, UPC-E, EAN-13, EAN-8 (ZXing's own numbers)
    const reader = new BrowserMultiFormatReader(new Map([[2, [4, 14, 15, 7, 6]]]), { delayBetweenScanAttempts: 80, delayBetweenScanSuccess: 80 });
    aimOnly(reader);
    const ctl = await reader.decodeFromConstraints({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } }, $("#scanVideo"), res => {
      if (ticket === camTicket) camRead(res ? String(res.getText()).trim() : "");
    });
    if (ticket !== camTicket) { ctl.stop(); return; }
    camCtl = ctl; $("#vmsg").textContent = "";
  } catch (e) {
    console.warn(e);
    if (ticket === camTicket) $("#vmsg").textContent = "Camera not available. Use the barcode scanner.";
  }
}
function aimOnly(reader) {
  if (!reader.decodeFromCanvas) return;
  const whole = reader.decodeFromCanvas.bind(reader), cut = document.createElement("canvas"), cx = cut.getContext("2d", { willReadFrequently: true });
  reader.decodeFromCanvas = frame => {
    const v = $("#scanVideo").getBoundingClientRect(), a = $("#aim").getBoundingClientRect();
    const scale = Math.max(v.width / frame.width, v.height / frame.height);        // the picture fills the view (object-fit: cover)
    if (!(scale > 0)) return whole(frame);
    const w = Math.min(frame.width, Math.round(a.width / scale)), h = Math.min(frame.height, Math.round(a.height / scale));
    if (cut.width !== w || cut.height !== h) { cut.width = w; cut.height = h; }
    cx.drawImage(frame, (frame.width - w) / 2, (frame.height - h) / 2, w, h, 0, 0, w, h);
    const res = whole(cut), xs = (res.getResultPoints() || []).filter(Boolean).map(p => p.getX());
    if (xs.length > 1 && !(Math.min(...xs) < w / 2 && Math.max(...xs) > w / 2)) return { getText: () => "" };
    return res;
  };
}
function camRead(text) {       // one frame: the code in it, or "" for none
  const now = Date.now();
  for (const [t, at] of camSeen) if (now - at >= IN_VIEW_MS) camSeen.delete(t);
  const twice = text && text === camFrame;
  camFrame = text;
  if (!text) return;
  if (camSeen.has(text)) { camSeen.set(text, now); return; }
  if (!twice) return;
  camSeen.set(text, now);
  $("#vf").classList.add("hit"); clearTimeout(hitT); hitT = setTimeout(() => $("#vf").classList.remove("hit"), 650);
  scan(text);
}
$("#camBtn").onclick = () => { wakeSound(); freeKeys(); if (camOn) camStop(); else camStart(); };

/* ------------------------------------------------------------------ screens and tabs */
let mode = "", tab = "scan", uid = null, who = "", role = "";
const PAGES = { buy: "phone/index.html?app=buy", pallets: "index.html?app=pallets", packing: "index.html?app=packing", count: "count.html?app=1" };
const frames = {}, places = {};
function frame(name) {
  if (!frames[name]) {
    const f = document.createElement("iframe"), v = read("scg.app.version");
    f.className = "view"; f.id = "v-" + name; f.title = name[0].toUpperCase() + name.slice(1); f.allow = "camera";
    f.src = PAGES[name] + (v ? "&v=" + v : "");
    if (name !== "buy") f.addEventListener("load", () => { try { f.contentDocument.addEventListener("click", pageSignOut, true); } catch (e) {} });
    $("#views").append(f);
    frames[name] = f;
  }
  return frames[name];
}
const buyPage = () => { try { return frames.buy.contentWindow.scgBuy || null; } catch (e) { return null; } };      // what the Buy page offers; null = not there
/* The Owner presses Sign out (#logout) on Pallets or Packing while the Buy page has something not saved: the Buy page asks first. */
function pageSignOut(e) {
  if (role !== "owner" || !e.target.closest?.("#logout")) return;
  try { if (!buyPage()?.signOut()) return; } catch (x) { console.warn(x); return; }
  e.preventDefault(); e.stopImmediatePropagation();
  go("app", "buy");
}
function dropPage(name) { if (frames[name]) { frames[name].remove(); delete frames[name]; places[name] = null; } }
function ownerOnly() {         // the Buy tab and its page exist only for the Owner
  $("#buyTab").hidden = role !== "owner";
  if (role !== "owner") dropPage("buy");
}
/* A browser may forget how far a hidden page was scrolled, so the place is noted when a tab is left and put back when it is opened. */
function leavePage(name) {
  try {
    if (name === "buy") buyPage()?.leave();
    const d = frames[name].contentDocument;
    if (d.querySelector("#scanBox.open")) d.querySelector("#scanCancel").click();      // its camera stops the way its own Cancel does it
    places[name] = [...d.querySelectorAll("*")].filter(e => e.scrollTop || e.scrollLeft).map(e => [e, e.scrollTop, e.scrollLeft]);
    if (d.activeElement && d.activeElement !== d.body) d.activeElement.blur();
  } catch (e) {}
}
function backToPage(name) {
  for (const [e, top, left] of places[name] || []) { e.scrollTop = top; e.scrollLeft = left; }
  places[name] = null;
}
function render() {            // what is on the screen, from mode and tab
  const on = mode === "app" ? tab : mode === "signin" ? "pallets" : mode;
  if (on in PAGES) frame(on);
  for (const v of document.querySelectorAll(".view")) {
    const mine = v.id === "v-" + on;
    v.classList.toggle("on", mine); v.inert = !mine;
  }
  $("#tabs").hidden = mode !== "app";
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
  const green = on === "count";
  $("#sbar").classList.toggle("green", green);
  $('meta[name="theme-color"]').content = green ? "#13332a" : "#17365d";
}
function go(nextMode, nextTab = "scan") {
  const was = mode === "app" ? tab : mode === "signin" ? "pallets" : "", next = nextMode === "app" ? nextTab : nextMode === "signin" ? "pallets" : "";
  if (was === next && mode === nextMode) return;
  if (was !== next && frames[was]) leavePage(was);
  if (next !== "scan" && camOn) camStop();
  mode = nextMode; tab = nextTab;
  render();
  if (was !== next && frames[next]) backToPage(next);
  if (next === "buy") buf = "";
  if (next === "scan") { buf = ""; boxShow(""); paint(null); renderUndo(); renderNotices(); freeKeys(); }
  if (next === "pallets" && mode === "app" && savedSince) { savedSince = false; try { frames.pallets.contentWindow.scgRefresh?.(); } catch (e) {} }
}
document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => {
  wakeSound();
  if (buyShown() && b.dataset.tab === "buy" && !buyPage()) { dropPage("buy"); render(); }      // the page did not load (no connection): a tap on Buy loads it again
  if (mode === "app") go("app", b.dataset.tab);
}));

/* ------------------------------------------------------------------ signing in: once; the sign-in card is the Pallets page's own */
function reset() {             // nothing of one user is left for the next; only the open attempts and notices stay with the phone
  gen++; stopAsking(); queue = []; pending = null; last = null; lost = null; undoRec = null; savedSince = false; uid = null; who = ""; role = "";
  ownerOnly();
  if (camOn) camStop();
  paint(null); renderUndo();
}
function signedOut() {
  const owner = role === "owner";
  reset(); write("scg.app.user", "");
  for (const name of ["packing", "count"]) dropPage(name);
  if (owner) dropPage("pallets");                      // the sign-in card comes from a new page, not from the one with the Owner's pallets
  go("signin");
}
let enterT = null;
async function enter(id) {
  if (uid !== id) { if (uid) signedOut(); uid = id; }
  clearTimeout(enterT);
  const g = gen, known = read("scg.app.role." + id);
  if (known && mode !== "app") open(known);            // known from last time: straight to Scan (the Owner: Buy), also with no connection
  let now;
  try {
    const r = await Promise.race([sb.rpc("get_my_role"), sleep(ASK_MS).then(() => ({ error: true }))]);
    if (r.error) throw r.error;
    now = r.data;
  } catch (e) {
    if (g !== gen) return;
    if (!known) { go("signin"); enterT = setTimeout(() => { if (g === gen) enter(id); }, 5000); }   // the page there says so and retries too
    return;
  }
  if (g !== gen || oldSignInBack()) return;       // the role was asked with the stored sign-in: not with that of the account just signed out
  setRole(id, now);
}
function setRole(id, now) {
  if (role === "owner" && now !== "owner") { role = ""; ownerOnly(); for (const name in PAGES) dropPage(name); }      // no page that was loaded as the Owner is shown again
  write("scg.app.role." + id, now || "");
  if (!now) { go("signin"); return; }      // signed in, no role yet: the page there says so
  if (now !== role) open(now);
}
function open(r) {
  const now = r === "owner" && role !== r && tab === "scan" && !pending && !undoRec && !asking && !working && !queue.length && !buf && !camOn;
  role = r; ownerOnly(); signInKept = !!read(SIGNIN);
  write("scg.app.user", uid);
  who = r === "owner" ? "Owner" : read("scg.warehouse.name." + uid);
  if (who) { if (mode !== "app" || (tab !== "scan" && !frames[tab]) || now) go("app", r === "owner" ? "buy" : "scan"); return; }
  $("#nameBox").value = read("scg.warehouse-count.counter." + uid).slice(0, 40);
  go("name"); $("#nameBox").focus();
}
$("#nameForm").addEventListener("submit", e => {
  e.preventDefault();
  const name = $("#nameBox").value.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!name || mode !== "name") { $("#nameBox").focus(); return; }
  who = name; write("scg.warehouse.name." + uid, name);
  if (!read("scg.warehouse-count.counter." + uid)) write("scg.warehouse-count.counter." + uid, name);     // Count does not ask again
  $("#nameBox").blur(); wakeSound(); go("app");
});
/* ------------------------------------------------------------------ what the Buy page may ask the app
   It gets the access token of the app's own sign-in, never the refresh token: only supabase-js here talks to the sign-in service.
   Each time it asks, the role is asked again too, so an account that is no longer the Owner loses the tab. */
async function buySession(force) {
  const r = force === true ? await sb.auth.refreshSession() : await sb.auth.getSession(), s = r.data && r.data.session;
  if (!s && r.error && r.error.name !== "AuthSessionMissingError") throw new Error("The sign-in could not be renewed. Check the internet connection.");
  recheckRole();
  return s ? { access_token: s.access_token, expires_at: s.expires_at } : null;
}
let rechecking = false, roleAt = 0;
async function recheckRole() {
  if (rechecking || role !== "owner") return;
  rechecking = true; roleAt = Date.now();
  const g = gen, id = uid;
  try {
    const r = await Promise.race([sb.rpc("get_my_role"), sleep(ASK_MS).then(() => ({ error: true }))]);
    if (!r.error && g === gen && role === "owner") setRole(id, r.data);
  } catch (e) {} finally { rechecking = false; }
}
function backInFront() {       // the Owner's app is in front again: is the sign-in still there, and still the Owner's? At most once a minute
  if (document.hidden || role !== "owner") return;
  signInGone();
  if (Date.now() - roleAt >= 60000) recheckRole();
}
for (const n of ["focus", "pageshow", "online"]) window.addEventListener(n, backInFront);
document.addEventListener("visibilitychange", backInFront);
/* A sign-out without an answer removes the stored sign-in by hand, and supabase-js tells nobody. So every window watches it. And a renewal
   that was still under way can store the sign-in again: for 2 minutes that account's sign-in is removed again wherever it turns up, until
   that account signs in anew. The note holds the time and the account's id. Another account's sign-in is left alone and leaves the note. */
const SIGNIN = "sb-" + new URL(SUPABASE_URL).hostname.split(".")[0] + "-auth-token", FORCED = "scg.app.out", FORCED_MS = 120000;
let signInKept = false;       // the sign-in was in the phone's storage when the app opened
function signInGone() { if (uid && signInKept && !read(SIGNIN)) signedOut(); }
window.addEventListener("storage", e => { if (e.key === SIGNIN && !e.newValue || e.key === null) setTimeout(signInGone, 250); });      // after supabase-js's own SIGNED_OUT, if there is one
function forcedId() { try { const o = JSON.parse(read(FORCED)); return Date.now() - o.at < FORCED_MS ? o.id : ""; } catch (e) { return ""; } }
function storedId() { try { return JSON.parse(read(SIGNIN)).user.id; } catch (e) { return ""; } }
function oldSignInBack() {     // looks at what is stored now, not at what a message says
  if (!forcedId() || storedId() !== forcedId()) return false;
  write(SIGNIN, ""); dropPage("pallets"); signedOut(); render();
  return true;
}
async function buySignOut() {
  const id = uid;
  const r = await Promise.race([sb.auth.signOut({ scope: "local" }).catch(e => ({ error: e })), sleep(ASK_MS).then(() => ({ error: true }))]);
  if (r.error) {               // no answer from the sign-in service: this phone is signed out all the same
    write(FORCED, JSON.stringify({ at: Date.now(), id })); write(SIGNIN, "");
  }
  signedOut();
}
Object.defineProperty(window, "scgOwnerApp", { value: Object.freeze({ session: buySession, signOut: buySignOut }) });
sb.auth.onAuthStateChange((event, session) => setTimeout(() => {
  const old = !!session && !!session.user && session.user.id === forcedId();
  if (old && event === "SIGNED_IN" && storedId() === session.user.id) write(FORCED, "");       // signed in anew with the password
  if (event === "SIGNED_OUT") signedOut();
  else if (oldSignInBack() || session && session.user && session.user.id === forcedId()) return;      // the old sign-in, or only its message
  else if (session && session.user && (session.user.id !== uid || (event === "SIGNED_IN" && mode === "signin"))) enter(session.user.id);
}, 0));
(async () => {
  const user = read("scg.app.user");
  // With no connection the sign-in check can take long or fail. A phone that was signed in opens all the same.
  const s = await Promise.race([sb.auth.getSession().catch(e => ({ error: e })), sleep(2500).then(() => ({ error: true }))]);
  if (mode || uid || oldSignInBack()) return;
  const session = s.data && s.data.session;
  if (session) enter(session.user.id);
  else if (s.error && user) enter(user);
  else go("signin");
})();

/* ------------------------------------------------------------------ keeping itself up to date
   No copy of the app is kept on the phone beyond the browser's own short cache. When the files on the site changed, the browser is
   told to fetch them again and the app reloads, but only when nobody is in the middle of something. */
const FILES = ["app.html", "app.js", "app.css", "index.html", "count.html", "count.js", "fba-packing.js"];
let checkedAt = 0, hiddenAt = 0;
async function siteVersion() {
  const tags = await Promise.all(FILES.map(async f => {
    const r = await fetch(f, { method: "HEAD", cache: "no-store" });
    if (!r.ok) throw new Error(f);
    return f + (r.headers.get("etag") || r.headers.get("last-modified") || "");
  }));
  let h = 5381;
  for (const c of tags.join("|")) h = (h * 33 ^ c.charCodeAt(0)) >>> 0;
  return h.toString(36);
}
const AWAY_MS = 600000;
const buyBusy = () => { try { return !!buyPage()?.busy(); } catch (e) { return false; } };
async function checkVersion(away) {      // away = the app was just opened, or was in the background for 10 minutes
  const since = Date.now();
  checkedAt = since;
  try {
    const now = await siteVersion(), had = read("scg.app.version");
    if (now === had) return;
    if (!had) { write("scg.app.version", now); return; }
    const idle = () => away && !pending && !undoRec && !asking && !working && !queue.length && !buf && touchedAt < since && Date.now() - since < 8000 && !document.hidden && mode !== "name" && !buyBusy();
    if (!idle() || Date.now() - Number(sessionStorage.getItem("scg.app.reloaded") || 0) < AWAY_MS) return;
    await Promise.all(FILES.map(f => fetch(f, { cache: "reload" })));
    if (!idle()) return;
    write("scg.app.version", now); sessionStorage.setItem("scg.app.reloaded", Date.now());
    if (read("scg.app.version") === now) location.reload();
  } catch (e) { console.warn(e); }
}
checkVersion(true);

/* ------------------------------------------------------------------ the screen stays on while the app is open */
let lock = null;
async function stayAwake() {
  try { if (!document.hidden && (!lock || lock.released) && navigator.wakeLock) lock = await navigator.wakeLock.request("screen"); } catch (e) {}
}
stayAwake();
document.addEventListener("pointerdown", stayAwake);   // some phones allow it only after a tap
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { hiddenAt = Date.now(); if (camOn) camStop(); return; }
  stayAwake(); tick();
  if (scanShown()) { if (last) paint(null); renderUndo(); freeKeys(); }      // the bars run on from the right place
  watch();
  if (Date.now() - checkedAt >= AWAY_MS) checkVersion(Date.now() - hiddenAt >= AWAY_MS);
});
window.addEventListener("pagehide", () => { if (camOn) camStop(); });
camButton();
