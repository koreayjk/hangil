/* 한길 관리 — 📅 자금 계획 · ⚠ 미수금 알림
 * 앞으로 들어올 돈(미수금 · 입금 예정일)과 나갈 돈(외주 미지급 · 매달 나가는 경비 · 직접 넣은 예정)을
 * 주별 잔액 · 달력으로 보여 줘서 "언제 돈이 모자라는지"를 미리 알려 줍니다.
 *  · 입금 예정일: 프로젝트 상세에서 입력 (없으면 완료일 + 30일로 추정)
 *  · 지급 예정일: 외주별로 입력 (없으면 외주 마감일 + 30일로 추정) · 지난 미지급은 이번 주에 나간다고 봄
 *  · 매달 나가는 경비: 최근 3개월 중 2달 이상 기록된 회사 공통 경비(감가상각 등 현금 안 나가는 것 제외)의 평균
 *  · 시작 잔액: 🏦 거래내역 올리기의 통장 잔액 → 없으면 재무상태 잔액의 현금 → 직접 입력
 * 미수금 알림: 입금 예정일이 지난 미수금을 📋 리스트 · 💰 매출·정산 위와 메뉴 숫자로 알려 줌
 * supabase/09_auto_records.sql 필요 (예정일 · 직접 넣는 예정). (autobook.js 다음에 불러옴)
 */
'use strict';

S.cash = { weeks: 13, vat: true, over: false, start: null, month: null };
const PAY_TERM = 30;   // 예정일이 없을 때: 완료(마감) 후 30일
const addMonths = (d, k) => { let y = +d.slice(0, 4), m = +d.slice(5, 7) + k; while (m > 12) { m -= 12; y++; } const e = monthEnd(y, m); return `${y}-${pad2(m)}-${pad2(Math.min(+d.slice(8), +e.slice(8)))}`; };
const weekStart = d => addDays(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : 1; };

/* ---------- 예정일 ---------- */
function expectIn(p) {
  const m = S.money[p.id] || {};
  if (m.pay_due) return { date: m.pay_due, est: false };
  const base = p.status === '완료' ? (p.done_on || p.due_date || p.ordered_on) : p.due_date;
  return base ? { date: addDays(base, PAY_TERM), est: true } : { date: null, est: true };
}
function expectOut(o, p) {
  const m = S.omoney[o.id] || {};
  if (m.pay_due) return { date: m.pay_due, est: false };
  const base = o.due_date || (p.status === '완료' ? (p.done_on || p.due_date) : p.due_date);
  return base ? { date: addDays(base, PAY_TERM), est: true } : { date: null, est: true };
}
function recvList() {
  return S.projects.filter(p => p.status !== '취소').map(p => ({ p, x: finOf(p.id), cur: projCur(p.id) }))
    .filter(r => Number(r.x.receivable) >= (r.cur === 'KRW' ? 1000 : 0.01)).map(r => ({ ...r, e: expectIn(r.p) }));
}
function overdueRecv() {
  if (!isFin()) return [];
  const t = today();
  return recvList().filter(r => r.e.date && r.e.date < t).map(r => ({ ...r, days: daysBetween(r.e.date, t) })).sort((a, b) => b.days - a.days);
}
const dueText = e => e.date ? `${fmtDate(e.date)}${e.est ? ' (추정)' : ''}` : '예정일 없음';

/* ---------- 앞으로 오갈 돈 ---------- */
function recurringOut(from, to, vatOn) {
  const t = today(), y = +t.slice(0, 4), m = +t.slice(5, 7), thisMo = t.slice(0, 7);
  const months = [1, 2, 3].map(k => addMonths(`${thisMo}-01`, -k).slice(0, 7));
  const g = {};
  for (const e of S.exps) {
    const mo = e.spent_on.slice(0, 7); if (!months.includes(mo) || e.project_id) continue;
    const a = acctOf(e.account_id); if (isIncAcct(e.account_id) || ['depr', 'amort', 'bad_debt'].includes(a.tag)) continue;
    const G = g[e.account_id] || (g[e.account_id] = { id: e.account_id, total: 0, ms: new Set(), days: [] });
    G.total += Number(e.amount); G.ms.add(mo); G.days.push(+e.spent_on.slice(8));
  }
  const paidThis = new Set(S.exps.filter(e => e.spent_on.startsWith(thisMo)).map(e => e.account_id)), out = [];
  for (const G of Object.values(g)) {
    if (G.ms.size < 2 || (typeof recurAccts === 'function' && recurAccts().has(G.id))) continue;   // 🔁 반복 경비 틀이 있는 과목은 틀로 계산
    const amt = Math.round(G.total / G.ms.size * (vatOn && acctVat(G.id) ? 1.1 : 1)), day = median(G.days);
    for (let k = 0; k < 24; k++) {
      const ym = addMonths(`${thisMo}-01`, k).slice(0, 7), e = monthEnd(+ym.slice(0, 4), +ym.slice(5, 7)), d = `${ym}-${pad2(Math.min(day, +e.slice(8)))}`;
      if (d > to) break;
      if (d >= from && !(ym === thisMo && paidThis.has(G.id))) out.push({ date: d, dir: 'out', amt, label: acctOf(G.id).name, sub: `매달 나가는 경비 · 최근 ${G.ms.size}개월 평균`, src: 'rec', est: true });
    }
  }
  return out;
}
function planItems(from, to) {
  const out = [];
  for (const c of S.plans) {
    const end = c.until_on && c.until_on < to ? c.until_on : to;
    for (let k = 0, d = c.due_on; d <= end && k < 240; k++, d = addMonths(c.due_on, k)) {
      if (d >= from) out.push({ date: d, dir: c.dir, amt: Number(c.amount), label: c.memo, sub: c.monthly ? '직접 넣은 예정 · 매월' : '직접 넣은 예정', src: 'plan', planId: c.id });
      if (!c.monthly) break;
    }
  }
  return out;
}
function cashItems() {
  const O = S.cash, t = today(), to = addDays(weekStart(t), O.weeks * 7 - 1), vat = O.vat ? 1.1 : 1, pmap = by(S.projects, 'id');
  const items = [], noDate = [], over = [];
  for (const r of recvList()) {
    if (r.cur !== 'KRW') continue;
    const it = { dir: 'in', amt: Math.round(r.x.receivable * vat), label: r.p.title, sub: clientName(r.p.client_id) || '고객사 미지정', src: 'recv', pid: r.p.id, date: r.e.date, est: r.e.est, due: r.e.date };
    if (!it.date) { noDate.push(it); continue; }
    if (it.date < t) { it.over = daysBetween(it.date, t); over.push(it); if (!O.over) continue; it.date = t; }
    if (it.date <= to) items.push(it);
  }
  for (const o of S.outs) {
    const p = pmap[o.project_id]; if (!p || projCur(p.id) !== 'KRW') continue;
    const un = Number((S.ofin[o.id] || {}).unpaid); if (!(un >= 1)) continue;
    const e = expectOut(o, p), it = { dir: 'out', amt: Math.round(un * vat), label: vendorName(o.vendor_id), sub: `외주 · ${p.title}`, src: 'pay', pid: p.id, oid: o.id, date: e.date, est: e.est, due: e.date };
    if (!it.date) { noDate.push(it); continue; }
    if (it.date < t) { it.over = daysBetween(it.date, t); it.date = t; }   // 밀린 지급은 이번 주에 나간다고 봄
    if (it.date <= to) items.push(it);
  }
  items.push(...recurringOut(t, to, O.vat), ...planItems(t, to), ...(typeof extraCashItems === 'function' ? extraCashItems(t, to, O.vat) : []));
  items.sort((a, b) => a.date.localeCompare(b.date) || (a.dir === 'in' ? -1 : 1) - (b.dir === 'in' ? -1 : 1));
  return { items, noDate, over, from: t, to };
}
function cashStart() {
  if (S.cash.start != null) return { amt: S.cash.start, src: '직접 입력' };
  const acc = {};
  for (const l of S.lines) {
    if (l.source !== 'bank' || l.balance == null) continue;
    const f = l.fp.split('|'), k = f[1] || '', key = `${l.txn_on} ${f[3] || ''}`, c = acc[k];
    if (!c || key > c.key || (key === c.key && l.id > c.l.id)) acc[k] = { key, l };
  }
  const ls = Object.values(acc);
  if (ls.length) return { amt: sum(ls, c => c.l.balance), src: `통장 잔액 · ${ls.map(c => c.l.txn_on).sort().pop()} 거래내역 기준${ls.length > 1 ? ` · 계좌 ${ls.length}개 합계` : ''}` };
  const b = [...S.bals].sort((x, y) => y.as_of.localeCompare(x.as_of))[0];
  if (b) return { amt: Number(b.cash) || 0, src: `재무상태 잔액 ${b.as_of} 현금` };
  return { amt: 0, src: '잔액 정보 없음 — 직접 입력해 주세요', none: true };
}
function cashCalc() {
  const X = cashItems(), st = cashStart(), ws0 = weekStart(X.from);
  let bal = st.amt, low = null;
  const weeks = Array.from({ length: S.cash.weeks }, (_, i) => {
    const s = addDays(ws0, i * 7), e = addDays(s, 6), its = X.items.filter(it => it.date >= s && it.date <= e);
    const inn = sum(its.filter(it => it.dir === 'in'), it => it.amt), out = sum(its.filter(it => it.dir === 'out'), it => it.amt);
    bal += inn - out;
    const w = { s, e, inn, out, bal, n: its.length };
    if (!low || bal < low.bal) low = w;
    return w;
  });
  let fixed = null;
  try { const C = ceoOf(X.from, faBasis()); fixed = C.fixed > 0 ? C.fixed : null; } catch { }
  return { ...X, st, weeks, low, fixed, inn: sum(weeks, w => w.inn), out: sum(weeks, w => w.out) };
}
const cashLv = (b, fixed) => b < 0 ? 'bad' : fixed && b < fixed ? 'warn' : 'good';

/* ---------- 화면 ---------- */
function renderCash(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  const K = cashCalc(), O = S.cash, F = n => fmtMoney(Math.round(n)), t = today();
  const months = [...new Set(K.weeks.flatMap(w => [w.s.slice(0, 7), w.e.slice(0, 7)]))];
  if (!months.includes(O.month)) O.month = t.slice(0, 7);
  const od = overdueRecv(), odKrw = od.filter(r => r.cur === 'KRW');
  const maxAbs = Math.max(1, ...K.weeks.map(w => Math.abs(w.bal)), Math.abs(K.st.amt));
  const lowLv = cashLv(K.low.bal, K.fixed);

  const head = `<div class="filters">
    <div class="seg inline" data-cw>${[8, 13, 26].map(n => `<button type="button" data-n="${n}" class="${O.weeks === n ? 'on' : ''}">${n}주</button>`).join('')}</div>
    <label class="chk"><input type="checkbox" data-cash="vat" ${O.vat ? 'checked' : ''}> 부가세 10% 더해서 보기</label>
    <label class="chk"><input type="checkbox" data-cash="over" ${O.over ? 'checked' : ''}> 지난 미수금도 이번 주에 들어온다고 보기</label>
    <span class="dim" style="font-size:.78rem">${esc(K.from)} ~ ${esc(K.to)} · 원화(KRW)만 · 미수금 · 외주비는 공급가액이라 부가세를 더해야 통장 금액과 맞습니다</span>
    <button class="btn sm xls" type="button" data-xls="cash">⬇ 엑셀</button>
  </div>`;
  const cards = `<div class="cards">
    <div class="kpi"><div class="l">시작 잔액</div><div class="n">${F(K.st.amt)}</div>
      <div class="s"><span class="${K.st.none ? 'warnc' : ''}">${esc(K.st.src)}</span> · <button class="lnk" type="button" data-startedit>${O.start != null ? '자동으로' : '직접 입력'}</button></div>
      <form class="cash-start" id="cashStart" ${S.cash.editStart ? '' : 'hidden'}><input name="amt" data-money inputmode="decimal" placeholder="지금 통장 잔액 합계" value="${O.start != null ? Number(O.start).toLocaleString('ko-KR') : ''}"><button class="btn xs pri" type="submit">적용</button></form></div>
    <div class="kpi good"><div class="l">${O.weeks}주 동안 들어올 돈</div><div class="n">${F(K.inn)}</div><div class="s">${K.items.filter(i => i.dir === 'in').length}건</div></div>
    <div class="kpi"><div class="l">${O.weeks}주 동안 나갈 돈</div><div class="n">${F(K.out)}</div><div class="s">${K.items.filter(i => i.dir === 'out').length}건</div></div>
    <div class="kpi ${lowLv}"><div class="l">가장 적을 때 잔액</div><div class="n">${F(K.low.bal)}</div><div class="s">${fmtDate(K.low.s)} ~ ${fmtDate(K.low.e)} 주 ${lvBadge(lowLv)}${K.fixed ? ` · 월 고정비 ${fmtShort(K.fixed)}` : ''}</div></div>
    <div class="kpi ${od.length ? 'bad' : 'good'}"><div class="l">예정일 지난 미수금</div><div class="n">${F(sum(odKrw, r => r.x.receivable))}</div><div class="s">${od.length}건${od.length ? ` · 가장 오래된 것 ${od[0].days}일` : ''} · 부가세 별도</div></div>
  </div>`;
  const tips = [];
  if (K.low.bal < 0) tips.push(`<b>${fmtDate(K.low.s)} 주</b>에 잔액이 <b class="neg">${F(K.low.bal)}</b>로 모자랍니다. 그 전에 받을 돈을 당겨 받거나 지급 날짜를 조정하세요.`);
  else if (K.fixed && K.low.bal < K.fixed) tips.push(`잔액이 가장 적을 때 월 고정비(${F(K.fixed)})보다 적습니다. 여유 자금이 빠듯합니다.`);
  if (odKrw.length && !O.over) tips.push(`예정일이 지난 미수금 ${odKrw.length}건(${F(sum(odKrw, r => r.x.receivable))})은 언제 들어올지 몰라 계산에서 뺐습니다. 받을 날짜를 다시 정하면 그날로 들어갑니다.`);
  if (K.noDate.length) tips.push(`예정일을 알 수 없는 ${K.noDate.length}건은 계산에서 뺐습니다 (아래 "예정일 없음").`);
  if (K.st.none) tips.push('시작 잔액이 없습니다. 🏦 거래내역 올리기로 통장 엑셀을 올리거나, 위에서 직접 입력해 주세요.');

  const overPanel = od.length ? `<div class="panel cash-over" id="cashOver"><h3>⚠ 예정일 지난 미수금 <span class="dim">오래된 순 · 연락하고, 받을 날짜를 다시 정하세요</span></h3>
    <div class="tblwrap"><table class="mini"><thead><tr><th class="r">지난 날</th><th>프로젝트 · 고객사</th><th>담당자</th><th class="r">미수금</th><th>입금 예정일</th><th></th></tr></thead><tbody>
    ${od.map(r => `<tr class="a${r.days > 60 ? 3 : r.days > 30 ? 2 : 1}"><td class="r num"><b>${r.days}일</b></td>
      <td class="pt click" data-pid="${r.p.id}"><b>${esc(r.p.title)}</b><span>${esc(clientName(r.p.client_id) || '고객사 미지정')}</span></td>
      <td>${esc(r.p.client_contact_name || '')}${r.p.client_contact_phone ? `<br><a class="dim" href="tel:${esc(r.p.client_contact_phone)}">${esc(r.p.client_contact_phone)}</a>` : ''}</td>
      <td class="r num warnc"><b>${fmtMoney(r.x.receivable, r.cur)}</b></td>
      <td><input type="date" data-due-p="${r.p.id}" value="${esc((S.money[r.p.id] || {}).pay_due || '')}" aria-label="입금 예정일">${r.e.est ? `<br><span class="dim" style="font-size:.74rem">추정: ${esc(r.e.date)}</span>` : ''}</td>
      <td class="r"><button class="btn xs" type="button" data-qpay="${r.p.id}">입금 기록</button></td></tr>`).join('')}
    </tbody></table></div></div>` : '';

  const weekPanel = `<div class="panel"><h3>주별 잔액 <span class="dim">시작 잔액 + 들어올 돈 − 나갈 돈</span></h3>
    <div class="tblwrap"><table class="cash-wk"><thead><tr><th>주</th><th class="r">들어올 돈</th><th class="r">나갈 돈</th><th class="r">주말 잔액</th><th class="bar-h"></th></tr></thead><tbody>
    ${K.weeks.map(w => { const lv = cashLv(w.bal, K.fixed); return `<tr class="${w === K.low ? 'low' : ''}"><td class="num">${fmtDate(w.s)} ~ ${fmtDate(w.e).slice(3)}</td>
      <td class="r num pos">${w.inn ? '+' + won(w.inn) : '<span class="dim">·</span>'}</td><td class="r num neg">${w.out ? '−' + won(w.out) : '<span class="dim">·</span>'}</td>
      <td class="r num ${w.bal < 0 ? 'neg' : ''}"><b>${won(w.bal)}</b></td>
      <td class="bar-c"><span class="cbar ${lv}" style="width:${Math.max(1, Math.abs(w.bal) / maxAbs * 100)}%"></span></td></tr>`; }).join('')}
    </tbody></table></div></div>`;

  // 달력
  const [cy, cm] = O.month.split('-').map(Number), first = `${O.month}-01`, last = monthEnd(cy, cm), gs = weekStart(first);
  const cells = []; for (let d = gs; d <= last || cells.length % 7; d = addDays(d, 1)) cells.push(d);
  const dayIts = d => K.items.filter(it => it.date === d);
  const mi = months.indexOf(O.month);
  const cal = `<div class="panel"><h3>달력 <span class="dim">들어올 돈 + · 나갈 돈 −</span>
      <span class="spacer"></span><button class="btn xs" type="button" data-cm="-1" ${mi > 0 ? '' : 'disabled'} aria-label="이전 달">‹</button><b class="cal-mo">${cy}년 ${cm}월</b><button class="btn xs" type="button" data-cm="1" ${mi < months.length - 1 ? '' : 'disabled'} aria-label="다음 달">›</button></h3>
    <div class="cal"><div class="cal-h">${['월', '화', '수', '목', '금', '토', '일'].map(x => `<span>${x}</span>`).join('')}</div>
      <div class="cal-g">${cells.map(d => { const its = dayIts(d), i = sum(its.filter(x => x.dir === 'in'), x => x.amt), o = sum(its.filter(x => x.dir === 'out'), x => x.amt);
        return `<div class="cal-d ${d.slice(0, 7) !== O.month ? 'oth' : ''} ${d === t ? 'today' : ''} ${d < K.from || d > K.to ? 'off' : ''}" title="${esc(its.map(x => `${x.dir === 'in' ? '+' : '−'}${won(x.amt)} ${x.label}`).join('\n'))}">
          <b>${+d.slice(8)}</b>${i ? `<span class="pos">+${fmtShort(i)}</span>` : ''}${o ? `<span class="neg">−${fmtShort(o)}</span>` : ''}</div>`; }).join('')}</div></div></div>`;

  const row = it => `<tr><td class="num">${it.src === 'recv' || it.src === 'pay' ? `<input type="date" ${it.src === 'recv' ? `data-due-p="${it.pid}"` : `data-due-o="${it.oid}"`} value="${esc(it.due && !it.est ? it.due : '')}" aria-label="예정일"><span class="dim cash-est">${it.est && it.due ? `추정 ${fmtDate(it.due)}` : ''}${it.over ? ` · ${it.over}일 지남` : ''}</span>` : esc(it.date)}</td>
    <td><span class="badge ${it.dir === 'in' ? 'in' : 'out'}">${it.dir === 'in' ? '들어올 돈' : '나갈 돈'}</span></td>
    <td class="pt ${it.pid ? 'click' : ''}" ${it.pid ? `data-pid="${it.pid}"` : ''}><b>${esc(it.label)}</b><span>${esc(it.sub)}</span></td>
    <td class="r num ${it.dir === 'in' ? 'pos' : 'neg'}">${it.dir === 'in' ? '+' : '−'}${won(it.amt)}</td>
    <td class="r">${it.src === 'plan' ? `<button class="btn xs danger" type="button" data-delplan="${it.planId}">삭제</button>` : ''}</td></tr>`;
  const list = `<div class="panel"><h3>예정 목록 <span class="dim">${O.weeks}주 · 날짜를 바꾸면 바로 저장되고 계산에 반영됩니다</span></h3>
    ${K.items.length ? `<div class="tblwrap"><table class="mini cash-list"><thead><tr><th>예정일</th><th>구분</th><th>내용</th><th class="r">금액</th><th></th></tr></thead><tbody>${K.items.map(row).join('')}</tbody></table></div>` : '<div class="empty">이 기간에 예정된 입출금이 없습니다.</div>'}
    ${K.noDate.length ? `<h4 class="cash-sub">예정일 없음 <span class="dim">마감일 · 완료일이 없어 추정할 수 없음 — 날짜를 넣으면 계산에 들어갑니다</span></h4>
      <div class="tblwrap"><table class="mini cash-list"><tbody>${K.noDate.map(row).join('')}</tbody></table></div>` : ''}
  </div>`;
  const add = `<div class="panel"><h3>예정 직접 넣기 <span class="dim">대출 상환 · 세금(부가세 · 원천세) 납부 · 보증금처럼 앱에 없는 입출금 · 통장에 오갈 금액 그대로</span></h3>
    <form class="addrow" id="planForm" autocomplete="off">
      <label class="fld"><span>날짜</span><input type="date" name="due_on" value="${t}" required></label>
      <label class="fld"><span>구분</span><select name="dir"><option value="out">나갈 돈</option><option value="in">들어올 돈</option></select></label>
      <label class="fld"><span>금액</span><input name="amount" data-money inputmode="decimal" required placeholder="0"></label>
      <label class="fld"><span>내용</span><input name="memo" required placeholder="예: 부가세 납부"></label>
      <label class="fld chk-f"><span>매월 반복</span><input type="checkbox" name="monthly"></label>
      <label class="fld"><span>반복 끝 <span class="dim">(선택)</span></span><input type="date" name="until_on"></label>
      <button class="btn pri" type="submit">+ 추가</button>
    </form>
    ${S.plans.length ? `<div class="tblwrap" style="margin-top:10px"><table class="mini"><thead><tr><th>날짜</th><th>구분</th><th>내용</th><th class="r">금액</th><th>반복</th><th></th></tr></thead><tbody>
      ${S.plans.map(c => `<tr><td class="num">${esc(c.due_on)}</td><td>${c.dir === 'in' ? '들어올 돈' : '나갈 돈'}</td><td>${esc(c.memo)}</td><td class="r num">${won(c.amount)}</td>
        <td class="dim">${c.monthly ? `매월${c.until_on ? ` · ${esc(c.until_on)}까지` : ''}` : '한 번'}</td><td class="r"><button class="btn xs danger" type="button" data-delplan="${c.id}">삭제</button></td></tr>`).join('')}
    </tbody></table></div>` : ''}</div>`;

  v.innerHTML = head + cards + (tips.length ? `<div class="panel fa-find"><ul>${tips.map(x => `<li>⚠ ${x}</li>`).join('')}</ul></div>` : '')
    + `<div class="stack">${overPanel}${weekPanel}${cal}${list}${S.lineOff ? `<div class="empty">${esc(NEED_09)}</div>` : add}</div>`;
  bindCash(v, K);
}
async function saveDue(table, key, id, val) {
  const row = { [key]: id, pay_due: val || null };
  try { await run(sb.from(table).upsert(row, { onConflict: key }), val ? '예정일을 저장했습니다.' : '예정일을 지웠습니다 (추정으로 계산).'); } catch { return; }
  await refresh();
}
function bindCash(v, K) {
  $$('[data-cw] [data-n]', v).forEach(b => b.onclick = () => { S.cash.weeks = Number(b.dataset.n); renderCash(v); });
  $$('[data-cash]', v).forEach(c => c.onchange = () => { S.cash[c.dataset.cash] = c.checked; renderCash(v); });
  $$('[data-cm]', v).forEach(b => b.onclick = () => { S.cash.month = addMonths(`${S.cash.month}-01`, Number(b.dataset.cm)).slice(0, 7); renderCash(v); });
  $('[data-startedit]', v).onclick = () => { if (S.cash.start != null) { S.cash.start = null; S.cash.editStart = false; } else S.cash.editStart = !S.cash.editStart; renderCash(v); };
  bindMoney(v);
  $('#cashStart', v).onsubmit = e => { e.preventDefault(); const n = parseNum(e.target.amt.value); S.cash.start = e.target.amt.value.trim() ? n : null; S.cash.editStart = false; renderCash(v); };
  $$('[data-pid]', v).forEach(el => el.onclick = e => { if (e.target.closest('input,button,a')) return; projectModal(Number(el.dataset.pid)); });
  $$('[data-qpay]', v).forEach(b => b.onclick = () => projectModal(Number(b.dataset.qpay), false, 'pay'));
  $$('[data-due-p]', v).forEach(i => i.onchange = () => saveDue('project_money', 'project_id', Number(i.dataset.dueP), i.value));
  $$('[data-due-o]', v).forEach(i => i.onchange = () => saveDue('outsourcing_money', 'outsourcing_id', Number(i.dataset.dueO), i.value));
  $$('[data-delplan]', v).forEach(b => b.onclick = async () => {
    if (!confirm('이 예정을 삭제할까요? (매월 반복이면 전부 삭제)')) return;
    try { await run(sb.from('cash_plans').delete().eq('id', b.dataset.delplan), '삭제했습니다.'); } catch { return; }
    refresh();
  });
  const pf = $('#planForm', v);
  if (pf) pf.onsubmit = async e => {
    e.preventDefault();
    const f = formData(pf), amount = parseNum(f.amount);
    if (!(amount > 0)) { toast('금액을 입력해 주세요.', true); return; }
    const row = { due_on: f.due_on, dir: f.dir, amount, memo: f.memo.trim(), monthly: !!f.monthly, until_on: f.monthly ? nz(f.until_on) : null };
    try { await run(sb.from('cash_plans').insert(row), '예정을 추가했습니다.'); } catch { return; }
    refresh();
  };
  $('[data-xls=cash]', v).onclick = () => exportCash(K);
}
function exportCash(K) {
  const wk = [['주 시작', '주 끝', '들어올 돈', '나갈 돈', '주말 잔액'], ['시작 잔액', K.st.src, '', '', Math.round(K.st.amt)],
    ...K.weeks.map(w => [w.s, w.e, Math.round(w.inn), Math.round(w.out), Math.round(w.bal)])];
  const it = [['날짜', '구분', '내용', '세부', '금액', '예정일', '비고'],
    ...K.items.map(x => [x.date, x.dir === 'in' ? '들어올 돈' : '나갈 돈', x.label, x.sub, x.dir === 'in' ? x.amt : -x.amt, x.due || '', [x.est ? '추정' : '', x.over ? `${x.over}일 지남` : ''].filter(Boolean).join(' · ')]),
    ...K.noDate.map(x => ['', x.dir === 'in' ? '들어올 돈' : '나갈 돈', x.label, x.sub, x.dir === 'in' ? x.amt : -x.amt, '', '예정일 없음 (계산에서 뺌)'])];
  const od = [['지난 날', '프로젝트', '고객사', '담당자', '연락처', '미수금 (부가세 별도)', '통화', '입금 예정일'],
    ...overdueRecv().map(r => [r.days, r.p.title, clientName(r.p.client_id), r.p.client_contact_name || '', r.p.client_contact_phone || '', Number(r.x.receivable), r.cur, dueText(r.e)])];
  saveBook([['주별 잔액', wk, { numCols: [2, 3, 4], widths: [12, 30, 14, 14, 14] }], ['예정 목록', it, { numCols: [4], widths: [11, 9, 26, 30, 14, 11, 16] }],
    ['지난 미수금', od, { numCols: [5], widths: [8, 28, 18, 10, 14, 16, 6, 14] }]], `한길_자금계획_${today()}.xlsx`);
}

/* ---------- ⚠ 미수금 알림 (📋 리스트 · 💰 매출·정산 위) ---------- */
function overdueBanner() {
  if (!isFin()) return '';
  const t = today(), od = overdueRecv(), soon = recvList().filter(r => r.e.date && r.e.date >= t && r.e.date <= addDays(t, 7));
  if (!od.length && !soon.length) return '';
  const krw = a => sum(a.filter(r => r.cur === 'KRW'), r => r.x.receivable);
  return `<div class="alert-bar ${od.length ? 'bad' : 'soon'}" id="odBar">
    ${od.length ? `<span>⚠ <b>입금 예정일이 지난 미수금 ${od.length}건 · ${fmtMoney(krw(od))}</b> <span class="dim">가장 오래된 것 ${od[0].days}일 · ${esc(od[0].p.title)}</span></span>` : ''}
    ${soon.length ? `<span>📅 7일 안에 들어올 예정 ${soon.length}건 · ${fmtMoney(krw(soon))}</span>` : ''}
    <button class="btn xs" type="button" data-gocash>📅 자금 계획에서 보기</button></div>`;
}
function addOverdueBanner(v) {
  const h = overdueBanner(); if (!h) return;
  v.insertAdjacentHTML('afterbegin', h);
  $('[data-gocash]', v).onclick = () => { go('cash'); const el = $('#cashOver'); if (el) el.scrollIntoView({ block: 'start' }); };
}
