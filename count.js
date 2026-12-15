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
const blankLine = () => ({code:'',casepack:'',cases:'',loose:''});
const newDraft = rack => ({rack,pallet:'',kind:'pallet',mode:'',version:0,lines:[blankLine()],picked:[],unverified:false});
const keyFor = row => row.kind === 'pallet' ? row.pallet : row.id;
const labelFor = row => row.kind === 'pallet' ? 'Pallet ' + row.pallet :
  row.kind === 'empty' ? 'Empty space' : 'Something else';
const barcode = line => line.fnsku ? 'FNSKU ' + line.fnsku : line.upc ? 'UPC ' + line.upc : '';
const lineText = line => '<p>' + esc(line.title || 'Unrecognized product') +
  (barcode(line) ? ' &middot; ' + esc(barcode(line)) : '') +
  (line.casepack != null ? '<br><small class="muted">' + esc(line.casepack) + ' units/case' +
    (line.cases != null ? ' &middot; ' + esc(line.cases) + ' full cases &middot; ' + esc(line.loose) + ' loose units' : '') +
    '</small>' : '') + '</p>';

let page = 'loading', uid, counter = '', audit = null, names = [], completed = [];
let carry = read('rack'), draft = newDraft(carry), entry, changingRack = false, duplicate = false, busy = false;
let stateSerial = 0, searchTimer, searchSerial = 0, catalog = [];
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
      field('Rack location','rack-input',draft.rack,'maxlength="9" autocomplete="off" autocapitalize="none" aria-describedby="rack-hint"') +
      '<p id="rack-hint" class="muted">For example, e1dl &rarr; E-1-D-L or a10al &rarr; A-10-A-L.</p>' +
      '<div class="row">' + button('Done','rack-done','secondary') + button('Cancel','rack-cancel','link') + '</div></section>';
  }
  return '<section class="card rack"><div><span class="muted">Rack location</span><strong>' +
    esc(draft.rack || 'Choose next rack') + '</strong></div>' + button('Change','rack-change','link') + '</section>';
}

function mainView() {
  return '<form class="stack" data-submit="pallet" novalidate>' + heading('Count a pallet') + rackBlock() +
    field('Pallet number','pallet',draft.pallet,'inputmode="numeric" maxlength="10" autocomplete="off" placeholder="Enter pallet number"') +
    '<div class="options">' + button('Mark this space empty','empty','secondary') +
    button('Record something else','other','secondary') + '</div>' +
    submit('Submit pallet number',changingRack || !draft.rack) +
    '<div class="row">' + (draft.rack ? button('Finish this rack','finish','secondary') : '') +
    button('Change name','name','link') + '</div></form>';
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
    return '<section class="card stack" aria-label="Product and quantities">' + scan + quantities +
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
    button('Edit observation','edit','secondary wide') + button('Back to count','main','link wide');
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
  main:mainView, product:productView, space:spaceView, completed:completedView, detail:detailView, name:nameView,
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
  tell();
  render(fieldId);
}

function main() {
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

async function palletStep() {
  const value = draft.pallet.trim();
  if (!/^\d{1,10}$/.test(value) || Number(value) < 1 || Number(value) > 2147483647) {
    tell('Enter the pallet number from the label.',true);
    focus('pallet');
    return;
  }
  const result = await rpc('pallet',{pallet:value});
  if (closed(result)) return;
  if (result.existing) {
    await openEntry(Number(value),true);
    return;
  }
  draft.pallet = Number(value);
  draft.inSnapshot = result.in_snapshot;
  draft.mode = result.in_snapshot ? audit.mode : 'long';
  show('product',draft.mode === 'quick' ? 'search' : undefined);
}

async function openEntry(key, already = false) {
  const data = await rpc('entry',typeof key === 'number' ? {pallet:key} : {id:key});
  if (closed(data)) return;
  if (!data) throw new Error('Could not open this observation. Try again.');
  entry = data;
  duplicate = already;
  show('detail');
}

function edit() {
  draft = {...newDraft(entry.rack),...entry};
  if (entry.kind !== 'pallet') {
    show('space',entry.kind === 'other' ? 'description' : undefined);
  } else {
    if (entry.mode === 'quick') draft.picked = entry.lines.map(line => ({...line,casepack:line.casepack ?? ''}));
    else draft.lines = entry.lines.map(line => ({...line,code:line.fnsku || line.upc}));
    show('product');
  }
}

async function save() {
  const {kind,pallet,id,rack,version,description} = draft;
  const editing = version > 0;
  const payload = {kind,pallet:kind === 'pallet' ? pallet : undefined,id,rack,version,description};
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
      for (const line of draft.lines) {
        const error = !line.code || line.needsScan ? 'Scan a UPC or FNSKU before submitting.' :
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

async function gotScan(text,index) {
  const ticket = scanTicket;
  const observation = draft;
  busy = true;
  try {
    const scan = await rpc('scan',{code:String(text ?? '').trim()});
    if (ticket !== scanTicket || draft !== observation) return;
    if (!scan) { unread(index); return; }
    const previous = draft.lines[index];
    if (previous.code !== scan.code) {
      draft.lines[index] = {...blankLine(),code:scan.code,title:scan.product?.title,
        [scan.type]:scan.code,casepack:whole(scan.product?.casepack,1) ? scan.product.casepack : ''};
    } else previous.needsScan = false;
    render('pack-' + index);
  } catch { if (ticket === scanTicket) unread(index); }
  finally { busy = false; }
}

async function act(action,control) {
  if (busy || scanTarget != null) return;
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
        const result = await rpc('rack',{rack:el('rack-input').value});
        if (closed(result)) break;
        draft.rack = result.rack;
        if (!draft.version) rememberRack(result.rack);
        changingRack = false;
        render(page === 'main' ? 'pallet' : page === 'space' && draft.kind === 'other' ? 'description' : undefined);
        break;
      }
      case 'pallet': await palletStep(); break;
      case 'empty': case 'other':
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
      case 'edit-cancel': show('detail'); break;
      case 'pick': {
        const item = catalog[Number(arg)];
        draft.picked.push({product_id:item.id,title:item.title,casepack:whole(item.casepack,1) ? item.casepack : ''});
        render('search');
        break;
      }
      case 'drop-pick': draft.picked.splice(Number(arg),1); render('search'); break;
      case 'unverified': draft.unverified = !draft.unverified; render(false); break;
      case 'add-line':
        if (draft.lines.length < 200) { draft.lines.push(blankLine()); render(false); }
        break;
      case 'drop-line': draft.lines.splice(Number(arg),1); render(); break;
      case 'scan': startScan(Number(arg),control); break;
    }
  } catch (error) { tell(error.message || 'Try again.',true); }
  finally { busy = false; }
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
  if (event.key === 'Enter' && event.target.id === 'rack-input') {
    event.preventDefault();
    act('rack-done');
  }
  if (event.key === 'Enter' && event.target.id === 'search') event.preventDefault();
});
el('view').addEventListener('input',event => {
  const {id,value} = event.target;
  if (id === 'pallet' || id === 'description') draft[id] = value;
  if (id === 'search') search(value);
  const fieldMatch = /^(quick-pack|pack|cases|loose)-(\d+)$/.exec(id);
  if (fieldMatch) {
    const [,field,index] = fieldMatch;
    const line = field === 'quick-pack' ? draft.picked[index] : draft.lines[index];
    line[field.endsWith('pack') ? 'casepack' : field] = value;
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
