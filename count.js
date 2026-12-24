import {createClient} from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL="https://szgmxhfnajerpoxqutbk.supabase.co";
const SUPABASE_KEY="sb_publishable_VAfTygDeLYFs5GPautNYzw_wawiklS4";
const sb = createClient(SUPABASE_URL,SUPABASE_KEY);

const el = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => (
  {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
));
const button = (label, action, style = 'primary wide', attrs = '') =>
  '<button type="button" class="' + style + '" data-action="' + action + '" ' + attrs + '>' + esc(label) + '</button>';
const field = (label, id, value, attrs = '') =>
  '<label class="field"><span>' + label + '</span><input id="' + id + '" value="' + esc(value) + '" ' + attrs + '></label>';
const heading = label => '<h2 tabindex="-1">' + esc(label) + '</h2>';
const submit = (label, disabled) =>
  '<button type="submit" class="primary wide"' + (disabled ? ' disabled' : '') + '>' + label + '</button>';
const numeric = 'inputmode="numeric" maxlength="9" autocomplete="off"';
const storage = 'scg.warehouse-count.';
const read = key => { try { return localStorage.getItem(storage + key) || ''; } catch { return ''; } };
const write = (key,value) => { try { localStorage.setItem(storage + key,value); } catch {} };
const spaces = ['D-L','C-L','B-L','A-L','D-R','C-R','B-R','A-R'];
const nextRack = rack => {
  const match = /^([A-Z]-[0-9]{1,2}-)([A-D]-[LR])$/.exec(rack);
  if (!match) return rack;
  const next = spaces[spaces.indexOf(match[2]) + 1];
  return next ? match[1] + next : '';
};
const standardRack = rack => /^[A-Z]-[0-9]{1,2}-[A-D]-[LR]$/.test(rack);
const blankLine = () => ({code:'',casepack:'',cases:'',loose:''});
const newDraft = rack => ({draft:crypto.randomUUID(),rack,pallet:'',kind:'pallet',mode:'',version:0,lines:[blankLine()],picked:[],unverified:false});
const keyFor = row => row.kind === 'pallet' ? row.pallet : row.id;
const labelFor = row => row.kind === 'pallet' ? 'Pallet ' + row.pallet :
  row.kind === 'empty' ? 'Empty space' : 'Something else';
const barcode = line => line.fnsku ? 'FNSKU ' + line.fnsku : line.upc ? 'UPC ' + line.upc : '';
const lineText = line => '<p>' + esc(line.title || 'Unrecognized product') +
  (barcode(line) ? ' &middot; ' + esc(barcode(line)) : '') +
  (line.casepack != null ? '<br><small class="muted">' + esc(line.casepack) + ' units/case' +
    (line.cases != null ? ' &middot; ' + esc(line.cases) + ' full cases &middot; ' + esc(line.loose) + ' loose units' : '') +
    '</small>' : '') + '</p>';
const pending = line => line.typed?.trim() && !line.needsScan;

let page = 'loading', uid, counter = '', audit = null, names = [], completed = [];
let newNumber = null;   // the corrected number being typed for a saved pallet
let carry = read('rack'), draft = newDraft(carry), entry, changingRack = false, duplicate = false, busy = false;
let stateSerial = 0, searchTimer, searchSerial = 0, catalog = [];
// Location Only count: the save waiting on a check screen, the rack being checked, the rack staff chose to keep as typed.
let held = null, checking = null, rackCheck = null, keptRack = '', emptyTry = null;
let sent = null;   // Location Only: the pallet draft id last sent, with the number and rack that went under it
const locationOnly = () => audit?.mode === 'location';
const date = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'medium'});

function tell(message = '', failure = false) {
  const box = el('message');
  box.className = 'notice' + (failure ? ' warn' : '');
  box.textContent = message;
}

async function rpc(action, data = {}) {
  const response = await sb.rpc('wc_staff',{p:{action,audit:audit?.id,counter,...data}});
  if (response.error) throw new Error(response.error.message);
  return response.data;
}

function rackBlock() {
  if (changingRack) {
    return '<section class="card rack-edit stack">' +
      field('Rack location','rack-input',draft.rack,'maxlength="' + (locationOnly() ? 20 : 9) + '" autocomplete="off" autocapitalize="none" aria-describedby="rack-hint"') +
      '<p id="rack-hint" class="muted">For example, e1dl &rarr; E-1-D-L or a10al &rarr; A-10-A-L.</p>' +
      '<div class="row">' + button('Done','rack-done','secondary') + button('Cancel','rack-cancel','link') + '</div></section>';
  }
  return '<section class="card rack"><div><span class="muted">Rack location</span><strong>' +
    esc(draft.rack || 'Choose next rack') + '</strong></div>' + button('Change','rack-change','link') + '</section>';
}

function locationView() {
  const off = changingRack || !draft.rack;
  return '<form class="stack" data-submit="pallet" novalidate>' + heading('Location count') +
    '<p class="muted">Rack and pallet number only.</p>' + rackBlock() +
    field('Pallet number','pallet',draft.pallet,'inputmode="numeric" autocomplete="off" placeholder="Enter pallet number"') +
    submit('Save pallet',off) + button('This space is empty','empty','secondary wide',off ? 'disabled' : '') +
    '<div class="row">' + button('Change name','name','link') + '</div></form>';
}

function rackCheckView() {
  return heading('Double-check the rack') + '<p>You entered <strong>' + esc(rackCheck.value.trim().toUpperCase()) +
    '</strong></p><p class="muted">Racks look like E-1-D-L.</p>' +
    button('Edit rack','rack-edit') + button('Keep as entered','rack-keep','secondary wide');
}

function relocateView() {
  return '<form class="stack" data-submit="save" novalidate>' + heading('Edit observation') +
    '<p><strong>Pallet ' + esc(draft.pallet) + '</strong></p>' + rackBlock() + submit('Submit',changingRack || !draft.rack) + cancelForm();
}

function mainView() {
  if (locationOnly()) return locationView();
  return '<form class="stack" data-submit="pallet" novalidate>' + heading('Count a pallet') + rackBlock() +
    field('Pallet number','pallet',draft.pallet,'inputmode="numeric" autocomplete="off" placeholder="Enter pallet number"') +
    '<div class="options">' + button('Mark this space empty','empty','secondary') +
    button('Record something else','other','secondary') + '</div>' +
    submit('Submit pallet number',changingRack || !draft.rack) +
    '<div class="row">' + (draft.rack ? button('Finish this rack','finish','secondary') : '') +
    button('Change name','name','link') + '</div></form>';
}

function checkView() {
  const again = newNumber == null && locationOnly() && checking?.status === 'check' && checking.what === 'again';
  return heading(again ? 'This pallet number is already in the count' : 'Double-check the pallet number') +
    '<p>You entered <strong>' + esc(newNumber ?? draft.pallet) + '</strong></p>' +
    (again ? '<p class="muted">Saved earlier at ' + esc(checking.rack) + ' by ' + esc(checking.counter) + '.</p>' : '') +
    button('Edit number','number-edit') + button('Keep as entered','number-keep','secondary wide');
}

function renumberView() {
  return '<form class="stack" data-submit="renumber" novalidate>' + heading('Change pallet number') +
    '<p>Saved as <strong>Pallet ' + esc(entry.pallet) + '</strong> &middot; ' + esc(entry.rack) + '</p>' +
    field('Correct pallet number','new-number',newNumber,'inputmode="numeric" autocomplete="off" placeholder="Enter pallet number"') +
    '<p class="muted">' + (locationOnly() ? 'The rack stays as saved.' : 'The rack, products and quantities stay as saved.') + '</p>' +
    submit('Submit') + button('Cancel','edit-cancel','link wide') + '</form>';
}

function spaceView() {
  const copy = draft.kind === 'empty' ? '<p>This records only the space shown above.</p>' :
    field('What is in this space?','description',draft.description,'maxlength="120" placeholder="e.g. empty shipping boxes"');
  const label = draft.version ? 'Edit observation' :
    draft.kind === 'empty' ? 'Mark this space empty' : 'Record something else';
  return '<form class="stack" data-submit="save" novalidate>' + heading(label) + rackBlock() + copy +
    submit('Submit',changingRack || !draft.rack) + cancelForm();
}

function cancelForm() {
  return draft.version ? button('Cancel edit','edit-cancel','link wide') :
    button('Back to pallet number','main','link wide');
}

function quickProducts() {
  return field('Find product by name or visible SKU','search','','placeholder="Search the catalog" autocomplete="off"') +
    '<div class="group" id="results"></div>' + draft.picked.map((item,i) =>
      '<div class="card group"><div class="row spread"><strong>' + esc(item.title) + '</strong>' +
      button('Remove','drop-pick:' + i,'link') + '</div>' +
      field('Casepack &middot; units per case (optional)','quick-pack-' + i,item.casepack,numeric) + '</div>').join('') +
    button("Can't identify",'unverified','secondary wide','aria-pressed="' + draft.unverified + '"');
}

function scanProducts() {
  return draft.lines.map((line,i) => {
    const scan = line.code ?
      '<div class="scan-summary"><div><strong>' + esc(line.title || 'Unrecognized product') +
      '</strong><small class="muted">' + esc(barcode(line)) + '</small></div>' +
      button('Scan again','scan:' + i,'link') + '</div>' :
      button('Scan UPC or FNSKU','scan:' + i,'secondary wide');
    const quantities = line.code ?
      field('Casepack &middot; units per case','pack-' + i,line.casepack,numeric) +
      '<div class="cols quantity">' + field('Full cases','cases-' + i,line.cases,numeric) +
      field('Loose units <span class="optional">(optional)</span>','loose-' + i,line.loose,numeric + ' placeholder="0"') +
      '</div>' : '';
    const box = field('UPC or FNSKU','code-' + i,line.typed ?? line.code,
      'autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"');
    return '<section class="card stack" aria-label="Product and quantities">' + box + scan + quantities +
      (draft.lines.length > 1 ? button('Remove product','drop-line:' + i,'link') : '') + '</section>';
  }).join('') + button('Add another product','add-line','secondary wide');
}

function productView() {
  return '<form class="stack" data-submit="save" novalidate>' +
    heading(draft.version ? 'Edit observation' : 'Count products') + '<p><strong>Pallet ' + esc(draft.pallet) +
    '</strong></p>' + rackBlock() +
    (draft.inSnapshot === false ? '<p class="notice">This pallet is not in V3. Scan and count each product on it.</p>' : '') +
    (draft.mode === 'quick' ? quickProducts() : scanProducts()) + submit('Submit',changingRack || !draft.rack) + cancelForm();
}

function completedView() {
  return heading('Completed') + '<p class="muted">' +
    (completed.length ? completed.length + (completed.length === 1 ? ' recorded observation' : ' recorded observations') :
    'Nothing recorded yet.') + '</p>' + completed.map(item =>
      '<button type="button" class="secondary record" data-action="entry:' + esc(keyFor(item)) + '">' +
      esc(labelFor(item)) + '<small>' + esc(item.rack) +
      (item.description ? ' &middot; ' + esc(item.description) : '') + '</small></button>').join('') +
    button('Back to count','main','secondary wide');
}

function detailView() {
  return button('\u2190 Completed list','completed','link') + heading(labelFor(entry)) +
    (duplicate ? '<p class="muted">Already recorded. Edit this observation if it needs a correction.</p>' : '') +
    '<div class="card stack"><strong>' + esc(entry.rack) + '</strong>' +
    (entry.kind === 'pallet' ? entry.lines.map(lineText).join('') +
      (entry.unverified ? '<p>Can&#39;t identify</p>' : '') :
      entry.description ? '<p>' + esc(entry.description) + '</p>' : '') +
    '<p class="muted">' + esc(entry.counter) + ' &middot; ' + esc(date.format(new Date(entry.saved_at))) + '</p></div>' +
    button('Edit observation','edit','secondary wide') +
    (entry.kind === 'pallet' ? button('Change pallet number','renumber-open','secondary wide') : '') + button('Back to count','main','link wide');
}

function nameView() {
  return '<form class="stack" data-submit="set-name" novalidate>' + heading('Choose your name') +
    '<p class="muted">Your name is recorded with each submission.</p>' +
    (names.length ? '<label class="field">Names already used<select id="name-pick"><option value="">Choose a name</option>' +
      names.map(name => '<option>' + esc(name) + '</option>').join('') + '</select></label>' : '') +
    field('Or enter your name','counter-name','','maxlength="60" autocomplete="name"') +
    submit('Continue') + (counter ? button('Cancel','main','link wide') : '') + '</form>';
}

const views = {
  rackcheck:rackCheckView, relocate:relocateView, main:mainView, check:checkView, renumber:renumberView, product:productView, space:spaceView, completed:completedView, detail:detailView, name:nameView,
  loading:() => heading('Opening the shared audit\u2026'),
  closed:() => heading('No count is open') + '<p class="muted">The Owner starts a warehouse count in V3.</p>' +
    button('Check again','refresh','secondary wide'),
  signedOut:() => heading('Sign in to count') + '<a class="primary wide" href="index.html">Open SC Goods Warehouse</a>',
  unavailable:() => heading('Warehouse Count unavailable') + button('Try again','refresh','secondary wide') +
    '<a class="link wide" href="index.html">Back to SC Goods Warehouse</a>'
};

function updateHeader() {
  const link = el('completed-button');
  link.hidden = !audit || !counter || page === 'unavailable';
  link.textContent = 'Completed \u00b7 ' + completed.length;
}

function focus(target) {
  (target ? el(target) : el('view').querySelector('h2'))?.focus();
}

function render(target) {
  el('view').innerHTML = views[page]();
  updateHeader();
  if (target !== false) focus(target);
}

function show(target, fieldId) {
  stopScan(false);
  clearTimeout(searchTimer);
  searchSerial++;
  page = target;
  changingRack = false;
  scanQueue = []; scanReset(); scanCount++;
  tell();
  render(fieldId);
}

function main() {
  newNumber = null;
  draft = newDraft(carry);
  show('main','pallet');
}

async function loadState() {
  const serial = ++stateSerial;
  const data = await rpc('state');
  if (serial !== stateSerial || !uid) return;
  const old = audit?.id;
  audit = data.audit;
  names = data.names;
  const changed = JSON.stringify(completed) !== JSON.stringify(data.completed);
  completed = data.completed;
  if (!audit) {
    if (page !== 'closed') show('closed');
  } else if ((old && old !== audit.id) || ['closed','loading','unavailable'].includes(page)) {
    entry = null;
    if (counter) main(); else show('name','counter-name');
  } else if (page === 'completed' && changed) {
    const active = document.activeElement?.dataset.action;
    render(false);
    [...el('view').querySelectorAll('[data-action]')].find(node => node.dataset.action === active)?.focus();
  } else updateHeader();
}

async function connect() {
  const {data,error} = await sb.auth.getSession();
  if (error) throw error;
  if (!data.session) {
    stateSerial++; uid = null; audit = null; counter = ''; completed = []; entry = null;
    show('signedOut');
    return;
  }
  const next = data.session.user.id;
  if (uid !== next) {
    uid = next; counter = read('counter.' + uid); audit = null; completed = []; entry = null;
    show('loading');
  }
  await loadState();
}

function rememberRack(rack) {
  carry = rack;
  write('rack',rack);
}

function closed(result) {
  if (result?.status !== 'closed') return false;
  audit = null;
  show('closed');
  return true;
}

function palletNumber(typed, box) {
  const value = String(typed ?? '').trim();
  if (/^\d{1,10}$/.test(value) && Number(value) >= 1 && Number(value) <= 2147483647) return value;
  tell('Enter the pallet number from the label.',true);
  focus(box);
}

async function palletStep() {
  const value = palletNumber(draft.pallet,'pallet');
  if (!value) return;
  const result = await rpc('pallet',{pallet:value,rack:draft.rack});
  if (closed(result)) return;
  draft.pallet = Number(value);
  draft.found = result;
  if (result.check) show('check'); else await openPallet();
}

async function openPallet() {
  const result = draft.found;
  if (result.existing) {
    await openEntry(draft.pallet,true);
    return;
  }
  draft.inSnapshot = result.in_snapshot;
  draft.mode = result.in_snapshot ? audit.mode : 'long';
  show('product',draft.mode === 'quick' ? 'search' : undefined);
  scanQueue = draft.queued || [];
  draft.queued = [];
}

async function openEntry(key, already = false) {
  const data = await rpc('entry',typeof key === 'number' ? {pallet:key} : {id:key});
  if (closed(data)) return;
  if (!data) throw new Error('This entry is no longer in the count.');
  entry = data;
  newNumber = null;
  duplicate = already;
  show('detail');
}

// Location Only: one call saves; the database answers with a check when the entry looks like a typing mistake.
async function saveLocation(payload) {
  const {kind,pallet,id,rack,version} = payload, editing = version > 0;
  // A draft id stands for one number at one rack: sending it again is only for a lost answer.
  if (kind === 'pallet') {
    const what = pallet + ' ' + rack;
    if (sent?.draft === payload.draft && sent.what !== what) payload.draft = draft.draft = crypto.randomUUID();
    sent = {draft:payload.draft,what};
  }
  held = payload;
  let result;
  try { result = await rpc('save',payload); }
  catch { tell('Save failed. Try again.',true); return; }
  if (closed(result)) return;
  if (result.status === 'check') {
    if (result.what === 'rack') {
      rackCheck = {value:rack,from:editing ? kind === 'pallet' ? 'relocate' : 'space' : 'main',save:payload};
      show('rackcheck');
    } else {
      checking = result;
      newNumber = null;
      show('check');
    }
    return;
  }
  // A new Empty "already there" under this phone's own id: an earlier try saved it and its answer was lost.
  const own = result.status === 'existing' && kind === 'empty' && !editing;
  if (result.status === 'existing' && !own) {
    await openEntry(kind === 'pallet' ? pallet : id,!editing && kind === 'pallet');
    if (editing) tell('Save failed. Open Edit observation to try again.',true);
    return;
  }
  if (result.status === 'corrected') {
    emptyTry = null;
    main();
    tell('This was already saved, then corrected. Check the Completed list.',true);
    loadState().catch(() => {});
    return;
  }
  if (result.status !== 'saved' && !own) { tell('Save failed. Try again.',true); return; }
  if (kind === 'empty') emptyTry = null;
  if (editing) {
    try { await openEntry(kind === 'pallet' ? pallet : id); }
    catch { main(); }
    tell('Saved');
  } else {
    rememberRack(standardRack(rack) ? nextRack(rack) : '');
    main();
    tell(kind === 'pallet' ? 'Saved: pallet ' + pallet + ' at ' + rack : 'Saved: ' + rack + ' is empty');
  }
  loadState().catch(() => {});
}

async function saveLocationPallet() {
  const value = palletNumber(draft.pallet,'pallet');
  if (!value || !draft.rack) return;
  draft.pallet = Number(value);
  await saveLocation({kind:'pallet',pallet:draft.pallet,rack:draft.rack,draft:draft.draft,version:0,keep_rack:draft.rack === keptRack});
}

async function saveEmpty() {
  if (changingRack || !draft.rack) return;
  // The same id goes again after a lost answer, so one Empty is never recorded twice.
  if (emptyTry?.rack !== draft.rack) emptyTry = {rack:draft.rack,id:crypto.randomUUID()};
  await saveLocation({kind:'empty',id:emptyTry.id,rack:draft.rack,version:0,keep_rack:draft.rack === keptRack});
}

async function locationRack() {
  const value = el('rack-input').value;
  const result = await rpc('rack',{rack:value,keep:false});
  if (closed(result)) return;
  if (result.status === 'check') {
    rackCheck = {value,from:page};
    show('rackcheck');
    return;
  }
  useRack(result,page);
}

function useRack(result,from) {
  draft.rack = result.rack;
  if (result.odd) keptRack = result.rack;
  if (!draft.version) rememberRack(result.rack);
  show(from,from === 'main' ? 'pallet' : undefined);
}

async function keepRack() {
  const {value,from,save:payload} = rackCheck;
  if (payload) {
    keptRack = payload.rack;
    await saveLocation({...payload,keep_rack:true});
    return;
  }
  const result = await rpc('rack',{rack:value,keep:true});
  if (!closed(result)) useRack({...result,odd:true},from);
}

function editRack() {
  const {value,from} = rackCheck;
  show(from);
  changingRack = true;
  render('rack-input');
  el('rack-input').value = value;
}

function edit() {
  draft = {...newDraft(entry.rack),...entry};
  if (locationOnly()) {
    keptRack = entry.rack;   // accepted when it was saved
    if (entry.kind === 'pallet') { show('relocate'); return; }
  }
  if (entry.kind !== 'pallet') {
    show('space',entry.kind === 'other' ? 'description' : undefined);
  } else {
    if (entry.mode === 'quick') draft.picked = entry.lines.map(line => ({...line,casepack:line.casepack ?? ''}));
    else draft.lines = entry.lines.map(line => ({...line,code:line.fnsku || line.upc}));
    show('product');
  }
}

async function renumber(confirmed = false) {
  const value = palletNumber(newNumber,'new-number');
  if (!value) return;
  const to = Number(value);
  if (to === entry.pallet) {
    tell('Pallet ' + to + ' is already the saved number.',true);
    return;
  }
  let result;
  try { result = await rpc('renumber',{pallet:entry.pallet,saved_at:entry.saved_at,to:value,confirmed}); }
  catch { tell('Save failed. Try again.',true); return; }
  if (closed(result)) return;
  if (result.status === 'check') { newNumber = to; show('check'); return; }
  if (result.status === 'taken') {
    if (page !== 'renumber') show('renumber','new-number');
    tell('Pallet ' + to + ' is already in this count.',true);
    return;
  }
  if (result.status === 'saved') {
    try { await openEntry(to); } catch { main(); }
    tell('Saved');
    loadState().catch(() => {});
    return;
  }
  await openEntry(entry.pallet);   // changed on another phone: show what is saved now
  tell('Save failed. Open Change pallet number to try again.',true);
}

async function save() {
  const {kind,pallet,id,rack,version,description} = draft;
  const editing = version > 0;
  const payload = {kind,pallet:kind === 'pallet' ? pallet : undefined,draft:kind === 'pallet' ? draft.draft : undefined,id,rack,version,description};
  if (locationOnly()) { await saveLocation({...payload,keep_rack:rack === keptRack}); return; }
  if (kind === 'pallet') {
    if (draft.mode === 'quick') {
      if (!draft.picked.length && !draft.unverified) {
        tell('Pick a product or select Can\u2019t identify.',true);
        return;
      }
      payload.lines = draft.picked.map(({product_id,casepack}) => ({product_id,casepack}));
      if (payload.lines.some(line => line.casepack !== '' && !whole(line.casepack,1))) {
        tell('Enter a positive whole casepack.',true);
        return;
      }
      payload.unverified = draft.unverified;
    } else {
      if (await lookupPending()) return;
      for (const line of draft.lines) {
        const error = !line.code || line.needsScan || line.typed != null ? 'Scan a UPC or FNSKU before submitting.' :
          !whole(line.casepack,1) ? 'Enter a positive whole casepack.' :
          !whole(line.cases) ? 'Enter the full cases you counted.' :
          line.loose && !whole(line.loose) ? 'Enter loose units as a whole number.' : '';
        if (error) { tell(error,true); return; }
      }
      payload.lines = draft.lines.map(({code,casepack,cases,loose}) => ({code,casepack,cases,loose}));
    }
  } else if (kind === 'other' && !description?.trim()) {
    tell('Enter a short description of what is in this space.',true);
    focus('description');
    return;
  }
  let result;
  try { result = await rpc('save',payload); }
  catch { tell('Save failed. Try again.',true); return; }
  if (closed(result)) return;
  if (result.status === 'existing') {
    await openEntry(kind === 'pallet' ? pallet : id,!editing && kind === 'pallet');
    if (editing) tell('Save failed. Open Edit observation to try again.',true);
    return;
  }
  if (result.status === 'corrected') {   // this form was saved before its answer got lost, then corrected elsewhere
    main();
    tell('This was already saved, then corrected. Check the Completed list.',true);
    loadState().catch(() => {});
    return;
  }
  if (result.status !== 'saved') { tell('Save failed. Try again.',true); return; }
  if (editing) {
    try { await openEntry(kind === 'pallet' ? pallet : id); }
    catch { main(); }
  } else {
    rememberRack(nextRack(rack));
    main();
  }
  tell('Saved');
  loadState().catch(() => {});
}

function whole(value, minimum = 0) {
  return /^\d{1,9}$/.test(String(value ?? '')) && Number(value) >= minimum;
}

function search(query) {
  clearTimeout(searchTimer);
  const ticket = ++searchSerial;
  catalog = [];
  const box = el('results');
  box.replaceChildren();
  if (!query.trim()) return;
  searchTimer = setTimeout(async () => {
    try {
      const matches = await rpc('catalog',{query});
      if (ticket !== searchSerial || el('results') !== box) return;
      catalog = matches.filter(item => !draft.picked.some(pick => pick.product_id === item.id));
      box.innerHTML = catalog.length ? catalog.map((item,i) =>
        '<button type="button" class="product" data-action="pick:' + i + '">' + esc(item.title) +
        (item.item_number ? '<small>' + esc(item.item_number) + '</small>' : '') + '</button>').join('') :
        '<p class="muted">No products found.</p>';
    } catch { if (ticket === searchSerial) tell('Could not load products. Try again.',true); }
  },220);
}

// Same camera lifecycle and pinned ZXing reader as the regular warehouse portal.
let scanCtl = null, scanTarget, scanTicket = 0, scanReturnFocus;
const SCAN = 8, PAUSE = 250;   // a handheld scan is 8+ keys, each within 250 ms of the last; nobody types that into a quantity
let scanKeys = '', scanAt = 0, scanFrom = 0, scanHeld = [], scanQueue = [], scanGaps = [], scanCount = 0;
let scanTrust = false, handActed = false, asking = '';
const scanning = () => scanKeys.length > 0 && performance.now() - scanAt < PAUSE;
const scanReset = () => { scanKeys = ''; scanHeld = []; scanGaps = []; };
async function startScan(target, control) {
  const ticket = ++scanTicket;
  scanTarget = target;
  scanReturnFocus = control;
  el('scanMsg').textContent = 'Starting camera\u2026';
  el('scanBox').classList.add('open');
  el('scanCancel').focus();
  el('view').inert = true;
  el('completed-button').inert = true;
  try {
    const {BrowserMultiFormatReader} = await import("https://esm.sh/@zxing/browser@0.1.5?deps=@zxing/library@0.21.3");
    if (ticket !== scanTicket) return;
    const reader = new BrowserMultiFormatReader();
    const ctl = await reader.decodeFromConstraints({video:{facingMode:{ideal:'environment'}}},el('scanVideo'),(res,err,c) => {
      if (!res || ticket !== scanTicket) return;
      c.stop();
      scanCtl = null;
      stopScan();
      gotScan(res.getText(),target);
    });
    if (ticket !== scanTicket) { ctl.stop(); return; }
    scanCtl = ctl;
    el('scanMsg').textContent = 'Point the camera at the barcode';
  } catch {
    if (ticket !== scanTicket) return;
    stopScan();
    unread(target);
  }
}

function unread(index) {
  draft.lines[index].needsScan = true;
  tell('Barcode did not read. Scan again.',true);
}

function stopScan(restoreFocus = true) {
  scanTicket++;
  try { scanCtl?.stop(); } catch {}
  scanCtl = null;
  scanTarget = null;
  el('scanBox').classList.remove('open');
  el('view').inert = false;
  el('completed-button').inert = false;
  if (restoreFocus) scanReturnFocus?.focus();
  scanReturnFocus = null;
}

async function gotScan(text,index,typed) {
  const ticket = scanTicket;
  const observation = draft;
  const previous = draft.lines[index];
  const before = previous.typed;
  const stale = () => ticket !== scanTicket || draft !== observation || previous.typed !== before;
  if (typed) previous.fresh = {};
  asking = String(text ?? '');
  busy = true;
  try {
    const scan = await rpc('scan',{code:String(text ?? '').trim()});
    while (scanning()) await new Promise(done => setTimeout(done,50));   // let a scan in progress finish
    if (stale()) return;
    if (!scan) {
      unread(index);
      if (typed && document.activeElement?.id === 'code-' + index) document.activeElement.select();
      return;
    }
    if (previous.code !== scan.code) {
      draft.lines[index] = {...blankLine(),code:scan.code,title:scan.product?.title,
        [scan.type]:scan.code,casepack:whole(scan.product?.casepack,1) ? scan.product.casepack : '',...(typed && previous.fresh)};
    } else { previous.needsScan = false; previous.typed = null; }
    const active = document.activeElement;
    const keep = typed && active?.tagName === 'INPUT' && active.id !== 'code-' + index && active;
    renderKeep('pack-' + index,keep);
  } catch {
    if (stale()) return;
    if (!typed) unread(index);
    else {
      tell('Could not look up the code. Try again.',true);
      if (document.activeElement?.id === 'code-' + index) document.activeElement.select();
    }
  }
  finally { busy = false; asking = ''; setTimeout(scanNext); }
}

function renderKeep(target, keep) {   // render, then put the cursor and selection back where staff were
  render(keep ? keep.id : target);
  if (keep) el(keep.id)?.setSelectionRange(keep.selectionStart,keep.selectionEnd);
}

async function lookupPending() {
  const first = draft.lines.findIndex(pending);
  if (first < 0) return false;
  await gotScan(draft.lines[first].typed,first,true);
  return true;
}

function typedScan(box) {
  const match = /^code-(\d+)$/.exec(box.id);
  const line = match && draft.lines[match[1]];
  if (line && !busy && page === 'product' && !changingRack && pending(line)) {
    tell();
    gotScan(line.typed,Number(match[1]),true);
  }
}

function scanUndo() {   // put each box the scan touched back as it was
  for (const {box,value,start,end,line,name,old,bad,fresh} of scanHeld) {
    box.value = value;
    box.setSelectionRange(start,end);
    line[name] = old;
    if (name === 'typed') line.needsScan = bad;
    if (line.fresh) name in fresh ? line.fresh[name] = fresh[name] : delete line.fresh[name];
  }
}

function scanWipe() {   // keys of hand and scanner cannot be told apart: blank every number box the run touched
  for (const {box,line,name} of scanHeld) if (name !== 'typed') {
    const blank = name === 'loose' ? '?' : '';   // '?' blocks Submit; an empty loose count would save as 0
    box.value = line[name] = blank;
    if (line.fresh) line.fresh[name] = blank;
  }
}

function scanKey(event) {   // true when the key was used up here
  const box = event.target, key = event.key, now = event.timeStamp;
  const slot = /^(quick-pack|pack|cases|loose)-(\d+)$/.exec(box.id) || busy && /^(code)-(\d+)$/.exec(box.id);
  const number = slot && slot[1] !== 'code';
  if (page !== 'product' || !slot || key === 'Shift' || key === 'CapsLock') return false;
  if (number) handActed = true;
  if (now - scanAt > PAUSE) scanReset();
  if (key === 'Enter') {
    const code = scanKeys.length >= SCAN && scanKeys;
    const gaps = [...scanGaps].sort((a,b) => a - b), top = gaps[gaps.length - 1];
    // uneven: a long gap (hand typing may be mixed in) or more than one box touched (a scanner never changes boxes)
    const uneven = code && (scanHeld.length > 1 || top > 100 && top > 3 * gaps[gaps.length >> 1]);
    if (uneven) scanWipe();
    scanReset();
    if (code) {
      handActed = false;
      if (draft.mode !== 'quick') { scanQueue.push({code,bad:uneven}); scanNext(); }
    }
    if (code || number) event.preventDefault();
    return Boolean(code || number);
  }
  if (key.length !== 1 || event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
    scanReset();
    return false;
  }
  if (!scanKeys) {
    scanFrom = now;
    scanTrust = !number && box.value !== '' && box.selectionStart === box.selectionEnd && box.value === asking;
  } else scanGaps.push(now - scanAt);
  scanKeys += key;
  scanAt = now;
  if (!number && !scanTrust && scanKeys.length >= SCAN && now - scanFrom > 60 * scanKeys.length) {   // slow: hand typing in the code box
    scanReset();
    return false;
  }
  if (!scanHeld.some(held => held.box === box)) {
    const line = (slot[1] === 'quick-pack' ? draft.picked : draft.lines)[slot[2]];
    const name = number ? slot[1].endsWith('pack') ? 'casepack' : slot[1] : 'typed';
    scanHeld.push({box,value:box.value,start:box.selectionStart,end:box.selectionEnd,
      line,name,old:line[name],bad:line.needsScan,fresh:{...line.fresh}});
  }
  if (scanKeys.length < SCAN) return false;
  if (scanKeys.length === SCAN) scanCount++;
  event.preventDefault();
  scanUndo();
  return true;
}

function scanNext() {   // next queued scan becomes the next product line
  if (busy || changingRack || !scanQueue.length) return;
  if (page !== 'product' || draft.mode === 'quick') return;
  if (scanning()) { setTimeout(scanNext,50); return; }
  let index = draft.lines.findIndex(line => !line.code && !line.typed?.trim());
  if (index < 0) {
    if (draft.lines.length >= 200) { scanQueue = []; return; }
    index = draft.lines.push(blankLine()) - 1;
  }
  const {code,bad} = scanQueue.shift();
  draft.lines[index].typed = code;
  draft.lines[index].needsScan = false;
  const active = document.activeElement;
  const keep = handActed && active?.tagName === 'INPUT' && active;
  renderKeep('code-' + index,keep);
  const box = el('code-' + index);
  if (!keep) box.setSelectionRange(code.length,code.length);   // Safari selects all on focus; the next scan would look like a correction
  if (!bad) typedScan(box);
  else {   // uneven scan: no lookup, a rescan replaces it
    unread(index);
    if (!keep) box.select();
  }
}

async function act(action,control) {
  if (busy || scanTarget != null) return;
  if (scanning()) {   // wait out a run; dropped if a scan is confirmed or the page changes meanwhile
    const seen = scanCount;
    setTimeout(() => scanCount === seen && act(action,control),50);
    return;
  }
  const [verb,arg] = action.split(':');
  stateSerial++;
  busy = true;
  tell();
  try {
    switch (verb) {
      case 'refresh': await connect(); break;
      case 'main': main(); break;
      case 'name': show('name','counter-name'); break;
      case 'set-name': {
        const name = el('counter-name').value.trim() || el('name-pick')?.value || '';
        const data = await rpc('name',{counter:name});
        if (closed(data)) break;
        counter = data.name;
        write('counter.' + uid,counter);
        if (!names.includes(counter)) names = [...names,counter].sort((a,b) => a.localeCompare(b));
        main();
        break;
      }
      case 'rack-change': changingRack = true; render('rack-input'); break;
      case 'rack-cancel': changingRack = false; render(page === 'main' ? 'pallet' : undefined); break;
      case 'rack-done': {
        if (locationOnly()) { await locationRack(); break; }
        const counting = page === 'product' && !draft.version;
        const result = await rpc('rack',{rack:el('rack-input').value,pallet:counting ? String(draft.pallet) : undefined});
        if (closed(result)) break;
        const moved = draft.rack !== result.rack;
        draft.rack = result.rack;
        if (!draft.version) rememberRack(result.rack);
        changingRack = false;
        if (counting && moved && result.check) {
          draft.queued = scanQueue;   // scanned while the rack was open; they wait for the product form
          show('check');
          break;
        }
        render(page === 'main' ? 'pallet' : page === 'space' && draft.kind === 'other' ? 'description' : undefined);
        break;
      }
      case 'pallet': if (locationOnly()) await saveLocationPallet(); else await palletStep(); break;
      case 'rack-edit': editRack(); break;
      case 'rack-keep': await keepRack(); break;
      case 'number-edit': if (newNumber != null) show('renumber','new-number'); else show('main','pallet'); break;
      case 'number-keep':
        if (newNumber != null) await renumber(true);
        else if (locationOnly()) {
          // The first Keep is a new request; pressing it again after a lost answer is that same request.
          if (!held.confirmed) draft.draft = crypto.randomUUID();
          await saveLocation({...held,draft:draft.draft,confirmed:true});
        }
        else await openPallet();
        break;
      case 'renumber-open': newNumber = ''; show('renumber','new-number'); break;
      case 'renumber': await renumber(); break;
      case 'empty': case 'other':
        if (locationOnly()) { await saveEmpty(); break; }
        draft = {...newDraft(carry),kind:verb,id:crypto.randomUUID(),description:''};
        show('space',verb === 'other' ? 'description' : undefined);
        break;
      case 'finish': {
        const result = await rpc('finish',{rack:draft.rack});
        if (!closed(result)) { main(); tell('Saved'); }
        break;
      }
      case 'save': await save(); break;
      case 'completed': await loadState(); if (audit) show('completed'); break;
      case 'entry': await openEntry(/^\d+$/.test(arg) ? Number(arg) : arg); break;
      case 'edit': edit(); break;
      case 'edit-cancel': newNumber = null; show('detail'); break;
      case 'pick': {
        const item = catalog[Number(arg)];
        draft.picked.push({product_id:item.id,title:item.title,casepack:whole(item.casepack,1) ? item.casepack : ''});
        render('search');
        break;
      }
      case 'drop-pick': draft.picked.splice(Number(arg),1); render('search'); break;
      case 'unverified': draft.unverified = !draft.unverified; render(false); break;
      case 'add-line':
        if (draft.lines.length < 200) { draft.lines.push(blankLine()); render(false); await lookupPending(); }
        break;
      case 'drop-line': draft.lines.splice(Number(arg),1); render(); break;
      case 'scan': startScan(Number(arg),control); break;
    }
  } catch (error) { tell(error.message || 'Try again.',true); }
  finally { busy = false; setTimeout(scanNext); }
}

el('scanCancel').onclick = () => stopScan();
document.addEventListener('keydown',event => {
  if (event.key === 'Escape' && scanTarget != null) { event.preventDefault(); stopScan(); }
});
document.addEventListener('click',event => {
  const control = event.target.closest('[data-action]');
  if (control) act(control.dataset.action,control);
});
el('view').addEventListener('submit',event => {
  event.preventDefault();
  act(changingRack ? 'rack-done' : event.target.dataset.submit);
});
el('view').addEventListener('keydown',event => {
  if (scanKey(event)) return;
  if (event.key === 'Enter' && event.target.id === 'rack-input') {
    event.preventDefault();
    act('rack-done');
  }
  if (event.key === 'Enter' && event.target.id === 'search') event.preventDefault();
  if (event.key === 'Enter' && event.target.id.startsWith('code-')) { event.preventDefault(); typedScan(event.target); }
});
el('view').addEventListener('focusout',event => typedScan(event.target));
document.addEventListener('mousedown',event => {
  const id = document.activeElement?.id ?? '';
  if (event.target.tagName === 'INPUT') handActed = true;
  if ((id.startsWith('code-') || scanning() && /^(quick-pack|pack|cases|loose)-/.test(id)) && event.target.closest('button')) event.preventDefault();
});
el('view').addEventListener('input',event => {
  const {id,value} = event.target;
  if (id === 'pallet' || id === 'description') draft[id] = value;
  if (id === 'new-number') newNumber = value;
  if (id === 'search') search(value);
  const fieldMatch = /^(quick-pack|pack|cases|loose|code)-(\d+)$/.exec(id);
  if (fieldMatch) {
    const [,field,index] = fieldMatch;
    const line = field === 'quick-pack' ? draft.picked[index] : draft.lines[index];
    if (field === 'code') { line.typed = value; line.needsScan = false; }
    else {
      const name = field.endsWith('pack') ? 'casepack' : field;
      line[name] = value;
      if (line.fresh) line.fresh[name] = value;
    }
  }
});

function reconnect() {
  connect().catch(error => { show('unavailable'); tell(error.message,true); });
}
render();
reconnect();
sb.auth.onAuthStateChange((event,session) => {
  if (event === 'SIGNED_OUT' || event === 'SIGNED_IN' || (uid && session?.user.id && uid !== session.user.id)) {
    setTimeout(reconnect,0);
  }
});
document.addEventListener('visibilitychange',() => {
  if (document.hidden) {
    if (scanTarget != null) stopScan(false);
  } else if (!busy) reconnect();
});
window.addEventListener('pagehide',() => stopScan(false));
setInterval(() => {
  if (!document.hidden && !busy && uid) loadState().catch(() => {});
},4500);
