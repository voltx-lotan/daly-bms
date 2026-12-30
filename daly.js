// Daly BMS protocol. Besides reads (0x03) it can only write the exact values in FIX, nothing else.
// Register addresses: github.com/syssi/esphome-daly-bms (Apache-2.0), docs/protocol-register-map.md
(function (root) {
  'use strict';
  const PROTOCOLS = {
    D2: { req: 0xd2, resp: 0xd2, status: [[0x00, 62]], settings: [[0x80, 41]], version: [[0xa9, 16]] },
    // 0x120 and 0x123-0x12f are skipped on purpose.
    P81: { req: 0x81, resp: 0x51, status: [[0x00, 64], [0x41, 62]], settings: [[0x100, 32], [0x121, 2], [0x130, 48]], version: [[0x178, 14]] },
  };

  function crc16(bytes) {
    let crc = 0xffff;
    for (const b of bytes) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
    return crc;
  }

  function readFrame(address, start, count) {
    const f = [address, 0x03, start >> 8, start & 255, count >> 8, count & 255];
    const c = crc16(f);
    return Uint8Array.from([...f, c & 255, c >> 8]);
  }

  // Safe limits for 4.2 V NMC cells (D2 protocol only): register -> the only value allowed.
  // The BMS itself sets the high-cell warning (0x8b) to 100 mV below 0x8c.
  const FIX = { 0x81: 3600, 0x8c: 4200 };
  const RESTART = 0xf0;
  function writeFrame(reg) {
    const value = reg === RESTART ? 1 : FIX[reg];
    if (value === undefined) throw new Error('register not allowed');
    const f = [0xd2, 0x06, reg >> 8, reg & 255, value >> 8, value & 255], c = crc16(f);
    return Uint8Array.from([...f, c & 255, c >> 8]);
  }

  // Old A5 protocol: read-only SOC request, used just to recognise those models.
  function a5Probe() {
    const f = [0xa5, 0x40, 0x90, 0x08, 0, 0, 0, 0, 0, 0, 0, 0];
    return Uint8Array.from([...f, f.reduce((a, b) => a + b, 0) & 255]);
  }

  // Bluetooth may split a reply into pieces. Feed bytes in, get a whole checked reply out.
  class Assembler {
    constructor(resp, count) { this.resp = resp; this.len = count * 2; this.buf = []; }
    push(bytes) {
      this.buf.push(...bytes);
      for (let i = 0; i + this.len + 5 <= this.buf.length; i++) {
        if (this.buf[i] !== this.resp || this.buf[i + 1] !== 0x03 || this.buf[i + 2] !== this.len) continue;
        const f = this.buf.slice(i, i + this.len + 5);
        if (crc16(f.slice(0, -2)) === (f[f.length - 2] | (f[f.length - 1] << 8))) return f;
      }
      return null;
    }
  }

  function toRegisters(frame, start, regs) {
    for (let i = 0; i < frame[2] / 2; i++) regs[start + i] = (frame[3 + i * 2] << 8) | frame[4 + i * 2];
    return regs;
  }

  const temp = (r) => (r === undefined || r === 0 || r === 255 || r === 0xffff ? null : r - 40);
  const S = {
    mv: (r) => [(r / 1000).toFixed(3), 'V'],
    v: (r) => [(r / 10).toFixed(1), 'V'],
    a: (r) => [Math.abs((r - 30000) / 10).toFixed(1), 'A'],
    c: (r) => (r >= 255 ? ['לא מוגדר', ''] : [String(r - 40), '°C']),
    dc: (r) => (r >= 255 ? ['לא מוגדר', ''] : [String(r), '°C']),
    pct: (r) => [(r / 10).toFixed(1), '%'],
    sec: (r) => (r === 0xffff ? ['כבוי', ''] : [String(r), 'שניות']),
    n: (r) => [String(r), ''],
    sw: (r) => [r ? 'פעיל' : 'כבוי', ''],
    dmv: (r) => [String(r), 'mV'],
    type: (r) => [['LiFePO4', 'NMC (ליתיום-יון)', 'LTO', 'נתרן-יון'][r] || 'לא ידוע (' + r + ')', ''],
  };
  // [label, D2 register, P81 register, format]
  const SETTINGS = [
    ['סוללה', [
      ['סוג סוללה', 0x89, 0x113, 'type'], ['מספר תאים', 0x83, 0x103, 'n'],
      ['מתח ייחוס לתא', 0x81, 0x114, 'mv'], ['אחוז טעינה (SOC)', 0xa7, 0x116, 'pct'],
      ['זמן עד שינה', 0x8a, 0x115, 'sec'],
    ]],
    ['מתח תא', [
      ['גבוה מדי - אזהרה', 0x8b, 0x130, 'mv'], ['גבוה מדי - ניתוק', 0x8c, 0x131, 'mv'],
      ['נמוך מדי - אזהרה', 0x8d, 0x134, 'mv'], ['נמוך מדי - ניתוק', 0x8e, 0x135, 'mv'],
      ['הפרש בין תאים - אזהרה', 0x9f, 0x15a, 'dmv'], ['הפרש בין תאים - ניתוק', 0xa0, 0x15b, 'dmv'],
    ]],
    ['מתח סוללה כולל', [
      ['גבוה מדי - אזהרה', 0x8f, 0x138, 'v'], ['גבוה מדי - ניתוק', 0x90, 0x139, 'v'],
      ['נמוך מדי - אזהרה', 0x91, 0x13c, 'v'], ['נמוך מדי - ניתוק', 0x92, 0x13d, 'v'],
    ]],
    ['זרם', [
      ['טעינה - אזהרה', 0x93, 0x140, 'a'], ['טעינה - ניתוק', 0x94, 0x141, 'a'],
      ['פריקה - אזהרה', 0x95, 0x145, 'a'], ['פריקה - ניתוק', 0x96, 0x146, 'a'],
    ]],
    ['טמפרטורה', [
      ['טעינה, חם מדי - אזהרה', 0x97, 0x14a, 'c'], ['טעינה, חם מדי - ניתוק', 0x98, 0x14b, 'c'],
      ['טעינה, קר מדי - אזהרה', 0x99, 0x14e, 'c'], ['טעינה, קר מדי - ניתוק', 0x9a, 0x14f, 'c'],
      ['פריקה, חם מדי - אזהרה', 0x9b, 0x152, 'c'], ['פריקה, חם מדי - ניתוק', 0x9c, 0x153, 'c'],
      ['פריקה, קר מדי - אזהרה', 0x9d, 0x156, 'c'], ['פריקה, קר מדי - ניתוק', 0x9e, 0x157, 'c'],
      ['הפרש טמפרטורה - אזהרה', 0xa1, 0x15e, 'dc'], ['הפרש טמפרטורה - ניתוק', 0xa2, 0x15f, 'dc'],
    ]],
    ['איזון ומתגים', [
      ['איזון מתחיל ממתח', 0xa3, 0x11a, 'mv'], ['איזון מתחיל בהפרש', 0xa4, 0x11b, 'dmv'],
      ['מתג טעינה', 0xa5, 0x121, 'sw'], ['מתג פריקה', 0xa6, 0x122, 'sw'],
    ]],
  ];

  function decodeSettings(proto, r) {
    const out = SETTINGS.map(([title, rows]) => ({
      title,
      rows: rows.map(([label, d2, p81, fmt]) => {
        const reg = proto === 'D2' ? d2 : p81;
        return r[reg] === undefined ? null : { label, reg, raw: r[reg], text: S[fmt](r[reg]) };
      }).filter(Boolean),
    })).filter((g) => g.rows.length);
    const reg = proto === 'D2' ? 0x80 : 0x109;
    const ah = proto === 'D2' ? r[0x80] / 10 : (r[0x109] * 65536 + r[0x10a]) / 1000;
    if (out[0] && Number.isFinite(ah)) out[0].rows.splice(1, 0, { label: 'קיבולת', reg, raw: r[reg], text: [ah.toFixed(1), 'Ah'] });
    return out;
  }

  function decodeStatus(proto, r) {
    const m = proto === 'D2'
      ? { temps: 0x20, volt: 0x28, cur: 0x29, soc: 0x2a, cells: 0x31, nt: 0x32, cap: 0x30, cyc: 0x33, bal: 0x34, chg: 0x35, dis: 0x36, faults: 0x3a, max: 32 }
      : { temps: 0x30, volt: 0x38, cur: 0x39, soc: 0x3a, cells: 0x3c, nt: 0x3d, cap: 0x4b, cyc: 0x4c, bal: 0x4d, chg: 0x52, dis: 0x53, faults: 0x66, max: 48 };
    const cells = [];
    for (let i = 0; i < Math.min(r[m.cells], m.max); i++) cells.push(r[i] / 1000);
    const temps = [];
    for (let i = 0; i < Math.min(r[m.nt], 8); i++) temps.push(temp(r[m.temps + i]));
    const live = cells.filter((v) => v > 0);
    return {
      cells, temps, voltage: r[m.volt] / 10, current: (r[m.cur] - 30000) / 10, soc: r[m.soc] / 10,
      remaining: r[m.cap] / 10, cycles: r[m.cyc], balancing: r[m.bal] > 0, charge: r[m.chg] === 1, discharge: r[m.dis] === 1,
      delta: live.length ? Math.round((Math.max(...live) - Math.min(...live)) * 1000) : null,
      faults: [0, 1, 2, 3].map((i) => r[m.faults + i] || 0),
    };
  }

  // Alarm names by bit, D2 byte order. P81 has the two bytes swapped.
  const lv = (t) => [t + ' (אזהרה)', t];
  const FAULTS = [
    ['מתח תא גבוה מדי', 'מתח תא נמוך מדי', 'מתח כולל גבוה מדי', 'מתח כולל נמוך מדי', 'חם מדי לטעינה', 'קר מדי לטעינה', 'חם מדי לפריקה', 'קר מדי לפריקה'].flatMap(lv),
    ['זרם טעינה גבוה מדי', 'זרם פריקה גבוה מדי', 'אחוז טעינה גבוה מדי', 'אחוז טעינה נמוך מדי', 'הפרש מתח בין תאים', 'הפרש טמפרטורה'].flatMap(lv),
    ['רכיב הטעינה חם (אזהרה)', 'רכיב הפריקה חם (אזהרה)', 'תקלת חיישן ברכיב הטעינה', 'תקלת חיישן ברכיב הפריקה', 'רכיב הטעינה תקוע', 'רכיב הפריקה תקוע', 'תקלה במעגל הטעינה', 'תקלה במעגל הפריקה',
      'תקלת שבב מדידה', 'תא לא נמדד', 'חיישן טמפרטורה לא נקלט', 'תקלת זיכרון', 'תקלת שעון', 'טעינה מקדימה נכשלה', 'תקלת תקשורת', 'תקלת תקשורת פנימית'],
    [],
  ];
  function faultNames(proto, faults) {
    const out = [];
    faults.forEach((x, i) => {
      const v = proto === 'D2' ? x : ((x & 255) << 8) | (x >> 8);
      for (let b = 0; b < 16; b++) if (v & (1 << b)) out.push(FAULTS[i][b] || 'קוד ' + (i + 1) + '.' + b);
    });
    // Drop a warning when the same alarm is already at the higher level.
    return out.filter((t) => !out.includes(t.replace(' (אזהרה)', '')) || !t.includes(' (אזהרה)'));
  }

  // True only for the case the fix is for: charging blocked by a high-cell alarm although no cell is high.
  function canFix(proto, st, se) {
    if (proto !== 'D2' || !st || !se || se[0x89] !== 1) return false;
    const s = decodeStatus(proto, st);
    return !s.charge && (s.faults[0] & 3) > 0 && Math.abs(s.current) < 1 && s.cells.length > 0
      && Math.max(...s.cells) < 4.1 && Math.min(...s.cells) > 2.5
      && s.temps.length > 0 && s.temps.every((t) => t !== null && t >= 0 && t <= 45);
  }

  function decodeVersion(proto, r) {
    const [start, n] = PROTOCOLS[proto].version[0];
    const str = (a, k) => {
      let s = '';
      for (let i = 0; i < k; i++) for (const c of [r[a + i] >> 8, r[a + i] & 255]) if (c > 31 && c < 127) s += String.fromCharCode(c);
      return s.trim();
    };
    return { software: str(start, n / 2), hardware: str(start + n / 2, n / 2) };
  }

  root.Daly = { PROTOCOLS, crc16, readFrame, writeFrame, FIX, RESTART, faultNames, canFix, a5Probe, Assembler, toRegisters, decodeSettings, decodeStatus, decodeVersion };
})(typeof window === 'undefined' ? globalThis : window);
