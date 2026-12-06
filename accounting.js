/* 한길 관리 — 📒 회계
 * 경비(지출) 기록 · 계정과목별 손익(한 달 / 1년) · 월별 표 · 거래처별 매출·순이익 · 거래처별 지출 · 엑셀
 * supabase/06_accounting.sql 이 적용돼 있어야 합니다. (app.js · extras.js 다음에 불러옴)
 *
 * 기준
 *  · 입금 기준: 매출 = 그 기간에 실제 들어온 입금(환불 차감), 외주비 = 그 기간에 실제 지급한 외주비
 *  · 수주 기준: 매출 = 그 기간에 수주한 프로젝트의 수주액, 외주비 = 그 프로젝트들의 외주비 (취소 건 제외)
 *  · 경비는 두 기준 모두 경비 날짜로 집계. 원화(KRW) 프로젝트만 합산.
 */
'use strict';

const NEED_06 = '회계 기능을 쓰려면 Supabase SQL Editor 에서 supabase/06_accounting.sql 을 한 번 실행해 주세요.';
S.acc = { year: String(new Date().getFullYear()), month: 0, basis: 'cash', edit: null };
const acctOf = id => S.accts.find(a => a.id === id) || { name: '(삭제된 과목)', code: null };
const acctLabel = a => a.name + (a.code ? ` (${a.code})` : '');
const won = n => (Math.round(Number(n) || 0)).toLocaleString('ko-KR');
const pad2 = n => String(n).padStart(2, '0');
// 매출 인식 기준
//  · cash     입금 기준: 실제 들어온 입금 · 실제 지급한 외주비 (통장과 맞춰 볼 때)
//  · accrual  수주 기준: 수주일에 수주액 전체 · 그 프로젝트 외주비 (영업 실적)
//  · done     완료 기준: 완료일에 수주액 전체 · 그 프로젝트 외주비 (완료일 없으면 마감일 → 수주일)
//  · invoice  세금계산서 기준: 발행일에 발행 공급가액 · 외주비는 수주액 대비 발행 비율만큼 (세무 장부와 같은 기준)
const BASES = {
  cash: { name: '입금 기준', rev: '매출 (입금)', out: '외주비 (지급)', hint: '실제 들어오고 나간 날짜 기준' },
  accrual: { name: '수주 기준', rev: '매출 (수주액)', out: '외주비', hint: '수주일에 수주액 전체 · 취소 제외' },
  done: { name: '완료 기준', rev: '매출 (완료)', out: '외주비', hint: '완료일에 수주액 전체 · 완료 안 된 프로젝트는 아직 매출 아님' },
  invoice: { name: '세금계산서 기준', rev: '매출 (세금계산서)', out: '외주비 (발행 비율)', hint: '세금계산서 발행일 기준 · 외주비는 발행한 비율만큼 · 세무 장부와 같은 기준' }
};
const basisList = () => Object.keys(BASES).filter(k => k !== 'invoice' || !S.invOff);
const doneDate = p => p.done_on || p.due_date || p.ordered_on;
// 손익 구분 · 분석 표시 (supabase/07_financials.sql)
const PL_CLASS = [['cogs', '매출원가'], ['sga', '판매비와관리비'], ['nonop_inc', '영업외수익'], ['nonop_exp', '영업외비용'], ['tax', '법인세비용']];
const PL_TAGS = [['labor', '인건비'], ['interest', '이자비용'], ['interest_inc', '이자수익'], ['depr', '감가상각비'], ['amort', '무형자산상각비'], ['dues', '조세공과'], ['bad_debt', '대손상각비']];
const hasPL = () => S.accts.some(a => 'pl_class' in a);
const isIncAcct = id => acctOf(id).pl_class === 'nonop_inc';   // 이자수익 등: 돈이 들어온 기록

/* ---------- 계산 ---------- */
function accData(year, month, basis, range) {
  const pre = month ? `${year}-${pad2(month)}` : String(year);
  const inP = range ? d => !!d && d >= range[0] && d <= range[1] : d => !!d && d.startsWith(pre);
  const pmap = by(S.projects, 'id'), omap = by(S.outs, 'id'), krw = pid => projCur(pid) === 'KRW';
  let rev, out;
  if (basis === 'cash') {
    rev = S.pays.filter(x => pmap[x.project_id] && krw(x.project_id) && inP(x.paid_on))
      .map(x => ({ date: x.paid_on, pid: x.project_id, amt: x.kind === '환불' ? -Number(x.amount) : Number(x.amount), what: `입금 · ${x.kind}`, method: x.method, memo: x.memo }));
    out = S.opays.filter(x => { const o = omap[x.outsourcing_id]; return o && pmap[o.project_id] && krw(o.project_id) && inP(x.paid_on); })
      .map(x => { const o = omap[x.outsourcing_id]; return { date: x.paid_on, pid: o.project_id, vendor_id: o.vendor_id, amt: Number(x.amount), what: '외주 지급', method: x.method, memo: x.memo || o.task }; });
  } else if (basis === 'invoice') {
    // 세금계산서 발행분 = 매출, 외주비는 (발행액 ÷ 수주액) 비율만큼 같은 날 인식 (수주액이 0이면 첫 발행 때 전액)
    const inv = (S.invs || []).filter(x => pmap[x.project_id] && krw(x.project_id));
    rev = inv.filter(x => inP(x.issued_on)).map(x => ({ date: x.issued_on, pid: x.project_id, amt: Number(x.amount), what: '세금계산서', memo: x.memo }));
    const first = {}; for (const x of [...inv].sort((a, b) => a.issued_on.localeCompare(b.issued_on) || a.id - b.id)) if (!(x.project_id in first)) first[x.project_id] = x.id;
    out = [];
    for (const x of inv) {
      if (!inP(x.issued_on)) continue;
      const A = Number(finOf(x.project_id).amount) || 0, ratio = A > 0 ? Number(x.amount) / A : (first[x.project_id] === x.id ? 1 : 0);
      for (const o of S.outs.filter(o => o.project_id === x.project_id)) {
        const amt = Math.round((Number((S.ofin[o.id] || {}).cost) || 0) * ratio);
        if (amt) out.push({ date: x.issued_on, pid: o.project_id, vendor_id: o.vendor_id, amt, what: '외주비', memo: o.task });
      }
    }
  } else {
    const dateOf = basis === 'done' ? doneDate : p => p.ordered_on;
    const ps = S.projects.filter(p => (basis === 'done' ? p.status === '완료' : p.status !== '취소') && krw(p.id) && inP(dateOf(p))), set = new Set(ps.map(p => p.id));
    rev = ps.map(p => ({ date: dateOf(p), pid: p.id, amt: Number(finOf(p.id).amount) || 0, what: basis === 'done' ? '완료 · 수주액' : '수주액' })).filter(r => r.amt);
    out = S.outs.filter(o => set.has(o.project_id)).map(o => ({ date: dateOf(pmap[o.project_id]), pid: o.project_id, vendor_id: o.vendor_id,
      amt: Number((S.ofin[o.id] || {}).cost) || 0, what: '외주비', memo: o.task })).filter(r => r.amt);
  }
  const all = S.exps.filter(e => inP(e.spent_on)).map(e => ({ date: e.spent_on, pid: pmap[e.project_id] ? e.project_id : null, account_id: e.account_id,
    vendor_id: e.vendor_id, payee: e.payee, amt: Number(e.amount), method: e.method, memo: e.memo, e }));
  const exp = all.filter(x => !isIncAcct(x.account_id)), inc = all.filter(x => isIncAcct(x.account_id));
  const R = sum(rev, r => r.amt), O = sum(out, r => r.amt), E = sum(exp, r => r.amt), I = sum(inc, r => r.amt);
  const group = list => { const m = new Map(); for (const x of list) { const g = m.get(x.account_id) || { id: x.account_id, amt: 0, n: 0 }; g.amt += x.amt; g.n++; m.set(x.account_id, g); } return m; };
  return { rev, out, exp, inc, R, O, E, I, net: R + I - O - E, byAcct: group(exp), byInc: group(inc), pmap };
}
const acctSort = (a, b) => { const x = acctOf(a.id), y = acctOf(b.id); return (x.sort ?? 0) - (y.sort ?? 0) || x.name.localeCompare(y.name); };
function byClient(d) {
  const m = new Map(), g = pid => {
    const p = d.pmap[pid], k = p ? (p.client_id ?? 0) : 0;
    if (!m.has(k)) m.set(k, { name: clientName(k) || '고객사 미지정', ps: new Set(), rev: 0, out: 0, dexp: 0 });
    const r = m.get(k); r.ps.add(pid); return r;
  };
  for (const r of d.rev) g(r.pid).rev += r.amt;
  for (const r of d.out) g(r.pid).out += r.amt;
  for (const r of d.exp) if (r.pid) g(r.pid).dexp += r.amt;
  return [...m.values()].map(r => ({ ...r, n: r.ps.size, net: r.rev - r.out - r.dexp })).sort((a, b) => b.rev - a.rev || b.net - a.net);
}
function byParty(d) {
  const m = new Map(), g = name => { if (!m.has(name)) m.set(name, { name, out: 0, exp: 0, n: 0 }); return m.get(name); };
  for (const r of d.out) { const x = g(vendorName(r.vendor_id) || '(외주업체 없음)'); x.out += r.amt; x.n++; }
  for (const r of d.exp) { const x = g(vendorName(r.vendor_id) || (r.payee || '').trim() || '(거래처 없음)'); x.exp += r.amt; x.n++; }
  return [...m.values()].map(r => ({ ...r, total: r.out + r.exp })).sort((a, b) => b.total - a.total);
}
const rate = (n, base) => base ? pct(n / base * 100) : '—';

/* ---------- 화면 ---------- */
function renderAcc(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.accOff) { v.innerHTML = `<div class="empty">${esc(NEED_06)}</div>`; return; }
  if (!basisList().includes(S.acc.basis)) S.acc.basis = 'cash';
  const A = S.acc, yr = A.year, mo = A.month;
  const years = [...new Set([String(new Date().getFullYear()), ...S.projects.map(p => p.ordered_on.slice(0, 4)), ...S.projects.filter(p => p.done_on).map(p => p.done_on.slice(0, 4)), ...(S.invs || []).map(x => x.issued_on.slice(0, 4)), ...S.pays.map(x => x.paid_on.slice(0, 4)), ...S.exps.map(e => e.spent_on.slice(0, 4))])].sort().reverse();
  const d = accData(yr, mo, A.basis), label = mo ? `${yr}년 ${mo}월` : `${yr}년`;
  const B = BASES[A.basis], revName = B.rev, outName = B.out;
  const foreign = currencies().length > 1;
  const accts = [...d.byAcct.values()].sort(acctSort), incs = [...d.byInc.values()].sort(acctSort);

  const head = `<div class="filters">
    <select data-acc="year" aria-label="연도">${opts(years.map(y => [y, y + '년']), yr)}</select>
    <select data-acc="month" aria-label="월">${opts([[0, '1년 전체'], ...Array.from({ length: 12 }, (_, i) => [i + 1, `${i + 1}월`])], mo)}</select>
    <div class="seg inline" data-basis>${basisList().map(k => `<button type="button" data-b="${k}" class="${A.basis === k ? 'on' : ''}">${BASES[k].name}</button>`).join('')}</div>
    <span class="dim" style="font-size:.8rem">${B.hint} · 경비는 경비 날짜 기준 · 모든 금액 공급가액(부가세 별도)${foreign ? ' · 원화(KRW)만' : ''}</span>
    <button class="btn sm xls" type="button" data-xls="acc">⬇ 엑셀 (${esc(label)})</button>
  </div>`;
  const cards = `<div class="cards">
    <div class="kpi acc"><div class="l">${label} ${revName}</div><div class="n">${fmtMoney(d.R)}</div><div class="s">${d.rev.length}건${d.I ? ` · 기타수입 ${fmtMoney(d.I)}` : ''}</div></div>
    <div class="kpi"><div class="l">${outName}</div><div class="n">${fmtMoney(d.O)}</div><div class="s">${d.out.length}건</div></div>
    <div class="kpi"><div class="l">경비</div><div class="n">${fmtMoney(d.E)}</div><div class="s">${d.exp.length}건</div></div>
    <div class="kpi ${d.net < 0 ? 'bad' : 'good'}"><div class="l">순이익</div><div class="n">${fmtMoney(d.net)}</div><div class="s">이익률 ${rate(d.net, d.R)}</div></div>
  </div>`;

  // 계정과목별 손익
  const pl = `<div class="panel"><h3>계정과목별 손익 <span class="dim">${esc(label)}</span></h3>
    <div class="tblwrap"><table class="acc-pl"><thead><tr><th>구분</th><th>계정과목</th><th class="r">건수</th><th class="r">금액</th><th class="r">매출 대비</th></tr></thead><tbody>
      <tr class="in"><td rowspan="${incs.length + 1}">수입</td><td><b>${revName}</b></td><td class="r num">${d.rev.length}</td><td class="r num"><b>${fmtMoney(d.R)}</b></td><td class="r num">${d.R ? '100%' : '—'}</td></tr>
      ${incs.map(g => `<tr class="in"><td>${esc(acctLabel(acctOf(g.id)))} <span class="dim">기타수입</span></td><td class="r num">${g.n}</td><td class="r num">${fmtMoney(g.amt)}</td><td class="r num">${rate(g.amt, d.R)}</td></tr>`).join('')}
      <tr><td rowspan="${accts.length + 1}" class="dim">지출</td><td>${outName}</td><td class="r num">${d.out.length}</td><td class="r num">${fmtMoney(d.O)}</td><td class="r num">${rate(d.O, d.R)}</td></tr>
      ${accts.map(g => `<tr><td>${esc(acctLabel(acctOf(g.id)))}</td><td class="r num">${g.n}</td><td class="r num">${fmtMoney(g.amt)}</td><td class="r num">${rate(g.amt, d.R)}</td></tr>`).join('')}
    </tbody><tfoot>
      ${d.I ? `<tr><td colspan="3">수입 합계</td><td class="r num">${fmtMoney(d.R + d.I)}</td><td class="r num"></td></tr>` : ''}
      <tr><td colspan="3">지출 합계</td><td class="r num">${fmtMoney(d.O + d.E)}</td><td class="r num">${rate(d.O + d.E, d.R)}</td></tr>
      <tr class="net"><td colspan="3">순이익</td><td class="r num ${d.net < 0 ? 'neg' : ''}">${fmtMoney(d.net)}</td><td class="r num">${rate(d.net, d.R)}</td></tr>
    </tfoot></table></div></div>`;

  // 월별 표 (1년)
  const months = Array.from({ length: 12 }, (_, i) => accData(yr, i + 1, A.basis));
  const yAll = mo ? accData(yr, 0, A.basis) : d;
  const yAccts = [...yAll.byAcct.values()].sort(acctSort), yIncs = [...yAll.byInc.values()].sort(acctSort);
  const mrow = (name, f, cls = '') => `<tr class="${cls}"><td>${name}</td>${months.map((m, i) => `<td class="r num ${i + 1 === mo ? 'cur' : ''}">${f(m) ? won(f(m)) : '<span class="dim">·</span>'}</td>`).join('')}<td class="r num"><b>${won(f(yAll))}</b></td></tr>`;
  const matrix = `<div class="panel"><h3>${yr}년 월별 <span class="dim">원 · 월을 누르면 그 달만 봅니다</span></h3>
    <div class="tblwrap"><table class="acc-mx"><thead><tr><th>계정과목</th>${months.map((_, i) => `<th class="r"><button class="lnk ${i + 1 === mo ? 'on' : ''}" type="button" data-mo="${i + 1}">${i + 1}월</button></th>`).join('')}<th class="r">합계</th></tr></thead><tbody>
      ${mrow(revName, m => m.R, 'in')}${yIncs.map(g => mrow(esc(acctLabel(acctOf(g.id))), m => (m.byInc.get(g.id) || {}).amt || 0, 'in')).join('')}${mrow(outName, m => m.O)}
      ${yAccts.map(g => mrow(esc(acctLabel(acctOf(g.id))), m => (m.byAcct.get(g.id) || {}).amt || 0)).join('')}
    </tbody><tfoot>${mrow('지출 합계', m => m.O + m.E)}${mrow('순이익', m => m.net, 'net')}</tfoot></table></div></div>`;

  // 거래처별
  const cl = byClient(d), ct = { rev: sum(cl, r => r.rev), out: sum(cl, r => r.out), dexp: sum(cl, r => r.dexp), net: sum(cl, r => r.net) };
  const clients = `<div class="panel"><h3>거래처(고객사)별 매출 · 순이익 <span class="dim">${esc(label)} · 순이익 = 매출 − 외주비 − 직접 경비</span></h3>
    ${cl.length ? `<div class="tblwrap"><table><thead><tr><th>고객사</th><th class="r">프로젝트</th><th class="r">매출</th><th class="r">외주비</th><th class="r">직접 경비</th><th class="r">순이익</th><th class="r">이익률</th></tr></thead><tbody>
      ${cl.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="r num">${r.n}</td><td class="r num">${fmtMoney(r.rev)}</td><td class="r num">${fmtMoney(r.out)}</td><td class="r num">${r.dexp ? fmtMoney(r.dexp) : '<span class="dim">—</span>'}</td>
        <td class="r num ${r.net < 0 ? 'neg' : ''}"><b>${fmtMoney(r.net)}</b></td><td class="r num">${rate(r.net, r.rev)}</td></tr>`).join('')}
    </tbody><tfoot><tr><td>합계</td><td></td><td class="r num">${fmtMoney(ct.rev)}</td><td class="r num">${fmtMoney(ct.out)}</td><td class="r num">${fmtMoney(ct.dexp)}</td><td class="r num">${fmtMoney(ct.net)}</td><td class="r num">${rate(ct.net, ct.rev)}</td></tr></tfoot></table></div>
    <p class="note">급여·임차료처럼 프로젝트에 연결하지 않은 회사 공통 경비(${fmtMoney(d.E - ct.dexp)})는 거래처에 나누지 않았습니다.</p>` : '<div class="empty">이 기간의 매출·외주비가 없습니다.</div>'}</div>`;

  const pt = byParty(d);
  const parties = `<div class="panel"><h3>거래처별 지출 <span class="dim">외주업체 · 경비 거래처</span></h3>
    ${pt.length ? `<div class="tblwrap"><table><thead><tr><th>거래처</th><th class="r">건수</th><th class="r">외주비</th><th class="r">경비</th><th class="r">합계</th></tr></thead><tbody>
      ${pt.map(r => `<tr><td>${esc(r.name)}</td><td class="r num">${r.n}</td><td class="r num">${r.out ? fmtMoney(r.out) : '<span class="dim">—</span>'}</td><td class="r num">${r.exp ? fmtMoney(r.exp) : '<span class="dim">—</span>'}</td><td class="r num"><b>${fmtMoney(r.total)}</b></td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">이 기간의 지출이 없습니다.</div>'}</div>`;

  v.innerHTML = head + cards + `<div class="stack">${expensePanel(d, label)}${typeof recurPanel === 'function' ? recurPanel() : ''}${pl}${matrix}${clients}${parties}</div>`;
  bindAcc(v);
  if (typeof bindRecur === 'function') bindRecur(v, () => renderAcc(v));
}

// 경비 입력 + 이 기간 경비 목록
function expensePanel(d, label) {
  const E = S.acc.edit ? S.exps.find(e => e.id === S.acc.edit) : null;
  const active = S.accts.filter(a => a.active || (E && a.id === E.account_id));
  const pj = S.projects.filter(p => p.status !== '취소' || (E && E.project_id === p.id));
  const party = E ? (vendorName(E.vendor_id) || E.payee || '') : '';
  const rows = [...d.exp, ...d.inc].sort((a, b) => b.date.localeCompare(a.date) || b.e.id - a.e.id);
  const acctOpts = hasPL()
    ? `<option value="">— 선택 —</option>` + PL_CLASS.map(([k, l]) => { const g = active.filter(a => a.pl_class === k); return g.length ? `<optgroup label="${l}">${g.map(a => `<option value="${a.id}"${E && E.account_id === a.id ? ' selected' : ''}>${esc(acctLabel(a))}</option>`).join('')}</optgroup>` : ''; }).join('')
    : opts(active.map(a => [a.id, acctLabel(a)]), E ? E.account_id : '', '— 선택 —');
  return `<div class="panel" id="expPanel"><h3>경비 ${E ? '수정' : '기록'} <span class="dim">급여·임차료·교통비 등 회사 지출${hasPL() ? ' · 이자수익 같은 기타수입도 여기에' : ''}</span></h3>
    <form class="addrow acc-form" id="expForm" autocomplete="off">
      <label class="fld"><span>날짜</span><input type="date" name="spent_on" value="${esc(E ? E.spent_on : today())}" required></label>
      <label class="fld"><span>계정과목</span><select name="account_id" required>${acctOpts}</select></label>
      <label class="fld"><span>금액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" required value="${E ? Number(E.amount).toLocaleString('ko-KR') : ''}" placeholder="0"></label>
      <label class="fld"><span>거래처</span><input name="party" list="accParties" value="${esc(party)}" placeholder="받는 곳"><datalist id="accParties">${S.vendors.map(x => `<option value="${esc(x.name)}">`).join('')}</datalist></label>
      <label class="fld"><span>프로젝트 <span class="dim">(직접 경비면)</span></span><select name="project_id">${opts(pj.map(p => [p.id, `${p.title} · ${clientName(p.client_id) || '고객사 미지정'}`]), E ? E.project_id : '', '— 회사 공통 —')}</select></label>
      <label class="fld"><span>방법</span><input name="method" list="payMethods2" value="${esc(E ? E.method || '' : '')}" placeholder="계좌이체"><datalist id="payMethods2"><option value="계좌이체"><option value="법인카드"><option value="현금"></datalist></label>
      <label class="fld"><span>메모</span><input name="memo" value="${esc(E ? E.memo || '' : '')}"></label>
      <div class="row gap">${E ? '<button class="btn" type="button" data-expcancel>취소</button>' : ''}<button class="btn pri" type="submit">${E ? '수정 저장' : '+ 경비 기록'}</button></div>
    </form>
    ${rows.length ? `<div class="tblwrap" style="margin-top:12px"><table class="mini"><thead><tr><th>날짜</th><th>계정과목</th><th>거래처</th><th>프로젝트</th><th>방법 · 메모</th><th class="r">금액</th><th></th></tr></thead><tbody>
      ${rows.map(r => `<tr${S.acc.edit === r.e.id ? ' class="editing"' : ''}><td class="num">${esc(r.date)}</td><td>${esc(acctLabel(acctOf(r.account_id)))}</td><td>${esc(vendorName(r.vendor_id) || r.payee || '')}</td>
        <td>${r.pid ? esc((d.pmap[r.pid] || {}).title || '') : '<span class="dim">공통</span>'}</td><td class="dim">${esc([r.method, r.memo].filter(Boolean).join(' · '))}</td>
        <td class="r num">${isIncAcct(r.account_id) ? '<span class="dim">수입</span> ' : ''}${fmtMoney(r.amt)}</td><td class="r nowrap"><button class="btn xs" type="button" data-expedit="${r.e.id}">수정</button> <button class="btn xs danger" type="button" data-expdel="${r.e.id}">삭제</button></td></tr>`).join('')}
    </tbody><tfoot><tr><td colspan="5">${esc(label)} 경비 ${d.exp.length}건${d.inc.length ? ` · 기타수입 ${d.inc.length}건 ${fmtMoney(d.I)}` : ''}</td><td class="r num">${fmtMoney(d.E)}</td><td></td></tr></tfoot></table></div>`
      : `<p class="dim" style="font-size:.86rem;margin-top:10px">${esc(label)}에 기록된 경비가 없습니다.</p>`}
  </div>`;
}

function bindAcc(v) {
  $('[data-acc=year]', v).onchange = e => { S.acc.year = e.target.value; renderAcc(v); };
  $('[data-acc=month]', v).onchange = e => { S.acc.month = Number(e.target.value); renderAcc(v); };
  $$('[data-basis] [data-b]', v).forEach(b => b.onclick = () => { S.acc.basis = b.dataset.b; renderAcc(v); });
  $$('[data-mo]', v).forEach(b => b.onclick = () => { const m = Number(b.dataset.mo); S.acc.month = S.acc.month === m ? 0 : m; renderAcc(v); window.scrollTo({ top: 0 }); });
  $('[data-xls=acc]', v).onclick = exportAcc;
  bindMoney(v);
  const f = $('#expForm', v);
  f.onsubmit = async e => {
    e.preventDefault();
    const x = formData(f), amount = parseNum(x.amount), name = (x.party || '').trim();
    if (!(amount > 0)) { toast('금액을 입력해 주세요.', true); return; }
    const vd = S.vendors.find(w => w.name.trim().toLowerCase() === name.toLowerCase());
    const row = { spent_on: x.spent_on, account_id: Number(x.account_id), amount, vendor_id: vd ? vd.id : null, payee: vd ? null : nz(name),
      project_id: x.project_id ? Number(x.project_id) : null, method: nz(x.method?.trim()), memo: nz(x.memo?.trim()) };
    const id = S.acc.edit;
    try {
      await run(id ? sb.from('expenses').update(row).eq('id', id) : sb.from('expenses').insert(row), id ? '경비를 수정했습니다.' : '경비를 기록했습니다.');
    } catch { return; }
    S.acc.edit = null;
    // 다른 달에 기록했으면 그 달로 이동해서 바로 보이게
    if (!String(row.spent_on).startsWith(S.acc.year) || (S.acc.month && Number(row.spent_on.slice(5, 7)) !== S.acc.month)) { S.acc.year = row.spent_on.slice(0, 4); if (S.acc.month) S.acc.month = Number(row.spent_on.slice(5, 7)); }
    refresh();
  };
  const c = $('[data-expcancel]', v); if (c) c.onclick = () => { S.acc.edit = null; renderAcc(v); };
  $$('[data-expedit]', v).forEach(b => b.onclick = () => { S.acc.edit = Number(b.dataset.expedit); renderAcc(v); $('#expPanel', v).scrollIntoView({ block: 'start' }); });
  $$('[data-expdel]', v).forEach(b => b.onclick = async () => {
    if (!confirm('이 경비 기록을 삭제할까요?')) return;
    try { await run(sb.from('expenses').delete().eq('id', b.dataset.expdel), '삭제했습니다.'); } catch { return; }
    if (S.acc.edit === Number(b.dataset.expdel)) S.acc.edit = null;
    refresh();
  });
}

/* ---------- ⬇ 엑셀 ---------- */
function exportAcc() {
  const A = S.acc, yr = A.year, mo = A.month, d = accData(yr, mo, A.basis), label = mo ? `${yr}년 ${mo}월` : `${yr}년`;
  const basisName = BASES[A.basis].name, revName = BASES[A.basis].rev, outName = BASES[A.basis].out;
  const r1 = (n, base) => base ? Math.round(n / base * 1000) / 10 : '';
  const accts = [...d.byAcct.values()].sort(acctSort);
  const pl = [['구분', '계정과목', '자금코드', '건수', '금액', '매출 대비(%)'],
    ['수입', revName, '', d.rev.length, d.R, d.R ? 100 : ''],
    ...[...d.byInc.values()].sort(acctSort).map(g => { const a = acctOf(g.id); return ['수입', a.name, a.code || '', g.n, g.amt, r1(g.amt, d.R)]; }),
    ['지출', outName, '', d.out.length, d.O, r1(d.O, d.R)],
    ...accts.map(g => { const a = acctOf(g.id); return ['지출', a.name, a.code || '', g.n, g.amt, r1(g.amt, d.R)]; }),
    ['', '지출 합계', '', d.out.length + d.exp.length, d.O + d.E, r1(d.O + d.E, d.R)],
    ['', '순이익', '', '', d.net, r1(d.net, d.R)],
    [], ['기간', label], ['기준', `${basisName} · 경비는 경비 날짜 기준 · 원화(KRW)만 · 모든 금액 공급가액(부가세 별도)`], ['내려받은 날', today()]];
  const months = Array.from({ length: 12 }, (_, i) => accData(yr, i + 1, A.basis)), yAll = accData(yr, 0, A.basis);
  const mline = (name, f) => [name, ...months.map(f), f(yAll)];
  const mx = [['계정과목', ...months.map((_, i) => `${i + 1}월`), '합계'], mline(revName, m => m.R),
    ...[...yAll.byInc.values()].sort(acctSort).map(g => mline(acctLabel(acctOf(g.id)), m => (m.byInc.get(g.id) || {}).amt || 0)), mline(outName, m => m.O),
    ...[...yAll.byAcct.values()].sort(acctSort).map(g => mline(acctLabel(acctOf(g.id)), m => (m.byAcct.get(g.id) || {}).amt || 0)),
    mline('지출 합계', m => m.O + m.E), mline('순이익', m => m.net)];
  const cl = byClient(d);
  const cls = [['고객사', '프로젝트 수', '매출', '외주비', '직접 경비', '순이익', '이익률(%)'], ...cl.map(r => [r.name, r.n, r.rev, r.out, r.dexp, r.net, r1(r.net, r.rev)]),
    ['합계', '', sum(cl, r => r.rev), sum(cl, r => r.out), sum(cl, r => r.dexp), sum(cl, r => r.net), r1(sum(cl, r => r.net), sum(cl, r => r.rev))],
    [], ['회사 공통 경비(프로젝트 미연결)는 거래처에 나누지 않음', '', '', '', d.E - sum(cl, r => r.dexp)]];
  const pt = byParty(d);
  const pts = [['거래처', '건수', '외주비', '경비', '합계'], ...pt.map(r => [r.name, r.n, r.out, r.exp, r.total])];
  // 상세 내역: 들어오고 나간 것을 날짜순으로 (장부)
  const P = pid => d.pmap[pid] || {};
  const led = [
    ...d.rev.map(r => [r.date, '수입', revName, clientName(P(r.pid).client_id), P(r.pid).title || '', r.amt, '', r.method || '', r.memo || r.what]),
    ...d.out.map(r => [r.date, '지출', outName, vendorName(r.vendor_id), P(r.pid).title || '', '', r.amt, r.method || '', r.memo || '']),
    ...d.exp.map(r => { const a = acctOf(r.account_id); return [r.date, '지출', acctLabel(a), vendorName(r.vendor_id) || r.payee || '', r.pid ? P(r.pid).title || '' : '(공통)', '', r.amt, r.method || '', r.memo || '']; }),
    ...d.inc.map(r => { const a = acctOf(r.account_id); return [r.date, '수입', acctLabel(a), vendorName(r.vendor_id) || r.payee || '', r.pid ? P(r.pid).title || '' : '(공통)', r.amt, '', r.method || '', r.memo || '']; })
  ].sort((a, b) => a[0].localeCompare(b[0]));
  const ledger = [['날짜', '구분', '계정과목', '거래처', '프로젝트', '수입', '지출', '방법', '메모'], ...led, ['합계', '', '', '', '', d.R + d.I, d.O + d.E, '', '']];
  saveBook([
    ['계정과목별', pl, { numCols: [3, 4], pctCols: [5], widths: [8, 22, 10, 8, 15, 12] }],
    [`${yr}년 월별`, mx, { numCols: Array.from({ length: 13 }, (_, i) => i + 1), widths: [22, ...Array(12).fill(12), 14] }],
    ['거래처별 순이익', cls, { numCols: [1, 2, 3, 4, 5], pctCols: [6], widths: [22, 11, 14, 14, 14, 14, 10] }],
    ['거래처별 지출', pts, { numCols: [1, 2, 3, 4], widths: [22, 8, 14, 14, 14] }],
    ['상세 내역', ledger, { numCols: [5, 6], widths: [11, 6, 20, 18, 26, 13, 13, 10, 28] }]
  ], `한길_회계_${label.replace(/\s/g, '')}_${basisName.replace(/\s/g, '')}.xlsx`);
}

/* ---------- 프로젝트 상세: 🧾 세금계산서 발행 기록 (08_tax_invoices.sql) ---------- */
function invSection(pid, x, cur) {
  if (S.invOff) return '';
  const list = (S.invs || []).filter(v => v.project_id === pid).sort((a, b) => a.issued_on.localeCompare(b.issued_on) || a.id - b.id);
  const issued = sum(list, v => v.amount), left = (Number(x.amount) || 0) - issued;
  return `<div class="sect inv-box" id="invBox"><h3>🧾 세금계산서 발행 <span class="dim" style="font-weight:500;font-size:.78rem">매출을 세금계산서 기준으로 볼 때 씀 · 공급가액(부가세 별도) · 수정세금계산서는 마이너스 체크</span></h3>
    <div class="chips"><div class="chip">발행 합계<b>${fmtMoney(issued, cur)}</b></div><div class="chip ${left > 0 ? 'warn' : left < 0 ? 'bad' : 'good'}">${left < 0 ? '수주액보다 많이 발행' : '미발행'}<b>${fmtMoney(Math.abs(left), cur)}</b></div></div>
    ${list.length ? `<div class="inv-scroll"><table class="mini"><thead><tr><th>발행일</th><th class="r">공급가액</th><th class="r">부가세</th><th>메모</th><th></th></tr></thead><tbody>
      ${list.map(v => `<tr><td class="num">${esc(v.issued_on)}</td><td class="r num ${v.amount < 0 ? 'neg' : ''}">${fmtMoney(v.amount, cur)}</td><td class="r num dim">${fmtMoney(Math.round(v.amount * 0.1), cur)}</td><td class="dim">${esc(v.memo || '')}</td>
        <td class="r"><button class="btn xs danger" type="button" data-delinv="${v.id}" aria-label="세금계산서 기록 삭제">삭제</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    <form class="addrow" id="invForm">
      <label class="fld"><span>발행일</span><input type="date" name="issued_on" value="${today()}" required></label>
      <label class="fld"><span>공급가액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" placeholder="${left > 0 ? Number(left).toLocaleString('ko-KR') : '0'}"></label>
      <label class="fld"><span>메모</span><input name="memo" placeholder="예: 계약금분 · 3월분"></label>
      <label class="chk"><input type="checkbox" name="minus"> 수정(마이너스)</label>
      <button class="btn pri" type="submit">+ 발행 기록</button>
    </form></div>`;
}
function bindInvoices(body, pid) {
  const f = $('#invForm', body); if (!f) return;
  f.onsubmit = async e => {
    e.preventDefault();
    const x = formData(f), raw = parseNum(x.amount || $('[name=amount]', f).placeholder);
    if (!(raw > 0)) { toast('공급가액을 입력해 주세요.', true); return; }
    const amount = x.minus ? -raw : raw;
    try { await run(sb.from('tax_invoices').insert({ project_id: pid, issued_on: x.issued_on, amount, memo: nz((x.memo || '').trim()) }), '세금계산서 발행을 기록했습니다.'); } catch { return; }
    refresh();
  };
  $$('[data-delinv]', body).forEach(b => b.onclick = async () => {
    if (!confirm('이 세금계산서 기록을 삭제할까요?')) return;
    try { await run(sb.from('tax_invoices').delete().eq('id', b.dataset.delinv), '삭제했습니다.'); } catch { return; }
    refresh();
  });
}

/* ---------- 프로젝트 상세: 직접 경비 칩 ---------- */
function projExpChips(pid, cur) {
  const ex = (S.exps || []).filter(e => e.project_id === pid);
  if (!ex.length || cur !== 'KRW') return '';
  const t = sum(ex, e => e.amount), x = finOf(pid), net = Number(x.margin) - t;
  return `<div class="chip">직접 경비 ${ex.length}건<b>${fmtMoney(t)}</b></div><div class="chip ${net < 0 ? 'bad' : 'good'}">순이익<b>${fmtMoney(net)}</b></div>`;
}

/* ---------- ⚙ 설정: 계정과목 관리 (대표) ---------- */
function acctSettingsHTML() {
  if (S.accOff) return `<div class="panel"><h3>📒 계정과목</h3><p class="dim">${esc(NEED_06)}</p></div>`;
  const used = new Set(S.exps.map(e => e.account_id));
  const list = [...S.accts].sort((a, b) => a.sort - b.sort || a.id - b.id), pl = hasPL();
  return `<div class="panel" id="acctPanel"><h3>📒 계정과목 <span class="dim">경비를 나누는 항목 · 자금코드는 은행 이체 화면의 번호</span></h3>
    <div class="tblwrap"><table class="mini"><thead><tr><th style="width:110px">자금코드</th><th>계정과목</th>${pl ? '<th>손익 구분</th><th>분석 표시</th>' : ''}<th style="width:90px">순서</th><th>사용</th><th></th></tr></thead><tbody>
      ${list.map(a => `<tr data-acct="${a.id}" class="${a.active ? '' : 'dimrow'}">
        <td><input name="code" value="${esc(a.code || '')}" aria-label="자금코드"></td><td><input name="name" value="${esc(a.name)}" aria-label="계정과목"></td>
        ${pl ? `<td><select name="pl_class" aria-label="손익 구분">${opts(PL_CLASS, a.pl_class)}</select></td><td><select name="tag" aria-label="분석 표시">${opts(PL_TAGS, a.tag || '', '—')}</select></td>` : ''}
        <td><input name="sort" inputmode="numeric" value="${a.sort}" aria-label="순서"></td>
        <td><label class="chk"><input type="checkbox" name="active" ${a.active ? 'checked' : ''}> 사용</label></td>
        <td class="r nowrap"><button class="btn xs" type="button" data-acctsave>저장</button> ${used.has(a.id) ? '<span class="dim" style="font-size:.75rem">사용 중</span>' : '<button class="btn xs danger" type="button" data-acctdel>삭제</button>'}</td></tr>`).join('')}
    </tbody></table></div>
    <form class="addrow" id="acctAdd" autocomplete="off" style="margin-top:10px">
      <label class="fld"><span>자금코드</span><input name="code" placeholder="예: 2012"></label>
      <label class="fld"><span>계정과목 *</span><input name="name" required placeholder="예: 통신비"></label>
      ${pl ? `<label class="fld"><span>손익 구분</span><select name="pl_class">${opts(PL_CLASS, 'sga')}</select></label>` : ''}
      <button class="btn pri" type="submit">+ 과목 추가</button></form>
    <p class="note">경비가 기록된 과목은 지울 수 없습니다. 안 쓰면 "사용"을 끄면 입력 목록에서 빠집니다.${pl ? '<br>손익 구분·분석 표시는 📊 재무분석의 손익계산서(매출원가·판관비·영업외손익)와 이자보상비율·부가가치 계산에 쓰입니다.' : ''}</p></div>`;
}
function bindAcctSettings(v) {
  const add = $('#acctAdd', v); if (!add) return;
  const clean = x => ({ code: nz(String(x.code || '').trim()), name: String(x.name || '').trim() });
  add.onsubmit = async e => {
    e.preventDefault();
    const f = formData(add), x = clean(f); if (!x.name) return;
    const sort = Math.max(0, ...S.accts.map(a => a.sort)) + 10;
    if (f.pl_class) x.pl_class = f.pl_class;
    try { await run(sb.from('account_codes').insert({ ...x, sort }), '계정과목을 추가했습니다.'); } catch { return; }
    refresh();
  };
  $$('[data-acct]', v).forEach(tr => {
    const id = Number(tr.dataset.acct), val = n => $(`[name=${n}]`, tr);
    $('[data-acctsave]', tr).onclick = async () => {
      const x = clean({ code: val('code').value, name: val('name').value });
      if (!x.name) { toast('계정과목 이름을 입력해 주세요.', true); return; }
      if (val('pl_class')) Object.assign(x, { pl_class: val('pl_class').value, tag: nz(val('tag').value) });
      try { await run(sb.from('account_codes').update({ ...x, sort: parseNum(val('sort').value), active: val('active').checked }).eq('id', id), '저장했습니다.'); } catch { return; }
      refresh();
    };
    const del = $('[data-acctdel]', tr);
    if (del) del.onclick = async () => {
      if (!confirm(`"${val('name').value}" 과목을 삭제할까요?`)) return;
      try { await run(sb.from('account_codes').delete().eq('id', id), '삭제했습니다.'); } catch { return; }
      refresh();
    };
  });
}
