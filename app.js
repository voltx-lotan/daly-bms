const $ = (id) => document.getElementById(id);
// Bluefy (iPhone) rejects short numeric UUIDs, so use the full strings everywhere.
const uuid = (n) => '0000' + n + '-0000-1000-8000-00805f9b34fb';
const SERVICE = uuid('fff0'), NOTIFY = uuid('fff1'), WRITE = uuid('fff2');
const VERSION = '7';
let link = null, proto = null, log = [], last = null, step = '', wide = false, pending = {}, editing = null;

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');
const say = (t) => { $('msg').textContent = t || ''; $('msg').hidden = !t; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const at = (s) => { step = s; log.push('# ' + s); };
const drop = (device) => { try { device.gatt.disconnect(); } catch { /* already gone */ } };
// Bluefy may throw a plain string, a number or nothing instead of an Error.
const why = (e) => {
  if (e === undefined || e === null) return 'no details';
  if (typeof e !== 'object') return String(e);
  const t = [e.name, e.message].filter(Boolean).join(': ');
  if (t) return t;
  try { return JSON.stringify(e); } catch { return String(e); }
};

async function pick() {
  const named = { filters: [{ namePrefix: 'DL-' }, { services: [SERVICE] }], optionalServices: [SERVICE] };
  const all = { acceptAllDevices: true, optionalServices: [SERVICE] };
  at(wide ? 'choose (all)' : 'choose');
  const t = Date.now();
  try { return await navigator.bluetooth.requestDevice(wide ? all : named); } catch (e) {
    const used = wide;
    if (!(e && e.name === 'NotFoundError')) wide = true;
    // An instant failure is the browser refusing the filter, not a person closing the list.
    if (used || !wide || Date.now() - t > 700) throw e;
    log.push('! ' + why(e)); at('choose (all)');
    return navigator.bluetooth.requestDevice(all);
  }
}

async function retry(fn, times = 3) {
  for (let i = 1; ; i++) try { return await fn(); } catch (e) { if (i >= times) throw e; log.push('! ' + why(e)); await wait(600); }
}

const open = async () => attach(await pick());

async function attach(device) {
  const name = device.name || 'BMS';
  say('מתחבר ל-' + name + '...');
  const l = { device, name, onData: null };
  try {
    at('connect');
    const server = await retry(async () => (await device.gatt.connect()) || device.gatt);
    at('service');
    const service = await retry(() => server.getPrimaryService(SERVICE));
    at('characteristics');
    l.tx = await service.getCharacteristic(WRITE);
    const rx = await service.getCharacteristic(NOTIFY);
    rx.addEventListener('characteristicvaluechanged', (e) => {
      const v = e.target.value, b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
      log.push('< ' + hex(b));
      if (l.onData) l.onData(b);
    });
    at('notifications');
    await retry(() => rx.startNotifications());
    await wait(300);
  } catch (e) { drop(device); throw e; }
  device.addEventListener('gattserverdisconnected', () => { if (link === l) { link = null; say('החיבור ל-BMS נותק. הנתונים על המסך הם מהקריאה האחרונה.'); } });
  return l;
}

async function send(l, frame) {
  const p = l.tx.properties || {};
  const quick = l.tx.writeValueWithoutResponse && (p.writeWithoutResponse || !p.write);
  if (!quick) return l.tx.writeValue(frame);
  try { await l.tx.writeValueWithoutResponse(frame); } catch (e) { log.push('! ' + why(e)); await l.tx.writeValue(frame); }
}

function ask(l, frame, onPiece, ms = 1500) {
  return new Promise((resolve, reject) => {
    const end = (v) => { clearTimeout(timer); l.onData = null; resolve(v); };
    const timer = setTimeout(() => end(null), ms);
    l.onData = (b) => { const v = onPiece(b); if (v) end(v); };
    log.push('> ' + hex(frame));
    send(l, frame).catch((e) => { clearTimeout(timer); l.onData = null; reject(e); });
  });
}

async function readBlocks(l, name, blocks, regs = {}) {
  const p = Daly.PROTOCOLS[name];
  for (const [start, count] of blocks) {
    let frame = null;
    for (let i = 0; i < 3 && !frame; i++) {
      const a = new Daly.Assembler(p.resp, count);
      frame = await ask(l, Daly.readFrame(p.req, start, count), (b) => a.push(b));
    }
    if (!frame) return null;
    Daly.toRegisters(frame, start, regs);
    await wait(80);
  }
  return regs;
}

async function writeReg(l, reg, value) {
  const frame = Daly.writeFrame(reg, value), want = hex(frame);
  let got = '';
  // The BMS answers a write by repeating the same frame.
  return ask(l, frame, (b) => { got += (got ? ' ' : '') + hex(b); return got.includes(want); });
}

// Restarts the BMS and reconnects. Returns whether the BMS confirmed the command.
async function reboot(l) {
  link = null;
  const ok = await writeReg(l, Daly.RESTART, 1).catch((e) => { log.push('! ' + why(e)); return null; });
  await wait(1000); drop(l.device); await wait(5000);
  link = await retry(() => attach(l.device), 4);
  return !!ok;
}

async function restart() {
  say('בודק לפני ההפעלה מחדש...'); at('read');
  const l = link, st = await readBlocks(l, 'D2', Daly.PROTOCOLS.D2.status);
  if (!st) throw new Error('ה-BMS לא ענה, אז לא הפעלתי אותו מחדש. נסו שוב.');
  if (Math.abs(Daly.decodeStatus('D2', st).current) >= 1) { await readAll(); say('עדיין זורם זרם בסוללה, אז לא הפעלתי מחדש. נתקו את המטען ואת הצרכנים ונסו שוב.'); return; }
  say('מפעיל את ה-BMS מחדש, זה לוקח עד חצי דקה...'); at('restart');
  let ok;
  try { ok = await reboot(l); } catch (e) { log.push('! ' + why(e)); throw new Error('פקודת ההפעלה מחדש נשלחה, אבל לא הצלחתי להתחבר שוב. הנתונים על המסך ישנים. חכו חצי דקה ולחצו "חיבור ל-BMS".'); }
  at('read'); await readAll();
  if (!last.status) return;
  const s = Daly.decodeStatus('D2', last.status), names = Daly.faultNames('D2', s.faults), se = last.settings;
  say((ok ? 'ה-BMS אישר את ההפעלה מחדש.' : 'ה-BMS לא אישר את פקודת ההפעלה מחדש, וייתכן שהיא לא בוצעה.')
    + '\nטעינה: ' + (s.charge ? 'פתוחה' : 'חסומה') + '. פריקה: ' + (s.discharge ? 'פתוחה' : 'חסומה') + '.'
    + '\nהתראות: ' + (names.length ? names.join(', ') : 'אין') + '.'
    + (se && se[0x89] === 1 && se[0x81] < 3500 ? '\nאל תטעינו עדיין: ה-BMS מוגדר ל-NMC, אבל מתח הייחוס מתאים ל-LiFePO4. בדקו קודם אילו תאים בסוללה.' : ''));
}

async function fix() {
  say('בודק שוב לפני התיקון...'); at('read');
  const p = Daly.PROTOCOLS.D2, l = link;
  const before = await readBlocks(l, 'D2', p.status), old = await readBlocks(l, 'D2', p.settings);
  if (!Daly.canFix(proto, before, old)) { await readAll(); say('המצב השתנה, אז לא שיניתי כלום.'); return; }
  say('מתקן...'); at('write');
  for (const reg of Object.keys(Daly.FIX)) if (old[reg] !== Daly.FIX[reg]) { await writeReg(l, +reg, Daly.FIX[reg]); await wait(300); }
  const now = await readBlocks(l, 'D2', p.settings);
  if (!now) throw new Error('לא הצלחתי לוודא שהתיקון נשמר. לחצו "קריאה מחדש" ושלחו את הדוח.');
  if (Object.keys(Daly.FIX).some((r) => now[r] !== Daly.FIX[r]) || now[0x8b] >= now[0x8c]) { await readAll(); throw new Error('ה-BMS לא שמר את כל הערכים. אל תטעינו, ושלחו את דוח הבדיקה.'); }
  await wait(3000);
  let st = await readBlocks(l, 'D2', p.status);
  if (!st || Daly.canFix('D2', st, now)) {
    say('הערכים נשמרו. מפעיל את ה-BMS מחדש, זה לוקח עד חצי דקה...'); at('restart');
    try { await reboot(l); } catch (e) { log.push('! ' + why(e)); throw new Error('הערכים נשמרו וה-BMS הופעל מחדש. לחצו שוב על "חיבור ל-BMS" כדי לראות אם הטעינה נפתחה.'); }
    at('read');
  }
  await readAll();
  const s = last.status && Daly.decodeStatus('D2', last.status);
  if (s) say(s.charge ? 'הטעינה נפתחה. אפשר לחבר מטען NMC של ' + (s.cells.length * 4.2).toFixed(0) + 'V.' : 'הערכים נשמרו, אבל הטעינה עדיין חסומה. לחצו "העתקת דוח בדיקה" ושלחו אותו.');
}

async function detect(l) {
  for (const name of ['D2', 'P81']) if (await readBlocks(l, name, Daly.PROTOCOLS[name].status)) return name;
  if (await ask(l, Daly.a5Probe(), (b) => b[0] === 0xa5)) throw new Error('זה דגם Daly עם פרוטוקול ישן (A5). הגרסה הזאת עוד לא תומכת בו.');
  throw new Error('ה-BMS התחבר אבל לא ענה. העתיקו את דוח הבדיקה ושלחו אותו.');
}

// Writes the pending changes, reads everything back and reports what the BMS really holds.
async function save() {
  const p = Daly.PROTOCOLS.D2, l = link, changes = { ...pending };
  say('בודק שוב לפני השמירה...'); at('read');
  const status = await readBlocks(l, 'D2', p.status), base = await readBlocks(l, 'D2', p.settings);
  if (!status || !base) throw new Error('הקריאה לפני השמירה נכשלה, אז לא שיניתי כלום. נסו שוב.');
  const stop = Daly.blockers(base, changes, status);
  if (stop.length) throw new Error('לא שיניתי כלום: ' + stop[0]);
  const target = { ...base, ...changes }, mine = (r) => r in changes;
  // SOC and the switches move by themselves, so only follow them when the user changed them.
  const follow = Daly.ORDER.filter((r) => mine(r) || ![0xa7, 0xa5, 0xa6].includes(r));
  let now = base;
  for (let pass = 0; pass < 2; pass++) {
    say('שומר...'); at('write');
    // The second pass puts back values the BMS moved by itself while saving.
    for (const r of follow) if (now[r] !== target[r] && Daly.inRange(r, target[r])) { await writeReg(l, r, target[r]); await wait(300); }
    now = await readBlocks(l, 'D2', p.settings);
    if (!now) throw new Error('הערכים נשלחו, אבל לא הצלחתי לוודא שנשמרו. לחצו "קריאה מחדש" ובדקו אותם לפני שימוש.');
    if (follow.every((r) => now[r] === target[r])) break;
  }
  pending = {}; editing = null;
  await readAll();
  const line = (r) => Daly.INFO[r].label + ': ' + Daly.textOf(r, now[r]);
  const failed = follow.filter((r) => mine(r) && now[r] !== target[r]), moved = follow.filter((r) => !mine(r) && now[r] !== base[r]);
  say((failed.length ? 'לא כל הערכים נשמרו כמו שביקשתם. ב-BMS רשום עכשיו:\n' + failed.map(line).join('\n') : 'כל השינויים נשמרו ואומתו.')
    + (moved.length ? '\nה-BMS שינה בעצמו גם:\n' + moved.map(line).join('\n') : ''));
}

async function readAll() {
  const p = Daly.PROTOCOLS[proto];
  const status = await readBlocks(link, proto, p.status);
  const settings = await readBlocks(link, proto, p.settings);
  const version = await readBlocks(link, proto, p.version);
  if (!status && !settings) throw new Error('לא התקבלו נתונים. התקרבו ל-BMS ונסו שוב.');
  show({ name: link.name, proto, status, settings, version });
  say(!settings ? 'ההגדרות לא נקראו. לחצו על "קריאה מחדש".' : !status ? 'נתוני הסוללה לא נקראו. לחצו על "קריאה מחדש".' : '');
}

const canEdit = () => last && last.proto === 'D2' && last.settings;
const showRestart = () => { $('restart').hidden = !(link && canEdit()); };
function redraw() { const y = scrollY; show(last); scrollTo(0, y); }
function setPending(reg, raw) { if (raw === last.settings[reg]) delete pending[reg]; else pending[reg] = raw; }

function editor(reg) {
  const { fmt, label } = Daly.INFO[reg], [min, max] = Daly.EDIT[reg], raw = reg in pending ? pending[reg] : last.settings[reg];
  const box = el('form', 'edit'), err = el('p', 'fault'), id = 'e' + reg;
  const lab = el('label', '', label); lab.htmlFor = id;
  let input;
  if (fmt === 'type' || fmt === 'sw') {
    input = el('select');
    (fmt === 'sw' ? [1, 0] : [0, 1, 2]).forEach((v) => { const o = el('option', '', Daly.textOf(reg, v)); o.value = v; input.append(o); });
  } else {
    input = el('input'); input.type = 'text'; input.autocomplete = 'off';
    input.inputMode = min < 0 ? 'text' : ['n', 'dmv', 'sec', 'dc', 'c'].includes(fmt) ? 'numeric' : 'decimal';
  }
  input.id = id; input.value = Daly.toNum(reg, raw);
  const ok = el('button', 'main', 'אישור'), no = el('button', '', 'ביטול'); no.type = 'button';
  err.hidden = true; err.setAttribute('role', 'alert');
  box.append(lab, input);
  if (input.tagName === 'INPUT') box.append(el('p', 'sub', 'מותר: ' + min + ' עד ' + max + ' ' + Daly.UNIT[fmt]));
  const two = el('div', 'two'); two.append(ok, no); box.append(err, two);
  no.onclick = () => { editing = null; redraw(); };
  box.onsubmit = (e) => {
    e.preventDefault();
    const t = input.value.trim().replace(',', '.'), x = Number(t);
    if (!/^-?\d+(\.\d+)?$/.test(t) || x < min || x > max) { err.textContent = 'צריך מספר בין ' + min + ' ל-' + max; err.hidden = false; input.focus(); return; }
    setPending(reg, Daly.toRaw(reg, x)); editing = null; redraw();
  };
  return box;
}

// Sticky bar with the number of changes, and the full old -> new list before saving.
function drawBar() {
  const regs = Daly.ORDER.filter((r) => r in pending);
  $('bar').hidden = !regs.length; $('review').hidden = true; $('view').hidden = !last;
  $('save').textContent = regs.length === 1 ? 'בדיקת שינוי אחד לפני שמירה' : 'בדיקת ' + regs.length + ' שינויים לפני שמירה';
}
function review() {
  const list = $('changes'), regs = Daly.ORDER.filter((r) => r in pending), stop = Daly.blockers(last.settings, pending, last.status);
  list.replaceChildren();
  for (const r of regs) {
    const q = el('div', 'change'); q.append(el('span', '', Daly.INFO[r].label));
    const b = el('b'); b.append(el('span', 'sub num', Daly.textOf(r, last.settings[r])), ' ← ', el('span', 'num', Daly.textOf(r, pending[r]))); q.append(b);
    if (Daly.loosens(r, last.settings[r], pending[r])) q.append(el('p', 'fault', 'שימו לב: השינוי הזה מחליש את ההגנה.'));
    list.append(q);
  }
  stop.forEach((t) => list.append(el('p', 'fault', 'חסום: ' + t)));
  if (!link) list.append(el('p', 'sub', last.name === 'הדגמה' ? 'זו הדגמה, אין לאן לשמור.' : 'ה-BMS לא מחובר. התחברו שוב כדי לשמור.'));
  $('confirm').hidden = stop.length > 0 || !link;
  $('bar').hidden = true; $('view').hidden = true; $('fix').hidden = true; $('ask').hidden = true; $('restart').hidden = true; $('sure').hidden = true; $('tpl').hidden = true; $('review').hidden = false; scrollTo(0, 0);
}

function show(d) {
  last = d;
  const v = $('view'); v.replaceChildren();
  const card = (title) => { const c = el('div', 'card'); if (title) c.append(el('h2', '', title)); v.append(c); return c; };
  const row = (c, label, value, unit) => {
    const r = el('div', 'row'), b = el('b'), he = /[א-ת]/.test(value + unit);
    b.append(el('span', he ? '' : 'num', unit ? value + ' ' + unit : value));
    r.append(el('span', '', label), b); c.append(r);
  };
  const ver = d.version ? Daly.decodeVersion(d.proto, d.version) : null;
  const head = card(); head.append(el('h2', '', d.name));
  head.append(el('p', 'sub', 'פרוטוקול ' + d.proto + (ver && ver.software ? ' · גרסה ' + ver.software : '') + (ver && ver.hardware ? ' · ' + ver.hardware : '')));
  if (d.status) {
    const s = Daly.decodeStatus(d.proto, d.status);
    const g = el('div', 'big');
    for (const [l, x, u] of [['מתח', s.voltage.toFixed(1), 'V'], ['טעינה', s.soc.toFixed(1), '%'], ['זרם', s.current.toFixed(1), 'A'], ['הפרש תאים', s.delta === null ? '-' : String(s.delta), 'mV']]) {
      const q = el('div'); q.append(el('span', 'sub', l)); const b = el('b'); b.append(el('span', 'num', x + ' ' + u)); q.append(b); g.append(q);
    }
    card().append(g);
    const f = card('מצב');
    row(f, 'טעינה', s.charge ? 'פתוחה' : 'חסומה'); row(f, 'פריקה', s.discharge ? 'פתוחה' : 'חסומה');
    row(f, 'איזון', s.balancing ? 'פעיל' : 'לא פעיל'); row(f, 'קיבולת נותרת', s.remaining.toFixed(1), 'Ah'); row(f, 'מחזורי טעינה', String(s.cycles));
    s.temps.forEach((t, i) => row(f, 'חיישן טמפרטורה ' + (i + 1), t === null ? 'לא מחובר' : String(t), t === null ? '' : '°C'));
    const names = Daly.faultNames(d.proto, s.faults);
    row(f, 'התראות', names.length ? '' : 'אין', '');
    names.forEach((t) => f.append(el('p', 'fault', t)));
    const c = card('תאים (' + s.cells.length + ')'), cg = el('div', 'cells');
    s.cells.forEach((x, i) => { const q = el('div'); q.append(el('small', '', 'תא ' + (i + 1)), el('span', 'num', x.toFixed(3))); cg.append(q); });
    c.append(cg);
  }
  if (d.settings) for (const g of Daly.decodeSettings(d.proto, d.settings)) { const c = card(g.title); g.rows.forEach((r) => {
    if (!canEdit() || !(r.reg in Daly.EDIT)) return row(c, r.label, r.text[0], r.text[1]);
    if (editing === r.reg) return c.append(editor(r.reg));
    const changed = r.reg in pending, b = el('button', 'row tap' + (changed ? ' changed' : '')), t = changed ? Daly.textOf(r.reg, pending[r.reg]) : r.text.join(' ').trim();
    const val = el('b'); val.append(el('span', /[א-ת]/.test(t) ? '' : 'num', t)); b.append(el('span', '', r.label), val);
    b.onclick = () => { editing = r.reg; redraw(); const i = $('e' + r.reg); i.focus(); if (i.select) i.select(); };
    c.append(b);
  }); }
  $('tpl').hidden = !canEdit(); $('sure').hidden = true; showRestart(); drawBar();

  $('ask').hidden = true; $('fix').hidden = !(link && Daly.canFix(d.proto, d.status, d.settings));
  v.hidden = false; $('after').hidden = false; $('refresh').hidden = !link;
}

const STEPS = { choose: 'בחירת המכשיר', 'choose (all)': 'בחירת המכשיר', connect: 'חיבור', service: 'איתור השירות', characteristics: 'איתור הערוצים', notifications: 'הפעלת הקבלה', read: 'קריאת נתונים', write: 'כתיבת התיקון', restart: 'הפעלה מחדש' };
async function run(fn) {
  document.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try { await fn(); } catch (e) {
    const name = e && e.name, detail = why(e);
    log.push('! ' + detail);
    $('after').hidden = false; $('refresh').hidden = !link;
    if (name === 'Error' && /[א-ת]/.test(e.message)) say(e.message);
    else if (step.startsWith('choose')) say('לא נבחר BMS. לחצו שוב על "חיבור ל-BMS"' + (wide ? ', ובחרו ברשימה את המכשיר ששמו מתחיל ב-DL.' : '. אם הוא לא מופיע ברשימה: ודאו שהוא מחובר לסוללה וער, ושהאפליקציה המקורית סגורה.') + '\n(' + detail + ')');
    else if (step === 'write') say('החיבור נפל באמצע השמירה, וייתכן שרק חלק מהערכים נשמרו. התחברו שוב ובדקו אותם לפני שימוש.\n(' + detail + ')');
    else say('החיבור נכשל בשלב: ' + (STEPS[step] || step) + '. סגרו את האפליקציה המקורית של Daly ונסו שוב.\n(' + detail + ')');
  }
  document.querySelectorAll('button').forEach((b) => { b.disabled = false; });
}

$('connect').onclick = () => {
  if (!navigator.bluetooth) return say(/iPhone|iPad/.test(navigator.userAgent) ? 'Safari לא תומך ב-Bluetooth. פתחו את הדף הזה באפליקציה החינמית Bluefy.' : 'הדפדפן הזה לא תומך ב-Bluetooth. פתחו את הדף ב-Chrome.');
  run(async () => {
    if (link) { const old = link; link = null; drop(old.device); }
    log = []; last = null; $('report').hidden = true; $('view').hidden = true; $('fix').hidden = true; $('ask').hidden = true; $('restart').hidden = true; $('sure').hidden = true; $('tpl').hidden = true; pending = {}; editing = null; $('bar').hidden = true; $('review').hidden = true;
    const l = await open();
    say('קורא נתונים...'); at('read');
    try { proto = await detect(l); } catch (e) { drop(l.device); throw e; }
    link = l;
    await readAll();
  });
};
$('refresh').onclick = () => link ? run(() => { say('קורא נתונים...'); at('read'); return readAll(); }) : say('ה-BMS לא מחובר. לחצו על "חיבור ל-BMS".');
$('fix').onclick = () => { $('ask').hidden = false; $('fix').hidden = true; };
$('no').onclick = () => { $('ask').hidden = true; $('fix').hidden = false; };
$('yes').onclick = () => { $('ask').hidden = true; if (link) run(fix); else say('ה-BMS לא מחובר. לחצו על "חיבור ל-BMS".'); };
$('restart').onclick = () => {
  // Alarm bit 6 of register 0x3d: thermal runaway.
  $('hot').hidden = !(last.status && last.status[0x3d] & 0x40);
  $('sure').hidden = false; $('restart').hidden = true;
};
$('stay').onclick = () => { $('sure').hidden = true; showRestart(); };
$('go').onclick = () => { $('sure').hidden = true; if (link) run(restart).then(showRestart); else say('ה-BMS לא מחובר. לחצו על "חיבור ל-BMS".'); };
$('tpl').onclick = () => {
  const cells = pending[0x83] || last.settings[0x83], t = Daly.template40tg(cells);
  for (const r of Object.keys(t)) setPending(+r, t[r]);
  editing = null; redraw();
  say(Object.keys(pending).length ? 'התבנית מולאה ל-' + cells + ' תאים, ועוד לא נשמרה. קיבולת וזרמים לא השתנו, בדקו אותם בעצמכם.' : 'ה-BMS כבר מוגדר לפי התבנית.');
  scrollTo(0, 0);
};
$('save').onclick = review;
$('discard').onclick = () => { pending = {}; editing = null; say(''); redraw(); };
$('back').onclick = () => { drawBar(); showRestart(); $('tpl').hidden = false; $('fix').hidden = !(link && Daly.canFix(last.proto, last.status, last.settings)); };
$('confirm').onclick = () => { if (!link) return say('ה-BMS לא מחובר. לחצו על "חיבור ל-BMS".'); $('review').hidden = true; $('view').hidden = false; $('tpl').hidden = false; scrollTo(0, 0); run(save).then(drawBar); };
$('demo').onclick = () => {
  if (link) { const old = link; link = null; drop(old.device); }
  pending = {}; editing = null; log = ['demo']; show(SAMPLES.demo()); say('אלה נתוני הדגמה, לא BMS אמיתי.');
};
$('copy').onclick = async () => {
  const text = 'Daly BMS report v' + VERSION + '\n' + navigator.userAgent + '\n' + (last ? last.name + ' ' + last.proto : 'no data') + '\n' + log.join('\n');
  try { await navigator.clipboard.writeText(text); say('הדוח הועתק. אפשר להדביק אותו בהודעה.'); } catch { $('report').textContent = text; $('report').hidden = false; say('ההעתקה האוטומטית לא עובדת כאן. הדוח מופיע למטה: אפשר לצלם מסך או לסמן ולהעתיק.'); }
};
