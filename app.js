const $ = (id) => document.getElementById(id);
const SERVICE = 0xfff0, NOTIFY = 0xfff1, WRITE = 0xfff2;
let link = null, proto = null, log = [], last = null;

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');
const say = (t) => { $('msg').textContent = t || ''; $('msg').hidden = !t; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

async function open() {
  // Not every phone reports the service in its advertisement, so match the name too.
  const device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'DL-' }, { services: [SERVICE] }], optionalServices: [SERVICE] });
  say('מתחבר ל-' + device.name + '...');
  const l = { device, name: device.name, onData: null };
  try {
    const service = await (await device.gatt.connect()).getPrimaryService(SERVICE);
    l.tx = await service.getCharacteristic(WRITE);
    const rx = await service.getCharacteristic(NOTIFY);
    rx.addEventListener('characteristicvaluechanged', (e) => {
      const v = e.target.value, b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
      log.push('< ' + hex(b));
      if (l.onData) l.onData(b);
    });
    await rx.startNotifications();
  } catch (e) { device.gatt.disconnect(); throw e; }
  device.addEventListener('gattserverdisconnected', () => { if (link === l) { link = null; say('החיבור ל-BMS נותק. הנתונים על המסך הם מהקריאה האחרונה.'); } });
  return l;
}

function ask(l, frame, onPiece, ms = 1500) {
  return new Promise((resolve, reject) => {
    const end = (v) => { clearTimeout(timer); l.onData = null; resolve(v); };
    const timer = setTimeout(() => end(null), ms);
    l.onData = (b) => { const v = onPiece(b); if (v) end(v); };
    log.push('> ' + hex(frame));
    const p = l.tx.properties.writeWithoutResponse ? l.tx.writeValueWithoutResponse(frame) : l.tx.writeValue(frame);
    p.catch((e) => { clearTimeout(timer); l.onData = null; reject(e); });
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

async function detect(l) {
  for (const name of ['D2', 'P81']) if (await readBlocks(l, name, Daly.PROTOCOLS[name].status)) return name;
  if (await ask(l, Daly.a5Probe(), (b) => b[0] === 0xa5)) throw new Error('זה דגם Daly עם פרוטוקול ישן (A5). הגרסה הזאת עוד לא תומכת בו.');
  throw new Error('ה-BMS התחבר אבל לא ענה. העתיקו את דוח הבדיקה ושלחו אותו.');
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
    row(f, 'התראות', s.faults.some(Boolean) ? 'יש (קוד ' + s.faults.map((x) => x.toString(16).padStart(4, '0')).join('-') + ')' : 'אין');
    const c = card('תאים (' + s.cells.length + ')'), cg = el('div', 'cells');
    s.cells.forEach((x, i) => { const q = el('div'); q.append(el('small', '', 'תא ' + (i + 1)), el('span', 'num', x.toFixed(3))); cg.append(q); });
    c.append(cg);
  }
  if (d.settings) for (const g of Daly.decodeSettings(d.proto, d.settings)) { const c = card(g.title); g.rows.forEach((r) => row(c, r.label, r.text[0], r.text[1])); }
  v.hidden = false; $('after').hidden = false; $('refresh').hidden = !link;
}

async function run(fn) {
  document.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try { await fn(); } catch (e) {
    log.push('! ' + e.name + ': ' + e.message);
    $('after').hidden = false; $('refresh').hidden = !link;
    say(e.name === 'NotFoundError' ? 'לא נבחר BMS. אם הוא לא מופיע ברשימה: ודאו שהוא מחובר לסוללה וער, ושהאפליקציה המקורית סגורה.' : e.name === 'Error' ? e.message : 'החיבור נכשל. סגרו את האפליקציה המקורית של Daly, התקרבו ונסו שוב.\n(' + e.message + ')');
  }
  document.querySelectorAll('button').forEach((b) => { b.disabled = false; });
}

$('connect').onclick = () => {
  if (!navigator.bluetooth) return say(/iPhone|iPad/.test(navigator.userAgent) ? 'Safari לא תומך ב-Bluetooth. פתחו את הדף הזה באפליקציה החינמית Bluefy.' : 'הדפדפן הזה לא תומך ב-Bluetooth. פתחו את הדף ב-Chrome.');
  run(async () => {
    if (link) { const old = link; link = null; old.device.gatt.disconnect(); }
    log = []; last = null; $('view').hidden = true;
    const l = await open();
    say('קורא נתונים...');
    try { proto = await detect(l); } catch (e) { l.device.gatt.disconnect(); throw e; }
    link = l;
    await readAll();
  });
};
$('refresh').onclick = () => link ? run(() => { say('קורא נתונים...'); return readAll(); }) : say('ה-BMS לא מחובר. לחצו על "חיבור ל-BMS".');
$('demo').onclick = () => {
  if (link) { const old = link; link = null; old.device.gatt.disconnect(); }
  log = ['demo']; show(SAMPLES.demo()); say('אלה נתוני הדגמה, לא BMS אמיתי.');
};
$('copy').onclick = async () => {
  const text = 'Daly BMS report\n' + navigator.userAgent + '\n' + (last ? last.name + ' ' + last.proto : 'no data') + '\n' + log.join('\n');
  try { await navigator.clipboard.writeText(text); say('הדוח הועתק. אפשר להדביק אותו בהודעה.'); } catch { say('ההעתקה נכשלה בדפדפן הזה.'); }
};
