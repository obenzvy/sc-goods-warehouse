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
const tag = (label, color = '') => '<span class="tag ' + color + '">' + esc(label) + '</span>';
const field = (label, id, value, attrs = '') =>
  '<label class="field">' + esc(label) + '<input id="' + id + '" value="' + esc(value) + '" ' + attrs + '></label>';
const emptyLine = () => ({upc:'', casepack:'', cases:'', loose:'', autoPack:false});
const newDraft = rack => ({rack, pallet:'', version:0, mode:'', picked:[], lines:[emptyLine()], unverified:false});
const date = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'medium'});
const time = iso => iso ? '<time datetime="' + esc(iso) + '">' + esc(date.format(new Date(iso))) + '</time>' : '';
const modeLabel = mode => mode === 'long' ? 'Long count' : 'Quick count';
const storage = 'scg.warehouse-count.';
const read = key => { try { return localStorage.getItem(storage + key) || ''; } catch { return ''; } };
const write = (key,value) => { try { localStorage.setItem(storage + key,value); } catch {} };
const warning = el('warning');
let page = 'loading', uid, counter = '', audit = null, names = [], completed = [];
let carry = read('rack'), draft = newDraft(carry), entry, reference, pending, busy = false;
let searchTimer, searchSerial = 0, stateSerial = 0, catalog = [];

function tell(message = '', failure = false) {
  const box = warning.open ? el('warning-error') : el('message');
  box.className = 'notice' + (failure ? ' warn' : '');
  box.textContent = message;
}
async function rpc(action, data = {}) {
  const response = await sb.rpc('wc_staff',{p:{action,audit:audit?.id,counter,...data}});
  if (response.error) throw new Error(response.error.message);
  return response.data;
}
const lineText = (line, detailed) => {
  const name = line.title || (line.upc ? 'Unrecognized product' : 'Product');
  const description = detailed && line.upc ? name + ' · UPC ' + line.upc : name;
  const qty = detailed && line.cases != null
    ? [line.casepack + ' units/case',line.cases + ' full cases',line.loose + ' loose'].join(' · ')
    : line.casepack != null ? line.casepack + ' units/case' : '';
  return '<p>' + esc(description) + (qty ? '<br><small class="muted">' + esc(qty) + '</small>' : '') + '</p>';
};
function status(row) {
  const decisions = [row.rack_decision,row.product_decision];
  if (!decisions.includes('review') && !decisions.includes('override') && (findings(row).length || row.long_required)) {
    return tag('Flagged for review','amber');
  }
  if (!decisions.includes('review') && !decisions.includes('override')) return tag('Match');
  return (decisions.includes('review') ? tag('Flagged for review','amber') : '') +
         (decisions.includes('override') ? tag('Override recorded','amber') : '');
}
function findings(row) {
  return [row.location_result,row.product_result,row.record_error && 'EXISTING RECORD ERROR']
    .filter((result,index,items) => result && result !== 'MATCH' && items.indexOf(result) === index)
    .map(result => result === 'NOT COUNTED' ? 'Not counted' : result);
}
function comparison(floor, expected) {
  return '<section class="card comparison"><dl class="cols"><div><dt>Observed on floor</dt><dd>' +
    floor + '</dd></div><div><dt>V3 snapshot</dt><dd>' + expected + '</dd></div></dl></section>';
}
function openWarning(title, floor, expected, onDecision, rackWarning = false) {
  pending = onDecision;
  warning.innerHTML = '<div class="stack"><div class="warn-head"><div><div class="eyebrow">Count warning · Pallet ' +
    esc(draft.pallet) + '</div><h2 id="warning-title" tabindex="-1">' + esc(title) + '</h2></div>' +
    button('×','dismiss','secondary warn-close','aria-label="Close warning and return to editing"') +
    '</div><p class="muted" id="warning-intro">Recheck the floor observation against the fixed V3 snapshot. This does not change V3.</p>' +
    comparison(floor,expected) +
    '<div class="notice warn">' + (rackWarning ? 'Rack discrepancy saved to Completed. ' : 'Count saved to Completed. ') +
    '<strong>Submit</strong> flags it for review. <strong>Override</strong> records who accepted the discrepancy and when.</div>' +
    '<p class="notice warn" id="warning-error" role="status"></p><div class="actions">' +
    button('Submit','review','primary') + button('Override','override','secondary') + '</div></div>';
  warning.showModal();
  el('warning-title').focus();
}
function closeWarning() {
  pending = null;
  if (warning.open) warning.close();
  warning.replaceChildren();
}
warning.addEventListener('cancel',event => { event.preventDefault(); if (!busy) closeWarning(); });

function context(title,mode) {
  return '<div class="tags">' + tag(modeLabel(mode)) + tag('Rack ' + draft.rack,'neutral') +
    (draft.version ? tag('Existing entry','neutral') : '') + '</div><div><h2>' + title +
    '</h2><p class="muted">Pallet ' + esc(draft.pallet) + '</p></div>';
}
function rackScreen() {
  return '<div class="tags">' + tag(modeLabel(draft.mode || audit.mode)) + tag(counter,'neutral') +
    '</div><h2>' + (draft.editing ? 'Edit pallet ' + esc(draft.pallet) : 'Count a pallet') + '</h2>' +
    (draft.version ? '<div class="notice">This edit will add a revision to the same Completed entry.</div>' : '') +
    '<div class="group">' + field('Actual rack','rack',draft.rack,
      'maxlength="9" autocomplete="off" autocapitalize="characters" placeholder="E-1-D-L" aria-describedby="rack-hint"') +
    '<p class="muted" id="rack-hint">Enter the full printed label, e.g. <strong>E-1-D-L</strong> or <strong>E-1-D-R</strong>. Rack carries forward until you change it.</p>' +
    field('Pallet number','pallet',draft.pallet,'inputmode="numeric" maxlength="10" autocomplete="off"' + (draft.version ? ' readonly' : '')) +
    '</div>' + button(draft.editing ? 'Continue to observed products' : 'Check pallet & rack','check') +
    '<div class="actions">' + (draft.editing ? button('Cancel edit','cancel-edit','secondary') :
      draft.version ? button('Next pallet','next','secondary') :
        button('Finish this rack','finish','secondary') + button('Change name','name','link')) + '</div>';
}
function quickScreen() {
  return context('What’s on this pallet?','quick') +
    '<div class="notice">Record every product you can identify. Reference products stay hidden until you submit.</div>' +
    field('Find product by name or visible SKU','search','','placeholder="Search the catalog" autocomplete="off"') +
    '<div class="group" id="results"><p class="muted">Search the catalog for a product you see on the pallet.</p></div>' +
    (draft.picked.length ? '<div class="group"><strong>On this pallet · ' + draft.picked.length +
      '</strong>' + draft.picked.map((p,i) =>
        '<div class="card group casepack-pick"><div class="row spread"><strong>' + esc(p.title) +
        '</strong>' + button('Remove','drop-pick:' + i,'link','aria-label="Remove ' + esc(p.title) + '"') +
        '</div>' + field('Casepack · units per case (optional)','quick-pack-' + i,p.casepack,
        'inputmode="numeric" maxlength="9"') + '</div>').join('') + '</div>' : '') +
    button(draft.unverified ? 'Can’t identify · selected' : 'Can’t identify','unverified','secondary wide',
      'aria-pressed="' + draft.unverified + '"') +
    button(draft.counted ? 'Save revision' : 'Submit products','done') + button('Back to rack','back','link wide');
}
function longScreen() {
  return context('Verify contents','long') +
    '<div class="notice">Count what is here. Reference UPCs and quantities stay hidden until you submit.</div>' +
    (draft.unknown ? '<div class="notice warn">This pallet was not found in the snapshot. Record its full contents.</div>' : '') +
    draft.lines.map((line,i) =>
      '<div class="card group"><div class="row spread"><h3>Product ' + (i+1) + '</h3>' +
      (draft.lines.length > 1 ? button('Remove','drop-line:' + i,'link') : '') + '</div>' +
      field('Observed UPC','upc-' + i,line.upc,'inputmode="numeric" maxlength="14" autocomplete="off" placeholder="Type UPC"') +
      field('Casepack · units per case','casepack-' + i,line.casepack,'inputmode="numeric" maxlength="9"') +
      '<p class="muted" id="pack-hint-' + i + '" aria-live="polite">' +
      esc(line.hint || 'A recognized UPC can fill in the casepack.') + '</p><div class="cols">' +
      field('Full cases','cases-' + i,line.cases,'inputmode="numeric" maxlength="9"') +
      field('Loose units','loose-' + i,line.loose,'inputmode="numeric" maxlength="9" placeholder="0"') +
      '</div></div>').join('') +
    button('+ Add another product','add-line','secondary wide') +
    button(draft.counted ? 'Save revision' : 'Submit count','done') + button('Back to rack','back','link wide');
}
function completedScreen() {
  return '<h2>Completed</h2><p class="muted">' + completed.length +
    ' recorded pallets · Across the shared audit</p><div class="group">' +
    completed.map(row => '<button type="button" class="product record" data-action="entry:' + row.pallet +
      '"><span>Pallet ' + row.pallet + '</span><small>Rack ' + esc(row.rack) + ' · ' + modeLabel(row.mode) +
      (row.version > 1 ? ' · ' + row.version + ' submissions' : '') +
      '</small><span class="tags">' + status(row) + '</span></button>').join('') +
    '</div>' + button('Count a pallet','next','secondary wide');
}
function details() {
  const last = entry.history.at(-1);
  const evidence = row => row.lines.map(line => lineText(line,row.mode === 'long')).join('') +
    (row.product_result === 'NOT COUNTED' ? '<p>Not counted</p>' : '') +
    (row.unverified ? '<p>Not all products identified.</p>' : '');
  const firstRack = last.changed_rack_after_warning && entry.history.find(row => row.version === last.first_rack_warning_version);
  const firstCount = last.changed_product_after_warning && entry.history.find(row => row.version === last.first_product_warning_version);
  const decisionText = row =>
    (row.rack_decision ? '<p class="muted">Rack · ' + (row.rack_decision === 'override' ? 'Overridden by ' : 'Submitted for review by ') +
      esc(row.rack_decided_by) + ' · ' + time(row.rack_decided_at) + '</p>' : '') +
    (row.product_decision ? '<p class="muted">Contents · ' + (row.product_decision === 'override' ? 'Overridden by ' : 'Submitted for review by ') +
      esc(row.product_decided_by) + ' · ' + time(row.product_decided_at) + '</p>' : '');
  return '<div class="row spread">' + button('← Completed list','completed','link') +
    '<div class="tags">' + status(last) + '</div></div><h2>Pallet ' + entry.pallet + '</h2>' +
    '<div class="card group"><h3>Latest observation</h3><strong>Rack ' + esc(last.rack) + '</strong>' +
    evidence(last) + (findings(last).length ? '<p class="muted">Finding · ' + esc(findings(last).join(' · ')) + '</p>' : '') +
    decisionText(last) + '</div>' +
    (firstRack || firstCount ? '<div class="notice warn group"><strong>Changed after warning</strong>' +
      (firstRack ? '<p>First submitted rack · ' + esc(firstRack.rack) + '</p>' : '') +
      (firstCount ? '<p>First submitted products</p>' + evidence(firstCount) : '') + '</div>' : '') +
    (reference && last.mode === 'long' ? comparison(evidence(last),
      reference.map(line => lineText(line,true)).join('') || 'No entry for this pallet') : '') +
    button('Edit observation','edit') +
    (last.long_required ? button('Open long count for this pallet','upgrade','secondary wide') : '') +
    button('Next pallet','next','secondary wide') +
    '<div class="card group"><h3>Submission history</h3><ol class="history group">' +
    entry.history.map((row,i) =>
      '<li><div class="row spread"><strong>' + (i ? 'Revision ' + i : 'Original submission') +
      '</strong><span class="tags">' + status(row) + '</span></div><small class="muted">' + esc(row.counter) +
      ' · ' + time(row.saved_at) + ' · Rack ' + esc(row.rack) + ' · ' + modeLabel(row.mode) +
      '</small>' + evidence(row) + decisionText(row) + '</li>').join('') + '</ol></div>';
}
function nameScreen() {
  return '<h2>Choose your name</h2><p class="muted">Your name is recorded with each submission.</p>' +
    (names.length ? '<label class="field">Names already used<select id="name-pick"><option value="">Choose a name</option>' +
      names.map(name => '<option>' + esc(name) + '</option>').join('') + '</select></label>' : '') +
    field('Or enter your name','counter-name','','maxlength="60" autocomplete="name"') +
    button('Continue','set-name') + (counter ? button('Cancel','name-cancel','link wide') : '');
}
const views = {
  rack:rackScreen, quick:quickScreen, long:longScreen, completed:completedScreen, detail:details, name:nameScreen,
  loading:() => '<h2>Opening the shared audit…</h2>',
  closed:() => '<h2>No count is open</h2><p class="muted">The Owner starts a warehouse count in V3.</p>' + button('Check again','refresh','secondary wide'),
  signedOut:() => '<h2>Sign in to count</h2><a class="primary wide" href="index.html">Open SC Goods Warehouse</a>',
  unavailable:() => '<h2>Warehouse Count unavailable</h2>' + button('Try again','refresh','secondary wide') +
    '<a class="link wide" href="index.html">Back to SC Goods Warehouse</a>'
};
function updateHeader() {
  const link = el('completed-button');
  link.hidden = !audit || !counter || ['signedOut','unavailable'].includes(page);
  link.textContent = 'Completed · ' + completed.length;
}
function render(focus) {
  el('view').innerHTML = views[page]();
  updateHeader();
  if (focus) {
    const target = focus === 'heading' ? el('view').querySelector('h2') : el(focus);
    if (target) {
      if (focus === 'heading') target.tabIndex = -1;
      target.focus();
    }
  }
}
function show(target,focus = 'heading') {
  page = target;
  tell();
  render(focus);
}
async function loadState() {
  const serial = ++stateSerial;
  const data = await rpc('state');
  if (serial !== stateSerial || !uid) return;
  const old = audit?.id;
  audit = data.audit;
  names = data.names;
  completed = data.completed;
  if (!audit || (old && old !== audit.id)) {
    if (!audit && page === 'closed') return;
    closeWarning();
    draft = newDraft(carry); entry = null; reference = null;
    show(audit ? (counter ? 'rack' : 'name') : 'closed');
  } else if (['closed','loading','unavailable'].includes(page)) {
    show(counter ? 'rack' : 'name');
  } else if (page === 'completed') {
    const focused = document.activeElement?.dataset.action;
    render();
    if (focused) [...el('view').querySelectorAll('[data-action]')].find(node => node.dataset.action === focused)?.focus();
  } else updateHeader();
}
async function connect() {
  const {data,error} = await sb.auth.getSession();
  if (error) throw error;
  if (!data.session) {
    stateSerial++; uid = null; audit = null; counter = ''; completed = [];
    entry = null; reference = null; draft = newDraft(carry);
    closeWarning(); show('signedOut'); return;
  }
  const next = data.session.user.id;
  if (uid !== next) {
    uid = next; counter = read('counter.' + uid);
    draft = newDraft(carry); entry = null; reference = null;
  }
  await loadState();
}
function rememberRack() {
  carry = draft.rack;
  write('rack',carry);
}
function attemptData() {
  return {rack:draft.rack, pallet:draft.pallet, version:draft.version, mode:draft.mode};
}
async function handleEntryResponse(data) {
  if (data.status === 'closed') {
    await loadState();
    tell('This count has ended.');
    return true;
  }
  if (data.status === 'existing') {
    await openEntry(data.entry.pallet);
    if (page === 'detail') tell('This pallet already has a newer submission. Review it before editing.');
    return true;
  }
  return false;
}
async function checkRack() {
  const rack = draft.rack.trim().toUpperCase();
  const pallet = draft.pallet.trim();
  if (!draft.version && draft.checkedPallet && draft.checkedPallet !== pallet) {
    draft = {...newDraft(rack),pallet};
  } else {
    draft.rack = rack;
    draft.pallet = pallet;
  }
  el('rack').value = draft.rack;
  const data = await rpc('check',attemptData());
  if (await handleEntryResponse(data)) return;
  draft.rack = rack;
  draft.pallet = pallet;
  draft.checkedPallet = pallet;
  rememberRack();
  draft.mode = data.mode;
  draft.unknown = data.location_result === 'NEWLY FOUND';
  draft.version = data.version;
  if (data.expected_racks) {
    const openedAudit = audit.id;
    await loadState();
    if (audit?.id !== openedAudit) return;
    render('rack');
    const submission = attemptData();
    const openContents = async decision => {
      const answer = await rpc('rack_choice',{...submission,decision});
      if (await handleEntryResponse(answer)) return;
      closeWarning();
      show(draft.mode);
    };
    openWarning(data.location_result === 'MOVED' ? 'Rack location differs' : 'No location on file',
      esc(draft.rack),esc(data.expected_racks.map(rack => rack || 'No location on file').join(' / ')),openContents,true);
  } else show(draft.mode);
}
async function openEntry(pallet) {
  closeWarning();
  const openedAudit = audit.id;
  const data = await rpc('entry',{pallet});
  if (data?.status === 'closed') { await loadState(); return; }
  if (!data) throw new Error('This submission could not be found.');
  await loadState();
  if (audit?.id !== openedAudit) return;
  entry = data;
  reference = data.expected ?? null;
  show('detail');
}
function edit(upgrade) {
  const row = entry.history.at(-1);
  draft = newDraft(row.rack);
  Object.assign(draft,{pallet:String(entry.pallet),version:entry.version,mode:upgrade ? 'long' : row.mode,
    editing:true,counted:row.product_result !== 'NOT COUNTED',unverified:row.unverified});
  if (!upgrade && row.mode === 'quick') draft.picked = row.lines.map(line => ({...line}));
  if (row.mode === 'long' && draft.counted) draft.lines = row.lines.map(line => ({...line,autoPack:false}));
  show('rack','rack');
}
const whole = (value,min = 0) => /^\d{1,9}$/.test(String(value ?? '')) && Number(value) >= min;
function countPayload() {
  if (draft.mode === 'quick') {
    if (!draft.picked.length && !draft.unverified) throw new Error('Pick a product or choose Can’t identify.');
    return {...attemptData(),unverified:draft.unverified,
      lines:draft.picked.map(p => ({product_id:p.product_id,casepack:p.casepack}))};
  }
  for (const line of draft.lines) {
    if (!/^\d{8,14}$/.test(line.upc.trim())) throw new Error('Enter the numeric UPC from the product label.');
    if (!whole(line.casepack,1) || !whole(line.cases) || (String(line.loose ?? '') !== '' && !whole(line.loose))) {
      throw new Error('Enter casepack, full cases and loose units as whole numbers.');
    }
  }
  return {...attemptData(),lines:draft.lines.map(({upc,casepack,cases,loose}) => ({upc,casepack,cases,loose}))};
}
async function done() {
  const result = await rpc('compare',countPayload());
  if (await handleEntryResponse(result)) return;
  draft.version = result.entry.version;
  draft.counted = true;
  const last = result.entry.history.at(-1);
  const finish = async () => {
    await openEntry(result.entry.pallet);
    if (page === 'detail') tell('Saved to the shared audit.');
  };
  if (!result.warning) { await finish(); return; }
  const openedAudit = audit.id;
  await loadState();
  if (audit?.id !== openedAudit) return;
  render();
  const submission = attemptData();
  const decide = async decision => {
    const saved = await rpc('product_choice',{...submission,decision});
    if (await handleEntryResponse(saved)) return;
    await finish();
  };
  const title = {'PRODUCT MISMATCH':draft.mode === 'quick' ? 'Observed products differ' : 'Count differs from the snapshot',
                 'UNVERIFIED':'Products not fully identified','NEWLY FOUND':'Pallet not in snapshot'}[result.warning];
  const detailed = draft.mode === 'long';
  openWarning(title,last.lines.map(line => lineText(line,detailed)).join('') +
    (last.unverified && !detailed ? '<p>Not all products identified.</p>' : ''),
    result.expected.map(line => lineText(line,detailed)).join('') || 'No entry for this pallet',decide);
}
function search(input) {
  clearTimeout(searchTimer);
  const serial = ++searchSerial;
  const query = input.value.trim();
  if (!query) { el('results').innerHTML = '<p class="muted">Search the catalog for a product you see on the pallet.</p>'; return; }
  searchTimer = setTimeout(async () => {
    try {
      const hits = await rpc('catalog',{query});
      if (page !== 'quick' || serial !== searchSerial || el('search') !== input) return;
      catalog = hits;
      const picks = hits.map((p,i) => draft.picked.some(x => x.product_id === p.id) ? '' :
        '<button type="button" class="product" data-action="pick:' + i + '">' + esc(p.title) +
        '<small>' + esc(p.item_number || p.catalog_upc || '') + '</small></button>').join('');
      el('results').innerHTML = picks || '<p class="muted">No other matching products in the catalog.</p>';
    } catch (error) { if (page === 'quick' && serial === searchSerial) tell(error.message,true); }
  },180);
}
async function lookupUpc(line) {
  const upc = String(line.upc).trim();
  const serial = line.lookupSerial = (line.lookupSerial || 0) + 1;
  clearTimeout(line.timer);
  if (line.autoPack) {
    line.casepack = '';
    line.autoPack = false;
  }
  line.hint = 'A recognized UPC can fill in the casepack.';
  updatePack(line);
  if (!/^\d{8,14}$/.test(upc)) return;
  line.timer = setTimeout(async () => {
    try {
      const result = await rpc('catalog',{upc});
      if (page !== 'long' || !draft.lines.includes(line) || line.lookupSerial !== serial) return;
      const match = result.length === 1 ? result[0] : null;
      const pack = match?.casepack;
      if (whole(pack,1)) {
        if (!line.casepack && !busy) { line.casepack = pack; line.autoPack = true; }
        line.hint = match.title + ' · Catalog default: ' + pack + ' units per case.';
      } else line.hint = 'No catalog default for this UPC. Enter the casepack from the label.';
      updatePack(line);
    } catch (error) { if (page === 'long' && line.lookupSerial === serial) tell(error.message,true); }
  },180);
}
function updatePack(line) {
  const i = draft.lines.indexOf(line);
  if (i < 0 || page !== 'long') return;
  el('casepack-' + i).value = line.casepack;
  el('pack-hint-' + i).textContent = line.hint;
}
document.addEventListener('input',event => {
  const {id,value} = event.target;
  if (id === 'rack' || id === 'pallet') draft[id] = value;
  if (id === 'search') search(event.target);
  if (id.startsWith('quick-pack-')) draft.picked[Number(id.slice(11))].casepack = value;
  const match = id.match(/^(upc|casepack|cases|loose)-(\d+)$/);
  if (!match) return;
  const [,key,i] = match;
  const line = draft.lines[Number(i)];
  line[key] = value;
  if (key === 'casepack') line.autoPack = false;
  if (key === 'upc') lookupUpc(line);
});
async function act(action) {
  if (busy) return;
  const [verb,arg] = action.split(':');
  stateSerial++;
  busy = true;
  tell();
  try {
    switch (verb) {
      case 'refresh': await connect(); break;
      case 'name': show('name'); break;
      case 'name-cancel': show('rack','pallet'); break;
      case 'set-name': {
        const name = el('counter-name').value.trim() || el('name-pick')?.value || '';
        const result = await rpc('name',{counter:name});
        if (await handleEntryResponse(result)) break;
        counter = result.name;
        if (!names.includes(counter)) names = [...names,counter].sort((a,b) => a.localeCompare(b));
        write('counter.' + uid,counter); show('rack','pallet');
        break;
      }
      case 'check': await checkRack(); break;
      case 'finish': {
        const result = await rpc('finish',{rack:draft.rack});
        if (await handleEntryResponse(result)) break;
        draft.rack = draft.rack.trim().toUpperCase();
        rememberRack();
        draft = newDraft(carry); show('rack','pallet'); tell('Rack ' + carry + ' marked finished.');
        break;
      }
      case 'completed': await loadState(); if (audit) show('completed'); break;
      case 'entry': await openEntry(Number(arg)); break;
      case 'next': draft = newDraft(carry); show('rack','pallet'); break;
      case 'back': show('rack','rack'); break;
      case 'edit': edit(false); break;
      case 'upgrade': edit(true); break;
      case 'cancel-edit': show('detail'); break;
      case 'pick': {
        const item = catalog[Number(arg)];
        draft.picked.push({product_id:item.id,title:item.title,casepack:whole(item.casepack,1) ? item.casepack : ''});
        render('search');
        break;
      }
      case 'drop-pick': draft.picked.splice(Number(arg),1); render('search'); break;
      case 'unverified': draft.unverified = !draft.unverified; render(); break;
      case 'add-line': draft.lines.push(emptyLine()); render('upc-' + (draft.lines.length - 1)); break;
      case 'drop-line': draft.lines.splice(Number(arg),1); render('upc-0'); break;
      case 'done': await done(); break;
      case 'dismiss': closeWarning(); break;
      case 'review': case 'override': if (pending) await pending(verb); break;
    }
  } catch (error) { tell(error.message,true); }
  finally { busy = false; }
}
document.addEventListener('click',event => {
  const control = event.target.closest('[data-action]');
  if (control) act(control.dataset.action);
});
document.addEventListener('keydown',event => {
  if (event.key === 'Enter' && ['rack','pallet','counter-name'].includes(event.target.id)) {
    event.preventDefault();
    act(event.target.id === 'counter-name' ? 'set-name' : 'check');
  }
});
function reconnect() {
  connect().catch(error => { closeWarning(); show('unavailable'); tell(error.message,true); });
}
render();
reconnect();
sb.auth.onAuthStateChange((event,session) => {
  if (event === 'SIGNED_OUT' || (uid && session?.user.id && uid !== session.user.id)) {
    setTimeout(reconnect,0);
  }
});
document.addEventListener('visibilitychange',() => {
  if (!document.hidden && !busy) reconnect();
});
setInterval(() => {
  if (!document.hidden && !busy && uid) loadState().catch(error => tell(error.message,true));
},4500);
