/* 한길 관리 — 📊 재무분석
 * 재무상태표 분석(유동성 · 레버리지 · 자본배분 안정성 · 자산구성)과
 * 손익계산서 분석(수익성 · 활동성 · 생산성 · 성장성)을 앱 기록으로 자동 계산하고 판정합니다.
 * 지표 · 산식 · 목표비율은 신용분석 교재 3장(재무상태표 분석) · 4장(손익계산서 분석) 기준.
 * supabase/07_financials.sql 이 적용돼 있어야 합니다. (accounting.js 다음에 불러옴)
 *
 * 자동으로 가져오는 것
 *  · 손익계산서: 매출(수주/입금) · 외주비 · 경비(계정과목의 손익 구분대로 매출원가 · 판관비 · 영업외손익 · 법인세)
 *    프로젝트에 연결한 판관비 경비는 그 프로젝트의 직접비로 보고 매출원가에 넣음
 *  · 재무상태표: 매출채권(수주액 − 입금) · 매입채무(외주비 − 지급)는 기준일까지의 기록으로 자동 계산
 *    현금 · 차입금 · 자본금 등 앱에 없는 잔액만 기준일별로 입력 → 자본 합계 = 자산 − 부채
 */
'use strict';

const NEED_07 = '재무분석을 쓰려면 Supabase SQL Editor 에서 supabase/07_financials.sql 을 한 번 실행해 주세요.';
S.fa = { year: String(new Date().getFullYear()), tab: 'bs', basis: null, edit: null };   // basis: 세금계산서 기록이 있으면 세금계산서 기준, 없으면 완료 기준
const FA_BASES = ['invoice', 'done', 'accrual', 'cash'];
const faBasis = () => { const ok = basisList(); if (!ok.includes(S.fa.basis)) S.fa.basis = ok.includes('invoice') && (S.invs || []).length ? 'invoice' : 'done'; return S.fa.basis; };

/* ---------- 재무상태 입력 항목 ---------- */
const BS_FIELDS = [
  ['cash', '현금및현금성자산', 'ca', '통장 잔액 · 현금'],
  ['st_invest', '단기금융상품', 'ca', '정기예금 등 1년 안 만기'],
  ['ar', '매출채권 (미수금)', 'ca', '비우면 자동: 매출로 잡힌 금액 − 입금 (부가세 별도)'],
  ['other_quick', '기타 당좌자산', 'ca', '선급금 · 미수금 · 부가세대급금'],
  ['inventory', '재고자산', 'ca', '없으면 0'],
  ['invest', '투자자산', 'nca', '장기 보유 주식 · 출자금'],
  ['tangible', '유형자산', 'nca', '장비 · 차량 · 비품 (감가상각 후)'],
  ['intangible', '무형자산', 'nca', '소프트웨어 · 상표권'],
  ['other_noncur', '기타 비유동자산', 'nca', '임차보증금 등'],
  ['ap', '매입채무 (외주 미지급)', 'cl', '비우면 자동: 비용으로 잡힌 외주비 − 지급 (부가세 별도)'],
  ['st_borrow', '단기차입금', 'cl', '1년 안에 갚을 대출'],
  ['other_cur_liab', '기타 유동부채', 'cl', '미지급금 · 예수금 · 부가세예수금'],
  ['lt_borrow', '장기차입금', 'ncl', ''],
  ['bonds', '사채', 'ncl', ''],
  ['other_noncur_liab', '기타 비유동부채', 'ncl', '퇴직급여충당부채 등'],
  ['capital', '자본금', 'eq', '등기된 자본금 (나머지 자본은 자동)']
];
const BS_GROUPS = [['ca', '유동자산'], ['nca', '비유동자산'], ['cl', '유동부채'], ['ncl', '비유동부채'], ['eq', '자본']];
const AUTO_KEYS = ['ar', 'ap'];

/* ---------- 자동 계산: 매출채권 · 선수금 · 매입채무 · 선급금 (기준일까지, 매출 인식 기준에 맞춰) ----------
 * 기준일까지 매출로 잡힌 금액(인식액)과 실제 입금을 비교
 *  · 인식액 > 입금 → 매출채권(받을 돈)      · 입금 > 인식액 → 선수금(일 하기 전에 먼저 받은 돈, 부채)
 *  · 외주비 인식액 > 지급 → 매입채무(줄 돈) · 지급 > 인식액 → 선급금(먼저 준 돈, 자산)
 * 입금 기준(cash)은 재무상태를 수주 기준으로 계산 */
function recogTo(D, basis) {
  const b = basis === 'cash' ? 'accrual' : basis, rev = {}, cost = {}, amt = pid => Number((S.money[pid] || {}).amount) || 0, C = o => Number((S.omoney[o.id] || {}).cost) || 0;
  const live = S.projects.filter(p => projCur(p.id) === 'KRW'), ids = new Set(live.map(p => p.id));
  if (b === 'invoice') {
    for (const x of S.invs || []) if (x.issued_on <= D && ids.has(x.project_id)) rev[x.project_id] = (rev[x.project_id] || 0) + Number(x.amount);
    for (const o of S.outs) if (o.project_id in rev) { const A = amt(o.project_id); cost[o.id] = A > 0 ? C(o) * Math.min(1, Math.max(0, rev[o.project_id] / A)) : C(o); }
  } else {
    const ok = b === 'done' ? p => p.status === '완료' && doneDate(p) <= D : p => p.status !== '취소' && p.ordered_on <= D;
    for (const p of live) if (ok(p)) rev[p.id] = amt(p.id);
    for (const o of S.outs) if (o.project_id in rev) cost[o.id] = C(o);
  }
  return { rev, cost, ids };
}
function autoRecv(D, basis) {
  const { rev, ids } = recogTo(D, basis), paid = {}, cancel = new Set(S.projects.filter(p => p.status === '취소').map(p => p.id));
  for (const x of S.pays) if (x.paid_on <= D && ids.has(x.project_id)) paid[x.project_id] = (paid[x.project_id] || 0) + (x.kind === '환불' ? -1 : 1) * Number(x.amount);
  let ar = 0, adv = 0;
  for (const pid of new Set([...Object.keys(rev), ...Object.keys(paid)].map(Number))) {
    if (cancel.has(pid) && !(pid in rev)) continue;   // 취소된 프로젝트의 입금은 환불 처리로 정리
    const d = (rev[pid] || 0) - (paid[pid] || 0);
    if (d > 0) ar += d; else adv -= d;
  }
  return { ar, adv };
}
function autoPay(D, basis) {
  const { cost, ids } = recogTo(D, basis), omap = by(S.outs, 'id'), paid = {}, cancel = new Set(S.projects.filter(p => p.status === '취소').map(p => p.id));
  for (const x of S.opays) { const o = omap[x.outsourcing_id]; if (o && x.paid_on <= D && ids.has(o.project_id)) paid[o.id] = (paid[o.id] || 0) + Number(x.amount); }
  let ap = 0, pre = 0;
  for (const oid of new Set([...Object.keys(cost), ...Object.keys(paid)].map(Number))) {
    if (cancel.has(omap[oid].project_id) && !(oid in cost)) continue;
    const d = (cost[oid] || 0) - (paid[oid] || 0);
    if (d > 0) ap += d; else pre -= d;
  }
  return { ap, pre };
}
const autoAR = (D, basis = faBasis()) => autoRecv(D, basis).ar;
const autoAP = (D, basis = faBasis()) => autoPay(D, basis).ap;

/* ---------- 재무상태표 (기준일 1개) ---------- */
function bsOf(b, basis = faBasis()) {
  if (!b) return null;
  const v = k => Number(b[k]) || 0;
  // 매출채권 · 매입채무를 직접 입력했으면 장부 숫자를 쓰는 것으로 보고 선수금 · 선급금 자동 계산도 끔 (기타 유동부채 · 기타 당좌자산에 넣기)
  const R = b.ar == null ? autoRecv(b.as_of, basis) : { ar: v('ar'), adv: 0 }, Q = b.ap == null ? autoPay(b.as_of, basis) : { ap: v('ap'), pre: 0 };
  const ar = R.ar, adv = R.adv, ap = Q.ap, pre = Q.pre;
  const cash = v('cash'), quick = cash + v('st_invest') + ar + pre + v('other_quick'), inv = v('inventory'), ca = quick + inv;
  // 유형 · 무형자산 칸을 비워 두면(0) 🏗 고정자산 대장의 장부가 (plan.js)
  const regAuto = k => !(Number(b[k]) > 0) && typeof hasAssets === 'function' && hasAssets(k);
  const tgAuto = regAuto('tangible'), igAuto = regAuto('intangible');
  const invest = v('invest'), tangible = tgAuto ? assetBook('tangible', b.as_of) : v('tangible'), intangible = igAuto ? assetBook('intangible', b.as_of) : v('intangible'), nca = invest + tangible + intangible + v('other_noncur');
  const cl = ap + adv + v('st_borrow') + v('other_cur_liab'), ncl = v('lt_borrow') + v('bonds') + v('other_noncur_liab');
  const assets = ca + nca, liab = cl + ncl, equity = assets - liab, capital = v('capital');
  return { as_of: b.as_of, b, ar, ap, adv, pre, arAuto: b.ar == null, apAuto: b.ap == null, tgAuto, igAuto, intangible, cash, quick, inv, ca, invest, tangible, nca, cl, ncl,
    assets, liab, equity, capital, retained: equity - capital, debt: v('st_borrow') + v('lt_borrow') + v('bonds'),
    employees: b.employees != null ? Number(b.employees) : approvedMembers().length, shares: b.shares != null ? Number(b.shares) : null, dividends: v('dividends') };
}
const balsSorted = () => [...(S.bals || [])].sort((a, b) => a.as_of.localeCompare(b.as_of));
const lastBalOn = D => { const l = balsSorted().filter(b => b.as_of <= D); return l[l.length - 1] || null; };
const lastBalBefore = D => { const l = balsSorted().filter(b => b.as_of < D); return l[l.length - 1] || null; };

/* ---------- 손익계산서 (기간) ---------- */
function isOf(from, to, basis) {
  const d = accData(0, 0, basis, [from, to]), T = { labor: 0, interest: 0, interest_inc: 0, depr: 0, amort: 0, dues: 0, bad_debt: 0 };
  let cogsX = 0, direct = 0, sga = 0, nonopExp = 0, tax = 0;
  for (const x of d.exp) {
    const a = acctOf(x.account_id), c = a.pl_class || 'sga';
    if (c === 'cogs') cogsX += x.amt;
    else if (c === 'sga') { if (x.pid) direct += x.amt; else sga += x.amt; }
    else if (c === 'nonop_exp') nonopExp += x.amt;
    else if (c === 'tax') tax += x.amt;
    if (a.tag && a.tag in T) T[a.tag] += x.amt;
  }
  for (const x of d.inc) if (acctOf(x.account_id).tag === 'interest_inc') T.interest_inc += x.amt;
  const sales = d.R, cogs = d.O + cogsX + direct, gross = sales - cogs, op = gross - sga, ebt = op + d.I - nonopExp, net = ebt - tax;
  return { from, to, d, sales, out: d.O, cogsX, direct, cogs, gross, sga, op, nonopInc: d.I, nonopExp, ebt, tax, net, ...T,
    ebitda: op + T.depr + T.amort };
}

/* ---------- 기간 ---------- */
function faPeriod(year) {
  const y = Number(year), t = today(), end = `${y}-12-31`, to = end < t ? end : t, from = `${y}-01-01`;
  const yearDays = daysBetween(from, `${y + 1}-01-01`), days = daysBetween(from, to) + 1;
  const back = (yy, md) => `${yy}-${md === '02-29' ? '02-28' : md}`;
  return { y, from, to, full: to === end, days, yearDays, ann: yearDays / days,
    pfrom: `${y - 1}-01-01`, pto: back(y - 1, to.slice(5)), ppfrom: `${y - 2}-01-01`, ppto: back(y - 2, to.slice(5)) };
}

/* ---------- 자본 검증 ----------
 * 기초 자본 + 그 사이 당기순이익 + 자본금 변동(증자 · 감자) − 배당금 = 기말 자본 이어야 함
 * 다르면 앱에 없는 수입 · 비용이 있거나 잔액 입력이 틀린 것 → 원인 후보를 보여 줌
 * 입금 기준은 재무상태표(매출채권 · 선수금)와 기준이 달라 수주 기준 순이익으로 검증 */
const nextDay = D => new Date(Date.parse(D) + 86400000).toISOString().slice(0, 10);
function eqCheck(E, B, basis) {
  if (!E || !B || E.as_of <= B.as_of) return null;
  const b = basis === 'cash' ? 'accrual' : basis, from = nextDay(B.as_of), I = isOf(from, E.as_of, b);
  const capChg = E.capital - B.capital, div = E.dividends, expect = B.equity + I.net + capChg - div, diff = E.equity - expect;
  const tol = Math.max(10000, Math.abs(E.assets) * 0.005);   // 반올림 · 소액 차이는 맞는 것으로 (1만원 또는 자산의 0.5%)
  return { from, to: E.as_of, bAsOf: B.as_of, basis: b, viaAccrual: b !== basis, begin: B.equity, net: I.net, capChg, div, expect, actual: E.equity, diff, tol,
    ok: Math.abs(diff) <= tol, manual: !E.arAuto || !E.apAuto || !B.arAuto || !B.apAuto };
}
function eqAdvice(Q) {
  if (Q.ok) return ['그 사이 기록(매출 · 외주 · 경비)과 재무상태 잔액이 서로 맞습니다.'];
  const t = [], amt = `<b>${fmtMoney(Math.abs(Q.diff))}</b>`;
  if (Q.diff < 0) {
    t.push(`실제 자본이 예상보다 ${amt} <b class="neg">적습니다</b>. 다음을 확인하세요.`);
    t.push('앱에 기록하지 않은 비용: 감가상각비 · 이자 · 세금 · 카드 결제 · 수수료 · 대표가 가져간 돈(가지급금은 자산으로 입력)');
    t.push('잔액 입력: 부채(카드 미결제 · 미지급금 · 차입금)를 많이, 또는 자산(현금 · 보증금 · 비품)을 적게 넣지 않았는지');
  } else {
    t.push(`실제 자본이 예상보다 ${amt} 많습니다. 다음을 확인하세요.`);
    t.push('앱에 기록하지 않은 수입: 이자수익 · 보조금 · 환급금 등 (📒 회계 → 경비 입력에서 수입 과목으로 기록)');
    t.push('대표나 다른 곳에서 들어온 돈: 빌린 돈(가수금 · 차입금)은 부채로 넣어야 자본이 맞습니다');
    t.push('경비를 두 번 입력했거나, 잔액에서 자산을 많이 · 부채를 적게 넣지 않았는지');
  }
  if (Q.div === 0) t.push('그 사이 배당을 했다면 기말 잔액의 "그 해 배당금"에 적어 주세요.');
  if (Q.manual) t.push('매출채권 · 매입채무를 직접 입력했다면, 그 숫자를 만든 장부와 같은 매출 기준을 위에서 골라야 맞습니다.');
  return t;
}
function eqPanel(A) {
  const Q = A.eq;
  if (!Q) return A.E && !A.B ? `<div class="panel eqchk"><h3>🔎 자본 검증</h3><p class="dim">기초 잔액(예: ${A.P.y - 1}년 12월 31일)도 입력하면, 그 사이 기록과 잔액이 서로 맞는지 자동으로 확인합니다.</p></div>` : '';
  const r = (l, v, cls = '', sign = '') => `<tr class="${cls}"><td>${l}</td><td class="r num ${v < 0 ? 'neg' : ''}">${sign}${fmtMoney(v)}</td></tr>`;
  const adv = eqAdvice(Q);
  return `<div class="panel eqchk ${Q.ok ? 'good' : 'bad'}" id="eqChk"><h3>🔎 자본 검증 <span class="dim">기초 자본 + 그 사이 순이익 + 자본금 변동 − 배당 = 기말 자본이어야 합니다</span></h3>
    <div class="eq-grid"><div class="tblwrap"><table class="fa-eq"><tbody>
      ${r(`기초 자본 <span class="dim">${esc(Q.bAsOf)}</span>`, Q.begin)}
      ${r(`＋ 당기순이익 <span class="dim">${esc(Q.from)} ~ ${esc(Q.to)} · ${BASES[Q.basis].name}${Q.viaAccrual ? ' (입금 기준 대신)' : ''}</span>`, Q.net)}
      ${r('＋ 자본금 변동 <span class="dim">증자 · 감자</span>', Q.capChg)}
      ${r('− 배당금 <span class="dim">기말 잔액의 그 해 배당금</span>', Q.div)}
      ${r('<b>= 예상 기말 자본</b>', Q.expect, 'tot')}
      ${r(`<b>실제 기말 자본</b> <span class="dim">${esc(Q.to)} · 자산 − 부채</span>`, Q.actual, 'tot')}
      <tr class="diff"><td><b>차이</b> <span class="dim">실제 − 예상</span></td><td class="r num ${Q.ok ? '' : 'neg'}"><b>${Q.diff > 0 ? '+' : ''}${fmtMoney(Q.diff)}</b> ${lvBadge(Q.ok ? 'good' : 'bad').replace(LV.good, '맞음').replace(LV.bad, '안 맞음')}</td></tr>
    </tbody></table></div>
    <div class="eq-why">${Q.ok ? `<p>✅ ${adv[0]}</p><p class="dim">${fmtMoney(Q.tol)} 이내 차이는 반올림 · 소액 차이로 보고 맞음으로 판정합니다.</p>`
      : `<p>⚠ ${adv[0]}</p><ul>${adv.slice(1).map(x => `<li>${x}</li>`).join('')}</ul>`}</div></div></div>`;
}

/* ---------- 💼 대표 핵심 지표 (기준일 D = 선택한 해의 끝, 올해면 오늘) ----------
 *  · 월 고정비 = 최근 3개월 (판매비와관리비 + 영업외비용 − 감가상각 · 상각 · 대손처럼 현금이 안 나가는 비용) ÷ 3
 *  · 현금으로 버티는 기간 = (현금 + 단기금융상품) ÷ 월 고정비  → 매출이 끊겨도 몇 달 버티나
 *  · 손익분기 월 매출 = 월 고정비 ÷ 매출총이익률(최근 12개월)
 *  · 받을 돈 기간별 = 매출로 잡혔는데 아직 안 들어온 돈을 매출로 잡힌 날부터 센 날수로 (세금계산서 기준은 발행분별로, 먼저 발행한 것부터 입금된 것으로) */
const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);   // m: 1~12
const AGE = [[30, '30일 이내'], [60, '31~60일'], [90, '61~90일'], [Infinity, '90일 넘음']];
function arAging(D, basis) {
  const b = basis === 'cash' ? 'accrual' : basis, { rev } = recogTo(D, b), pmap = by(S.projects, 'id'), paid = {}, items = [];
  for (const x of S.pays) if (x.paid_on <= D) paid[x.project_id] = (paid[x.project_id] || 0) + (x.kind === '환불' ? -1 : 1) * Number(x.amount);
  for (const [k, r] of Object.entries(rev)) {
    const pid = Number(k), p = pmap[pid], left = r - (paid[pid] || 0);
    if (!p || left <= 0) continue;
    if (b === 'invoice') {
      let cover = paid[pid] || 0, rest = left;
      const inv = (S.invs || []).filter(x => x.project_id === pid && x.issued_on <= D).sort((a, c) => a.issued_on.localeCompare(c.issued_on) || a.id - c.id);
      const parts = [];
      for (const x of inv) {   // 먼저 발행한 것부터 입금으로 갚은 것으로 봄 (수정세금계산서 음수는 앞의 발행분을 줄임)
        const a = Number(x.amount);
        if (a < 0) { let m = -a; while (m > 0 && parts.length) { const t = parts[parts.length - 1], d = Math.min(m, t.amt); t.amt -= d; m -= d; if (!t.amt) parts.pop(); } continue; }
        parts.push({ amt: a, since: x.issued_on });
      }
      for (const t of parts) { const d = Math.min(cover, t.amt); t.amt -= d; cover -= d; }
      for (const t of parts.filter(t => t.amt > 0).reverse()) { const a = Math.min(t.amt, rest); if (a > 0) { items.push({ p, amt: a, since: t.since }); rest -= a; } }
    } else items.push({ p, amt: left, since: b === 'done' ? doneDate(p) : p.ordered_on });
  }
  for (const it of items) { it.days = Math.max(0, daysBetween(it.since, D)); it.bk = AGE.findIndex(([n]) => it.days <= n); }
  items.sort((a, c) => c.days - a.days || c.amt - a.amt);
  const total = sum(items, x => x.amt), bk = AGE.map((_, i) => sum(items.filter(x => x.bk === i), x => x.amt)), over60 = bk[2] + bk[3];
  return { D, items, total, bk, over60, share60: total ? over60 / total : 0 };
}
function ceoOf(D, basis) {
  let y = +D.slice(0, 4), m = +D.slice(5, 7);
  if (D !== monthEnd(y, m)) { m--; if (!m) { m = 12; y--; } }          // 이번 달이 안 끝났으면 지난달까지
  const to3 = monthEnd(y, m); let fy = y, fm = m - 2; if (fm < 1) { fm += 12; fy--; }
  const from3 = `${fy}-${pad2(fm)}-01`, I3 = isOf(from3, to3, basis);
  const from12 = nextDay(`${+D.slice(0, 4) - 1}-${D.slice(5) === '02-29' ? '02-28' : D.slice(5)}`), I12 = isOf(from12, D, basis);
  const NON_CASH = ['depr', 'amort', 'bad_debt'], byAcct = {};
  for (const x of I3.d.exp) {
    const a = acctOf(x.account_id), c = a.pl_class || 'sga';
    if (!((c === 'sga' && !x.pid) || c === 'nonop_exp') || NON_CASH.includes(a.tag)) continue;
    byAcct[a.name] = (byAcct[a.name] || 0) + x.amt / 3;
  }
  const fixed = sum(Object.values(byAcct), v => v), top = Object.entries(byAcct).sort((a, b) => b[1] - a[1]);
  const gm = I12.sales > 0 ? I12.gross / I12.sales : null, sales3 = I3.sales / 3, bep = fixed > 0 && gm > 0 ? fixed / gm : null;
  const bal = lastBalOn(D), E = bal ? bsOf(bal, basis) : null;
  const cash = E ? E.cash + (Number(bal.st_invest) || 0) : null, net = E ? cash + E.ar - E.ap : null;
  return { D, basis, from3, to3, from12, I3, I12, fixed, top, gm, sales3, bep, E, cash, net,
    runway: E && fixed > 0 ? cash / fixed : null, runway2: E && fixed > 0 ? net / fixed : null,
    stale: E ? daysBetween(E.as_of, D) : null, ag: arAging(D, basis) };
}
const lvRunway = v => v == null ? 'na' : v >= 6 ? 'good' : v >= 3 ? 'warn' : 'bad';
const lvBep = C => C.bep == null ? (C.gm != null && C.gm <= 0 ? 'bad' : 'na') : C.sales3 >= C.bep ? 'good' : C.sales3 >= C.bep * 0.8 ? 'warn' : 'bad';
const lvAge = A => !A.total ? 'good' : A.share60 <= 0.1 ? 'good' : A.share60 <= 0.3 ? 'warn' : 'bad';
const mo1 = v => v.toFixed(1) + '개월';
function ceoPanel(C) {
  const ym = d => d.slice(0, 7).replace('-', '.'), pctOf = (a, b) => b ? Math.round(a / b * 100) + '%' : '—', A = C.ag;
  const rw = C.runway == null ? (C.E ? '고정비 기록 없음' : '잔액 필요') : mo1(C.runway);
  const cards = [
    [lvRunway(C.runway), '💰 현금으로 버티는 기간', rw, C.E ? (C.fixed > 0
      ? `매출이 끊겨도 · 현금 ${fmtMoney(C.cash)} ÷ 월 고정비<br>받을 돈 받고 줄 돈 주면 <b>${mo1(C.runway2)}</b>`
      : `현금 ${fmtMoney(C.cash)} · 경비 기록이 있어야 계산`) : '재무상태 잔액에 현금을 넣으면 계산'],
    ['info', '🏢 월 고정비', fmtMoney(Math.round(C.fixed)), C.top.length ? C.top.slice(0, 3).map(([n, v]) => `${esc(n)} ${fmtMoney(Math.round(v))}`).join(' · ') : '최근 3개월 경비 기록 없음'],
    [lvBep(C), '⚖ 손익분기 월 매출', C.bep == null ? (C.gm != null && C.gm <= 0 ? '이익 안 남음' : '—') : fmtMoney(Math.round(C.bep)),
      C.gm == null ? '최근 12개월 매출이 있어야 계산' : `매출총이익률 ${(C.gm * 100).toFixed(1)}% · 최근 월평균 매출 ${fmtMoney(Math.round(C.sales3))}${C.bep ? ` (손익분기의 ${pctOf(C.sales3, C.bep)})` : ''}`],
    [lvAge(A), '📬 받을 돈 (미수금)', fmtMoney(A.total), A.total ? `60일 넘은 것 ${fmtMoney(A.over60)} (${pctOf(A.over60, A.total)}) · ${A.items.length}건` : '밀린 미수금 없음']
  ];
  const tips = [];
  if (C.runway != null && C.runway < 3) tips.push(`현금이 월 고정비의 ${mo1(C.runway)}치뿐입니다. 보통 3~6개월치를 비상금으로 둡니다 — 미수금 회수 · 지출 시기 조정을 먼저 보세요.`);
  if (C.bep && C.sales3 < C.bep) tips.push(`최근 월평균 매출이 손익분기보다 ${fmtMoney(Math.round(C.bep - C.sales3))} 적습니다. 이 상태면 매달 고정비를 다 못 벌어 현금이 줄어듭니다.`);
  if (A.over60 > 0) tips.push(`60일 넘게 못 받은 돈이 ${fmtMoney(A.over60)}입니다. 아래 목록부터 연락해 보세요.`);
  if (C.E && C.stale > 45) tips.push(`현금은 ${esc(C.E.as_of)} 잔액 기준입니다(${C.stale}일 전). 최근 잔액을 넣으면 더 정확합니다.`);
  const bar = A.total ? `<div class="bsbar age">${A.bk.map((v, i) => v > 0 ? `<span class="a${i}" style="flex:${v}" title="${AGE[i][1]} ${fmtMoney(v)}">${v / A.total >= 0.12 ? `${AGE[i][1]} ${Math.round(v / A.total * 100)}%` : ''}</span>` : '').join('')}</div>` : '';
  const list = A.items.length ? `<div class="tblwrap"><table class="mini fa-age"><thead><tr><th>프로젝트</th><th>고객사</th><th class="r">받을 돈</th><th>매출로 잡힌 날</th><th class="r">지난 날</th></tr></thead><tbody>
    ${A.items.slice(0, 8).map(x => `<tr class="click a${x.bk}" data-pid="${x.p.id}"><td>${esc(x.p.title)}</td><td class="dim">${esc(clientName(x.p.client_id))}</td><td class="r num">${fmtMoney(x.amt)}</td><td class="num dim">${esc(x.since)}</td><td class="r num"><b>${x.days}일</b></td></tr>`).join('')}
    </tbody></table></div>${A.items.length > 8 ? `<p class="dim" style="font-size:.78rem;margin-top:6px">외 ${A.items.length - 8}건 · 엑셀에 전체 목록</p>` : ''}` : '';
  return `<div class="panel ceo" id="ceoPanel"><h3>💼 대표 핵심 지표 <span class="dim">${esc(C.D)} 기준 · 고정비 · 월평균 매출은 최근 3개월(${ym(C.from3)} ~ ${ym(C.to3)}) · ${BASES[C.basis].name}</span></h3>
    <div class="fa-grades ceo-cards">${cards.map(([lv, l, n, s]) => `<div class="fa-grade ${lv}"><div class="l">${l}</div><div class="n">${n}</div><div class="s">${s}</div></div>`).join('')}</div>
    ${tips.length ? `<div class="fa-find"><ul>${tips.map(t => `<li>⚠ ${t}</li>`).join('')}</ul></div>` : ''}
    ${A.total ? `<div class="ceo-age"><b>받을 돈 기간별</b> <span class="dim">매출로 잡힌 날부터 ${esc(C.D)}까지 · 세금계산서 기준이면 발행일부터</span>${bar}
      <div class="age-legend">${AGE.map(([, l], i) => `<span><i class="a${i}"></i>${l} <b>${fmtMoney(A.bk[i])}</b></span>`).join('')}</div>${list}</div>` : ''}
  </div>`;
}

/* ---------- 판정 ---------- */
const hi = (g, w) => v => v >= g ? 'good' : v >= w ? 'warn' : 'bad';      // 높을수록 좋음
const lo = (g, w) => v => v <= g ? 'good' : v <= w ? 'warn' : 'bad';      // 낮을수록 좋음
const LV = { good: '양호', warn: '주의', bad: '위험', info: '참고', na: '—' };
const LV_SCORE = { good: 2, warn: 1, bad: 0 };
const GROUPS = {
  liq: ['① 유동성 분석', '단기채무를 갚을 수 있는 능력'], lev: ['② 레버리지 분석', '타인자본 의존도 · 이자 부담 능력'],
  cap: ['③ 자본배분의 안정성 분석', '조달한 자본이 자산에 알맞게 배분됐는지'], comp: ['④ 자산구성 분석', '자산 구조의 적정성'],
  prof: ['① 수익성 분석', '일정 기간 경영성과'], act: ['② 활동성 분석', '자산 · 부채를 얼마나 효율적으로 쓰는지'],
  prod: ['③ 생산성 분석', '투입 대비 부가가치'], grow: ['④ 성장성 분석', '전년 같은 기간 대비 성장']
};

/* ---------- 비율 계산 ----------
 * c = { I: 당기 손익, Ip: 전기 손익, E: 기말 재무상태, B: 기초 재무상태, ann: 연환산 배수, yearDays }
 */
function faRatios(c) {
  const { I, Ip, E, B, ann, yearDays } = c, out = [];
  const avg = k => !E ? null : B ? (E[k] + B[k]) / 2 : E[k];
  const p = (a, b) => (a == null || b == null || !b) ? null : a / b * 100;
  const x = (a, b) => (a == null || b == null || !b) ? null : a / b;
  const noBS = '재무상태 잔액을 입력하면 계산됩니다';
  // add(그룹, 이름, 산식, 단위, 값, 목표, 판정함수, 해석함수, 값이 없을 때 이유)
  const add = (g, name, f, unit, v, target, rule, say, na) => {
    let lv = 'na', why = na || '';
    if (v != null && Number.isFinite(v)) { lv = rule ? rule(v) : 'info'; why = say ? say(v, lv) : ''; }
    else v = null;
    out.push({ g, name, f, unit, v, target, lv, why });
  };
  const won2 = n => fmtMoney(Math.round(n));
  const by1 = v => (v / 100).toFixed(2);

  /* 재무상태표: 유동성 */
  const cl0 = E && !E.cl;
  add('liq', '유동비율', '유동자산 ÷ 유동부채 × 100', '%', E && p(E.ca, E.cl), '200% 이상', hi(200, 100),
    (v, l) => `유동부채 1원당 유동자산 ${by1(v)}원 — ${l === 'good' ? '단기 지급능력 충분' : l === 'warn' ? '갚을 능력은 있으나 200% 목표에 못 미침' : '유동자산이 유동부채보다 적음, 단기 자금 부족 위험'}`,
    cl0 ? '유동부채가 없음 — 단기 지급 부담 없음' : noBS);
  add('liq', '당좌비율', '당좌자산 ÷ 유동부채 × 100', '%', E && p(E.quick, E.cl), '100% 이상', hi(100, 50),
    (v, l) => l === 'good' ? '재고를 빼고도 단기채무를 바로 갚을 수 있음' : l === 'warn' ? '재고 제외 시 단기채무를 다 갚기 어려움' : '즉시 현금화할 자산이 크게 부족',
    cl0 ? '유동부채가 없음' : noBS);
  add('liq', '현금비율', '현금및현금성자산 ÷ 유동부채 × 100', '%', E && p(E.cash, E.cl), '20% 이상', hi(20, 10),
    (v, l) => l === 'good' ? (v > 100 ? '현금이 유동부채보다 많음 — 안전하나 놀고 있는 현금이 많으면 수익성에는 불리' : '현금 여유 양호') : l === 'warn' ? '현금 여유가 빠듯함' : '당장 쓸 현금이 매우 부족',
    cl0 ? '유동부채가 없음' : noBS);
  add('liq', '순운전자본비율', '(유동자산 − 유동부채) ÷ 총자산 × 100', '%', E && p(E.ca - E.cl, E.assets), '10% 이상', v => v >= 10 ? 'good' : v > 0 ? 'warn' : 'bad',
    (v, l) => l === 'good' ? '운전자본 여유 양호' : l === 'warn' ? '운전자본 여유가 적음' : '유동부채가 유동자산보다 많음 — 유동성 문제', noBS);

  /* 레버리지 */
  const eqNeg = E && E.equity <= 0;
  add('lev', '부채비율', '부채 ÷ 자기자본 × 100', '%', E && !eqNeg ? p(E.liab, E.equity) : null, '100% 이하', lo(100, 200),
    (v, l) => l === 'good' ? '자기자본이 부채보다 많아 재무위험 낮음' : l === 'warn' ? '부채가 자기자본보다 많음 — 추가 차입은 신중히' : '부채가 자기자본의 2배를 넘음 — 재무위험 높음',
    eqNeg ? '자본 합계가 0 이하(자본잠식) — 재무위험 매우 높음' : noBS);
  if (eqNeg) out[out.length - 1].lv = 'bad';
  add('lev', '자기자본비율', '자기자본 ÷ 총자본 × 100', '%', E && p(E.equity, E.assets), '50% 이상', hi(50, 30),
    (v, l) => l === 'good' ? '총자본의 절반 이상이 자기자본 — 안정적' : l === 'warn' ? '타인자본 비중이 큼' : v <= 0 ? '자본잠식 상태' : '자기자본이 매우 적음', noBS);
  add('lev', '차입금의존도', '총차입금 ÷ 총자본 × 100', '%', E && p(E.debt, E.assets), '30% 이하', lo(30, 50),
    (v, l) => v === 0 ? '이자 나가는 차입금 없음' : l === 'good' ? '차입금 부담 적정' : l === 'warn' ? '차입금 비중이 높은 편' : '차입금 비중이 과도', noBS);
  const avgDebt = avg('debt');
  add('lev', '차입금평균이자율', '이자비용 ÷ 차입금 평균잔액 × 100', '%', avgDebt ? p(I.interest * ann, avgDebt) : null, '낮을수록 좋음', null,
    v => `차입금에 연 ${v.toFixed(1)}% 수준의 이자를 내는 셈 (기준금리 영향도 받음)`, !E ? noBS : '차입금 없음');
  const noInt = !I.interest;
  add('lev', '이자보상비율', '영업이익 ÷ 이자비용', '배', noInt ? null : x(I.op, I.interest), '3배 이상', hi(3, 1),
    (v, l) => l === 'good' ? `영업이익이 이자의 ${v.toFixed(1)}배 — 이자 지급능력 충분` : l === 'warn' ? '영업이익으로 이자는 내지만 여유가 적음' : '영업이익으로 이자도 못 냄 — 기업가치 감소',
    '이자비용 없음 (이자 부담 없음)');
  const netInt = I.interest - I.interest_inc;
  add('lev', '순이자보상비율', '영업이익 ÷ (이자비용 − 이자수익)', '배', noInt ? null : netInt <= 0 ? null : x(I.op, netInt), '4배 이상', hi(4, 1),
    (v, l) => l === 'good' ? '순이자 부담 대비 영업이익 충분' : l === 'warn' ? '순이자 지급 여유가 적음' : '영업이익이 순이자비용에 못 미침',
    noInt ? '이자비용 없음' : '이자수익이 이자비용보다 많음 (순이자 부담 없음)');
  add('lev', 'EBITDA / 이자비용', '(영업이익 + 감가상각비 + 무형자산상각비) ÷ 이자비용', '배', noInt ? null : x(I.ebitda, I.interest), '6배 이상', hi(6, 3),
    (v, l) => l === 'good' ? '현금성 이익으로 이자를 넉넉히 감당' : l === 'warn' ? '현금성 이익 대비 이자 부담이 있음' : '현금성 이익으로 이자 감당이 어려움', '이자비용 없음');

  /* 자본배분의 안정성 */
  add('cap', '비유동비율', '비유동자산 ÷ 자기자본 × 100', '%', E && !eqNeg ? p(E.nca, E.equity) : null, '100% 이하', lo(100, 150),
    (v, l) => l === 'good' ? '장기 자산을 자기자본 안에서 운용' : '장기 자산이 자기자본보다 많음 — 업종에 따라 편차 큼', eqNeg ? '자본잠식으로 계산 불가' : noBS);
  if (eqNeg) out[out.length - 1].lv = 'bad';
  add('cap', '비유동장기적합률', '비유동자산 ÷ (자기자본 + 비유동부채) × 100', '%', E && (E.equity + E.ncl) > 0 ? p(E.nca, E.equity + E.ncl) : null, '100% 이하', lo(100, 150),
    (v, l) => l === 'good' ? '장기 자산을 장기 자금(자본+장기부채)으로 조달' : '장기 자산 일부를 단기 자금으로 조달 — 자금 압박 가능', noBS);

  /* 자산구성 */
  add('comp', '유동자산 구성비율', '유동자산 ÷ 총자산 × 100', '%', E && p(E.ca, E.assets), '참고', null, v => `총자산의 ${v.toFixed(1)}%가 1년 안에 현금화 가능한 자산 — 높을수록 단기채무 변제능력 높음`, noBS);
  add('comp', '유형자산 구성비율', '유형자산 ÷ 총자산 × 100', '%', E && p(E.tangible, E.assets), '참고', null, v => v > 50 ? '유형자산 비중이 큼 — 위험은 커지고 유동성은 낮아짐' : '유형자산 비중이 낮은 가벼운 구조', noBS);
  add('comp', '투자자산 구성비율', '투자자산 ÷ 총자산 × 100', '%', E && p(E.invest, E.assets), '참고', null, v => v ? '영업과 직접 관계없는 자산 — 수익률이 영업보다 낮으면 불리' : '투자자산 없음', noBS);

  /* 손익계산서: 수익성 (전기 대비 추세로 판정) */
  const trend = (cur, prev) => v => v < 0 ? 'bad' : (prev != null && v < prev - 0.05) ? 'warn' : 'good';
  const mg = (n, s) => s ? n / s * 100 : null;
  const pm = Ip && Ip.sales ? { gross: mg(Ip.gross, Ip.sales), op: mg(Ip.op, Ip.sales), ebt: mg(Ip.ebt, Ip.sales), net: mg(Ip.net, Ip.sales) } : {};
  const sayM = (what, prev) => (v, l) => (l === 'bad' ? `${what}이 적자` : l === 'warn' ? `${what}률이 전년 같은 기간보다 하락` : `${what}률 양호`) + (prev != null ? ` (전년 ${prev.toFixed(1)}% → ${v.toFixed(1)}%)` : '');
  const noSales = '이 기간 매출이 없음';
  add('prof', '매출총이익률', '매출총이익 ÷ 매출액 × 100', '%', mg(I.gross, I.sales), '높을수록 · 전년 대비', trend(0, pm.gross), sayM('매출총이익', pm.gross), noSales);
  add('prof', '매출액영업이익률', '영업이익 ÷ 매출액 × 100', '%', mg(I.op, I.sales), '높을수록 · 전년 대비', trend(0, pm.op), sayM('영업이익', pm.op), noSales);
  add('prof', '매출액세전순이익률', '세전순이익 ÷ 매출액 × 100', '%', mg(I.ebt, I.sales), '높을수록 · 전년 대비', trend(0, pm.ebt), sayM('세전순이익', pm.ebt), noSales);
  add('prof', '매출액순이익률', '당기순이익 ÷ 매출액 × 100', '%', mg(I.net, I.sales), '높을수록 · 전년 대비', trend(0, pm.net), sayM('당기순이익', pm.net), noSales);
  const aA = avg('assets'), aE = avg('equity');
  add('prof', '총자본영업이익률', '영업이익 ÷ 총자본(평잔) × 100', '%', aA > 0 ? p(I.op * ann, aA) : null, '자본비용 이상', v => v < 0 ? 'bad' : 'info',
    v => `투자된 총자본 대비 영업이익 ${v.toFixed(1)}% (사후적 내부수익률 — 자본비용보다 높아야 기업가치 증가)`, noBS);
  add('prof', '기업세전순이익률', '(세전순이익 + 이자비용) ÷ 총자본(평잔) × 100', '%', aA > 0 ? p((I.ebt + I.interest) * ann, aA) : null, '참고', v => v < 0 ? 'bad' : 'info',
    () => '영업외손익까지 반영한 총자본 수익률', noBS);
  add('prof', '자기자본순이익률 (ROE)', '당기순이익 ÷ 자기자본(평잔) × 100', '%', aE > 0 ? p(I.net * ann, aE) : null, '자기자본비용 이상', v => v < 0 ? 'bad' : v < 5 ? 'warn' : 'good',
    (v, l) => l === 'bad' ? '주주 투자금에서 손실 발생' : l === 'warn' ? '주주 투자금 대비 수익이 낮음 (예금 금리 수준 이하)' : `주주 투자금 대비 연 ${v.toFixed(1)}% 수익`, E && aE <= 0 ? '자본잠식으로 계산 불가' : noBS);
  const tat = aA > 0 ? I.sales * ann / aA : null, nm = mg(I.net, I.sales);
  add('prof', '총자본순이익률 (ROI)', '당기순이익 ÷ 총자본(평잔) × 100', '%', aA > 0 ? p(I.net * ann, aA) : null, '참고 · 듀폰 분석', v => v < 0 ? 'bad' : 'info',
    v => nm != null && tat != null ? `듀폰 분해: 매출액순이익률 ${nm.toFixed(1)}% × 총자산회전율 ${tat.toFixed(2)}회 = ${v.toFixed(1)}%` : '', noBS);

  /* 활동성 (기간이 1년보다 짧으면 매출을 연환산) */
  const S1 = I.sales * ann, dayOf = t => t ? yearDays / t : null;
  add('act', '총자산회전율', '매출액 ÷ 총자산(평잔)', '회', aA > 0 ? S1 / aA : null, '클수록 효율적', null, v => `총자산이 1년에 ${v.toFixed(2)}번 매출로 회전`, noBS);
  add('act', '자기자본회전율', '매출액 ÷ 자기자본(평잔)', '회', aE > 0 ? S1 / aE : null, '클수록 효율적', null, v => `자기자본이 1년에 ${v.toFixed(2)}번 매출로 회전`, noBS);
  const aN = avg('nca');
  add('act', '비유동자산회전율', '매출액 ÷ 비유동자산(평잔)', '회', aN > 0 ? S1 / aN : null, '클수록 효율적', null, v => `비유동자산 1원으로 연 ${v.toFixed(1)}원 매출`, E ? '비유동자산 없음' : noBS);
  const aI = avg('inv'), invT = aI > 0 ? S1 / aI : null;
  add('act', '재고자산회전율', '매출액 ÷ 재고자산(평잔)', '회', invT, '클수록 효율적', null, v => `재고가 팔리는 데 약 ${Math.round(dayOf(v))}일`, E ? '재고자산 없음 (서비스업)' : noBS);
  const aR = avg('ar'), arT = aR > 0 ? S1 / aR : null;
  add('act', '매출채권회전율', '매출액 ÷ 매출채권(평잔)', '회', arT, '클수록 효율적', null, v => `매출채권이 1년에 ${v.toFixed(1)}번 현금으로 회수`, E ? '매출채권(미수금) 없음' : noBS);
  add('act', '매출채권회수기간', '365일 ÷ 매출채권회전율', '일', dayOf(arT), '짧을수록 (참고 60일 이내)', lo(60, 90),
    (v, l) => l === 'good' ? `매출 후 평균 ${Math.round(v)}일 만에 입금` : l === 'warn' ? `입금까지 평균 ${Math.round(v)}일 — 미수금 관리 필요` : `입금까지 평균 ${Math.round(v)}일 — 미수금 회수가 매우 느림`,
    E ? '매출채권(미수금) 없음' : noBS);
  const aP = avg('ap'), apT = aP > 0 ? S1 / aP : null;
  add('act', '매입채무회전율', '매출액 ÷ 매입채무(평잔)', '회', apT, '참고', null, v => `매입채무(외주 미지급)를 1년에 ${v.toFixed(1)}번 결제`, E ? '매입채무(외주 미지급) 없음' : noBS);
  add('act', '매입채무회전기간', '365일 ÷ 매입채무회전율', '일', dayOf(apT), '짧을수록 결제가 빠름', null, v => `외주비를 평균 ${Math.round(v)}일 뒤에 지급`, E ? '매입채무 없음' : noBS);
  const cyc = E ? (dayOf(invT) || 0) + (dayOf(arT) || 0) - (dayOf(apT) || 0) : null;
  add('act', '1회전 운전기간', '재고회전기간 + 매출채권회수기간 − 매입채무회전기간', '일', cyc, '짧을수록 좋음', null,
    v => v <= 0 ? '외주비를 주기 전에 매출 대금이 먼저 들어옴 — 운전자금 부담 없음' : `일을 시작해 현금이 돌아오기까지 평균 ${Math.round(v)}일`, noBS);
  add('act', '1회전 운전자본', '(매출액 − 영업이익 − 감가상각비) × 1회전 운전기간 ÷ 365', '원', cyc != null ? Math.max(0, (I.sales - I.op - I.depr) * ann * cyc / yearDays) : null, '참고', null,
    v => v ? `한 바퀴 도는 동안 미리 깔려 있어야 하는 운영자금 약 ${won2(v)}` : '추가 운영자금 부담 없음', noBS);

  /* 생산성 (가산법) */
  const fin = I.interest, surplus = I.op + I.bad_debt - fin, va = surplus + I.labor + fin + I.dues + I.depr, factor = surplus + I.labor + fin;
  add('prod', '부가가치', '영업잉여 + 인건비 + 금융비용 + 조세공과 + 감가상각비', '원', I.sales || I.labor ? va : null, '참고', null,
    () => `영업잉여 ${won2(surplus)} · 인건비 ${won2(I.labor)} · 금융비용 ${won2(fin)} · 조세공과 ${won2(I.dues)} · 감가상각비 ${won2(I.depr)}`, noSales);
  add('prod', '부가가치율', '부가가치 ÷ 매출액 × 100', '%', mg(va, I.sales), '높을수록', v => v < 0 ? 'bad' : 'info',
    v => `매출 1원 중 ${(v / 100).toFixed(2)}원이 회사가 새로 만든 가치 (외주비 등 외부 투입 제외)`, noSales);
  const emp = E ? E.employees : approvedMembers().length;
  add('prod', '노동생산성', '부가가치 ÷ 종업원 수 (연환산)', '원', emp > 0 && (I.sales || I.labor) ? va * ann / emp : null, '높을수록', null,
    v => `종업원 ${emp}명 · 1인당 연 부가가치 ${won2(v)}`, '종업원 수가 없음');
  add('prod', '자본생산성', '부가가치 ÷ 총자본(평잔) × 100', '%', aA > 0 ? p(va * ann, aA) : null, '높을수록', null, v => `총자본 1원이 연 ${(v / 100).toFixed(2)}원의 부가가치 창출`, noBS);
  add('prod', '노동소득분배율', '인건비 ÷ 요소비용 부가가치 × 100', '%', factor > 0 && I.labor ? p(I.labor, factor) : null, '참고', null,
    v => `요소비용 부가가치(영업잉여+인건비+금융비용)의 ${v.toFixed(1)}%가 인건비 — ${v > 80 ? '이익 대부분이 인건비로 나감' : '성과 배분 적정성 판단용'}`,
    !I.labor ? '인건비로 표시된 경비 없음 (⚙ 설정 → 계정과목 → 분석 표시)' : '요소비용 부가가치가 0 이하');

  /* 성장성 */
  const g = (a, b) => (b == null || !b || a == null) ? null : (a - b) / Math.abs(b) * 100;
  const growR = v => v > 0 ? 'good' : v > -10 ? 'warn' : 'bad';
  const sayG = (what, a, b) => (v, l) => `${what} ${won2(b)} → ${won2(a)} (${v >= 0 ? '+' : ''}${v.toFixed(1)}%)${l === 'bad' ? ' — 크게 감소' : l === 'warn' ? ' — 감소' : ''}`;
  add('grow', '매출액증가율', '(당기 매출 − 전기 매출) ÷ 전기 매출 × 100', '%', Ip ? g(I.sales, Ip.sales) : null, '증가', growR, sayG('매출', I.sales, Ip && Ip.sales), '전년 같은 기간 매출이 없음');
  add('grow', '총자산증가율', '(당기말 총자산 − 전기말 총자산) ÷ 전기말 총자산 × 100', '%', E && B ? g(E.assets, B.assets) : null, '증가 (부채로도 늘 수 있음)', null,
    v => `총자산 ${won2(B.assets)} → ${won2(E.assets)} (${v >= 0 ? '+' : ''}${v.toFixed(1)}%)`, '전기말(작년 말) 재무상태 잔액이 필요');
  add('grow', '자기자본증가율', '(당기말 자기자본 − 전기말 자기자본) ÷ 전기말 자기자본 × 100', '%', E && B && B.equity > 0 ? g(E.equity, B.equity) : null, '증가', growR,
    sayG('자기자본', E && E.equity, B && B.equity), '전기말 재무상태 잔액이 필요');
  const ng = Ip ? g(I.net, Ip.net) : null;
  add('grow', '순이익증가율', '(당기 순이익 − 전기 순이익) ÷ 전기 순이익 × 100', '%', Ip && Ip.net > 0 ? ng : null, '증가', growR, sayG('순이익', I.net, Ip && Ip.net),
    !Ip ? '전년 기록 없음' : Ip.net <= 0 && I.net > 0 ? '흑자 전환' : Ip.net <= 0 ? '전년 같은 기간이 적자 — 증가율 계산 불가' : '');
  const last = out[out.length - 1];
  if (last.v == null && Ip && Ip.net <= 0) last.lv = I.net > 0 ? 'good' : 'bad';
  const roe = aE > 0 ? I.net * ann / aE * 100 : null, keep = I.net > 0 ? (I.net * ann - (E ? E.dividends : 0)) / (I.net * ann) : null;
  add('grow', '지속가능성장률', '유보비율 × 자기자본순이익률', '%', roe != null && keep != null ? keep * roe : null, '높을수록', null,
    v => `유보비율 ${(keep * 100).toFixed(0)}% × ROE ${roe.toFixed(1)}% — 증자 없이 자기자본을 키울 수 있는 속도`, I.net <= 0 ? '순이익이 없음' : noBS);
  const eps = E && E.shares && I.net != null ? I.net / E.shares : null, epsP = B && B.shares && Ip ? Ip.net / B.shares : null;
  add('grow', '주당순이익증가율', '(당기 주당이익 − 전기 주당이익) ÷ 전기 주당이익 × 100', '%', eps != null && epsP > 0 ? g(eps, epsP) : null, '증가', growR,
    v => `주당순이익 ${won2(epsP)} → ${won2(eps)}`, '발행주식수(당기말 · 전기말)를 입력하면 계산됩니다');
  return out;
}

/* ---------- 분석 한 번에 ---------- */
function faCompute(year, basis) {
  const P = faPeriod(year);
  const I = isOf(P.from, P.to, basis), Ip = isOf(P.pfrom, P.pto, basis), Ipp = isOf(P.ppfrom, P.ppto, basis);
  const Eb = lastBalOn(P.to), Bb = lastBalBefore(P.from), BBb = lastBalBefore(P.pfrom);
  const E = bsOf(Eb), B = bsOf(Bb), BB = bsOf(BBb);
  const hasP = !!(Ip.sales || Ip.d.exp.length || Ip.d.inc.length);
  const cur = faRatios({ I, Ip: hasP ? Ip : null, E, B, ann: P.ann, yearDays: P.yearDays });
  const prev = faRatios({ I: Ip, Ip: (Ipp.sales || Ipp.d.exp.length) ? Ipp : null, E: B, B: BB, ann: P.ann, yearDays: P.yearDays });
  // 전년 같은 기간에 손익 기록이 없으면 손익을 쓰는 지표의 전기 값은 비움 (0%로 보이지 않게)
  const flow = r => ['prof', 'act', 'prod', 'grow'].includes(r.g) || /이자/.test(r.name);
  cur.forEach((r, i) => { r.pv = !hasP && flow(r) ? null : prev[i].v; });
  return { P, I, Ip: hasP ? Ip : null, E, B, ratios: cur, stale: E && E.as_of < P.from, eq: eqCheck(E, B, basis) };
}

/* ---------- 종합 진단 ---------- */
const DIAG = [['liq', '유동성', ['liq']], ['lev', '안정성', ['lev', 'cap']], ['prof', '수익성', ['prof']], ['act', '활동성', ['act']], ['grow', '성장성', ['grow']]];
function faDiag(A) {
  return DIAG.map(([k, name, gs]) => {
    const rs = A.ratios.filter(r => gs.includes(r.g) && r.lv in LV_SCORE);
    if (!rs.length) return { k, name, lv: 'na', n: 0, rs };
    const s = sum(rs, r => LV_SCORE[r.lv]) / rs.length;
    return { k, name, lv: s >= 1.5 ? 'good' : s >= 0.75 ? 'warn' : 'bad', n: rs.length, rs, good: rs.filter(r => r.lv === 'good').length };
  });
}
function faSummary(A) {
  const { I, E } = A, lines = [];
  const m = I.sales ? (I.op / I.sales * 100).toFixed(1) + '%' : '—';
  lines.push(`${A.P.full ? A.P.y + '년' : `${A.P.y}년 1월 1일 ~ ${A.P.to.slice(5).replace('-', '월 ')}일`} 매출 <b>${fmtMoney(I.sales)}</b>, 영업이익 <b class="${I.op < 0 ? 'neg' : ''}">${fmtMoney(I.op)}</b> (영업이익률 ${m}), 당기순이익 <b class="${I.net < 0 ? 'neg' : ''}">${fmtMoney(I.net)}</b>.`);
  if (A.Ip && A.Ip.sales) { const gr = (I.sales - A.Ip.sales) / A.Ip.sales * 100; lines.push(`매출은 전년 같은 기간보다 ${gr >= 0 ? '+' : ''}${gr.toFixed(1)}% ${gr >= 0 ? '늘었' : '줄었'}습니다.`); }
  if (E) lines.push(`${E.as_of} 기준 자산 ${fmtMoney(E.assets)} · 부채 ${fmtMoney(E.liab)} · 자본 ${fmtMoney(E.equity)}${E.equity <= 0 ? ' — <b class="neg">자본잠식</b>' : ''}.`);
  if (A.eq) lines.push(A.eq.ok ? `자본 검증: 기초 자본 + 순이익 = 기말 자본이 <b>맞습니다</b> (${esc(A.eq.bAsOf)} → ${esc(A.eq.to)}).`
    : `<b class="neg">자본 검증: ${fmtMoney(Math.abs(A.eq.diff))} 차이</b> — 기록하지 않은 ${A.eq.diff < 0 ? '비용' : '수입'}이나 잔액 입력을 확인하세요 (아래 🔎 자본 검증).`);
  if (!E) lines.push('재무상태(현금 · 차입금 · 자본금 등) 잔액이 아직 없어 유동성 · 안정성 · 활동성 지표 일부는 계산하지 못했습니다. 아래 <b>재무상태 잔액 입력</b>에서 기준일 잔액을 넣어 주세요.');
  const bad = A.ratios.filter(r => r.lv === 'bad'), warn = A.ratios.filter(r => r.lv === 'warn'), good = A.ratios.filter(r => r.lv === 'good');
  return { lines, bad, warn, good };
}

/* ---------- 표시 도우미 ---------- */
function fmtR(v, unit) {
  if (v == null) return '<span class="dim">—</span>';
  if (unit === '%') return v.toFixed(1) + '%';
  if (unit === '배') return v.toFixed(2) + '배';
  if (unit === '회') return v.toFixed(2) + '회';
  if (unit === '일') return Math.round(v).toLocaleString('ko-KR') + '일';
  return fmtMoney(Math.round(v));
}
const lvBadge = lv => `<span class="lv ${lv}">${LV[lv]}</span>`;
function ratioTable(A, g) {
  const rs = A.ratios.filter(r => r.g === g), [title, sub] = GROUPS[g];
  return `<div class="panel"><h3>${title} <span class="dim">${sub}</span></h3>
    <div class="tblwrap"><table class="fa-rt"><thead><tr><th>지표</th><th class="r">당기</th><th class="r">전기</th><th>기준</th><th>판정</th><th>해석</th></tr></thead><tbody>
    ${rs.map(r => `<tr class="lvrow ${r.lv}"><td><b>${esc(r.name)}</b><div class="f">${esc(r.f)}</div></td><td class="r num"><b>${fmtR(r.v, r.unit)}</b></td><td class="r num dim">${fmtR(r.pv, r.unit)}</td>
      <td class="dim nowrap">${esc(r.target)}</td><td>${lvBadge(r.lv)}</td><td class="why">${esc(r.why)}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}

/* ---------- 화면 ---------- */
function renderFa(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.accOff) { v.innerHTML = `<div class="empty">${esc(NEED_06)}</div>`; return; }
  if (S.faOff || !hasPL()) { v.innerHTML = `<div class="empty">${esc(NEED_07)}</div>`; return; }
  faBasis();
  const F = S.fa, A = faCompute(F.year, F.basis), dg = faDiag(A), sm = faSummary(A), C = ceoOf(A.P.to, F.basis);
  const years = [...new Set([String(new Date().getFullYear()), ...S.projects.map(p => p.ordered_on.slice(0, 4)), ...S.projects.filter(p => p.done_on).map(p => p.done_on.slice(0, 4)), ...(S.invs || []).map(x => x.issued_on.slice(0, 4)), ...S.pays.map(x => x.paid_on.slice(0, 4)),
    ...S.exps.map(e => e.spent_on.slice(0, 4)), ...(S.bals || []).map(b => b.as_of.slice(0, 4))])].filter(y => y <= String(new Date().getFullYear())).sort().reverse();
  const head = `<div class="filters">
    <select data-fa="year" aria-label="연도">${opts(years.map(y => [y, y + '년']), F.year)}</select>
    <div class="seg inline" data-fabasis>${FA_BASES.filter(k => basisList().includes(k)).map(k => `<button type="button" data-b="${k}" class="${F.basis === k ? 'on' : ''}">${BASES[k].name}</button>`).join('')}</div>
    <span class="dim" style="font-size:.8rem">${A.P.full ? `${A.P.y}년 1년` : `${A.P.y}년 1/1 ~ ${A.P.to.slice(5).replace('-', '/')} (${A.P.days}일 · 회전율 등은 연환산)`} · 전기 = 전년 같은 기간 · ${esc(BASES[F.basis].hint)}</span>
    <button class="btn sm xls" type="button" data-xls="fa">⬇ 엑셀 (재무분석 ${A.P.y})</button>
  </div>`;

  const diag = `<div class="panel fa-diag"><h3>종합 진단 <span class="dim">교재 목표비율 기준 자동 판정 · ${A.ratios.filter(r => r.lv in LV_SCORE).length}개 지표</span></h3>
    <div class="fa-grades">${dg.map(d => `<div class="fa-grade ${d.lv}"><div class="l">${d.name}</div><div class="n">${LV[d.lv] === '—' ? '자료 부족' : LV[d.lv]}</div><div class="s">${d.n ? `${d.n}개 중 양호 ${d.good}` : '계산된 지표 없음'}</div></div>`).join('')}</div>
    <div class="fa-sum">${sm.lines.map(l => `<p>${l}</p>`).join('')}</div>
    ${sm.bad.length || sm.warn.length ? `<div class="fa-find"><b>점검이 필요한 지표</b><ul>${[...sm.bad, ...sm.warn].slice(0, 8).map(r => `<li>${lvBadge(r.lv)} <b>${esc(r.name)}</b> ${fmtR(r.v, r.unit)} — ${esc(r.why)}</li>`).join('')}</ul></div>` : ''}
    ${sm.good.length ? `<div class="fa-find"><b>강점</b><ul>${sm.good.slice(0, 5).map(r => `<li>${lvBadge('good')} <b>${esc(r.name)}</b> ${fmtR(r.v, r.unit)} — ${esc(r.why)}</li>`).join('')}</ul></div>` : ''}
    ${A.stale ? `<p class="note">⚠ ${A.P.y}년 안의 재무상태 잔액이 없어 ${esc(A.E.as_of)} 잔액으로 계산했습니다.</p>` : ''}
  </div>`;

  const tabs = `<div class="seg fa-tabs" data-fatab>${[['bs', '🏦 재무상태표 분석'], ['is', '📑 손익계산서 분석']].map(([k, l]) => `<button type="button" data-t="${k}" class="${F.tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const body = F.tab === 'bs'
    ? bsStatement(A) + eqPanel(A) + ['liq', 'lev', 'cap', 'comp'].map(g => ratioTable(A, g)).join('') + balPanel()
    : isStatement(A) + isMonthly(A) + ['prof', 'act', 'prod', 'grow'].map(g => ratioTable(A, g)).join('');
  v.innerHTML = head + `<div class="stack">${diag}${ceoPanel(C)}${tabs}${body}<p class="note">지표 · 산식 · 목표비율은 신용분석 교재(3장 재무상태표 분석 · 4장 손익계산서 분석) 기준입니다. 목표비율이 없는 수익성은 적자 여부와 전년 대비 추세로, 매출채권회수기간 · 성장성은 일반적인 참고 기준으로 판정했습니다. 업종(광고 · 마케팅 대행) 평균과의 비교는 아닙니다.</p></div>`;
  bindFa(v);
}

function bsStatement(A) {
  const { E, B } = A;
  if (!E) return `<div class="panel"><h3>요약 재무상태표</h3><div class="empty">아직 재무상태 잔액이 없습니다. 아래 <b>재무상태 잔액 입력</b>에서 기준일(예: 작년 12월 31일 · 지난달 말) 잔액을 넣으면 자동으로 분석합니다.<br><span class="dim">매출채권(미수금) · 매입채무(외주 미지급)는 앱 기록으로 자동 계산됩니다.</span></div></div>`;
  const row = (name, k, cls = '', sub) => {
    const a = E[k], b = B ? B[k] : null;
    return `<tr class="${cls}"><td>${name}${sub ? ` <span class="dim">${sub}</span>` : ''}</td><td class="r num">${fmtMoney(a)}</td><td class="r num dim">${B ? fmtMoney(b) : '—'}</td>
      <td class="r num ${B && a - b < 0 ? 'neg' : ''}">${B ? (a - b >= 0 ? '+' : '') + fmtMoney(a - b) : '—'}</td><td class="r num dim">${E.assets ? (a / E.assets * 100).toFixed(1) + '%' : '—'}</td></tr>`;
  };
  const bar = (parts, total) => `<div class="bsbar">${parts.filter(([, v]) => v > 0).map(([l, v, c]) => `<span class="${c}" style="flex:${v}" title="${esc(l)} ${fmtMoney(v)}">${v / total >= 0.12 ? `${esc(l)} ${(v / total * 100).toFixed(0)}%` : ''}</span>`).join('')}</div>`;
  const tot = Math.max(E.assets, E.liab + Math.max(E.equity, 0)) || 1;
  return `<div class="panel"><h3>요약 재무상태표 <span class="dim">기말 ${esc(E.as_of)}${B ? ` · 기초 ${esc(B.as_of)}` : ''}</span></h3>
    <div class="bsbars"><div><span class="dim">자산</span>${bar([['유동자산', E.ca, 'c1'], ['비유동자산', E.nca, 'c2']], tot)}</div>
      <div><span class="dim">부채 · 자본</span>${bar([['유동부채', E.cl, 'c3'], ['비유동부채', E.ncl, 'c4'], ['자본', Math.max(E.equity, 0), 'c5']], tot)}</div></div>
    <div class="tblwrap"><table class="fa-bs"><thead><tr><th>과목</th><th class="r">기말</th><th class="r">기초</th><th class="r">증감</th><th class="r">구성비</th></tr></thead><tbody>
      ${row('<b>유동자산</b>', 'ca', 'grp')}${row('　당좌자산', 'quick')}${row('　　현금및현금성자산', 'cash')}${row('　　매출채권', 'ar', '', E.arAuto ? '자동' : '')}${E.pre ? row('　　선급금 (외주 먼저 지급)', 'pre', '', '자동') : ''}${row('　재고자산', 'inv')}
      ${row('<b>비유동자산</b>', 'nca', 'grp')}${row('　투자자산', 'invest')}${row('　유형자산', 'tangible', '', E.tgAuto ? '자동 · 고정자산' : '')}${E.intangible ? row('　무형자산', 'intangible', '', E.igAuto ? '자동 · 고정자산' : '') : ''}
      ${row('<b>자산 총계</b>', 'assets', 'tot')}
      ${row('<b>유동부채</b>', 'cl', 'grp')}${row('　매입채무', 'ap', '', E.apAuto ? '자동' : '')}${E.adv ? row('　선수금 (먼저 받은 돈)', 'adv', '', '자동') : ''}${row('<b>비유동부채</b>', 'ncl', 'grp')}${row('　총차입금', 'debt', '', '단기+장기+사채')}
      ${row('<b>부채 총계</b>', 'liab', 'tot')}
      ${row('<b>자본 총계</b>', 'equity', 'tot', '자산 − 부채')}${row('　자본금', 'capital')}${row('　이익잉여금 등', 'retained', '', '자동')}
    </tbody></table></div></div>`;
}

function isStatement(A) {
  const { I, Ip } = A;
  const row = (name, k, cls = '', sub) => {
    const a = I[k], b = Ip ? Ip[k] : null, gr = Ip && b ? (a - b) / Math.abs(b) * 100 : null;
    return `<tr class="${cls}"><td>${name}${sub ? ` <span class="dim">${sub}</span>` : ''}</td><td class="r num ${a < 0 ? 'neg' : ''}">${fmtMoney(a)}</td><td class="r num dim">${I.sales ? (a / I.sales * 100).toFixed(1) + '%' : '—'}</td>
      <td class="r num dim">${Ip ? fmtMoney(b) : '—'}</td><td class="r num ${gr != null && gr < 0 ? 'neg' : ''}">${gr == null ? '—' : (gr >= 0 ? '+' : '') + gr.toFixed(1) + '%'}</td></tr>`;
  };
  return `<div class="panel"><h3>요약 손익계산서 <span class="dim">${A.P.y}년${A.P.full ? '' : ` 1/1 ~ ${A.P.to.slice(5).replace('-', '/')}`} · ${BASES[S.fa.basis].name}</span></h3>
    <div class="tblwrap"><table class="fa-is"><thead><tr><th>과목</th><th class="r">당기</th><th class="r">매출 대비</th><th class="r">전기</th><th class="r">증감률</th></tr></thead><tbody>
      ${row('<b>Ⅰ. 매출액</b>', 'sales', 'grp')}
      ${row('<b>Ⅱ. 매출원가</b>', 'cogs', 'grp')}${row('　외주비', 'out')}${row('　프로젝트 직접 경비', 'direct')}${row('　매출원가로 구분한 경비', 'cogsX')}
      ${row('<b>Ⅲ. 매출총이익</b>', 'gross', 'tot')}
      ${row('<b>Ⅳ. 판매비와관리비</b>', 'sga', 'grp', '프로젝트에 안 묶인 경비')}${row('　인건비', 'labor', '', '분석 표시')}${row('　감가상각비', 'depr')}
      ${row('<b>Ⅴ. 영업이익</b>', 'op', 'tot')}
      ${row('Ⅵ. 영업외수익', 'nonopInc')}${row('Ⅶ. 영업외비용', 'nonopExp')}${row('　이자비용', 'interest')}
      ${row('<b>Ⅷ. 법인세차감전순이익</b>', 'ebt', 'tot')}${row('Ⅸ. 법인세비용', 'tax')}
      ${row('<b>Ⅹ. 당기순이익</b>', 'net', 'tot net')}
    </tbody></table></div>
    <p class="note">모든 금액은 공급가액(부가세 별도)입니다. 매출 · 외주비: ${esc(BASES[S.fa.basis].hint)}. 경비는 📒 회계에 기록한 날짜 기준입니다. 경비가 어느 줄에 들어갈지는 ⚙ 설정 → 계정과목의 "손익 구분"으로 정합니다.</p></div>`;
}

function isMonthly(A) {
  const y = A.P.y, ms = Array.from({ length: 12 }, (_, i) => { const a = `${y}-${pad2(i + 1)}-01`, b = `${y}-${pad2(i + 1)}-31`; return a > A.P.to ? null : isOf(a, b, S.fa.basis); });
  const line = (name, k, cls = '') => `<tr class="${cls}"><td>${name}</td>${ms.map(m => `<td class="r num ${m && m[k] < 0 ? 'neg' : ''}">${!m ? '' : m[k] ? won(m[k]) : '<span class="dim">·</span>'}</td>`).join('')}<td class="r num"><b>${won(A.I[k])}</b></td></tr>`;
  return `<div class="panel"><h3>${y}년 월별 손익 <span class="dim">원</span></h3>
    <div class="tblwrap"><table class="acc-mx"><thead><tr><th>과목</th>${ms.map((_, i) => `<th class="r">${i + 1}월</th>`).join('')}<th class="r">합계</th></tr></thead><tbody>
      ${line('매출액', 'sales', 'in')}${line('매출원가', 'cogs')}${line('매출총이익', 'gross')}${line('판매비와관리비', 'sga')}${line('영업이익', 'op')}
      ${line('영업외수익', 'nonopInc')}${line('영업외비용', 'nonopExp')}${line('법인세비용', 'tax')}
    </tbody><tfoot>${line('당기순이익', 'net', 'net')}</tfoot></table></div></div>`;
}

/* ---------- 재무상태 잔액 입력 ---------- */
function defaultAsOf() {
  const t = new Date(today()); t.setDate(0);   // 지난달 말일
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
}
function balPanel() {
  const F = S.fa, list = balsSorted().reverse(), E = F.edit && F.edit !== 'new' ? (S.bals || []).find(b => b.id === F.edit) : null, open = !!F.edit;
  const val = k => E && E[k] != null && !(['tangible', 'intangible'].includes(k) && !(Number(E[k]) > 0)) ? Number(E[k]).toLocaleString('ko-KR') : '';
  const asOf = E ? E.as_of : defaultAsOf();
  const form = !open ? '' : `<form id="balForm" class="bal-form" autocomplete="off">
    <label class="fld"><span>기준일 *</span><input type="date" name="as_of" value="${esc(asOf)}" required></label>
    ${BS_GROUPS.map(([gk, gl]) => `<fieldset><legend>${gl}</legend>${BS_FIELDS.filter(f => f[2] === gk).map(([k, l, , h]) => `<label class="fld"><span>${l}${h ? ` <span class="dim">${h}</span>` : ''}</span>
      <input name="${k}" data-money inputmode="decimal" value="${val(k)}" placeholder="${AUTO_KEYS.includes(k) ? '자동 ' + won(k === 'ar' ? autoAR(asOf) : autoAP(asOf)) : ['tangible', 'intangible'].includes(k) && typeof hasAssets === 'function' && hasAssets(k) ? '자동 ' + won(assetBook(k, asOf)) + ' (고정자산)' : '0'}"></label>`).join('')}</fieldset>`).join('')}
    <fieldset><legend>분석용</legend>
      <label class="fld"><span>종업원 수 <span class="dim">비우면 승인된 직원 ${approvedMembers().length}명</span></span><input name="employees" inputmode="numeric" value="${E && E.employees != null ? E.employees : ''}" placeholder="${approvedMembers().length}"></label>
      <label class="fld"><span>발행주식수 <span class="dim">주당순이익용 (선택)</span></span><input name="shares" data-money inputmode="numeric" value="${val('shares')}"></label>
      <label class="fld"><span>그 해 배당금 <span class="dim">지속가능성장률 · 자본 검증용</span></span><input name="dividends" data-money inputmode="decimal" value="${val('dividends')}" placeholder="0"></label>
      <label class="fld"><span>메모</span><input name="memo" value="${esc(E ? E.memo || '' : '')}"></label></fieldset>
    <div class="row gap"><button class="btn" type="button" data-balcancel>취소</button><button class="btn pri" type="submit">${E ? '수정 저장' : '저장'}</button></div>
  </form>`;
  return `<div class="panel" id="balPanel"><h3>재무상태 잔액 입력 <span class="dim">기준일(월말 · 연말)마다 통장 잔액 · 차입금 · 자본금 등 앱에 없는 숫자만</span>
      ${open ? '' : '<button class="btn sm pri" type="button" data-baladd style="margin-left:auto">+ 기준일 추가</button>'}</h3>
    ${form}
    ${list.length ? `<div class="tblwrap" style="margin-top:12px"><table class="mini"><thead><tr><th>기준일</th><th class="r">현금</th><th class="r">매출채권</th><th class="r">자산</th><th class="r">부채</th><th class="r">자본</th><th>메모</th><th></th></tr></thead><tbody>
      ${list.map(b => { const x = bsOf(b); return `<tr${F.edit === b.id ? ' class="editing"' : ''}><td class="num"><b>${esc(b.as_of)}</b></td><td class="r num">${fmtMoney(x.cash)}</td><td class="r num">${fmtMoney(x.ar)}${x.arAuto ? ' <span class="dim">자동</span>' : ''}</td>
        <td class="r num">${fmtMoney(x.assets)}</td><td class="r num">${fmtMoney(x.liab)}</td><td class="r num ${x.equity <= 0 ? 'neg' : ''}">${fmtMoney(x.equity)}</td><td class="dim">${esc(b.memo || '')}</td>
        <td class="r nowrap"><button class="btn xs" type="button" data-baledit="${b.id}">수정</button> <button class="btn xs danger" type="button" data-baldel="${b.id}">삭제</button></td></tr>`; }).join('')}
    </tbody></table></div>` : (open ? '' : '<p class="dim" style="font-size:.86rem">아직 입력한 기준일이 없습니다. 작년 12월 31일과 지난달 말 잔액을 넣으면 전년 대비 · 평균잔액 지표까지 계산됩니다.</p>')}
    <p class="note">자본 합계는 자산 − 부채로 자동 계산되고, 자본금을 뺀 나머지가 이익잉여금 등으로 표시됩니다. 매출채권 · 매입채무 칸을 비워 두면 위에서 고른 매출 기준(${esc(BASES[F.basis].name)})에 맞춰 그 기준일까지의 기록으로 자동 계산하고, 먼저 받은 돈은 선수금(부채) · 먼저 준 외주비는 선급금(자산)으로 넣습니다. 직접 입력하면 선수금 · 선급금 자동 계산은 꺼지니 기타 유동부채 · 기타 당좌자산에 넣어 주세요. 앱 금액은 부가세 별도라, 세무 장부(부가세 포함)의 매출채권과 비교할 때는 자동값 × 1.1 로 보세요. 장부 숫자를 그대로 쓰려면 직접 입력하세요.</p></div>`;
}

function bindFa(v) {
  $('[data-fa=year]', v).onchange = e => { S.fa.year = e.target.value; renderFa(v); };
  $$('[data-fabasis] [data-b]', v).forEach(b => b.onclick = () => { S.fa.basis = b.dataset.b; renderFa(v); });
  $$('[data-fatab] [data-t]', v).forEach(b => b.onclick = () => { S.fa.tab = b.dataset.t; renderFa(v); });
  $('[data-xls=fa]', v).onclick = exportFa;
  $$('#ceoPanel [data-pid]', v).forEach(r => r.onclick = () => projectModal(Number(r.dataset.pid)));
  const add = $('[data-baladd]', v); if (add) add.onclick = () => { S.fa.edit = 'new'; renderFa(v); $('#balPanel', v).scrollIntoView({ block: 'start' }); };
  $$('[data-baledit]', v).forEach(b => b.onclick = () => { S.fa.edit = Number(b.dataset.baledit); renderFa(v); $('#balPanel', v).scrollIntoView({ block: 'start' }); });
  $$('[data-baldel]', v).forEach(b => b.onclick = async () => {
    if (!confirm('이 기준일 잔액을 삭제할까요?')) return;
    try { await run(sb.from('fin_balances').delete().eq('id', b.dataset.baldel), '삭제했습니다.'); } catch { return; }
    if (S.fa.edit === Number(b.dataset.baldel)) S.fa.edit = null;
    refresh();
  });
  const f = $('#balForm', v); if (!f) return;
  bindMoney(f);
  $('[data-balcancel]', f).onclick = () => { S.fa.edit = null; renderFa(v); };
  const d = $('[name=as_of]', f);
  d.onchange = () => { if (!d.value) return; $('[name=ar]', f).placeholder = '자동 ' + won(autoAR(d.value)); $('[name=ap]', f).placeholder = '자동 ' + won(autoAP(d.value)); };
  f.onsubmit = async e => {
    e.preventDefault();
    const x = formData(f), num = k => String(x[k] ?? '').trim() === '' ? null : parseNum(x[k]);
    const row = { as_of: x.as_of, memo: nz((x.memo || '').trim()) };
    for (const [k] of BS_FIELDS) row[k] = AUTO_KEYS.includes(k) ? num(k) : (num(k) || 0);
    row.employees = num('employees'); row.shares = num('shares') || null; row.dividends = num('dividends') || 0;
    if (Object.entries(row).some(([k, n]) => typeof n === 'number' && n < 0 && k)) { toast('잔액은 0 이상으로 입력해 주세요.', true); return; }
    const id = S.fa.edit === 'new' ? null : S.fa.edit, dup = (S.bals || []).find(b => b.as_of === row.as_of && b.id !== id);
    if (dup) { toast(`${row.as_of} 잔액이 이미 있습니다. 목록에서 수정해 주세요.`, true); return; }
    try { await run(id ? sb.from('fin_balances').update(row).eq('id', id) : sb.from('fin_balances').insert(row), id ? '잔액을 수정했습니다.' : '잔액을 저장했습니다.'); } catch { return; }
    S.fa.edit = null;
    if (row.as_of.slice(0, 4) > S.fa.year) S.fa.year = row.as_of.slice(0, 4);
    refresh();
  };
}

/* ---------- ⬇ 엑셀 ---------- */
function exportFa() {
  const F = S.fa, A = faCompute(F.year, F.basis), dg = faDiag(A), { I, Ip, E, B } = A;
  const basisName = BASES[faBasis()].name;
  const r1 = v => v == null ? '' : Math.round(v * 100) / 100;
  const diag = [['구분', '판정', '계산된 지표 수', '양호'], ...dg.map(d => [d.name, d.lv === 'na' ? '자료 부족' : LV[d.lv], d.n, d.good || 0]),
    [], ['기간', `${A.P.from} ~ ${A.P.to}`], ['기준', basisName], ['기말 재무상태', E ? E.as_of : '없음'], ['기초 재무상태', B ? B.as_of : '없음'], ['자본 검증', A.eq ? (A.eq.ok ? '맞음' : `차이 ${Math.round(A.eq.diff).toLocaleString('ko-KR')}원`) : '기초 · 기말 잔액 필요'], ['내려받은 날', today()]];
  const bsRows = [['과목', '기말', '기초', '증감'], ...[['유동자산', 'ca'], ['당좌자산', 'quick'], ['현금및현금성자산', 'cash'], ['매출채권', 'ar'], ['선급금', 'pre'], ['재고자산', 'inv'], ['비유동자산', 'nca'], ['투자자산', 'invest'], ['유형자산', 'tangible'],
    ['자산 총계', 'assets'], ['유동부채', 'cl'], ['매입채무', 'ap'], ['선수금', 'adv'], ['비유동부채', 'ncl'], ['총차입금', 'debt'], ['부채 총계', 'liab'], ['자본 총계', 'equity'], ['자본금', 'capital'], ['이익잉여금 등', 'retained']]
    .map(([l, k]) => [l, E ? E[k] : '', B ? B[k] : '', E && B ? E[k] - B[k] : ''])];
  const Q = A.eq;
  if (Q) bsRows.push([], ['자본 검증', '금액'], [`기초 자본 (${Q.bAsOf})`, Q.begin], [`+ 당기순이익 (${Q.from} ~ ${Q.to} · ${BASES[Q.basis].name})`, Q.net],
    ['+ 자본금 변동', Q.capChg], ['- 배당금', Q.div], ['= 예상 기말 자본', Q.expect], [`실제 기말 자본 (${Q.to})`, Q.actual], ['차이 (실제 - 예상)', Q.diff],
    ['판정', Q.ok ? '맞음' : '안 맞음'], ...eqAdvice(Q).map(x => ['', x.replace(/<[^>]+>/g, '')]));
  const isRows = [['과목', '당기', '매출 대비(%)', '전기', '증감률(%)'], ...[['매출액', 'sales'], ['매출원가', 'cogs'], ['  외주비', 'out'], ['  프로젝트 직접 경비', 'direct'], ['  매출원가 구분 경비', 'cogsX'], ['매출총이익', 'gross'],
    ['판매비와관리비', 'sga'], ['  인건비', 'labor'], ['  감가상각비', 'depr'], ['영업이익', 'op'], ['영업외수익', 'nonopInc'], ['영업외비용', 'nonopExp'], ['  이자비용', 'interest'], ['법인세차감전순이익', 'ebt'], ['법인세비용', 'tax'], ['당기순이익', 'net']]
    .map(([l, k]) => [l, I[k], I.sales ? r1(I[k] / I.sales * 100) : '', Ip ? Ip[k] : '', Ip && Ip[k] ? r1((I[k] - Ip[k]) / Math.abs(Ip[k]) * 100) : ''])];
  const rt = [['분석', '지표', '산식', '단위', '당기', '전기', '기준', '판정', '해석'],
    ...A.ratios.map(r => [GROUPS[r.g][0].slice(2), r.name, r.f, r.unit, r.v == null ? '' : r.unit === '원' ? Math.round(r.v) : r1(r.v), r.pv == null ? '' : r.unit === '원' ? Math.round(r.pv) : r1(r.pv), r.target, LV[r.lv], r.why])];
  const y = A.P.y, ms = Array.from({ length: 12 }, (_, i) => isOf(`${y}-${pad2(i + 1)}-01`, `${y}-${pad2(i + 1)}-31`, F.basis));
  const mx = [['과목', ...ms.map((_, i) => `${i + 1}월`), '합계'], ...[['매출액', 'sales'], ['매출원가', 'cogs'], ['매출총이익', 'gross'], ['판매비와관리비', 'sga'], ['영업이익', 'op'],
    ['영업외수익', 'nonopInc'], ['영업외비용', 'nonopExp'], ['법인세비용', 'tax'], ['당기순이익', 'net']].map(([l, k]) => [l, ...ms.map(m => m[k]), I[k]])];
  const C = ceoOf(A.P.to, F.basis), AG = C.ag, r1v = v => v == null ? '' : Math.round(v * 10) / 10, rw = v => v == null ? '' : Math.round(v);
  const ceo = [['지표', '값', '판정', '설명'],
    ['현금으로 버티는 기간(개월)', r1v(C.runway), LV[lvRunway(C.runway)], `(현금 + 단기금융상품) ÷ 월 고정비 · 잔액 ${C.E ? C.E.as_of : '없음'}`],
    ['받을 돈 받고 줄 돈 주면(개월)', r1v(C.runway2), '', '(현금 + 매출채권 − 매입채무) ÷ 월 고정비'],
    ['현금 + 단기금융상품', rw(C.cash), '', ''],
    ['월 고정비', rw(C.fixed), '', `최근 3개월(${C.from3} ~ ${C.to3}) 판관비 + 영업외비용 − 감가상각 등 ÷ 3`],
    ...C.top.map(([n, v]) => [`  ${n}`, rw(v), '', '월평균']),
    ['매출총이익률(%)', C.gm == null ? '' : r1(C.gm * 100), '', `최근 12개월(${C.from12} ~ ${C.D})`],
    ['손익분기 월 매출', rw(C.bep), LV[lvBep(C)], '월 고정비 ÷ 매출총이익률'],
    ['최근 월평균 매출', rw(C.sales3), '', '최근 3개월 ÷ 3'],
    ['받을 돈 (미수금)', AG.total, LV[lvAge(AG)], `${C.D} 기준`],
    ...AGE.map(([, l], i) => [`  ${l}`, AG.bk[i], '', '']),
    [], ['받을 돈 목록', '금액', '지난 날', '프로젝트 · 고객사 · 매출로 잡힌 날'],
    ...AG.items.map(x => [x.p.title, x.amt, x.days, `${clientName(x.p.client_id)} · ${x.since}`])];
  saveBook([
    ['종합 진단', diag, { numCols: [2, 3], widths: [16, 14, 14, 10] }],
    ['대표 지표', ceo, { numCols: [1], widths: [30, 16, 10, 60] }],
    ['재무상태표', bsRows, { numCols: [1, 2, 3], widths: [20, 16, 16, 16] }],
    ['손익계산서', isRows, { numCols: [1, 3], pctCols: [2, 4], widths: [22, 16, 12, 16, 12] }],
    ['재무비율', rt, { widths: [16, 22, 40, 6, 12, 12, 20, 8, 60] }],
    [`${y}년 월별 손익`, mx, { numCols: Array.from({ length: 13 }, (_, i) => i + 1), widths: [18, ...Array(12).fill(12), 14] }]
  ], `한길_재무분석_${y}년_${basisName.replace(/\s/g, '')}.xlsx`);
}
