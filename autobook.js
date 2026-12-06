/* 한길 관리 — 🏦 거래내역 올리기 (통장 · 카드 · 홈택스 세금계산서)
 * 은행 · 카드사 · 홈택스에서 내려받은 엑셀을 읽어 줄마다 "어떤 기록으로 만들지" 자동 추천
 *  · 통장 입금 → 프로젝트 입금 (고객사 이름 · 남은 금액으로 찾음) / 이자 → 기타수입
 *  · 통장 출금 → 외주비 지급 (업체 이름 · 미지급 금액) 또는 경비 / 카드 대금은 건너뜀 (카드 내역과 두 번 기록 방지)
 *  · 카드 사용 → 경비 (가맹점 이름으로 계정과목 추천)
 *  · 홈택스 매출 세금계산서 → 프로젝트 세금계산서 발행 기록 / 매입 → 경비 (외주업체 것은 건너뜀)
 *  · 이미 손으로 기록한 것과 같으면 "기존 기록과 같음"으로 연결만 (두 번 기록하지 않음)
 * 확인 후 DB 함수 apply_import_lines() 한 번으로 기록 (전부 되거나 전부 안 됨). 같은 줄은 다시 기록하지 않음.
 * 거래처 이름별로 마지막 처리 방법을 기억해 다음 파일에서 자동 추천. supabase/09_auto_records.sql 필요.
 */
'use strict';

const NEED_09 = '이 기능을 쓰려면 Supabase SQL Editor 에서 supabase/09_auto_records.sql 을 한 번 실행해 주세요.';
const BK = { files: [], rows: [], busy: false, filter: 'todo', last: null };
const BK_SRC = { bank: ['🏦', '통장'], card: ['💳', '카드'], tax_sale: ['🧾', '매출 세금계산서'], tax_buy: ['🧾', '매입 세금계산서'] };
const BK_ACT = { payment: '프로젝트 입금', opayment: '외주비 지급', expense: '경비', income: '기타수입 (이자 등)', invoice: '세금계산서 발행', link: '기존 기록과 같음', skip: '건너뛰기', hold: '나중에' };
const BK_METHOD = { bank: '계좌이체', card: '카드', tax_buy: '세금계산서' };

/* ---------- 이름 · 금액 비교 ---------- */
const normName = s => String(s ?? '').replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|\(사\)|사단법인|\(재\)|재단법인/g, '').replace(/[\s()[\]·.,\-_/]/g, '').toLowerCase();
const nameHit = (a, b) => { a = normName(a); b = normName(b); return a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a)); };
const near = (a, b) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.002);
const dayGap = (a, b) => Math.abs(daysBetween(a, b));
const digits = s => String(s ?? '').replace(/\D/g, '');
const lineCls = (src, amt) => src === 'bank' ? (amt > 0 ? 'in' : 'out') : src === 'card' ? 'out' : src === 'tax_sale' ? 'sale' : 'buy';

/* ---------- 계정과목 추천 ---------- */
const acctByName = n => S.accts.find(a => a.active && a.name === n);
// 부가세가 없는 지출(급여 · 보험 · 세금 · 이자 등)은 ÷1.1 하지 않음
const acctVat = id => {
  const a = acctOf(id);
  if (['interest', 'interest_inc', 'dues', 'depr', 'amort', 'bad_debt'].includes(a.tag) || ['tax', 'nonop_inc'].includes(a.pl_class)) return false;
  return !/보험|기부|이자|세금|공과|급여|수당|상여|퇴직|경조/.test(a.name);
};
const BK_KW = [
  [/주유|오일|에너지|S-?OIL|칼텍스|주차|하이패스|도로공사|세차|정비/i, '차량유지비'],
  [/택시|카카오\s?T|코레일|KTX|SRT|고속버스|시외버스|티머니|지하철|항공|제주항공|진에어|티웨이/i, '교통비'],
  [/통신|KT\b|SKT|텔레콤|유플러스|U\+|인터넷/i, '전화료'],
  [/교보문고|예스24|YES24|알라딘|영풍문고|서점|인쇄|출력|복사/i, '도서인쇄비'],
  [/구글|google|meta|facebook|페이스북|인스타|네이버\s?광고|카카오\s?광고|광고/i, '광고선전비'],
  [/aws|amazon web|adobe|어도비|notion|노션|slack|슬랙|figma|피그마|canva|캔바|microsoft|마이크로소프트|openai|chatgpt|zoom|dropbox|드롭박스|구독|호스팅|가비아|카페24|cafe24|수수료/i, '지급수수료'],
  [/국민연금|국세|지방세|세무서|구청|시청|과태료|등기|인지세/i, '세금과공과'],
  [/보험/i, '보험료'],
  [/임대료|월세|관리비|임차/i, '임차료'],
  [/다이소|오피스|문구|알파|모닝글로리|쿠팡|11번가|g마켓|옥션|소모품/i, '소모품비'],
  [/식당|카페|커피|스타벅스|투썸|이디야|메가|빽다방|폴바셋|맥도날드|버거|배달의민족|배민|요기요|쿠팡이츠|치킨|피자|김밥|분식|베이커리|파리바게뜨|뚜레쥬르|편의점|GS25|CU\b|세븐일레븐|이마트24/i, '기타후생비'],
  [/급여|월급|상여/i, '급여']
];
function kwAcct(text) {
  for (const [re, name] of BK_KW) { const m = re.exec(text); const a = m && acctByName(name); if (a) return { id: a.id, hit: m[0], name }; }
  return null;
}

/* =========================================================
 * 엑셀 읽기
 * ======================================================= */
const normH = h => String(h ?? '').replace(/\((원|₩|KRW)\)|\[원\]|\s|\*/g, '').replace(/[()]/g, '');
const bkCol = (H, ...res) => { for (const re of res) { const i = H.findIndex(h => re.test(h)); if (i >= 0) return i; } return -1; };
const ymd = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === +y && t.getUTCMonth() === m - 1 && t.getUTCDate() === +d && y >= 1990 && y <= 2100 ? `${y}-${pad2(m)}-${pad2(d)}` : null; };
function bkDate(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') {
    if (v >= 19900101 && v <= 21001231) { const s = String(Math.floor(v)); return { d: ymd(+s.slice(0, 4), +s.slice(4, 6), +s.slice(6, 8)), t: '' }; }
    if (v > 30000 && v < 80000) {
      const c = XLSX.SSF.parse_date_code(v); if (!c) return null;
      return { d: ymd(c.y, c.m, c.d), t: c.H || c.M || c.S ? `${pad2(c.H)}:${pad2(c.M)}:${pad2(Math.floor(c.S))}` : '' };
    }
    return null;
  }
  const s = String(v).trim();
  let m = /(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/.exec(s) || /^(\d{4})(\d{2})(\d{2})/.exec(s), y;
  if (m) y = +m[1]; else { m = /^(\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})/.exec(s); if (m) y = 2000 + +m[1]; }
  if (!m) return null;
  const d = ymd(y, +m[2], +m[3]); if (!d) return null;
  const t = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s.slice(m.index + m[0].length));
  return { d, t: t ? `${pad2(t[1])}:${t[2]}:${t[3] || '00'}` : '' };
}
function bkTime(v) {
  if (v === '' || v == null) return '';
  if (typeof v === 'number' && v < 1) { const s = Math.round(v * 86400); return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`; }
  const t = /(\d{1,2}):?(\d{2}):?(\d{2})?/.exec(String(v)); return t ? `${pad2(t[1])}:${t[2]}:${t[3] || '00'}` : '';
}
function bkNum(v) {
  if (v === '' || v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  let s = String(v).replace(/[,\s원₩+]|KRW/gi, '');
  const neg = /^\(.*\)$/.test(s) || /^△|^▲/.test(s); s = s.replace(/[()△▲]/g, '');
  const n = Number(s); return Number.isFinite(n) ? (neg ? -Math.abs(n) : n) : 0;
}
const cellTxt = v => String(v ?? '').replace(/\s+/g, ' ').trim();

function detectSheet(aoa) {
  for (let i = 0; i < Math.min(aoa.length, 40); i++) {
    const H = (aoa[i] || []).map(normH), has = re => H.some(h => re.test(h));
    if (has(/^승인번호$/) && has(/^공급가액$/)) return { kind: 'tax', h: i, H };
    if (has(/가맹점/) && has(/금액/)) return { kind: 'card', h: i, H };
    if (has(/일시|일자|날짜|거래일/) && (has(/^(입금|맡기신)(금?액)?$/) || has(/^(출금|지급|찾으신)(금?액)?$/) || has(/^(거래)?금액$/))) return { kind: 'bank', h: i, H };
  }
  return null;
}
// 같은 파일 안에 똑같은 줄이 또 있으면 #1, #2 … 로 구분 (다시 올려도 같은 값)
function withFp(lines, key) {
  const seen = {};
  for (const l of lines) { const k = key(l); seen[k] = (seen[k] || 0) + 1; l.fp = `${k}#${seen[k]}`; }
  return lines;
}
function parseBank(aoa, D) {
  const H = D.H, c = {
    date: bkCol(H, /^거래일시$/, /^거래일자$/, /^거래일$/, /일시$/, /일자$/, /날짜/), time: bkCol(H, /^(거래)?시간$/, /^시각$/),
    inn: bkCol(H, /^(입금|맡기신)(금?액)?$/), out: bkCol(H, /^(출금|지급|찾으신)(금?액)?$/), amt: bkCol(H, /^(거래)?금액$/),
    dir: bkCol(H, /^(입출금?)?구분$/, /^거래(유형|구분)$/, /^입출금$/), bal: bkCol(H, /잔액/),
    party: bkCol(H, /보낸|받는|의뢰인|수취인|입금자|예금주|상대/, /^기재내용$/, /^(거래)?내용$/, /^적요$/)
  };
  const memoCols = H.map((h, i) => /메모|적요|내용|기록사항|비고/.test(h) && i !== c.party ? i : -1).filter(i => i >= 0);
  const top = aoa.slice(0, D.h).map(r => r.map(cellTxt).join(' ')).join(' '), am = /(\d{2,6}-\d{2,6}-\d{2,8}(?:-\d{1,4})?)/.exec(top);
  const acct = am ? am[1] : '', out = [];
  for (const r of aoa.slice(D.h + 1)) {
    const dt = bkDate(r[c.date]); if (!dt || !dt.d) continue;
    let a;
    if (c.inn >= 0 || c.out >= 0) a = (c.inn >= 0 ? bkNum(r[c.inn]) : 0) - (c.out >= 0 ? Math.abs(bkNum(r[c.out])) : 0);
    else { a = bkNum(r[c.amt]); if (a > 0 && c.dir >= 0 && /출금|지급|출/.test(cellTxt(r[c.dir]))) a = -a; }
    if (!a) continue;
    const party = c.party >= 0 ? cellTxt(r[c.party]) : '';
    const memo = [...new Set(memoCols.map(i => cellTxt(r[i])).filter(x => x && x !== party))].join(' · ');
    out.push({ src: 'bank', date: dt.d, time: (c.time >= 0 ? bkTime(r[c.time]) : '') || dt.t, amount: a, party, memo,
      balance: c.bal >= 0 && cellTxt(r[c.bal]) !== '' ? bkNum(r[c.bal]) : null, acct });
  }
  return withFp(out, l => ['b', acct, l.date, l.time, l.amount, l.balance ?? '', l.party].join('|'));
}
function parseCard(aoa, D) {
  const H = D.H, c = {
    date: bkCol(H, /^(이용|승인|거래|사용|매출)일(자|시)?$/, /이용일|승인일|거래일|일자|일시/), time: bkCol(H, /시간|시각/),
    merch: bkCol(H, /^(이용)?가맹점명?$/, /가맹점명/, /가맹점(?!번호|사업자)/),
    amt: bkCol(H, /^(이용|승인|결제|사용|매출|거래)금액$/, /^금액$/, /원화.*금액/, /금액/),
    st: bkCol(H, /취소/, /^(승인)?(상태|구분)$/), appr: bkCol(H, /승인번호/), card: bkCol(H, /카드번호|이용카드|카드명|카드구분/)
  };
  const out = [];
  for (const r of aoa.slice(D.h + 1)) {
    const dt = bkDate(r[c.date]); if (!dt || !dt.d) continue;
    let a = bkNum(r[c.amt]); if (!a) continue;
    const cancel = a < 0 || (c.st >= 0 && /취소/.test(cellTxt(r[c.st])));
    a = cancel ? -Math.abs(a) : Math.abs(a);
    out.push({ src: 'card', date: dt.d, time: (c.time >= 0 ? bkTime(r[c.time]) : '') || dt.t, amount: a, cancel, party: cellTxt(r[c.merch]), memo: '',
      appr: c.appr >= 0 ? cellTxt(r[c.appr]) : '', card: c.card >= 0 ? cellTxt(r[c.card]) : '' });
  }
  return withFp(out, l => ['c', l.card, l.date, l.time, l.party, l.amount, l.appr].join('|'));
}
function parseTax(aoa, D) {
  const H = D.H, idx = re => H.map((h, i) => re.test(h) ? i : -1).filter(i => i >= 0);
  const names = idx(/^상호/), bizs = idx(/등록번호$/).filter(i => !/종사업장/.test(H[i]));
  const c = {
    date: bkCol(H, /^작성일자$/, /작성일/, /발급일자/), appr: bkCol(H, /^승인번호$/), sup: bkCol(H, /^공급가액$/), tax: bkCol(H, /^세액$/),
    tot: bkCol(H, /^합계금액$/), item: bkCol(H, /^품목명$/),
    supBiz: bkCol(H, /^공급자사업자등록번호$/) >= 0 ? bkCol(H, /^공급자사업자등록번호$/) : bizs[0] ?? -1,
    buyBiz: bkCol(H, /^공급받는자사업자등록번호$/) >= 0 ? bkCol(H, /^공급받는자사업자등록번호$/) : bizs[1] ?? -1,
    supName: names[0] ?? -1, buyName: names[1] ?? -1
  };
  const out = [];
  for (const r of aoa.slice(D.h + 1)) {
    const appr = cellTxt(r[c.appr]), dt = bkDate(r[c.date]); if (!appr || !dt || !dt.d) continue;
    const a = bkNum(r[c.sup]); if (!a) continue;
    out.push({ date: dt.d, time: '', amount: a, vat: c.tax >= 0 ? bkNum(r[c.tax]) : null, appr, item: c.item >= 0 ? cellTxt(r[c.item]) : '',
      supBiz: digits(r[c.supBiz]), buyBiz: digits(r[c.buyBiz]), supName: cellTxt(r[c.supName]), buyName: cellTxt(r[c.buyName]), fp: 't|' + appr });
  }
  return out;
}
// 매출 / 매입 판단: 회사 사업자번호 → 한쪽 번호가 모든 줄에서 같음 → 제목 · 파일 이름
function taxSide(lines, top, fname, myBiz) {
  if (myBiz.length === 10) {
    const s = lines.filter(l => l.supBiz === myBiz).length, b = lines.filter(l => l.buyBiz === myBiz).length;
    if (s || b) return { side: s >= b ? 'sale' : 'buy', sure: true };
  }
  const u = k => new Set(lines.map(l => l[k])).size;
  if (lines.length > 1 && u('supBiz') === 1 && u('buyBiz') > 1) return { side: 'sale', sure: true };
  if (lines.length > 1 && u('buyBiz') === 1 && u('supBiz') > 1) return { side: 'buy', sure: true };
  const t = top + ' ' + fname;
  if (/매출/.test(t) && !/매입/.test(t)) return { side: 'sale', sure: true };
  if (/매입/.test(t) && !/매출/.test(t)) return { side: 'buy', sure: true };
  return { side: 'sale', sure: false };
}
function applySide(F) {
  for (const l of F.lines) {
    l.src = F.side === 'sale' ? 'tax_sale' : 'tax_buy';
    l.party = F.side === 'sale' ? l.buyName : l.supName;
    l.memo = [l.item, `승인번호 ${l.appr}`].filter(Boolean).join(' · ');
  }
}
async function readBankFile(f, myBiz) {
  let wb;
  if (/\.csv$/i.test(f.name)) {
    const buf = await f.arrayBuffer(); let txt;
    try { txt = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { txt = new TextDecoder('euc-kr').decode(buf); }
    wb = XLSX.read(txt.replace(/^﻿/, ''), { type: 'string', raw: true });
  } else wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
  for (const sn of wb.SheetNames) {
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: '' }), D = detectSheet(aoa);
    if (!D) continue;
    const F = { name: f.name, kind: D.kind };
    if (D.kind === 'bank') { F.lines = parseBank(aoa, D); F.acct = F.lines[0]?.acct || ''; }
    else if (D.kind === 'card') F.lines = parseCard(aoa, D);
    else {
      F.lines = parseTax(aoa, D);
      const top = aoa.slice(0, D.h).map(r => r.map(cellTxt).join(' ')).join(' ');
      Object.assign(F, taxSide(F.lines, top, f.name, myBiz));
      applySide(F);
    }
    if (F.lines.length) return F;
  }
  throw new Error('통장 · 카드 · 홈택스 거래내역 표를 찾지 못했습니다. (날짜 · 금액 칸이 있는 엑셀인지 확인해 주세요)');
}

/* =========================================================
 * 자동 추천
 * ======================================================= */
function bkCtx() {
  const C = { pmap: by([...S.projects, ...S.trash], 'id'), omap: by(S.outs, 'id'), payM: by(S.pays, 'id'), opayM: by(S.opays, 'id'), expM: by(S.exps, 'id'), invM: by(S.invs, 'id') };
  C.done = new Map(S.lines.map(l => [l.fp, l]));
  C.used = { pay: new Set(), opay: new Set(), expCash: new Set(), expTax: new Set(), inv: new Set() };
  for (const l of S.lines) {
    if (l.payment_id) C.used.pay.add(l.payment_id);
    if (l.opayment_id) C.used.opay.add(l.opayment_id);
    if (l.expense_id) (l.source === 'tax_buy' ? C.used.expTax : C.used.expCash).add(l.expense_id);
    if (l.invoice_id) C.used.inv.add(l.invoice_id);
  }
  // 거래처 이름 → 마지막으로 어떻게 처리했는지
  C.learn = new Map();
  for (const l of [...S.lines].sort((a, b) => a.id - b.id)) {
    const n = normName(l.party); if (!n) continue;
    const L = { action: l.action, vat: l.vat, account_id: l.account_id };
    const pay = l.payment_id && C.payM[l.payment_id], op = l.opayment_id && C.opayM[l.opayment_id], ex = l.expense_id && C.expM[l.expense_id], iv = l.invoice_id && C.invM[l.invoice_id];
    if (pay) Object.assign(L, { action: 'payment', client_id: (C.pmap[pay.project_id] || {}).client_id });
    else if (op) Object.assign(L, { action: 'opayment', vendor_id: (C.omap[op.outsourcing_id] || {}).vendor_id });
    else if (ex) Object.assign(L, { action: 'expense', account_id: ex.account_id });
    else if (iv) Object.assign(L, { action: 'invoice', client_id: (C.pmap[iv.project_id] || {}).client_id });
    else if (l.action === 'link') continue;
    C.learn.set(lineCls(l.source, Number(l.amount)) + '|' + n, L);
  }
  // 직접 입력한 경비: 거래처 → 계정과목
  C.expAcct = new Map();
  for (const e of [...S.exps].sort((a, b) => a.id - b.id)) { const n = normName(vendorName(e.vendor_id) || e.payee); if (n) C.expAcct.set(n, e.account_id); }
  C.invSum = {}; for (const i of S.invs) C.invSum[i.project_id] = (C.invSum[i.project_id] || 0) + Number(i.amount);
  C.claim = { pay: new Set(), opay: new Set(), expCash: new Set(), expTax: new Set(), inv: new Set() };
  return C;
}
const projLabel = p => `${clientName(p.client_id) || '고객사 미지정'} · ${p.title}`;
const pick1 = (arr, R, nameOf) => arr.sort((a, b) => (nameHit(R.party, nameOf(b)) - nameHit(R.party, nameOf(a))) || 0)[0];

function recvCands(R, C, L) {
  const x = R.amount, v1 = x / 1.1, out = [];
  for (const p of S.projects) {
    if (p.status === '취소' || projCur(p.id) !== 'KRW') continue;
    const f = finOf(p.id), rec = Number(f.receivable); if (!(rec > 0.5)) continue;
    const cl = S.clients.find(c => c.id === p.client_id) || {};
    let s = 0; const w = [];
    if (L && L.action === 'payment' && L.client_id && L.client_id === p.client_id) { s += 4; w.push('지난번과 같은 고객사'); }
    else if (nameHit(R.party, cl.name)) { s += 3; w.push('고객사 이름이 같음'); }
    else if (nameHit(R.party, p.client_contact_name) || nameHit(R.party, cl.contact_name)) { s += 2; w.push('담당자 이름이 같음'); }
    let vat;
    if (near(rec, v1)) { s += 3; w.push('남은 금액과 같음'); vat = true; }
    else if (near(rec, x)) { s += 3; w.push('남은 금액과 같음 (부가세 없음)'); vat = false; }
    else if (v1 < rec) s += 1;
    out.push({ id: p.id, s, why: w.join(' · '), rec, vat, label: `${projLabel(p)} · 미수 ${won(rec)}`, ord: p.ordered_on });
  }
  return out.sort((a, b) => b.s - a.s || a.ord.localeCompare(b.ord));
}
function opayCands(R, C, L, x) {
  const out = [];
  for (const o of S.outs) {
    const p = C.pmap[o.project_id]; if (!p || p.deleted_at || projCur(p.id) !== 'KRW') continue;
    const un = Number((S.ofin[o.id] || {}).unpaid); if (!(un > 0.5)) continue;
    let s = 0, vat, amt, memo = ''; const w = [];
    if (L && L.action === 'opayment' && L.vendor_id === o.vendor_id) { s += 4; w.push('지난번과 같은 업체'); }
    else if (nameHit(R.party, vendorName(o.vendor_id))) { s += 3; w.push('업체 이름이 같음'); }
    else if (nameHit(R.party, o.vendor_contact_name)) { s += 2; w.push('담당자 이름이 같음'); }
    if (near(un * 1.1, x)) { s += 3; w.push('미지급 + 부가세와 같음'); vat = true; amt = un; }
    else if (near(Math.round(un * 0.967), x) || near(un * 0.967, x)) { s += 3; w.push('3.3% 떼고 준 금액과 같음'); vat = false; amt = un; memo = '3.3% 원천징수 후 지급'; }
    else if (near(un, x)) { s += 3; w.push('미지급과 같음 (부가세 없음)'); vat = false; amt = x; }
    else if (x <= un * 1.1) s += 1;
    out.push({ id: o.id, s, why: w.join(' · '), vat, amt, memo, label: `${vendorName(o.vendor_id)} · ${p.title} · 미지급 ${won(un)}`, ord: o.created_at });
  }
  return out.sort((a, b) => b.s - a.s || String(a.ord).localeCompare(String(b.ord)));
}
function saleCands(R, C, L) {
  const out = [];
  for (const p of S.projects) {
    if (p.status === '취소' || projCur(p.id) !== 'KRW') continue;
    const amt = Number(finOf(p.id).amount), done = C.invSum[p.id] || 0, left = amt - done;
    if (R.amount > 0 ? !(left > 0.5) : !(done > 0)) continue;
    const cl = S.clients.find(c => c.id === p.client_id) || {};
    let s = 0; const w = [];
    if (L && L.action === 'invoice' && L.client_id && L.client_id === p.client_id) { s += 4; w.push('지난번과 같은 고객사'); }
    else if (nameHit(R.party, cl.name)) { s += 3; w.push('고객사 이름이 같음'); }
    if (near(left, R.amount)) { s += 3; w.push('미발행 금액과 같음'); }
    else if (R.amount < left) s += 1;
    out.push({ id: p.id, s, why: w.join(' · '), label: `${projLabel(p)} · 미발행 ${won(left)}`, ord: p.ordered_on });
  }
  return out.sort((a, b) => b.s - a.s || a.ord.localeCompare(b.ord));
}
const payKind = (pid, amt) => { const f = finOf(pid), rec = Number(f.receivable); return amt >= rec * 0.98 ? '잔금' : Number(f.paid) > 0 ? '중도금' : '계약금'; };
const absAmt = R => Math.abs(R.amount);
const calcAmt = (R, vat) => R.src.startsWith('tax') ? R.amount : Math.round(vat ? absAmt(R) / 1.1 : absAmt(R));

function pickPay(R, c, conf, L) {
  if (!c) return { action: 'payment', conf: 'need', why: '맞는 프로젝트를 찾지 못했습니다 — 직접 골라 주세요', vat: true, amt: calcAmt(R, true) };
  const vat = L && L.action === 'payment' && L.vat != null ? L.vat : c.vat ?? true, amt = calcAmt(R, vat);
  return { action: 'payment', conf, why: c.why || '남은 금액보다 적은 입금', project_id: c.id, kind: payKind(c.id, amt), vat, amt };
}
function pickOpay(R, c, conf, L) {
  const vat = L && L.action === 'opayment' && L.vat != null ? L.vat : c.vat ?? true;
  return { action: 'opayment', conf, why: c.why, outsourcing_id: c.id, vat, amt: c.amt != null && vat === c.vat ? c.amt : calcAmt(R, vat), memo: c.memo };
}
function pickExp(R, acctId, conf, why, vat) {
  const v = R.src.startsWith('tax') ? null : vat ?? (acctId ? acctVat(acctId) : true);
  return { action: 'expense', conf, why, account_id: acctId || null, vat: v, amt: calcAmt(R, v) };
}
function pickSale(R, c, conf) {
  if (!c) return { action: 'invoice', conf: 'need', why: '맞는 프로젝트를 찾지 못했습니다 — 직접 골라 주세요', amt: R.amount };
  return { action: 'invoice', conf, why: c.why || '미발행 금액 안', project_id: c.id, amt: R.amount };
}
const linkPick = (lk, why) => ({ action: 'link', conf: 'auto', why, link: lk });
const skipPick = (why, conf = 'auto') => ({ action: 'skip', conf, why });

// 손으로 이미 기록한 것 찾기
function findPay(R, C) {
  const x = R.amount, hit = S.pays.filter(p => p.kind !== '환불' && !C.used.pay.has(p.id) && !C.claim.pay.has(p.id) && C.pmap[p.project_id]
    && dayGap(p.paid_on, R.date) <= 10 && (near(Number(p.amount), x) || near(Number(p.amount), x / 1.1)));
  const p = pick1(hit, R, y => clientName(C.pmap[y.project_id].client_id)); if (!p) return null;
  C.claim.pay.add(p.id);
  return { col: 'payment_id', id: p.id, label: `입금 ${p.paid_on} · ${C.pmap[p.project_id].title} · ${won(p.amount)}` };
}
function findOpay(R, C, x) {
  const hit = S.opays.filter(p => !C.used.opay.has(p.id) && !C.claim.opay.has(p.id) && C.omap[p.outsourcing_id] && dayGap(p.paid_on, R.date) <= 10
    && (near(Number(p.amount), x) || near(Number(p.amount), x / 1.1) || near(Number(p.amount) * 0.967, x)));
  const p = pick1(hit, R, y => vendorName(C.omap[y.outsourcing_id].vendor_id)); if (!p) return null;
  C.claim.opay.add(p.id);
  return { col: 'opayment_id', id: p.id, label: `외주 지급 ${p.paid_on} · ${vendorName(C.omap[p.outsourcing_id].vendor_id)} · ${won(p.amount)}` };
}
function findExp(R, C, x, forTax) {
  const used = forTax ? C.used.expTax : C.used.expCash, claim = forTax ? C.claim.expTax : C.claim.expCash;
  const hit = S.exps.filter(e => {
    if (isIncAcct(e.account_id) || used.has(e.id) || claim.has(e.id)) return false;
    const amt = Number(e.amount), nm = nameHit(R.party, vendorName(e.vendor_id) || e.payee), g = dayGap(e.spent_on, R.date);
    if (forTax) return near(amt, x) && g <= 45 && nm;
    if (!(near(amt, x) || near(amt, x / 1.1))) return false;
    return C.used.expTax.has(e.id) ? nm && g <= 75 : nm ? g <= 10 : g <= 3;
  });
  const e = pick1(hit, R, y => vendorName(y.vendor_id) || y.payee); if (!e) return null;
  claim.add(e.id);
  return { col: 'expense_id', id: e.id, label: `경비 ${e.spent_on} · ${acctOf(e.account_id).name} · ${vendorName(e.vendor_id) || e.payee || ''} · ${won(e.amount)}` };
}
function findInv(R, C) {
  const hit = S.invs.filter(i => !C.used.inv.has(i.id) && !C.claim.inv.has(i.id) && C.pmap[i.project_id] && near(Number(i.amount), R.amount) && dayGap(i.issued_on, R.date) <= 5);
  const i = pick1(hit, R, y => clientName(C.pmap[y.project_id].client_id)); if (!i) return null;
  C.claim.inv.add(i.id);
  return { col: 'invoice_id', id: i.id, label: `세금계산서 ${i.issued_on} · ${C.pmap[i.project_id].title} · ${won(i.amount)}` };
}

function suggest(R, C, batch) {
  const cls = lineCls(R.src, R.amount), L = C.learn.get(cls + '|' + normName(R.party)), x = absAmt(R), text = `${R.party} ${R.memo}`;
  R.cands = []; R.linkCand = null;
  if (cls === 'in') {
    R.cands = recvCands(R, C, L);
    if ((R.linkCand = findPay(R, C))) return linkPick(R.linkCand, '이미 기록한 입금과 금액 · 날짜가 같습니다');
    if (L && L.action === 'skip') return skipPick('지난번에 건너뛴 거래처');
    if (L && L.action === 'expense' && L.account_id) return pickExp(R, L.account_id, 'auto', '지난번과 같은 수입 과목', L.vat ?? false);
    if (/이자|결산/.test(text)) { const a = acctByName('이자수익'); if (a) return pickExp(R, a.id, 'auto', '예금 이자', false); }
    const c = R.cands[0];
    return c && c.s >= 3 ? pickPay(R, c, c.s >= 5 ? 'auto' : 'guess', L) : pickPay(R, null);
  }
  if (cls === 'out') {
    const isCard = R.src === 'card';
    if (!isCard) R.cands = opayCands(R, C, L, x);
    if (isCard && R.pairCancel) return skipPick('승인 후 취소된 거래');
    if (isCard && R.cancel) return skipPick('취소 — 예전에 기록한 경비가 있으면 📒 회계에서 지워 주세요');
    if (!isCard && /카드/.test(R.party) && !(L && L.action !== 'skip')) return skipPick('카드 대금 — 카드 사용내역은 카드 엑셀로 따로 올리세요 (두 번 기록 방지)');
    if (L && L.action === 'skip') return skipPick('지난번에 건너뛴 거래처');
    if (!isCard && (R.linkCand = findOpay(R, C, x))) return linkPick(R.linkCand, '이미 기록한 외주 지급과 금액 · 날짜가 같습니다');
    if ((R.linkCand = findExp(R, C, x, false))) return linkPick(R.linkCand, '이미 기록한 경비와 같습니다');
    // 같이 올린 매입 세금계산서로 경비를 만들면 통장 지급은 건너뜀
    const tb = batch.find(o => o.src === 'tax_buy' && !o.done && o.pick && o.pick.action === 'expense' && nameHit(o.party, R.party)
      && (near(o.amount * 1.1, x) || near(o.amount, x)) && dayGap(o.date, R.date) <= 75 && !o.paidBy);
    if (tb) { tb.paidBy = R.fp; return skipPick(`같이 올린 매입 세금계산서(${tb.date})로 경비를 기록하므로 지급은 건너뜀`); }
    const c = R.cands[0];
    if (c && c.s >= 3) return pickOpay(R, c, c.s >= 5 ? 'auto' : 'guess', L);
    if (L && L.action === 'expense' && L.account_id && acctOf(L.account_id).active) return pickExp(R, L.account_id, 'auto', '지난번과 같은 계정과목', L.vat);
    const ea = C.expAcct.get(normName(R.party)); if (ea && acctOf(ea).active) return pickExp(R, ea, 'auto', '📒 회계에 같은 거래처 경비가 있음');
    const kw = kwAcct(text); if (kw) return pickExp(R, kw.id, 'guess', `“${kw.hit}” → ${kw.name}`);
    return pickExp(R, null, 'need', '계정과목을 골라 주세요');
  }
  if (cls === 'sale') {
    R.cands = saleCands(R, C, L);
    if ((R.linkCand = findInv(R, C))) return linkPick(R.linkCand, '이미 기록한 세금계산서와 같습니다');
    if (L && L.action === 'skip') return skipPick('지난번에 건너뛴 거래처');
    const c = R.cands[0];
    return c && c.s >= 3 ? pickSale(R, c, c.s >= 5 ? 'auto' : 'guess') : pickSale(R, null);
  }
  // 매입 세금계산서
  if (R.amount <= 0) return { action: 'hold', conf: '', why: '마이너스(수정) 세금계산서 — 관련 경비를 📒 회계에서 직접 고쳐 주세요' };
  const o = S.outs.find(y => C.pmap[y.project_id] && nameHit(R.party, vendorName(y.vendor_id)));
  if (o) return skipPick(`외주업체(${vendorName(o.vendor_id)}) 세금계산서 — 외주비는 프로젝트에서 관리 중`);
  if ((R.linkCand = findExp(R, C, R.amount, true))) return linkPick(R.linkCand, '이미 기록한 경비와 같습니다');
  if (L && L.action === 'skip') return skipPick('지난번에 건너뛴 거래처');
  if (L && L.action === 'expense' && L.account_id && acctOf(L.account_id).active) return pickExp(R, L.account_id, 'auto', '지난번과 같은 계정과목');
  const ea = C.expAcct.get(normName(R.party)); if (ea && acctOf(ea).active) return pickExp(R, ea, 'auto', '📒 회계에 같은 거래처 경비가 있음');
  const kw = kwAcct(`${R.party} ${R.item || ''}`); if (kw) return pickExp(R, kw.id, 'guess', `“${kw.hit}” → ${kw.name}`);
  return pickExp(R, null, 'need', '계정과목을 골라 주세요');
}
// 처리 안 된 줄마다 추천을 다시 계산 (사용자가 바꾼 줄은 그대로 · 세금계산서부터)
function bkPlan() {
  const C = bkCtx(), order = { tax_buy: 0, tax_sale: 1, bank: 2, card: 3 };
  for (const R of BK.rows) { R.done = C.done.get(R.fp) || null; delete R.paidBy; delete R.pairCancel; }
  // 카드: 같은 가맹점 · 같은 금액의 승인과 취소는 짝지어 둘 다 건너뜀
  for (const R of BK.rows) {
    if (R.src !== 'card' || !R.cancel || R.done || R.pairCancel) continue;
    const o = BK.rows.find(y => y !== R && y.src === 'card' && !y.cancel && !y.done && !y.pairCancel && y.party === R.party && near(y.amount, -R.amount) && y.date <= R.date);
    if (o) { o.pairCancel = R.pairCancel = true; }
  }
  const rows = [...BK.rows].sort((a, b) => order[a.src] - order[b.src] || a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));
  for (const R of rows) {
    if (R.done) continue;
    if (R.touched && R.pick) { claimPick(R.pick, C); continue; }
    R.pick = suggest(R, C, BK.rows);
  }
  BK.ctx = C;
}
function claimPick(P, C) {
  if (P.action !== 'link' || !P.link) return;
  const k = { payment_id: 'pay', opayment_id: 'opay', expense_id: 'expCash', invoice_id: 'inv' }[P.link.col];
  C.claim[k].add(P.link.id);
}

/* =========================================================
 * 화면
 * ======================================================= */
const bkComplete = P => P.action === 'skip' || (P.action === 'link' && P.link)
  || (P.action === 'payment' && P.project_id && P.amt > 0) || (P.action === 'opayment' && P.outsourcing_id && P.amt > 0)
  || (P.action === 'expense' && P.account_id && P.amt > 0) || (P.action === 'invoice' && P.project_id && P.amt);
function bkCounts() {
  const todo = BK.rows.filter(R => !R.done), c = { todo: todo.length, done: BK.rows.length - todo.length, auto: 0, guess: 0, need: 0, hold: 0, save: 0 };
  for (const R of todo) {
    const P = R.pick;
    if (P.action === 'hold') { c.hold++; continue; }
    if (!bkComplete(P)) c.need++; else { c.save++; if (P.conf === 'guess') c.guess++; else c.auto++; }
  }
  return c;
}
function renderBank(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.lineOff) { v.innerHTML = `<div class="empty">${esc(NEED_09)}</div>`; return; }
  if (S.accOff) { v.innerHTML = `<div class="empty">${esc(NEED_06)}</div>`; return; }
  bkPlan();
  const n = bkCounts();
  v.innerHTML = `<div class="stack">
    <div class="panel"><h3>1. 거래내역 엑셀 선택 <span class="dim">여러 파일 한꺼번에 가능 · .xlsx · .xls · .csv</span></h3>
      <div class="imp-pick bk-pick" id="bkDrop">
        <label class="fld"><span>통장 · 카드 · 홈택스 엑셀</span><input type="file" id="bkFile" accept=".xlsx,.xls,.csv" multiple></label>
        <div class="bk-help dim">
          <p>🏦 <b>통장</b>: 은행 인터넷뱅킹 → 거래내역 조회 → 엑셀 저장 (국민 · 신한 · 우리 · 하나 · 농협 · 기업 · 카카오 · 토스 등)</p>
          <p>💳 <b>카드</b>: 카드사 → 이용내역(승인내역) → 엑셀 저장</p>
          <p>🧾 <b>세금계산서</b>: 홈택스 → 전자세금계산서 → 목록조회(매출 · 매입) → 엑셀 내려받기</p>
        </div>
      </div>
      ${BK.files.length ? `<div class="bk-files">${BK.files.map((F, i) => `<div class="bk-file"><b>${BK_SRC[F.kind === 'tax' ? (F.side === 'sale' ? 'tax_sale' : 'tax_buy') : F.kind][0]} ${esc(F.name)}</b>
        <span class="dim">${F.kind === 'tax' ? '세금계산서' : BK_SRC[F.kind][1]} · ${F.lines.length}줄${F.lines.length ? ` · ${fmtDate(F.from)} ~ ${fmtDate(F.to)}` : ''}${F.acct ? ` · ${esc(F.acct)}` : ''}${F.dup ? ` · 겹친 줄 ${F.dup}개 뺌` : ''}</span>
        ${F.kind === 'tax' ? `<div class="seg inline" data-side="${i}"><button type="button" data-s="sale" class="${F.side === 'sale' ? 'on' : ''}">매출</button><button type="button" data-s="buy" class="${F.side === 'buy' ? 'on' : ''}">매입</button></div>${F.sure ? '' : '<span class="warnc" style="font-size:.78rem">매출인지 매입인지 확인해 주세요 (⚙ 설정에 사업자번호를 넣으면 자동)</span>'}` : ''}
        <button class="btn xs" type="button" data-rmfile="${i}">빼기</button></div>`).join('')}</div>` : ''}
    </div>
    ${BK.last ? bkResultHTML() : ''}
    ${BK.rows.length ? bkReviewHTML(n) : ''}
    ${bkHistHTML()}
  </div>`;
  bindBank(v);
}
function bkResultHTML() {
  const R = BK.last, b = R.by || {};
  return `<div class="panel bk-done"><h3>✅ 기록 완료 <span class="dim">${R.saved}건${R.dup ? ` · 이미 처리된 ${R.dup}건은 건너뜀` : ''}</span></h3>
    <div class="chips">${Object.entries(b).map(([k, n]) => `<div class="chip"><b>${n}건</b>${BK_ACT[k] || k}</div>`).join('')}</div>
    <p class="note">입금 · 외주 지급은 💰 매출·정산과 프로젝트 상세에, 경비는 📒 회계에, 세금계산서는 프로젝트 상세 🧾 에 바로 반영되었습니다. 잘못 기록했으면 아래 "처리한 기록"에서 지울 수 있습니다.</p></div>`;
}
function bkReviewHTML(n) {
  const f = BK.filter;
  const rows = BK.rows.filter(R => f === 'all' ? true : f === 'done' ? R.done : f === 'check' ? !R.done && (R.pick.conf === 'guess' || !bkComplete(R.pick)) && R.pick.action !== 'hold' : !R.done)
    .sort((a, b) => b.date.localeCompare(a.date) || (b.time || '').localeCompare(a.time || ''));
  return `<div class="panel" id="bkReview"><h3>2. 확인하고 기록하기 <span class="dim">자동으로 고른 처리 방법을 확인하고, 틀린 것만 바꾸세요</span></h3>
    <div class="chips">
      <div class="chip good"><b>${n.auto}건</b>자동으로 찾음</div>
      <div class="chip ${n.guess ? 'warn' : ''}"><b>${n.guess}건</b>확인 필요 (추측)</div>
      <div class="chip ${n.need ? 'bad' : ''}"><b>${n.need}건</b>직접 골라야 함</div>
      <div class="chip"><b>${n.hold}건</b>나중에</div>
      <div class="chip"><b>${n.done}건</b>이미 처리됨</div>
    </div>
    <div class="filters bk-filt"><div class="seg inline" data-bkf>${[['todo', `할 일 ${n.todo}`], ['check', `확인할 것 ${n.guess + n.need}`], ['done', `이미 처리 ${n.done}`], ['all', '전체']].map(([k, l]) => `<button type="button" data-f="${k}" class="${f === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <span class="dim" style="font-size:.78rem">기록 금액은 공급가액(부가세 별도) · 통장 · 카드 금액에 부가세가 들어 있으면 ÷1.1 을 켜 둡니다</span></div>
    <div class="bk-list" id="bkList">${rows.length ? rows.map(bkRowHTML).join('') : '<div class="empty">이 목록에 줄이 없습니다.</div>'}</div>
    <div class="foot-act bk-foot"><span class="dim">${n.need ? `직접 골라야 할 ${n.need}건은 고르기 전까지 기록하지 않습니다.` : ''}</span>
      <div class="row gap"><button class="btn" type="button" id="bkClear">파일 모두 빼기</button>
      <button class="btn pri" type="button" id="bkSave" ${n.save && !BK.busy ? '' : 'disabled'}>${BK.busy ? '기록하는 중…' : `✔ ${n.save}건 기록하기`}</button></div></div>
  </div>`;
}
function acctSelect(sel, income) {
  const list = S.accts.filter(a => (a.active || a.id === sel) && (income ? a.pl_class === 'nonop_inc' : a.pl_class !== 'nonop_inc'));
  if (!hasPL()) return opts(list.map(a => [a.id, acctLabel(a)]), sel, '— 계정과목 —');
  return '<option value="">— 계정과목 —</option>' + PL_CLASS.map(([k, l]) => { const g = list.filter(a => a.pl_class === k); return g.length ? `<optgroup label="${l}">${opts(g.map(a => [a.id, acctLabel(a)]), sel)}</optgroup>` : ''; }).join('');
}
function candSelect(name, cands, all, sel, blank) {
  const top = cands.filter(c => c.s >= 3).slice(0, 8), topIds = new Set(top.map(c => c.id)), rest = all.filter(c => !topIds.has(c.id));
  return `<select data-k="${name}"><option value="">${blank}</option>${top.length ? `<optgroup label="추천">${opts(top.map(c => [c.id, c.label]), sel)}</optgroup>` : ''}
    ${rest.length ? `<optgroup label="${top.length ? '그 밖의 것' : '전체'}">${opts(rest.map(c => [c.id, c.label]), sel)}</optgroup>` : ''}</select>`;
}
function doneHTML(l) {
  const C = BK.ctx, ref = l.payment_id ? C.payM[l.payment_id] : l.opayment_id ? C.opayM[l.opayment_id] : l.expense_id ? C.expM[l.expense_id] : l.invoice_id ? C.invM[l.invoice_id] : null;
  const what = l.action === 'link' ? '기존 기록과 연결' : l.action === 'skip' ? '건너뜀' : l.payment_id ? '입금 기록' : l.opayment_id ? '외주 지급 기록' : l.invoice_id ? '세금계산서 기록' : l.expense_id ? (isIncAcct((ref || {}).account_id) ? '기타수입 기록' : '경비 기록') : '처리됨';
  return `<span class="badge bk-b done">✓ ${what}</span>${ref && ref.account_id ? ` <span class="dim">${esc(acctOf(ref.account_id).name)}</span>` : ''}`;
}
function bkRowHTML(R) {
  const i = BK.rows.indexOf(R), P = R.pick, cls = lineCls(R.src, R.amount), [ic, nm] = BK_SRC[R.src];
  const sign = R.src.startsWith('tax') ? '' : R.amount > 0 ? '+' : '−';
  const head = `<div class="bk-d"><span class="num">${esc(R.date)}</span><span class="dim">${ic} ${nm}</span></div>
    <div class="bk-p"><b>${esc(R.party || '(내용 없음)')}</b>${R.memo ? `<span class="dim">${esc(R.memo)}</span>` : ''}</div>
    <div class="bk-a num ${R.amount < 0 ? 'neg' : cls === 'in' ? 'pos' : ''}">${sign}${won(Math.abs(R.amount))}${R.src.startsWith('tax') && R.vat ? `<span class="dim">세액 ${won(R.vat)}</span>` : ''}</div>`;
  if (R.done) return `<div class="bk-row isdone" data-i="${i}">${head}<div class="bk-act">${doneHTML(R.done)}</div></div>`;
  const acts = { in: ['payment', 'income', 'link', 'skip', 'hold'], out: R.src === 'card' ? ['expense', 'link', 'skip', 'hold'] : ['opayment', 'expense', 'link', 'skip', 'hold'],
    sale: ['invoice', 'link', 'skip', 'hold'], buy: ['expense', 'link', 'skip', 'hold'] }[cls].filter(a => a !== 'link' || R.linkCand || P.link);
  const actVal = P.action === 'expense' && cls === 'in' ? 'income' : P.action;
  let tgt = '';
  if (P.action === 'payment') tgt = candSelect('project_id', R.cands, recvCands({ ...R, party: '' }, BK.ctx, null).sort((a, b) => a.label.localeCompare(b.label)), P.project_id, '— 프로젝트 선택 —')
    + `<select data-k="kind" class="bk-kind">${opts(PAY_KINDS.filter(k => k !== '환불'), P.kind || '잔금')}</select>`;
  else if (P.action === 'opayment') tgt = candSelect('outsourcing_id', R.cands, opayCands({ ...R, party: '' }, BK.ctx, null, absAmt(R)).sort((a, b) => a.label.localeCompare(b.label)), P.outsourcing_id, '— 외주 선택 —');
  else if (P.action === 'invoice') tgt = candSelect('project_id', R.cands, saleCands({ ...R, party: '' }, BK.ctx, null).sort((a, b) => a.label.localeCompare(b.label)), P.project_id, '— 프로젝트 선택 —');
  else if (P.action === 'expense') tgt = `<select data-k="account_id">${acctSelect(P.account_id, cls === 'in')}</select>`;
  else if (P.action === 'link' && P.link) tgt = `<span class="bk-link">🔗 ${esc(P.link.label)}</span>`;
  const money = ['payment', 'opayment', 'expense', 'invoice'].includes(P.action)
    ? `<input data-k="amt" data-money inputmode="decimal" value="${P.amt ? Number(P.amt).toLocaleString('ko-KR') : ''}" aria-label="기록 금액">${R.src.startsWith('tax') ? '' : `<label class="bk-vat" title="통장 · 카드 금액에 부가세가 들어 있으면 켜기"><input type="checkbox" data-k="vat" ${P.vat ? 'checked' : ''}>÷1.1</label>`}` : '';
  const conf = !bkComplete(P) && P.action !== 'hold' ? ['need', '골라 주세요'] : P.action === 'hold' ? ['hold', '나중에'] : P.conf === 'guess' ? ['guess', '확인'] : P.conf === 'user' ? ['user', '직접 고름'] : ['auto', '자동'];
  return `<div class="bk-row c-${conf[0]}" data-i="${i}">${head}
    <div class="bk-act"><select data-k="action" aria-label="처리 방법">${acts.map(a => `<option value="${a}"${a === actVal ? ' selected' : ''}>${BK_ACT[a]}</option>`).join('')}</select></div>
    <div class="bk-t">${tgt}</div><div class="bk-m">${money}</div>
    <div class="bk-why"><span class="badge bk-b ${conf[0]}">${conf[1]}</span> ${esc(P.why || '')}</div></div>`;
}
function bkHistHTML() {
  if (!S.lines.length) return '';
  if (!BK.ctx) BK.ctx = bkCtx();
  const list = [...S.lines].sort((a, b) => b.id - a.id).slice(0, 150);
  return `<div class="panel"><details id="bkHist"><summary><b>처리한 기록</b> <span class="dim">최근 ${list.length}건 · 잘못 처리했으면 되돌릴 수 있습니다</span></summary>
    <div class="tblwrap" style="margin-top:10px"><table class="mini"><thead><tr><th>날짜</th><th>출처</th><th>거래처 · 내용</th><th class="r">금액</th><th>처리</th><th></th></tr></thead><tbody>
    ${list.map(l => { const made = l.action !== 'skip' && l.action !== 'link'; return `<tr><td class="num">${esc(l.txn_on)}</td><td class="dim">${BK_SRC[l.source].join(' ')}</td>
      <td>${esc(l.party || '')}${l.memo ? ` <span class="dim">${esc(l.memo)}</span>` : ''}</td><td class="r num ${Number(l.amount) < 0 ? 'neg' : ''}">${won(l.amount)}</td><td>${doneHTML(l)}</td>
      <td class="r nowrap"><button class="btn xs ${made ? 'danger' : ''}" type="button" data-undo="${l.id}">${made ? '기록 지우기' : '다시 처리'}</button></td></tr>`; }).join('')}
    </tbody></table></div></details></div>`;
}

function bindBank(v) {
  const add = async files => {
    files = [...files].filter(f => /\.(xlsx|xls|csv)$/i.test(f.name));
    if (!files.length) { toast('엑셀(.xlsx · .xls) 또는 .csv 파일을 선택해 주세요.', true); return; }
    try { await loadXLSX(); } catch (e) { toast(e.message, true); return; }
    let myBiz = '';
    try { myBiz = digits((await loadCompany()).cp.biz_no); } catch { }
    const have = new Set(BK.rows.map(R => R.fp));
    for (const f of files) {
      try {
        const F = await readBankFile(f, myBiz);
        F.dup = 0;
        const fresh = F.lines.filter(l => { if (have.has(l.fp)) { F.dup++; return false; } have.add(l.fp); return true; });
        F.lines = fresh;
        const ds = fresh.map(l => l.date).sort(); F.from = ds[0]; F.to = ds[ds.length - 1];
        BK.files.push(F); BK.rows.push(...fresh);
      } catch (e) { toast(`${f.name}: ${e.message || e}`, true); }
    }
    BK.last = null; BK.filter = 'todo'; bkPlan(); renderBank(v);
  };
  $('#bkFile', v).onchange = e => add(e.target.files);
  const drop = $('#bkDrop', v);
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drop'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drop'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drop'); add(e.dataTransfer.files); });
  $$('[data-side] [data-s]', v).forEach(b => b.onclick = () => {
    const F = BK.files[Number(b.closest('[data-side]').dataset.side)]; F.side = b.dataset.s; F.sure = true; applySide(F);
    for (const R of F.lines) { R.touched = false; R.pick = null; }
    bkPlan(); renderBank(v);
  });
  $$('[data-rmfile]', v).forEach(b => b.onclick = () => {
    const F = BK.files.splice(Number(b.dataset.rmfile), 1)[0], gone = new Set(F.lines);
    BK.rows = BK.rows.filter(R => !gone.has(R)); bkPlan(); renderBank(v);
  });
  $$('[data-bkf] [data-f]', v).forEach(b => b.onclick = () => { BK.filter = b.dataset.f; renderBank(v); });
  const clr = $('#bkClear', v); if (clr) clr.onclick = () => { Object.assign(BK, { files: [], rows: [], last: null }); renderBank(v); };
  const sv = $('#bkSave', v); if (sv) sv.onclick = () => bkSave(v);
  const list = $('#bkList', v);
  if (list) {
    bindMoney(list);
    list.addEventListener('change', e => bkEdit(e, v));
  }
  const hist = $('#bkHist', v); if (hist && BK.histOpen) hist.open = true;
  if (hist) hist.addEventListener('toggle', () => { BK.histOpen = hist.open; });
  $$('[data-undo]', v).forEach(b => b.onclick = () => bkUndo(Number(b.dataset.undo), v));
}
function bkEdit(e, v) {
  const el = e.target, k = el.dataset.k, row = el.closest('.bk-row'); if (!k || !row) return;
  const R = BK.rows[Number(row.dataset.i)], P = R.pick, cls = lineCls(R.src, R.amount);
  R.touched = true;
  if (k === 'action') {
    const a = el.value;
    if (a === 'payment') R.pick = pickPay(R, R.cands[0] && R.cands[0].s >= 3 ? R.cands[0] : null, 'user');
    else if (a === 'opayment') { const c = R.cands[0]; R.pick = c && c.s >= 3 ? pickOpay(R, c, 'user') : { action: 'opayment', conf: 'need', why: '외주를 골라 주세요', vat: true, amt: calcAmt(R, true) }; }
    else if (a === 'invoice') R.pick = pickSale(R, R.cands[0] && R.cands[0].s >= 3 ? R.cands[0] : null, 'user');
    else if (a === 'income') { const ia = acctByName('이자수익'); R.pick = pickExp(R, cls === 'in' && /이자|결산/.test(R.party + R.memo) && ia ? ia.id : null, 'user', '수입 과목을 고르세요', false); }
    else if (a === 'expense') { const kw = kwAcct(`${R.party} ${R.memo}`); R.pick = pickExp(R, kw ? kw.id : null, 'user', kw ? `“${kw.hit}” → ${kw.name}` : '계정과목을 고르세요'); }
    else if (a === 'link') R.pick = linkPick(R.linkCand, '기존 기록과 연결만 합니다 (새로 기록하지 않음)');
    else if (a === 'skip') R.pick = skipPick('앞으로 이 줄은 다시 묻지 않습니다', 'user');
    else R.pick = { action: 'hold', conf: '', why: '이번에는 기록하지 않습니다 (다음에 다시 올리면 또 보임)' };
    if (R.pick.action !== 'hold' && R.pick.action !== 'skip' && R.pick.conf !== 'need') R.pick.conf = 'user';
  } else if (k === 'amt') { P.amt = parseNum(el.value); P.amtEdited = true; }
  else if (k === 'vat') { P.vat = el.checked; if (!P.amtEdited) P.amt = calcAmt(R, P.vat); }
  else if (k === 'kind') P.kind = el.value;
  else {
    P[k] = el.value ? Number(el.value) : null; P.conf = 'user'; P.why = '직접 골랐습니다';
    if (k === 'account_id' && P.account_id && !R.src.startsWith('tax')) { P.vat = cls === 'in' ? false : acctVat(P.account_id); if (!P.amtEdited) P.amt = calcAmt(R, P.vat); }
    if (k === 'project_id' && P.action === 'payment' && P.project_id) P.kind = payKind(P.project_id, P.amt);
    if (k === 'outsourcing_id' && P.outsourcing_id) { const c = R.cands.find(x => x.id === P.outsourcing_id); if (c && c.amt != null && !P.amtEdited) { P.vat = c.vat; P.amt = c.amt; P.memo = c.memo; } }
  }
  if (k === 'amt') { bkFoot(v); return; }
  const tmp = document.createElement('div'); tmp.innerHTML = bkRowHTML(R); const nr = tmp.firstElementChild;
  row.replaceWith(nr); bindMoney(nr); bkFoot(v);
}
function bkFoot(v) {
  const n = bkCounts(), sv = $('#bkSave', v);
  if (sv) { sv.disabled = !n.save || BK.busy; sv.textContent = `✔ ${n.save}건 기록하기`; }
  const chips = $$('#bkReview .chips .chip b', v);
  if (chips.length === 5) [n.auto, n.guess, n.need, n.hold, n.done].forEach((x, i) => { chips[i].textContent = x + '건'; });
}
function bkPayload(R) {
  const P = R.pick, memo = R.memo || null;
  const o = { source: R.src, fp: R.fp, txn_on: R.date, amount: R.amount, party: R.party || null, memo, balance: R.balance ?? null,
    action: P.action, vat: R.src.startsWith('tax') || P.action === 'link' || P.action === 'skip' ? null : !!P.vat, method: BK_METHOD[R.src] || null };
  if (P.action === 'payment') Object.assign(o, { project_id: P.project_id, kind: P.kind || '잔금', rec_amount: P.amt, rec_memo: [R.party && `입금자 ${R.party}`, R.memo].filter(Boolean).join(' · ') || null });
  if (P.action === 'opayment') Object.assign(o, { outsourcing_id: P.outsourcing_id, rec_amount: P.amt, rec_memo: [P.memo, R.memo].filter(Boolean).join(' · ') || null });
  if (P.action === 'expense') {
    const vd = S.vendors.find(x => normName(x.name) === normName(R.party));
    Object.assign(o, { account_id: P.account_id, rec_amount: P.amt, vendor_id: vd ? vd.id : null, rec_memo: R.src === 'card' ? [R.card && `카드 ${R.card}`, memo].filter(Boolean).join(' · ') || null : memo });
  }
  if (P.action === 'invoice') Object.assign(o, { project_id: P.project_id, rec_amount: P.amt, rec_memo: ['홈택스', R.item].filter(Boolean).join(' · ') });
  if (P.action === 'link') o[P.link.col] = P.link.id;
  return o;
}
async function bkSave(v) {
  const todo = BK.rows.filter(R => !R.done && R.pick.action !== 'hold'), ok = todo.filter(R => bkComplete(R.pick));
  if (!ok.length) { toast('기록할 줄이 없습니다. 처리 방법과 대상을 골라 주세요.', true); return; }
  const miss = todo.length - ok.length;
  if (miss && !confirm(`대상을 고르지 않은 ${miss}건은 빼고, ${ok.length}건만 기록할까요?`)) return;
  BK.busy = true; bkFoot(v);
  const { data, error } = await sb.rpc('apply_import_lines', { p: ok.map(bkPayload) });
  BK.busy = false;
  if (error) { toast(errMsg(error), true); bkFoot(v); return; }
  BK.last = data; BK.filter = 'todo';
  toast(`${data.saved}건을 기록했습니다.`);
  try { await loadAll(); } catch (e) { toast(errMsg(e), true); }
  renderChrome(); if (S.view !== 'bank') return;   // 불러오는 사이 다른 메뉴로 갔으면 그 화면을 덮어쓰지 않음
  bkPlan(); renderBank(v); window.scrollTo({ top: 0 });
}
async function bkUndo(id, v) {
  const l = S.lines.find(x => x.id === id); if (!l) return;
  const made = l.action !== 'skip' && l.action !== 'link';
  const tbl = l.payment_id ? 'project_payments' : l.opayment_id ? 'outsourcing_payments' : l.expense_id ? 'expenses' : 'tax_invoices';
  const rid = l.payment_id || l.opayment_id || l.expense_id || l.invoice_id;
  if (made ? !confirm(`이 줄로 만든 기록(${l.payment_id ? '입금' : l.opayment_id ? '외주 지급' : l.expense_id ? '경비' : '세금계산서'})을 지울까요?\n지우면 이 줄은 다시 처리할 수 있습니다.`)
    : !confirm('이 줄을 처리 안 한 상태로 되돌릴까요? (기존 기록은 그대로 둡니다)')) return;
  try {
    if (made && rid) await run(sb.from(tbl).delete().eq('id', rid), '지웠습니다.');
    else await run(sb.from('import_lines').delete().eq('id', id), '되돌렸습니다.');
  } catch { return; }
  BK.histOpen = true;
  for (const R of BK.rows) if (R.fp === l.fp) { R.touched = false; R.pick = null; }
  try { await loadAll(); } catch (e) { toast(errMsg(e), true); }
  renderChrome(); if (S.view === 'bank') { bkPlan(); renderBank(v); }
}
