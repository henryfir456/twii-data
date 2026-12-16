// 小台股：散戶多空比（小台 MTX、微台 TMF）
// 定義（和永豐期貨等券商的「散戶多空比」相同）：
//   散戶多單 ＝ 全市場未平倉 − 三大法人多單未平倉
//   散戶空單 ＝ 全市場未平倉 − 三大法人空單未平倉
//   多空比   ＝ (散戶多單 − 散戶空單) ÷ 全市場未平倉 ＝ (法人空單 − 法人多單) ÷ 全市場未平倉
// 正數＝散戶偏多（常被當成反向指標：散戶越看多越危險）。
//
// 資料（期交所盤後，Big5 CSV，一次查一個月）：
//   futDataDown            期貨每日交易行情 → 各到期月份「一般」時段未沖銷契約數加總＝全市場未平倉
//   futContractsDateDown   三大法人區分各期貨契約 → 多方／空方未平倉口數（期交所只開放 2024-01 以後）
// 微台 2024-07-29 才上市。合併數字把微台口數 ÷5（微台每點 10 元、小台 50 元）。
//
// 歷史由公開 repo henryfir456/twii-data 的 GitHub Actions 每天產生 retail.json，本機下載後再自己補最近幾天；
// 下載不到時本機自己從 2024-01 回補（約 150 個請求，每個間隔 3 秒，約 8 分鐘）。
//
// 指令：node retail.js backfill <檔案>   回補 2024-01 起全部（給 GitHub Actions 用，順便抓加權指數收盤）
//       node retail.js update <檔案>     補最近 40 天
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const REMOTE = 'https://raw.githubusercontent.com/henryfir456/twii-data/main/retail.json';
const TEST = !!process.env.TWQ_TEST;
const GAP = TEST ? 0 : 3000;
const FROM = '2024-01-01';
const CIDS = { m: ['MTX', 'MXF'], t: ['TMF', 'TMF'] }; // [每日行情代號, 三大法人代號]（三大法人的小台叫 MXF）
const TMF_W = 0.2; // 微台換算成小台口數
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = v => { const x = parseFloat(String(v ?? '').replace(/[,\s]/g, '')); return Number.isFinite(x) ? x : null; };
const log = (...a) => console.log(new Date().toLocaleString('zh-TW', { hour12: false }), '[散戶多空]', ...a);
const tpe = () => new Date(Date.now() + 8 * 3600e3);
const iso = dt => dt.toISOString().slice(0, 10);

async function post(url, body, ms = 60000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { method: 'POST', body, signal: ctrl.signal, headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { return new TextDecoder('big5').decode(buf); } // 期交所是 Big5
  } finally { clearTimeout(t); }
}
let lastHit = 0;
async function taifex(url, body) { // 期交所會擋太快的連續請求
  for (let i = 0; i < 3; i++) {
    const wait = lastHit + GAP - Date.now(); if (wait > 0) await sleep(wait);
    lastHit = Date.now();
    try { return await post(url, body); } catch (e) { if (i === 2) throw e; await sleep(8000 * (i + 1)); }
  }
}
// CSV → { head:[欄名], rows:[[...]] }；沒資料時期交所回 HTML 或空白
function csv(txt) {
  const lines = String(txt || '').replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length || /<html|<!doctype/i.test(lines[0])) return { head: [], rows: [] };
  const split = l => l.split(',').map(s => s.trim().replace(/^"|"$/g, ''));
  return { head: split(lines[0]), rows: lines.slice(1).map(split) };
}
const col = (head, ...keys) => head.findIndex(h => keys.some(k => h.startsWith(k)));
const qd = d => d.replace(/-/g, '/');
const normD = s => { const m = String(s).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null; };

// 全市場未平倉：一般時段、單一月份（排除價差「202501/202502」）的未沖銷契約數加總
async function marketOI(cid, from, to) {
  const { head, rows } = csv(await taifex('https://www.taifex.com.tw/cht/3/futDataDown', `down_type=1&commodity_id=${cid}&commodity_id2=&queryStartDate=${qd(from)}&queryEndDate=${qd(to)}`));
  const iD = col(head, '交易日期'), iM = col(head, '到期月份'), iOI = col(head, '未沖銷'), iS = col(head, '交易時段');
  const out = new Map();
  if (iD < 0 || iOI < 0) return out;
  for (const r of rows) {
    const d = normD(r[iD]); if (!d) continue;
    if (iS >= 0 && r[iS] && !r[iS].includes('一般')) continue;
    if (iM >= 0 && r[iM].includes('/')) continue;
    const v = num(r[iOI]); if (v == null) continue;
    out.set(d, (out.get(d) || 0) + v);
  }
  return out;
}
// 三大法人多方／空方未平倉口數（三種身份加總）
async function instOI(cid, from, to) {
  const { head, rows } = csv(await taifex('https://www.taifex.com.tw/cht/3/futContractsDateDown', `queryStartDate=${qd(from)}&queryEndDate=${qd(to)}&commodityId=${cid}`));
  const iD = col(head, '日期'), iL = col(head, '多方未平倉口數'), iS = col(head, '空方未平倉口數');
  const out = new Map();
  if (iD < 0 || iL < 0 || iS < 0) return out;
  for (const r of rows) {
    const d = normD(r[iD]); const l = num(r[iL]), s = num(r[iS]);
    if (!d || l == null || s == null) continue;
    const o = out.get(d) || { l: 0, s: 0, k: 0 }; o.l += l; o.s += s; o.k++; out.set(d, o);
  }
  return out;
}
// 加權指數收盤（證交所每月一次；只有 GitHub Actions 回補時用，本機用 hist-TWII.json）
async function taiexMonth(ym) {
  const r = await fetch(`https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${ym.replace('-', '')}01&response=json`, { headers: { 'User-Agent': UA } });
  const j = await r.json();
  const out = new Map();
  for (const row of j.data || []) { const m = String(row[0]).match(/^(\d+)\/(\d+)\/(\d+)$/); if (m) out.set(`${+m[1] + 1911}-${m[2]}-${m[3]}`, num(row[4])); }
  return out;
}

// 一個月一段；最後一段結束日若還沒資料（假日、盤後前）就往前退
function months(from, to) {
  const out = [];
  for (let s = new Date(from + 'T00:00:00Z'); iso(s) <= to; s = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1))) {
    const end = iso(new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 0)));
    out.push([iso(s) < from ? from : iso(s), end < to ? end : to]);
  }
  return out;
}
async function fetchRange(from, to, onMonth = () => {}) {
  const rows = new Map();
  const get = d => { if (!rows.has(d)) rows.set(d, { d }); return rows.get(d); };
  const segs = months(from, to);
  for (let i = 0; i < segs.length; i++) {
    const [a, b] = segs[i];
    for (const [k, [cid, icid]] of Object.entries(CIDS)) {
      if (k === 't' && b < '2024-07-29') continue;
      let oi = new Map(), inst = new Map();
      try { oi = await marketOI(cid, a, b); } catch (e) { log(cid, '未平倉', a, e.message); }
      try { inst = await instOI(icid, a, b); } catch (e) { log(icid, '三大法人', a, e.message); }
      if (!oi.size || !inst.size) log(cid, a, '～', b, `未平倉 ${oi.size} 天、三大法人 ${inst.size} 天`);
      for (const [d, v] of oi) { const x = inst.get(d); if (x && v > 0) get(d)[k] = { oi: v, l: x.l, s: x.s }; }
    }
    onMonth(i + 1, segs.length, a);
  }
  return [...rows.values()].filter(r => r.m || r.t);
}

// ---------- 存檔與合併 ----------
const empty = () => ({ updated: 0, rows: [] });
function readFile(f) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.rows = j.rows || []; return j; } catch (e) { return empty(); } }
function upsert(arr, row) { const i = arr.findIndex(x => x.d === row.d); if (i >= 0) arr[i] = { ...arr[i], ...row }; else arr.push(row); }
function finish(j) { j.rows.sort((a, b) => (a.d < b.d ? -1 : 1)); j.updated = Date.now(); return j; }
function merge(a, b) { const j = { ...empty(), rows: [...(a.rows || [])] }; for (const r of b.rows || []) upsert(j.rows, r); return finish(j); }
const writeFile = (f, j) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, JSON.stringify(finish(j))); };

async function updateRecent(j, days = 40) {
  const to = iso(tpe()), from = iso(new Date(tpe().getTime() - days * 864e5));
  const last = j.rows.at(-1)?.d;
  for (const r of await fetchRange(last && last < from ? last : from, to)) upsert(j.rows, r);
  return finish(j);
}
async function backfill(f, withIndex) {
  const j = readFile(f);
  const have = new Set(j.rows.filter(r => r.m).map(r => r.d.slice(0, 7)));
  const to = iso(tpe());
  const curYm = to.slice(0, 7);
  for (const [a, b] of months(FROM, to)) {
    if (have.has(a.slice(0, 7)) && a.slice(0, 7) < curYm) continue;
    for (const r of await fetchRange(a, b)) upsert(j.rows, r);
    log('回補', a.slice(0, 7), j.rows.length, '天');
    writeFile(f, j);
  }
  if (withIndex) await fillIndex(j);
  writeFile(f, j);
  return j;
}
async function fillIndex(j) {
  const need = [...new Set(j.rows.filter(r => r.ix == null).map(r => r.d.slice(0, 7)))];
  for (const ym of need) {
    try { const m = await taiexMonth(ym); for (const r of j.rows) if (m.has(r.d)) r.ix = m.get(r.d); } catch (e) { log('加權指數', ym, e.message); }
    await sleep(2500);
  }
}

// ---------- 計算 ----------
// 每月第三個星期三＝小台、微台月契約最後結算日。結算日和前後一天未平倉會因轉倉、到期大幅變動。
function settleDay(ym) { const [y, m] = ym.split('-').map(Number); const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return `${ym}-${String(1 + ((3 - first + 7) % 7) + 14).padStart(2, '0')}`; }
function ratioOf(r, k) {
  if (k === 'c') { // 合併：微台 ÷5
    if (!r.m) return null;
    const t = r.t || { oi: 0, l: 0, s: 0 };
    const oi = r.m.oi + t.oi * TMF_W;
    return oi > 0 ? ((r.m.s + t.s * TMF_W) - (r.m.l + t.l * TMF_W)) / oi : null;
  }
  const x = r[k]; return x && x.oi > 0 ? (x.s - x.l) / x.oi : null;
}
// 每一天：多空比、散戶多單、散戶空單、是否結算前後
function series(rows) {
  const days = rows.map(r => r.d);
  const settleNear = new Set();
  for (const ym of new Set(days.map(d => d.slice(0, 7)))) {
    const s = settleDay(ym); let i = days.findIndex(d => d >= s); if (i < 0) continue;
    for (const k of [i - 1, i, i + 1]) if (days[k]) settleNear.add(days[k]);
  }
  return rows.map(r => {
    const o = { d: r.d, ix: r.ix ?? null, st: settleNear.has(r.d) || undefined };
    for (const k of ['m', 't', 'c']) { const v = ratioOf(r, k); if (v != null) o[k] = +v.toFixed(4); }
    if (r.m) { o.ml = r.m.oi - r.m.l; o.ms = r.m.oi - r.m.s; o.moi = r.m.oi; }
    if (r.t) { o.tl = r.t.oi - r.t.l; o.ts = r.t.oi - r.t.s; o.toi = r.t.oi; }
    return o;
  });
}
const HS = [1, 5, 10, 20];
function stats(rets) {
  const v = rets.filter(x => x != null).sort((a, b) => a - b);
  if (!v.length) return { n: 0 };
  const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];
  return { n: v.length, win: v.filter(x => x > 0).length / v.length, avg: v.reduce((a, b) => a + b, 0) / v.length, p50: q(0.5) };
}
// 反向指標回測：依多空比在歷史中的位置分五組，看之後 1/5/10/20 個交易日加權指數報酬
function backtest(S, k, closes, skipSettle) {
  const ci = new Map(closes.map((r, i) => [r.d, i]));
  const pts = S.filter(s => s[k] != null && ci.has(s.d) && !(skipSettle && s.st));
  if (pts.length < 60) return null;
  const fwd = (d, h) => { const i = ci.get(d), j = i + h; return j < closes.length ? closes[j].c / closes[i].c - 1 : null; };
  const vals = pts.map(p => p[k]).sort((a, b) => a - b);
  const cut = [0.2, 0.4, 0.6, 0.8].map(p => vals[Math.floor(p * (vals.length - 1))]);
  const grp = v => cut.findIndex(c => v <= c) < 0 ? 4 : cut.findIndex(c => v <= c);
  const ext = [vals[Math.floor(0.1 * (vals.length - 1))], vals[Math.floor(0.9 * (vals.length - 1))]];
  const mk = sel => Object.fromEntries(HS.map(h => [h, stats(pts.filter(sel).map(p => fwd(p.d, h)))]));
  const groups = [0, 1, 2, 3, 4].map(g => ({ lo: g ? cut[g - 1] : vals[0], hi: g < 4 ? cut[g] : vals.at(-1), r: mk(p => grp(p[k]) === g) }));
  // 多空比和之後 5 日報酬的相關係數
  const pr = pts.map(p => [p[k], fwd(p.d, 5)]).filter(x => x[1] != null);
  const mx = pr.reduce((a, b) => a + b[0], 0) / pr.length, my = pr.reduce((a, b) => a + b[1], 0) / pr.length;
  let sxy = 0, sxx = 0, syy = 0; for (const [x, y] of pr) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  // 前後兩半各算一次（同一組切點），看結果穩不穩
  const midD = pts[Math.floor(pts.length / 2)].d;
  const halves = [[p => p.d < midD, pts[0].d, midD], [p => p.d >= midD, midD, pts.at(-1).d]].map(([inH, a, b]) => ({ from: a, to: b,
    lo: mk(p => inH(p) && grp(p[k]) === 0), hi: mk(p => inH(p) && grp(p[k]) === 4), base: mk(inH) }));
  return { n: pts.length, from: pts[0].d, to: pts.at(-1).d, cut, ext, base: mk(() => true), groups, halves,
    low10: { v: ext[0], r: mk(p => p[k] <= ext[0]) }, high10: { v: ext[1], r: mk(p => p[k] >= ext[1]) },
    corr5: sxx && syy ? sxy / Math.sqrt(sxx * syy) : null };
}

// ---------- 本機伺服器用 ----------
const DATA = path.join(__dirname, '..', 'data');
const LOCAL = path.join(DATA, 'retail.json');
const HIST = path.join(DATA, 'hist-TWII.json');
let mem = null, busy = null, lastSync = 0, progress = null, err = null;
function get() { if (!mem) mem = readFile(LOCAL); return mem; }
async function sync(force) { // 下載 GitHub 上的歷史 → 合併本機 → 補最近幾天；都沒有就自己回補
  if (busy) return busy;
  if (!force && Date.now() - lastSync < 2 * 3600e3) return;
  busy = (async () => {
    let j = get(); err = null;
    try { const r = await fetch(REMOTE + '?t=' + Date.now(), { headers: { 'User-Agent': UA } }); if (r.ok) { j = merge(await r.json(), j); mem = j; } } catch (e) { log('下載歷史失敗', e.message); }
    try {
      if (j.rows.length < 200) { // 下載不到歷史：自己回補
        progress = { done: 0, total: 0 };
        for (const r of await fetchRange(FROM, iso(tpe()), (done, total) => { progress = { done, total }; })) upsert(j.rows, r);
        finish(j);
      } else j = await updateRecent(j, 40);
    } catch (e) { err = e.message; log('更新失敗', e.message); }
    progress = null; mem = j; lastSync = Date.now();
    try { writeFile(LOCAL, j); } catch (e) { /* 寫不進去就算了 */ }
  })().finally(() => { busy = null; });
  return busy;
}
function start() { sync(true); setInterval(() => { const h = tpe().getUTCHours(); if (h >= 15 || h < 1) sync(false); }, 30 * 60e3).unref(); }

function closesFrom(j) {
  let rows = [];
  try { rows = (JSON.parse(fs.readFileSync(HIST, 'utf8')).rows || []).filter(r => r.c > 0).map(r => ({ d: r.d, c: r.c })); } catch (e) { /* 沒有就用 retail.json 裡的 ix */ }
  const last = rows.at(-1)?.d || '';
  for (const r of j.rows) if (r.ix > 0 && r.d > last) rows.push({ d: r.d, c: r.ix });
  if (rows.length < 100) rows = j.rows.filter(r => r.ix > 0).map(r => ({ d: r.d, c: r.ix }));
  return rows.sort((a, b) => (a.d < b.d ? -1 : 1));
}
function pctRank(S, k, v) { const vals = S.map(s => s[k]).filter(x => x != null); return vals.length ? vals.filter(x => x < v).length / Math.max(1, vals.length - 1) : null; }
let viewCache = { key: '', v: null };
function view() {
  const j = get();
  let hm = 0; try { hm = fs.statSync(HIST).mtimeMs; } catch (e) { /* 還沒有 */ }
  const key = `${j.updated}|${j.rows.length}|${hm}|${Math.floor(Date.now() / 600e3)}`;
  if (viewCache.key === key) return { ...viewCache.v, busy: !!busy, progress, err };
  const S = series(j.rows);
  const closes = closesFrom(j);
  const cmap = new Map(closes.map(r => [r.d, r.c]));
  for (const s of S) if (s.ix == null && cmap.has(s.d)) s.ix = cmap.get(s.d);
  const last = S.at(-1) || null;
  const bt = {}; for (const k of ['m', 't', 'c']) bt[k] = { all: backtest(S, k, closes, false), ex: backtest(S, k, closes, true) };
  const now = last ? Object.fromEntries(['m', 't', 'c'].filter(k => last[k] != null).map(k => [k, { v: last[k], pct: pctRank(S, k, last[k]) }])) : {};
  const v = { updated: j.updated, busy: !!busy, progress, err, n: S.length, last, now, series: S, bt, nextSettle: settleNext() };
  if (S.length) viewCache = { key, v };
  return v;
}
function settleNext() { const t = iso(tpe()); const ym = t.slice(0, 7); const s = settleDay(ym); if (s >= t) return s; const [y, m] = ym.split('-').map(Number); return settleDay(m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`); }
// 首頁摘要用：今天的合併多空比與一句話
function brief() {
  const j = get(); if (j.rows.length < 60) return null;
  const S = series(j.rows), last = S.at(-1); const k = last.c != null ? 'c' : 'm';
  const p = pctRank(S, k, last[k]);
  return { d: last.d, v: last[k], pct: p, st: !!last.st, text: p >= 0.9 ? '散戶極度偏多（反向偏空）' : p >= 0.7 ? '散戶偏多' : p <= 0.1 ? '散戶極度偏空（反向偏多）' : p <= 0.3 ? '散戶偏空' : '中性' };
}

module.exports = { get, sync, start, view, brief, status: () => ({ busy: !!busy, lastSync, progress, err }), _test: { csv, marketOI, instOI, series, backtest, settleDay, ratioOf, merge, fetchRange } };

if (require.main === module) {
  const [cmd, f = 'retail.json'] = process.argv.slice(2);
  (async () => {
    if (cmd === 'backfill') await backfill(f, true);
    else if (cmd === 'update') { const j = await updateRecent(readFile(f), 40); await fillIndex(j); writeFile(f, j); }
    else { console.log('用法：node retail.js backfill|update <檔案>'); return; }
    const j = readFile(f); log('完成', j.rows.length, '天', j.rows[0]?.d, '～', j.rows.at(-1)?.d, '最後一天', JSON.stringify(j.rows.at(-1)));
  })().catch(e => { console.error(e); process.exit(1); });
}
