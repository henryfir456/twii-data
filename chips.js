// 小台股：估值位階＋籌碼面（不需安裝任何套件，Node 18 以上）
// - 大盤本益比／股價淨值比／殖利率：證交所「個股日本益比、殖利率及股價淨值比」(BWIBBU_d, 2005-09 起)
//   用市值加權合成大盤數字：本益比＝Σ市值／Σ(市值÷本益比)（虧損股不計），股價淨值比同理
//   市值＝收盤價 × 目前已發行股數（證交所 OpenAPI t187ap03_L；歷史股數變化不大，下市公司不計）
// - 融資餘額：證交所 MI_MARGN「融資金額(仟元)」今日餘額
// - 融資維持率（推估）：Σ(各股融資張數 × 1000 × 收盤價) ÷ 融資金額；證交所官方是整戶計算（含融券），只看趨勢
// - 外資台指期淨未平倉：期交所三大法人（期交所只開放近 3 年）
// 歷史資料由公開 repo henryfir456/twii-data 的 GitHub Actions 每天補齊（chips.json），本機再自己補最新幾天。
//
// 指令：node chips.js backfill <檔案> [分鐘]   回補歷史（給 GitHub Actions 用）
//       node chips.js update <檔案>             補最近幾個交易日
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const TW = 'https://www.twse.com.tw/rwd/zh';
const REMOTE = 'https://raw.githubusercontent.com/henryfir456/twii-data/main/chips.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const n = v => { const x = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(x) ? x : null; };
const log = (...a) => console.log(new Date().toLocaleString('zh-TW', { hour12: false }), '[籌碼]', ...a);
const tpeNow = () => new Date(Date.now() + 8 * 3600e3);
const iso = dt => dt.toISOString().slice(0, 10);
const GAP = Number(process.env.CHIPS_GAP_MS) || 2500; // 證交所會擋太快的連續請求

async function fetchRaw(url, opts = {}, ms = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  } finally { clearTimeout(t); }
}
let lastHit = 0;
async function twse(url) { // 證交所 JSON；沒資料（假日）回 null；被擋就等一下重試
  for (let i = 0; i < 4; i++) {
    const wait = lastHit + GAP - Date.now(); if (wait > 0) await sleep(wait);
    lastHit = Date.now();
    try {
      const j = JSON.parse((await fetchRaw(url)).toString('utf8'));
      if (j.stat && j.stat !== 'OK') return null;
      return j;
    } catch (e) { if (i === 3) throw e; await sleep(10000 * (i + 1)); }
  }
}
// 證交所 JSON 的表格有好幾種擺法：{fields,data}、{tables:[...]}、舊版 fields9/data9
function tables(j) {
  const out = [];
  if (!j) return out;
  if (Array.isArray(j.fields) && Array.isArray(j.data)) out.push({ title: j.title || '', fields: j.fields, data: j.data });
  for (const t of j.tables || []) if (t && Array.isArray(t.fields) && Array.isArray(t.data)) out.push(t);
  for (const k of Object.keys(j)) { const m = k.match(/^fields(\d+)$/); if (m && Array.isArray(j['data' + m[1]])) out.push({ title: '', fields: j[k], data: j['data' + m[1]] }); }
  return out;
}

// ---------- 資料來源 ----------
let sharesCache = { at: 0, map: null };
async function shares() { // 公司代號 → 已發行普通股數（每天更新一次）
  if (sharesCache.map && Date.now() - sharesCache.at < 24 * 3600e3) return sharesCache.map;
  const arr = JSON.parse((await fetchRaw('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', {}, 60000)).toString('utf8'));
  const map = new Map();
  for (const r of arr) { const s = n(r['已發行普通股數或TDR原股發行股數']); if (r['公司代號'] && s > 0) map.set(String(r['公司代號']).trim(), s); }
  if (map.size < 500) throw new Error('股數資料太少');
  sharesCache = { at: Date.now(), map };
  return map;
}
const closeCache = new Map();
async function closes(d) { // 日期 → Map(代號 → 收盤價)
  if (closeCache.has(d)) return closeCache.get(d);
  const j = await twse(`${TW}/afterTrading/MI_INDEX?date=${d.replace(/-/g, '')}&type=ALLBUT0999&response=json`);
  const map = new Map();
  for (const t of tables(j)) {
    const ic = t.fields.indexOf('證券代號'), ip = t.fields.indexOf('收盤價');
    if (ic < 0 || ip < 0) continue;
    for (const r of t.data) { const p = n(r[ip]); if (p > 0) map.set(String(r[ic]).trim(), p); }
  }
  const out = map.size ? map : null;
  closeCache.set(d, out); if (closeCache.size > 6) closeCache.delete(closeCache.keys().next().value);
  return out;
}
// 大盤本益比、股價淨值比、殖利率（市值加權）
async function valuation(d) {
  const j = await twse(`${TW}/afterTrading/BWIBBU_d?date=${d.replace(/-/g, '')}&selectType=ALL&response=json`);
  const t = tables(j).find(x => x.fields.includes('本益比'));
  if (!t) return null;
  const f = k => t.fields.findIndex(x => x.startsWith(k));
  const iC = f('證券代號'), iP = f('收盤價'), iPE = f('本益比'), iPB = f('股價淨值比'), iY = f('殖利率');
  const sh = await shares();
  const px = iP < 0 ? await closes(d) : null;
  let cap = 0, capE = 0, earn = 0, capB = 0, book = 0, capY = 0, div = 0, cnt = 0;
  for (const r of t.data) {
    const code = String(r[iC]).trim(), s = sh.get(code);
    const p = iP >= 0 ? n(r[iP]) : px?.get(code);
    if (!s || !(p > 0)) continue;
    const c = p * s; cap += c; cnt++;
    const pe = n(r[iPE]), pb = n(r[iPB]), y = n(r[iY]);
    if (pe > 0) { capE += c; earn += c / pe; }
    if (pb > 0) { capB += c; book += c / pb; }
    if (y != null) { capY += c; div += c * y / 100; }
  }
  if (cnt < 300 || !earn || !book) return null;
  return { d, pe: +(capE / earn).toFixed(2), pb: +(capB / book).toFixed(3), dy: capY ? +(div / capY * 100).toFixed(2) : null, cap: Math.round(cap / 1e8) };
}
// 融資餘額（億元）＋融資維持率推估
async function margin(d, withRatio) {
  const j = await twse(`${TW}/marginTrading/MI_MARGN?date=${d.replace(/-/g, '')}&selectType=${withRatio ? 'ALL' : 'MS'}&response=json`);
  const ts = tables(j);
  const sum = ts.find(t => t.data.some(r => String(r[0]).startsWith('融資金額')));
  if (!sum) return null;
  const row = sum.data.find(r => String(r[0]).startsWith('融資金額'));
  const amt = n(row[row.length - 1]) * 1000; // 仟元 → 元
  const lotsRow = sum.data.find(r => String(r[0]).startsWith('融資('));
  const out = { d, bal: +(amt / 1e8).toFixed(1), lots: lotsRow ? n(lotsRow[lotsRow.length - 1]) : null };
  if (withRatio && amt > 0) {
    const det = ts.find(t => t.fields[0] === '代號' || t.fields[0] === '股票代號');
    const px = det && await closes(d);
    if (det && px) {
      let mv = 0, k = 0;
      for (const r of det.data) { const p = px.get(String(r[0]).trim()), lots = n(r[6]); if (p > 0 && lots > 0) { mv += lots * 1000 * p; k++; } }
      if (k > 300) out.r = +(mv / amt * 100).toFixed(1);
    }
  }
  return out;
}
// 外資台指期淨未平倉（口）；期交所 CSV 是 Big5，一次最多一年
async function fii(from, to) {
  const body = `queryStartDate=${from.replace(/-/g, '/')}&queryEndDate=${to.replace(/-/g, '/')}&commodityId=TXF`;
  const buf = await fetchRaw('https://www.taifex.com.tw/cht/3/futContractsDateDown', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 60000);
  const txt = new TextDecoder('big5').decode(buf);
  if (!txt.startsWith('日期')) return [];
  const out = [];
  for (const line of txt.split(/\r?\n/).slice(1)) {
    const c = line.split(',');
    if (c.length < 15 || !c[2].includes('外資')) continue;
    const dt = c[0].trim().replace(/\//g, '-');
    if (/^\d{4}-\d{2}-\d{2}$/.test(dt)) out.push({ d: dt, oi: n(c[13]), amt: n(c[14]) != null ? +(n(c[14]) / 1e5).toFixed(1) : null });
  }
  return out;
}

// 期交所查詢的結束日若還沒有資料（假日、盤後前）會整段失敗 → 一個月一段，結束日往前退幾天重試
async function fiiRange(from, to) {
  const out = [];
  for (let s = new Date(from + 'T00:00:00Z'); iso(s) <= to; s = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1))) {
    const monthEnd = iso(new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 0)));
    let e = monthEnd < to ? monthEnd : to;
    for (let tries = 0; tries < (e === to ? 6 : 1) && e >= iso(s); tries++) { // 只有最後一段（可能還沒資料）往前退
      const rows = await fii(iso(s), e); await sleep(3000);
      if (rows.length) { out.push(...rows); break; }
      e = iso(new Date(Date.parse(e) - 864e5));
    }
  }
  return out;
}

// ---------- 存檔與合併 ----------
const KEYS = ['val', 'mg', 'fii'];
const empty = () => ({ updated: 0, val: [], mg: [], fii: [] });
function readFile(f) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); for (const k of KEYS) j[k] = j[k] || []; return j; } catch (e) { return empty(); } }
function upsert(arr, row) { // 依日期合併（同一天新的蓋舊的，但不把已有欄位蓋成空）
  const i = arr.findIndex(x => x.d === row.d);
  if (i >= 0) arr[i] = { ...arr[i], ...Object.fromEntries(Object.entries(row).filter(([, v]) => v != null)) }; else arr.push(row);
}
function finish(j) { for (const k of KEYS) j[k].sort((a, b) => (a.d < b.d ? -1 : 1)); j.updated = Date.now(); return j; }
function merge(a, b) { const j = { ...empty(), ...a }; for (const k of KEYS) { j[k] = [...(a[k] || [])]; for (const r of b[k] || []) upsert(j[k], r); } return finish(j); }
const writeFile = (f, j) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, JSON.stringify(finish(j))); };

// 最近的平日（台北時間）；收盤資料 15:00 後、融資 21:30 後才有
function recentWeekdays(k) {
  const out = []; const t = tpeNow();
  for (let i = 0; out.length < k && i < k * 2 + 10; i++) { const x = new Date(t.getTime() - i * 864e5); if (x.getUTCDay() % 6) out.push(iso(x)); }
  return out.reverse();
}
async function updateRecent(j, k = 5) {
  const have = Object.fromEntries(KEYS.map(key => [key, new Set(j[key].map(r => r.d))]));
  const today = iso(tpeNow()), hm = tpeNow().getUTCHours() * 60 + tpeNow().getUTCMinutes();
  for (const d of recentWeekdays(k)) {
    if (!have.val.has(d) && (d < today || hm >= 15 * 60)) { try { const v = await valuation(d); if (v) upsert(j.val, v); } catch (e) { log('本益比', d, e.message); } }
    const m = j.mg.find(r => r.d === d);
    if ((!m || m.r == null) && (d < today || hm >= 21 * 60 + 30)) { try { const v = await margin(d, true); if (v) upsert(j.mg, v); } catch (e) { log('融資', d, e.message); } }
  }
  try { const f0 = iso(new Date(tpeNow().getTime() - Math.max(40, k * 1.5) * 864e5)), lastF = j.fii.at(-1)?.d; for (const r of await fiiRange(lastF && lastF < f0 ? lastF : f0, today)) upsert(j.fii, r); } catch (e) { log('外資期貨', e.message); }
  return finish(j);
}

// 回補：本益比每月最後一個交易日（2005-09 起）、融資每週最後一個交易日（2008 起，交易日取自 twii.json）、外資期貨近 3 年
async function backfill(f, minutes = 300, twiiFile) {
  const j = readFile(f);
  const stopAt = Date.now() + minutes * 60e3;
  const save = () => writeFile(f, j);
  const vHave = new Set(j.val.map(r => r.d.slice(0, 7)));
  // 1) 本益比：每月月底往前找到有資料的那天
  const now = tpeNow();
  for (let y = 2005, m = 9; y < now.getUTCFullYear() || (y === now.getUTCFullYear() && m < now.getUTCMonth() + 1); m === 12 ? (m = 1, y++) : m++) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    if (vHave.has(ym) || Date.now() > stopAt) continue;
    for (let day = new Date(Date.UTC(y, m, 0)).getUTCDate(), tries = 0; tries < 6; day--, tries++) {
      const d = `${ym}-${String(day).padStart(2, '0')}`;
      const dow = new Date(d + 'T00:00:00Z').getUTCDay(); if (dow === 0 || dow === 6) continue;
      try { const v = await valuation(d); if (v) { upsert(j.val, v); log('本益比', d, v.pe, v.pb); break; } } catch (e) { log('本益比', d, e.message); }
    }
    if (j.val.length % 12 === 0) save();
  }
  save();
  // 2) 外資台指期：近 3 年，每段一年
  for (let y = Math.max(2024, now.getUTCFullYear() - 2); y <= now.getUTCFullYear(); y++) { // 期交所只開放 2024 年起
    try { const rows = await fiiRange(`${y}-01-01`, y === now.getUTCFullYear() ? iso(now) : `${y}-12-31`); for (const r of rows) upsert(j.fii, r); log('外資期貨', y, rows.length); } catch (e) { log('外資期貨', y, e.message); }
  }
  save();
  // 3) 融資：每週最後一個交易日＋最近 120 個交易日每天
  let days = [];
  try { const tj = JSON.parse(fs.readFileSync(twiiFile, 'utf8')).chart.result[0]; days = [...new Set(tj.timestamp.map(t => iso(new Date(t * 1000 + 8 * 3600e3))))].sort(); } catch (e) { log('讀不到交易日', e.message); }
  const pick = new Set(days.slice(-120));
  days.forEach((d, i) => { const nx = days[i + 1]; const wk = x => { const t = new Date(x + 'T00:00:00Z'); return Math.floor((t.getTime() / 864e5 + 3) / 7); }; if (!nx || wk(nx) !== wk(d)) pick.add(d); });
  const mHave = new Set(j.mg.filter(r => r.r != null).map(r => r.d));
  const list = [...pick].filter(d => !mHave.has(d)).sort().reverse(); // 從最近的往回補
  let c = 0;
  for (const d of list) {
    if (Date.now() > stopAt) { log('時間到，下次再補'); break; }
    try { const v = await margin(d, true); if (v) upsert(j.mg, v); } catch (e) { log('融資', d, e.message); }
    if (++c % 25 === 0) { save(); log('融資', d, `${c}/${list.length}`); }
  }
  await updateRecent(j, 5);
  save();
  return j;
}

// ---------- 本機伺服器用 ----------
const LOCAL = path.join(__dirname, 'data', 'chips.json');
let mem = null, busy = null, lastSync = 0;
function get() { if (!mem) mem = readFile(LOCAL); return mem; }
async function sync(force) { // 下載 GitHub 上的歷史 → 合併本機 → 補最近幾天
  if (busy) return busy;
  if (!force && Date.now() - lastSync < 2 * 3600e3) return;
  busy = (async () => {
    let j = get();
    try { const remote = JSON.parse((await fetchRaw(REMOTE + '?t=' + Date.now(), {}, 60000)).toString('utf8')); j = merge(remote, j); } catch (e) { log('下載歷史失敗', e.message); }
    try { j = await updateRecent(j, 5); } catch (e) { log('更新失敗', e.message); }
    mem = j; lastSync = Date.now();
    try { writeFile(LOCAL, j); } catch (e) { /* 寫不進去就算了 */ }
  })().finally(() => { busy = null; });
  return busy;
}
function start() { sync(true); setInterval(() => sync(false), 30 * 60e3).unref(); }

module.exports = { get, sync, start, status: () => ({ busy: !!busy, lastSync }), _test: { valuation, margin, fii, closes, tables, merge, updateRecent } };

if (require.main === module) {
  const [cmd, f = 'chips.json', a3] = process.argv.slice(2);
  (async () => {
    if (cmd === 'backfill') await backfill(f, Number(a3) || 300, process.env.TWII_FILE || 'twii.json');
    else if (cmd === 'update') { const j = await updateRecent(readFile(f), Math.max(7, Number(a3) || 7)); writeFile(f, j); }
    else { console.log('用法：node chips.js backfill|update <檔案> [分鐘]'); return; }
    const j = readFile(f); log('完成', KEYS.map(k => `${k} ${j[k].length} 筆 ${j[k][0]?.d || ''}～${j[k].at(-1)?.d || ''}`).join('｜'));
  })().catch(e => { console.error(e); process.exit(1); });
}
