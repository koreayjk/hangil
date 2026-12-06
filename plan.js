/* 한길 관리 — 🎯 예산 대비 실적 · 🔁 반복 경비 · 🏗 고정자산(감가상각)
 *  · 예산: 연 · 월 · 항목(매출 / 외주비 / 계정과목)별로 정하고 📒 회계와 같은 매출 기준의 실적과 비교
 *  · 반복 경비: 임차료 · 구독료처럼 매달 나가는 경비 틀 → 날짜가 지나면 "기록할 것"으로 알려 주고 한 번에 기록
 *    (같은 틀 · 같은 달은 DB에서 한 번만 · 손으로 먼저 넣은 비슷한 경비는 연결만 · 통장 올리기는 기존 경비와 연결)
 *  · 고정자산: 자산 대장 → 월할 감가상각(정액 / 정률) 계산 · 기록, 재무상태표 유형 · 무형자산 자동
 * supabase/10_planning.sql 필요. (cashplan.js 다음에 불러옴)
 */
'use strict';

const NEED_10 = '이 기능을 쓰려면 Supabase SQL Editor 에서 supabase/10_planning.sql 을 한 번 실행해 주세요.';
const ymOf = d => d.slice(0, 7);
const ymAdd = (m, k) => addMonths(m + '-01', k).slice(0, 7);
const ymEnd = m => monthEnd(+m.slice(0, 4), +m.slice(5, 7));
const ymDay = (m, day) => `${m}-${pad2(Math.min(Number(day) || 1, +ymEnd(m).slice(8)))}`;
const ymLabel = m => `${m.slice(0, 4)}.${m.slice(5)}`;
const thisYm = () => ymOf(today());
const partyOf = x => vendorName(x.vendor_id) || x.payee || '';
const lvBadge2 = (lv, t) => `<span class="lv ${lv}">${esc(t)}</span>`;
// 거래처 칸: 외주업체 목록에 있으면 vendor_id, 없으면 이름 그대로
const partyRow = name => { name = (name || '').trim(); const v = S.vendors.find(x => x.name === name); return v ? { vendor_id: v.id, payee: null } : { vendor_id: null, payee: name || null }; };
const acctOptions = (sel, incOk = true) => {
  const act = S.accts.filter(a => a.active || a.id === Number(sel));
  if (!hasPL()) return opts(act.map(a => [a.id, acctLabel(a)]), sel, '— 계정과목 —');
  return '<option value="">— 계정과목 —</option>' + PL_CLASS.filter(([k]) => incOk || k !== 'nonop_inc').map(([k, l]) => {
    const g = act.filter(a => a.pl_class === k);
    return g.length ? `<optgroup label="${l}">${g.map(a => `<option value="${a.id}"${a.id === Number(sel) ? ' selected' : ''}>${esc(acctLabel(a))}</option>`).join('')}</optgroup>` : '';
  }).join('');
};

/* =========================================================
 * 🔁 반복 경비
 * ======================================================= */
S.rec = { form: null };
function recurDue(upto = today()) {
  const have = new Set(S.exps.filter(e => e.recur_id).map(e => e.recur_id + '|' + e.period)), out = [];
  for (const r of S.recurs || []) {
    if (!r.active) continue;
    for (let m = ymOf(r.start_on), k = 0; k < 120; k++, m = ymAdd(m, 1)) {
      const d = ymDay(m, r.day);
      if (d > upto || (r.end_on && d > r.end_on)) break;
      if (d < r.start_on || have.has(r.id + '|' + m)) continue;
      // 손으로 먼저 넣은 같은 달 · 같은 계정과목 · 같은 금액(±1%) 경비 → 새로 만들지 않고 연결 추천
      const sim = S.exps.find(e => !e.recur_id && !e.asset_id && e.account_id === r.account_id && e.spent_on.startsWith(m)
        && Math.abs(Number(e.amount) - Number(r.amount)) <= Math.max(1, Number(r.amount) * 0.01));
      out.push({ r, m, d, sim });
    }
  }
  return out.sort((a, b) => a.d.localeCompare(b.d) || a.r.id - b.r.id);
}
const recurLast = r => S.exps.filter(e => e.recur_id === r.id).map(e => e.period).sort().pop();

function recurPanel() {
  if (S.planOff) return '';
  const due = recurDue(), F = S.rec.form, list = [...(S.recurs || [])].sort((a, b) => (b.active - a.active) || acctSort({ id: a.account_id }, { id: b.account_id }));
  const E = F && F !== 'new' ? (S.recurs || []).find(r => r.id === F) : null;
  const form = F ? `<form class="addrow acc-form" id="recForm" autocomplete="off" style="margin-top:10px">
      <label class="fld"><span>계정과목</span><select name="account_id" required>${acctOptions(E ? E.account_id : '', false)}</select></label>
      <label class="fld"><span>금액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" required value="${E ? won(E.amount) : ''}" placeholder="0"></label>
      <label class="fld"><span>거래처</span><input name="party" list="accParties" value="${esc(E ? partyOf(E) : '')}" placeholder="받는 곳"></label>
      <label class="fld"><span>매달</span><select name="day">${opts(Array.from({ length: 31 }, (_, i) => [i + 1, i === 30 ? '말일' : `${i + 1}일`]), E ? E.day : 25)}</select></label>
      <label class="fld"><span>시작 달</span><input type="month" name="start" required value="${esc(E ? ymOf(E.start_on) : thisYm())}"></label>
      <label class="fld"><span>끝 달 <span class="dim">(선택)</span></span><input type="month" name="end" value="${esc(E && E.end_on ? ymOf(E.end_on) : '')}"></label>
      <label class="fld"><span>방법</span><input name="method" list="payMethods2" value="${esc(E ? E.method || '' : '자동이체')}"></label>
      <label class="fld"><span>메모</span><input name="memo" value="${esc(E ? E.memo || '' : '')}"></label>
      <div class="row gap"><button class="btn" type="button" data-reccancel>취소</button><button class="btn pri" type="submit">${E ? '수정 저장' : '+ 반복 경비 추가'}</button></div>
    </form>` : '';
  return `<div class="panel" id="recPanel"><h3>🔁 반복 경비 <span class="dim">임차료 · 구독료 · 통신비처럼 매달 나가는 경비 — 날짜가 되면 기록할 것으로 알려 줍니다</span>
      <span class="spacer"></span>${F ? '' : '<button class="btn sm" type="button" data-recnew>+ 반복 경비 추가</button>'}</h3>
    ${due.length ? `<div class="alert-bar soon" id="recDue"><span>🔁 <b>기록할 반복 경비 ${due.length}건 · ${fmtMoney(sum(due, x => x.r.amount))}</b> <span class="dim">${esc(ymLabel(due[0].m))}${due.length > 1 ? ` ~ ${esc(ymLabel(due[due.length - 1].m))}` : ''}</span></span><button class="btn xs pri" type="button" data-recrun>확인하고 기록</button></div>` : ''}
    ${form}
    ${list.length ? `<div class="tblwrap" style="margin-top:10px"><table class="mini"><thead><tr><th>계정과목</th><th>거래처</th><th class="r">금액</th><th>날짜</th><th>기간</th><th>마지막 기록</th><th></th></tr></thead><tbody>
      ${list.map(r => `<tr class="${r.active ? '' : 'dimrow'}"><td>${esc(acctLabel(acctOf(r.account_id)))}</td><td>${esc(partyOf(r))}</td><td class="r num">${fmtMoney(r.amount)}</td>
        <td>매달 ${r.day === 31 ? '말일' : r.day + '일'}</td><td class="dim">${esc(ymLabel(ymOf(r.start_on)))} ~ ${r.end_on ? esc(ymLabel(ymOf(r.end_on))) : ''}</td>
        <td>${recurLast(r) ? esc(ymLabel(recurLast(r))) : '<span class="dim">—</span>'}${r.active ? '' : ' <span class="badge">중지</span>'}</td>
        <td class="r nowrap"><button class="btn xs" type="button" data-recedit="${r.id}">수정</button> <button class="btn xs" type="button" data-rectog="${r.id}">${r.active ? '중지' : '다시 사용'}</button> <button class="btn xs danger" type="button" data-recdel="${r.id}">삭제</button></td></tr>`).join('')}
    </tbody></table></div>` : (F ? '' : '<p class="dim" style="font-size:.86rem;margin-top:8px">아직 반복 경비가 없습니다. 매달 같은 금액이 나가는 경비를 넣어 두면 달마다 다시 입력하지 않아도 됩니다.</p>')}
  </div>`;
}
function bindRecur(v, rerender) {
  if (S.planOff || !$('#recPanel', v)) return;
  const P = $('#recPanel', v);
  bindMoney(P);
  $$('[data-recnew]', P).forEach(b => b.onclick = () => { S.rec.form = 'new'; rerender(); $('#recForm')?.scrollIntoView({ block: 'center' }); });
  $$('[data-recedit]', P).forEach(b => b.onclick = () => { S.rec.form = Number(b.dataset.recedit); rerender(); });
  $$('[data-reccancel]', P).forEach(b => b.onclick = () => { S.rec.form = null; rerender(); });
  $$('[data-rectog]', P).forEach(b => b.onclick = async () => {
    const r = S.recurs.find(x => x.id === Number(b.dataset.rectog));
    await run(sb.from('recurring_expenses').update({ active: !r.active }).eq('id', r.id), r.active ? '중지했습니다. 지난 기록은 그대로입니다.' : '다시 사용합니다.');
    await refresh();
  });
  $$('[data-recdel]', P).forEach(b => b.onclick = async () => {
    if (!confirm('이 반복 경비 틀을 삭제할까요? 이미 기록한 경비는 그대로 남습니다.')) return;
    await run(sb.from('recurring_expenses').delete().eq('id', Number(b.dataset.recdel)), '삭제했습니다.');
    await refresh();
  });
  const f = $('#recForm', P);
  if (f) f.onsubmit = async e => {
    e.preventDefault();
    const d = formData(f), amt = parseNum(d.amount);
    if (!(amt > 0)) { toast('금액을 넣어 주세요.', true); return; }
    if (d.end && d.end < d.start) { toast('끝 달이 시작 달보다 앞입니다.', true); return; }
    const row = { account_id: Number(d.account_id), amount: amt, ...partyRow(d.party), day: Number(d.day), start_on: d.start + '-01',
      end_on: d.end ? ymEnd(d.end) : null, method: nz(d.method.trim()), memo: nz(d.memo.trim()) };
    const id = S.rec.form;
    await run(id === 'new' ? sb.from('recurring_expenses').insert(row) : sb.from('recurring_expenses').update(row).eq('id', id), '저장했습니다.');
    S.rec.form = null; await refresh();
  };
  $$('[data-recrun]', P).forEach(b => b.onclick = recurModal);
}
function recurModal() {
  const due = recurDue();
  const body = openModal('🔁 반복 경비 기록', `<p class="dim" style="font-size:.86rem">날짜가 지난 반복 경비입니다. 같은 달에 비슷한 경비를 이미 넣었으면 <b>기존 것과 연결</b>(새로 만들지 않음)이 골라져 있습니다.</p>
    <div class="tblwrap"><table class="mini" id="recDueT"><thead><tr><th>날짜</th><th>계정과목</th><th>거래처</th><th class="r">금액</th><th>처리</th></tr></thead><tbody>
    ${due.map((x, i) => `<tr><td class="num">${esc(x.d)}</td><td>${esc(acctOf(x.r.account_id).name)}</td><td>${esc(partyOf(x.r))}</td><td class="r num">${won(x.r.amount)}</td>
      <td><select data-ri="${i}">${opts([['make', '기록'], ...(x.sim ? [['link', `기존 것과 연결 (${x.sim.spent_on} · ${won(x.sim.amount)})`]] : []), ['skip', '이번엔 건너뛰기']], x.sim ? 'link' : 'make')}</select></td></tr>`).join('')}
    </tbody></table></div>
    <div class="foot-act"><button class="btn" type="button" data-mclose>닫기</button><button class="btn pri" type="button" id="recGo">기록하기</button></div>`, 'wide');
  $('[data-mclose]', body).onclick = closeModal;
  $('#recGo', body).onclick = async () => {
    const pick = $$('[data-ri]', body).map(s => [due[Number(s.dataset.ri)], s.value]);
    const make = pick.filter(([, a]) => a === 'make').map(([x]) => ({ spent_on: x.d, account_id: x.r.account_id, amount: x.r.amount, vendor_id: x.r.vendor_id, payee: x.r.payee,
      project_id: x.r.project_id, method: x.r.method, memo: x.r.memo || '반복 경비', recur_id: x.r.id, period: x.m }));
    const link = pick.filter(([, a]) => a === 'link');
    try {
      if (make.length) await run(sb.from('expenses').insert(make));
      for (const [x] of link) await run(sb.from('expenses').update({ recur_id: x.r.id, period: x.m }).eq('id', x.sim.id));
    } catch { return; }
    toast(`기록 ${make.length}건${link.length ? ` · 연결 ${link.length}건` : ''}`);
    closeModal(); await refresh();
  };
}

/* =========================================================
 * 🏗 고정자산 · 감가상각
 * 월할: 취득한 달부터 · 처분한 달 전까지
 *  · 정액법: (취득가 − 잔존가액) ÷ (내용연수 × 12) 를 매달 (반올림 차이는 다음 달에)
 *  · 정률법: 상각률 = 1 − 0.05^(1/내용연수), 매년 1월(첫해는 취득 달) 장부가 × 상각률 ÷ 12 를 매달
 *            내용연수 마지막 달에 잔존가액까지 남은 금액을 한 번에 (간이 계산)
 * ======================================================= */
S.fx = { edit: null, from: null, show: 'all' };
const ASSET_CATS = ['컴퓨터 · 전산장비', '비품 · 가구', '차량', '인테리어 · 시설', '촬영 · 음향 장비', '소프트웨어', '상표권 · 특허', '기타'];
const depRate = n => 1 - Math.pow(0.05, 1 / n);
function depSchedule(a) {
  const cost = Number(a.cost), salv = Number(a.salvage) || 0, n = a.life_years * 12, start = ymOf(a.acquired_on), stop = a.disposed_on ? ymOf(a.disposed_on) : null;
  const rate = depRate(a.life_years), out = [];
  let book = cost, base = cost;
  for (let i = 0; i < n; i++) {
    const m = ymAdd(start, i);
    if (stop && m >= stop) break;
    if (a.method === 'db' && (i === 0 || m.endsWith('-01'))) base = book;
    let d = a.method === 'db' ? Math.round(base * rate / 12) : Math.round((cost - salv) * (i + 1) / n) - Math.round((cost - salv) * i / n);
    if (i === n - 1) d = book - salv;
    d = Math.max(0, Math.min(d, book - salv));
    book -= d;
    out.push({ ym: m, amt: d, book });
  }
  return out;
}
// 기준일 장부가: 그 날까지 끝난 달의 감가상각을 뺀 금액 (처분했거나 아직 안 산 자산은 0)
function bookAt(a, D) {
  if (a.acquired_on > D || (a.disposed_on && a.disposed_on <= D)) return 0;
  let b = Number(a.cost);
  for (const x of depSchedule(a)) { if (ymEnd(x.ym) > D) break; b = x.book; }
  return b;
}
const assetBook = (kind, D) => sum((S.assets || []).filter(a => a.kind === kind), a => bookAt(a, D));
const hasAssets = kind => (S.assets || []).some(a => a.kind === kind);
const depOfYear = (a, y) => sum(depSchedule(a).filter(x => x.ym.startsWith(y)), x => x.amt);
const depAcct = kind => S.accts.find(a => a.active && a.tag === (kind === 'intangible' ? 'amort' : 'depr'))
  || S.accts.find(a => a.name === (kind === 'intangible' ? '무형자산상각비' : '감가상각비'));
function assetState(a, D = today()) {
  if (a.disposed_on && a.disposed_on <= D) return ['처분', ''];
  const s = depSchedule(a), last = s[s.length - 1];
  if (last && ymEnd(last.ym) <= D) return ['상각 끝', 'info'];
  return ['사용 중', 'good'];
}
function depDue(from) {
  const have = new Set(S.exps.filter(e => e.asset_id).map(e => e.asset_id + '|' + e.period)), cur = thisYm(), out = [];
  for (const a of S.assets || []) for (const x of depSchedule(a)) {
    if (x.ym > cur) break;
    if (x.ym < from || !x.amt || have.has(a.id + '|' + x.ym)) continue;
    out.push({ a, ...x });
  }
  return out;
}

function renderAssets(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.accOff || S.planOff) { v.innerHTML = `<div class="empty">${esc(S.accOff ? NEED_06 : NEED_10)}</div>`; return; }
  const t = today(), y = t.slice(0, 4), X = S.fx, A = S.assets || [];
  if (!X.from) X.from = `${y}-01`;
  const live = A.filter(a => !(a.disposed_on && a.disposed_on <= t));
  const cost = sum(live, a => a.cost), book = sum(A, a => bookAt(a, t)), yearDep = sum(A, a => depOfYear(a, y));
  const due = depDue(X.from), older = depDue('0000-00').filter(x => x.ym < X.from);
  const manual = S.exps.filter(e => !e.asset_id && ['depr', 'amort'].includes(acctOf(e.account_id).tag) && e.spent_on.startsWith(y));
  const E = X.edit && X.edit !== 'new' ? A.find(a => a.id === X.edit) : null;
  const form = X.edit ? `<div class="panel"><h3>${E ? '자산 수정' : '자산 추가'} <span class="dim">취득가는 공급가액(부가세 별도)</span></h3>
    <form class="addrow acc-form" id="faForm" autocomplete="off">
      <label class="fld"><span>자산 이름</span><input name="name" required value="${esc(E ? E.name : '')}" placeholder="예: 맥북 프로 16"></label>
      <label class="fld"><span>구분</span><select name="kind">${opts([['tangible', '유형자산 (장비 · 차량 · 비품)'], ['intangible', '무형자산 (소프트웨어 · 상표권)']], E ? E.kind : 'tangible')}</select></label>
      <label class="fld"><span>분류</span><input name="category" list="faCats" value="${esc(E ? E.category || '' : '')}"><datalist id="faCats">${ASSET_CATS.map(c => `<option value="${esc(c)}">`).join('')}</datalist></label>
      <label class="fld"><span>취득일</span><input type="date" name="acquired_on" required value="${esc(E ? E.acquired_on : t)}"></label>
      <label class="fld"><span>취득가 <span class="vat">부가세 별도</span></span><input name="cost" data-money data-vat inputmode="decimal" required value="${E ? won(E.cost) : ''}"></label>
      <label class="fld"><span>내용연수</span><select name="life_years">${opts([2, 3, 4, 5, 6, 8, 10, 12, 15, 20].map(n => [n, n + '년']), E ? E.life_years : 5)}</select></label>
      <label class="fld"><span>상각 방법</span><select name="method">${opts([['sl', '정액법 (매달 같은 금액)'], ['db', '정률법 (처음에 많이)']], E ? E.method : 'sl')}</select></label>
      <label class="fld"><span>잔존가액</span><input name="salvage" data-money inputmode="decimal" value="${E ? won(E.salvage) : '0'}"></label>
      <label class="fld"><span>구입처</span><input name="party" list="accParties" value="${esc(E ? vendorName(E.vendor_id) : '')}"><datalist id="accParties">${S.vendors.map(x => `<option value="${esc(x.name)}">`).join('')}</datalist></label>
      ${E ? `<label class="fld"><span>처분일 <span class="dim">(팔았거나 버림)</span></span><input type="date" name="disposed_on" value="${esc(E.disposed_on || '')}"></label>
      <label class="fld"><span>처분 금액</span><input name="disposal_amount" data-money inputmode="decimal" value="${E.disposal_amount != null ? won(E.disposal_amount) : ''}"></label>` : ''}
      <label class="fld"><span>메모</span><input name="memo" value="${esc(E ? E.memo || '' : '')}"></label>
      <div class="row gap"><button class="btn" type="button" data-facancel>취소</button><button class="btn pri" type="submit">${E ? '수정 저장' : '+ 자산 추가'}</button></div>
    </form><p class="note">세법 기준내용연수는 대부분 4~6년(기본 5년)입니다. 100만원 미만 소모성 물품은 자산 대신 경비(소모품비)로 처리해도 됩니다.</p></div>` : '';

  const rows = A.filter(a => X.show === 'all' || assetState(a, t)[0] === '사용 중').sort((a, b) => b.acquired_on.localeCompare(a.acquired_on) || b.id - a.id);
  const tbl = A.length ? `<div class="panel"><h3>자산 대장 <span class="dim">${t} 기준</span><span class="spacer"></span>
      <div class="seg inline" data-fashow><button type="button" data-s="all" class="${X.show === 'all' ? 'on' : ''}">전체</button><button type="button" data-s="live" class="${X.show === 'live' ? 'on' : ''}">사용 중</button></div></h3>
    <div class="tblwrap"><table id="faTbl"><thead><tr><th>자산</th><th>취득일</th><th class="r">취득가</th><th>상각</th><th class="r">${y}년 상각비</th><th class="r">상각 누계</th><th class="r">장부가</th><th>상태</th><th></th></tr></thead><tbody>
    ${rows.map(a => { const b = bookAt(a, t), st = assetState(a, t), disp = a.disposed_on && a.disposed_on <= t;
      const gl = disp && a.disposal_amount != null ? Number(a.disposal_amount) - bookAt(a, addDays(a.disposed_on, -1)) : null;
      return `<tr data-fa="${a.id}"><td><b>${esc(a.name)}</b><div class="dim" style="font-size:.78rem">${a.kind === 'intangible' ? '무형' : '유형'}${a.category ? ' · ' + esc(a.category) : ''}${a.memo ? ' · ' + esc(a.memo) : ''}</div></td>
        <td class="num">${esc(a.acquired_on)}</td><td class="r num">${fmtMoney(a.cost)}</td><td class="dim">${a.method === 'db' ? '정률' : '정액'} · ${a.life_years}년</td>
        <td class="r num">${won(depOfYear(a, y))}</td><td class="r num">${disp ? '<span class="dim">—</span>' : won(Number(a.cost) - b)}</td><td class="r num"><b>${disp ? '<span class="dim">—</span>' : won(b)}</b></td>
        <td>${lvBadge2(st[1], st[0])}${gl != null ? `<div class="dim" style="font-size:.76rem">처분${gl >= 0 ? '이익' : '손실'} ${won(Math.abs(gl))}</div>` : ''}</td>
        <td class="r nowrap"><button class="btn xs" type="button" data-fasch="${a.id}">상각표</button> <button class="btn xs" type="button" data-faedit="${a.id}">수정</button> <button class="btn xs danger" type="button" data-fadel="${a.id}">삭제</button></td></tr>`; }).join('')}
    </tbody></table></div>
    <p class="note">📊 재무분석의 재무상태 잔액에서 <b>유형자산 · 무형자산 칸을 비워 두면</b> 여기 장부가로 자동 계산됩니다. 처분이익 · 손실은 잡이익 · 잡손실 경비로 따로 기록해 주세요.</p></div>`
    : (X.edit ? '' : `<div class="empty">아직 등록한 자산이 없습니다. 노트북 · 카메라 · 차량 · 인테리어처럼 1년 넘게 쓰는 100만원 이상 물건을 넣으면 감가상각을 자동으로 계산합니다.</div>`);

  const recPanel = A.length ? `<div class="panel" id="depPanel"><h3>감가상각 기록 <span class="dim">계산한 감가상각비를 📒 회계 경비(${esc((depAcct('tangible') || {}).name || '감가상각비')})로 기록 · 매달 말일 날짜</span></h3>
    <div class="row gap" style="flex-wrap:wrap;align-items:flex-end">
      <label class="fld"><span>이 달부터 기록</span><input type="month" id="depFrom" value="${esc(X.from)}"></label>
      <div style="padding-bottom:8px">${due.length ? `<b>${due.length}건 · ${fmtMoney(sum(due, x => x.amt))}</b> <span class="dim">${esc(ymLabel(due[0].ym))} ~ ${esc(ymLabel(due[due.length - 1].ym))}</span>` : '<span class="dim">기록할 감가상각이 없습니다 (이번 달까지 모두 기록됨)</span>'}</div>
      ${due.length ? '<button class="btn pri" type="button" id="depGo">감가상각 기록</button>' : ''}
    </div>
    ${older.length ? `<p class="note">${esc(ymLabel(X.from))} 전 ${older.length}건(${fmtMoney(sum(older, x => x.amt))})은 기록하지 않습니다. 작년 이전 장부를 세무사가 따로 마감했다면 이대로 두세요.</p>` : ''}
    ${manual.length ? `<p class="note warnc">⚠ ${y}년에 감가상각비를 손으로 기록한 경비 ${manual.length}건(${fmtMoney(sum(manual, e => e.amount))})이 있습니다. 같은 자산이면 두 번 잡히니 📒 회계에서 지워 주세요.</p>` : ''}
  </div>` : '';

  v.innerHTML = `<div class="filters"><button class="btn sm pri" type="button" data-fanew>+ 자산 추가</button><span class="dim" style="font-size:.8rem">1년 넘게 쓰는 장비 · 차량 · 비품 · 소프트웨어 · 금액은 공급가액</span>
      ${A.length ? '<button class="btn sm xls" type="button" data-xls="assets">⬇ 엑셀</button>' : ''}</div>
    <div class="cards">
      <div class="kpi"><div class="l">사용 중인 자산</div><div class="n">${live.length}개</div><div class="s">취득가 ${fmtMoney(cost)}</div></div>
      <div class="kpi"><div class="l">감가상각 누계</div><div class="n">${fmtMoney(sum(live, a => a.cost) - sum(live, a => bookAt(a, t)))}</div><div class="s">사용 중인 자산 기준</div></div>
      <div class="kpi acc"><div class="l">장부가 (오늘)</div><div class="n">${fmtMoney(book)}</div><div class="s">유형 ${fmtMoney(assetBook('tangible', t))} · 무형 ${fmtMoney(assetBook('intangible', t))}</div></div>
      <div class="kpi"><div class="l">${y}년 감가상각비</div><div class="n">${fmtMoney(yearDep)}</div><div class="s">월 평균 ${fmtMoney(Math.round(yearDep / 12))}</div></div>
    </div><div class="stack">${form}${recPanel}${tbl}</div>`;
  bindAssets(v);
}
function bindAssets(v) {
  bindMoney(v);
  const re = () => renderAssets(v);
  $$('[data-fanew]', v).forEach(b => b.onclick = () => { S.fx.edit = 'new'; re(); window.scrollTo({ top: 0 }); });
  $$('[data-faedit]', v).forEach(b => b.onclick = () => { S.fx.edit = Number(b.dataset.faedit); re(); window.scrollTo({ top: 0 }); });
  $$('[data-facancel]', v).forEach(b => b.onclick = () => { S.fx.edit = null; re(); });
  $$('[data-fashow] [data-s]', v).forEach(b => b.onclick = () => { S.fx.show = b.dataset.s; re(); });
  $$('[data-fasch]', v).forEach(b => b.onclick = () => assetScheduleModal(S.assets.find(a => a.id === Number(b.dataset.fasch))));
  $$('[data-fadel]', v).forEach(b => b.onclick = async () => {
    const a = S.assets.find(x => x.id === Number(b.dataset.fadel)), n = S.exps.filter(e => e.asset_id === a.id).length;
    if (!confirm(`"${a.name}" 자산을 삭제할까요?${n ? `\n이 자산으로 기록한 감가상각 경비 ${n}건도 함께 지워집니다.` : ''}\n팔았거나 버렸으면 삭제 대신 "수정"에서 처분일을 넣어 주세요.`)) return;
    await run(sb.from('fixed_assets').delete().eq('id', a.id), '삭제했습니다.');
    await refresh();
  });
  const from = $('#depFrom', v); if (from) from.onchange = () => { if (from.value) { S.fx.from = from.value; re(); } };
  const go = $('#depGo', v);
  if (go) go.onclick = async () => {
    const due = depDue(S.fx.from), rows = [];
    for (const x of due) {
      const ac = depAcct(x.a.kind);
      if (!ac) { toast('감가상각비 계정과목이 없습니다. ⚙ 설정에서 분석 표시를 "감가상각비"로 정한 과목을 만들어 주세요.', true); return; }
      rows.push({ spent_on: ymEnd(x.ym) > today() ? today() : ymEnd(x.ym), account_id: ac.id, amount: x.amt, asset_id: x.a.id, period: x.ym, vendor_id: null, payee: null, memo: `${x.a.name} 감가상각 ${ymLabel(x.ym)}`, method: '감가상각' });
    }
    go.disabled = true;
    try { await run(sb.from('expenses').insert(rows), `감가상각 ${rows.length}건을 기록했습니다.`); } catch { go.disabled = false; return; }
    await refresh();
  };
  const f = $('#faForm', v);
  if (f) f.onsubmit = async e => {
    e.preventDefault();
    const d = formData(f), cost = parseNum(d.cost), salv = parseNum(d.salvage);
    if (!(cost > 0)) { toast('취득가를 넣어 주세요.', true); return; }
    if (salv >= cost) { toast('잔존가액은 취득가보다 작아야 합니다.', true); return; }
    const pr = partyRow(d.party);
    const row = { name: d.name.trim(), kind: d.kind, category: nz(d.category.trim()), acquired_on: d.acquired_on, cost, salvage: salv, life_years: Number(d.life_years), method: d.method,
      vendor_id: pr.vendor_id, memo: nz(d.memo.trim()) };
    if ('disposed_on' in d) { row.disposed_on = nz(d.disposed_on); row.disposal_amount = d.disposal_amount ? parseNum(d.disposal_amount) : null; }
    if (row.disposed_on && row.disposed_on < row.acquired_on) { toast('처분일이 취득일보다 앞입니다.', true); return; }
    const id = S.fx.edit;
    // 이미 기록한 감가상각과 계산이 달라지면 알려 줌 (기록은 그대로 — 필요하면 회계에서 지우고 다시 기록)
    if (id !== 'new') {
      const old = S.assets.find(a => a.id === id), rec = S.exps.filter(x => x.asset_id === id);
      const changed = rec.some(x => { const s = depSchedule({ ...old, ...row }).find(z => z.ym === x.period); return !s || s.amt !== Number(x.amount); });
      if (changed && !confirm(`이미 기록한 감가상각 ${rec.length}건과 새 계산이 달라집니다.\n저장 후 기록을 다시 맞추려면, 이 자산을 지우지 말고 📒 회계에서 해당 감가상각 경비를 지운 뒤 다시 기록하세요.\n계속 저장할까요?`)) return;
    }
    await run(id === 'new' ? sb.from('fixed_assets').insert(row) : sb.from('fixed_assets').update(row).eq('id', id), '저장했습니다.');
    S.fx.edit = null; await refresh();
  };
  const x = $('[data-xls=assets]', v); if (x) x.onclick = exportAssets;
}
function assetScheduleModal(a) {
  const s = depSchedule(a), have = new Set(S.exps.filter(e => e.asset_id === a.id).map(e => e.period)), years = {};
  for (const x of s) { const y = x.ym.slice(0, 4), Y = years[y] || (years[y] = { y, open: x.book + x.amt, amt: 0, n: 0, rec: 0, close: 0 }); Y.amt += x.amt; Y.n++; Y.close = x.book; if (have.has(x.ym)) Y.rec++; }
  const body = openModal(`🏗 ${a.name} · 감가상각표`, `<p class="dim" style="font-size:.86rem">취득 ${esc(a.acquired_on)} · ${fmtMoney(a.cost)} · ${a.method === 'db' ? `정률법 (상각률 ${(depRate(a.life_years) * 100).toFixed(1)}%)` : '정액법'} · ${a.life_years}년 · 잔존가액 ${won(a.salvage)}${a.disposed_on ? ` · 처분 ${esc(a.disposed_on)}` : ''}</p>
    <div class="tblwrap"><table class="mini"><thead><tr><th>연도</th><th class="r">개월</th><th class="r">기초 장부가</th><th class="r">감가상각비</th><th class="r">기말 장부가</th><th>기록</th></tr></thead><tbody>
    ${Object.values(years).map(Y => `<tr><td>${Y.y}년</td><td class="r num">${Y.n}</td><td class="r num">${won(Y.open)}</td><td class="r num"><b>${won(Y.amt)}</b></td><td class="r num">${won(Y.close)}</td>
      <td>${Y.rec === Y.n ? '<span class="lv good">모두</span>' : Y.rec ? `<span class="lv warn">${Y.rec}/${Y.n}달</span>` : '<span class="dim">—</span>'}</td></tr>`).join('')}
    </tbody><tfoot><tr><td colspan="3">합계</td><td class="r num">${won(sum(s, x => x.amt))}</td><td></td><td></td></tr></tfoot></table></div>
    <div class="foot-act"><button class="btn" type="button" data-mclose>닫기</button></div>`, 'wide');
  $('[data-mclose]', body).onclick = closeModal;
}
function exportAssets() {
  const t = today(), y = t.slice(0, 4);
  const list = [['자산', '구분', '분류', '취득일', '취득가', '내용연수', '방법', '잔존가액', `${y}년 상각비`, '상각 누계', '장부가', '상태', '처분일', '처분 금액', '메모'],
    ...(S.assets || []).map(a => { const b = bookAt(a, t); return [a.name, a.kind === 'intangible' ? '무형' : '유형', a.category || '', a.acquired_on, Number(a.cost), a.life_years, a.method === 'db' ? '정률' : '정액', Number(a.salvage),
      depOfYear(a, y), Number(a.cost) - b, b, assetState(a, t)[0], a.disposed_on || '', a.disposal_amount != null ? Number(a.disposal_amount) : '', a.memo || '']; })];
  const sch = [['자산', '달', '감가상각비', '기말 장부가', '기록']];
  for (const a of S.assets || []) { const have = new Set(S.exps.filter(e => e.asset_id === a.id).map(e => e.period)); for (const x of depSchedule(a)) sch.push([a.name, x.ym, x.amt, x.book, have.has(x.ym) ? '기록됨' : '']); }
  saveBook([['자산 대장', list, { numCols: [4, 7, 8, 9, 10, 13], widths: [24, 6, 14, 11, 14, 8, 6, 12, 14, 14, 14, 8, 11, 12, 20] }],
    ['감가상각표', sch, { numCols: [2, 3], widths: [24, 9, 14, 14, 8] }]], `한길_고정자산_${t}.xlsx`);
}

/* =========================================================
 * 🎯 예산 대비 실적
 * 실적 = 📒 회계와 같은 매출 기준 (accData) · 금액은 공급가액
 * ======================================================= */
S.bud = { year: String(new Date().getFullYear()), month: 0, edit: false, draft: null, pct: 100 };
const lineName = l => l === 'rev' ? '매출' : l === 'out' ? '외주비' : acctOf(Number(l.slice(5))).name;
const lineIn = l => l === 'rev' || (l.startsWith('acct:') && isIncAcct(Number(l.slice(5))));
const lineAct = (l, d) => l === 'rev' ? d.R : l === 'out' ? d.O : ((d.byAcct.get(Number(l.slice(5))) || d.byInc.get(Number(l.slice(5))) || {}).amt || 0);
const budOf = (y, m, l) => Number(((S.budgets || []).find(b => b.year === Number(y) && b.month === m && b.line === l) || {}).amount) || 0;
const lineSort = (a, b) => {
  const g = l => l === 'rev' ? 0 : lineIn(l) ? 1 : l === 'out' ? 2 : 3;
  return g(a) - g(b) || (a.startsWith('acct:') && b.startsWith('acct:') ? acctSort({ id: Number(a.slice(5)) }, { id: Number(b.slice(5)) }) : 0);
};
function budLines(y, months) {
  const set = new Set(['rev', 'out']);
  for (const b of S.budgets || []) if (b.year === Number(y)) set.add(b.line);
  for (const d of months) { for (const id of d.byAcct.keys()) set.add('acct:' + id); for (const id of d.byInc.keys()) set.add('acct:' + id); }
  return [...set].filter(l => l === 'rev' || l === 'out' || S.accts.some(a => a.id === Number(l.slice(5)))).sort(lineSort);
}
// 달성 판정: 수입은 많을수록 · 지출은 적을수록 좋음
function budLv(l, bud, act) {
  if (!bud) return act ? ['na', '예산 없음'] : ['na', '—'];
  const r = act / bud * 100;
  if (lineIn(l)) return r >= 100 ? ['good', pct(r)] : r >= 90 ? ['warn', pct(r)] : ['bad', pct(r)];
  return r <= 100 ? ['good', pct(r)] : r <= 110 ? ['warn', pct(r)] : ['bad', pct(r)];
}
function budCalc(y, basis, mo) {
  const months = Array.from({ length: 12 }, (_, i) => accData(y, i + 1, basis)), lines = budLines(y, months);
  const R = lines.map(l => {
    const B = Array.from({ length: 12 }, (_, i) => budOf(y, i + 1, l)), A = months.map(d => lineAct(l, d));
    const to = (arr) => sum(arr.slice(0, mo), x => x);
    return { l, name: lineName(l), inn: lineIn(l), B, A, mB: B[mo - 1], mA: A[mo - 1], cB: to(B), cA: to(A), yB: sum(B, x => x), yA: sum(A, x => x) };
  });
  const tot = (f, k) => sum(R.filter(f), r => r[k]);
  const T = {};
  for (const k of ['mB', 'mA', 'cB', 'cA', 'yB', 'yA']) T[k] = { in: tot(r => r.inn, k), out: tot(r => !r.inn, k) };
  return { months, R, T, has: (S.budgets || []).some(b => b.year === Number(y)) };
}
function renderBudget(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.accOff || S.planOff) { v.innerHTML = `<div class="empty">${esc(S.accOff ? NEED_06 : NEED_10)}</div>`; return; }
  const Bd = S.bud, t = today(), y = Bd.year, basis = basisList().includes(S.acc.basis) ? S.acc.basis : 'cash';
  if (!Bd.month) Bd.month = y === t.slice(0, 4) ? +t.slice(5, 7) : 12;
  const mo = Bd.month, K = budCalc(y, basis, mo);
  const years = [...new Set([String(+t.slice(0, 4) + 1), t.slice(0, 4), ...(S.budgets || []).map(b => String(b.year)), ...S.exps.map(e => e.spent_on.slice(0, 4))])].sort().reverse();
  if (Bd.edit) { budEditor(v, y, basis); return; }
  const F = n => fmtMoney(Math.round(n));
  const netB = K.T.cB.in - K.T.cB.out, netA = K.T.cA.in - K.T.cA.out;
  const revR = K.R.find(r => r.l === 'rev');
  const head = `<div class="filters">
    <select data-bud="year" aria-label="연도">${opts(years.map(x => [x, x + '년']), y)}</select>
    <select data-bud="month" aria-label="기준 월">${opts(Array.from({ length: 12 }, (_, i) => [i + 1, `${i + 1}월까지`]), mo)}</select>
    <div class="seg inline" data-bbasis>${basisList().map(k => `<button type="button" data-b="${k}" class="${basis === k ? 'on' : ''}">${BASES[k].name}</button>`).join('')}</div>
    <span class="dim" style="font-size:.8rem">실적은 📒 회계와 같은 기준 · 공급가액</span>
    <button class="btn sm pri" type="button" data-budedit>✏ ${K.has ? '예산 고치기' : '예산 정하기'}</button>
    ${K.has ? '<button class="btn sm xls" type="button" data-xls="bud">⬇ 엑셀</button>' : ''}</div>`;
  if (!K.has) {
    const prev = String(+y - 1), pm = Array.from({ length: 12 }, (_, i) => accData(prev, i + 1, basis)), pr = sum(pm, d => d.R);
    v.innerHTML = head + `<div class="empty"><p><b>${esc(y)}년 예산이 아직 없습니다.</b></p><p class="dim">매출 목표와 계정과목별 지출 한도를 달마다 정해 두면 실적과 비교해 초과 · 미달을 알려 줍니다.</p>
      <div class="row gap" style="justify-content:center;margin-top:12px"><button class="btn pri" type="button" data-budedit>✏ 예산 정하기</button>
      ${pr || pm.some(d => d.E) ? `<button class="btn" type="button" data-budprev>작년(${prev}) 실적으로 바로 만들기</button>` : ''}</div></div>`;
    bindBudget(v); return;
  }
  const lvCard = (l, b, a) => { const [lv] = budLv(l, b, a); return lv === 'na' ? '' : lv; };
  const cards = `<div class="cards">
    <div class="kpi ${lvCard('rev', revR.cB, revR.cA)}"><div class="l">매출 · 1~${mo}월 누계</div><div class="n">${revR.cB ? pct(revR.cA / revR.cB * 100) : '—'}</div><div class="s">실적 ${F(revR.cA)} / 예산 ${F(revR.cB)}</div></div>
    <div class="kpi ${lvCard('out', K.T.cB.out, K.T.cA.out)}"><div class="l">지출 · 1~${mo}월 누계</div><div class="n">${K.T.cB.out ? pct(K.T.cA.out / K.T.cB.out * 100) : '—'}</div><div class="s">실적 ${F(K.T.cA.out)} / 예산 ${F(K.T.cB.out)}</div></div>
    <div class="kpi ${netA >= netB ? 'good' : 'bad'}"><div class="l">순이익 · 1~${mo}월 누계</div><div class="n">${F(netA)}</div><div class="s">예산 ${F(netB)} · ${netA - netB >= 0 ? '+' : ''}${F(netA - netB)}</div></div>
    <div class="kpi"><div class="l">${esc(y)}년 남은 지출 예산</div><div class="n">${F(K.T.yB.out - K.T.cA.out)}</div><div class="s">연간 지출 예산 ${F(K.T.yB.out)}</div></div></div>`;
  const over = K.R.filter(r => !r.inn && r.cB && r.cA > r.cB * 1.1).sort((a, b) => (b.cA - b.cB) - (a.cA - a.cB));
  const noBud = K.R.filter(r => !r.inn && !r.yB && r.cA);
  const tips = [];
  if (revR.cB && revR.cA < revR.cB * 0.9) tips.push(`📉 매출이 1~${mo}월 예산의 ${pct(revR.cA / revR.cB * 100)} — ${F(revR.cB - revR.cA)} 모자랍니다.`);
  for (const r of over.slice(0, 5)) tips.push(`💸 <b>${esc(r.name)}</b>이(가) 예산보다 ${F(r.cA - r.cB)} 더 나갔습니다 (${pct(r.cA / r.cB * 100)}).`);
  if (noBud.length) tips.push(`📝 예산 없이 쓴 항목: ${noBud.map(r => `${esc(r.name)} ${F(r.cA)}`).join(' · ')}`);
  const row = r => {
    const [ml, mt] = budLv(r.l, r.mB, r.mA), [cl, ct] = budLv(r.l, r.cB, r.cA), diff = r.cA - r.cB;
    return `<tr class="${r.inn ? 'in' : ''}"><td>${esc(r.name)}${r.inn && r.l !== 'rev' ? ' <span class="dim">기타수입</span>' : ''}</td>
      <td class="r num">${r.mB ? won(r.mB) : '<span class="dim">·</span>'}</td><td class="r num">${r.mA ? won(r.mA) : '<span class="dim">·</span>'}</td><td>${ml === 'na' ? `<span class="dim">${mt}</span>` : lvBadge2(ml, mt)}</td>
      <td class="r num">${r.cB ? won(r.cB) : '<span class="dim">·</span>'}</td><td class="r num">${won(r.cA)}</td>
      <td class="r num ${(r.inn ? diff < 0 : diff > 0) && r.cB ? 'neg' : ''}">${r.cB ? (diff >= 0 ? '+' : '') + won(diff) : ''}</td><td>${cl === 'na' ? `<span class="dim">${ct}</span>` : lvBadge2(cl, ct)}</td>
      <td class="r num">${r.yB ? won(r.yB) : '<span class="dim">·</span>'}</td><td class="r num">${r.yB ? won(r.yB - r.yA) : ''}</td></tr>`;
  };
  const tot = (name, k, cls) => `<tr class="${cls}"><td>${name}</td><td class="r num">${won(K.T.mB[k])}</td><td class="r num">${won(K.T.mA[k])}</td><td></td><td class="r num">${won(K.T.cB[k])}</td><td class="r num">${won(K.T.cA[k])}</td><td class="r num">${won(K.T.cA[k] - K.T.cB[k])}</td><td></td><td class="r num">${won(K.T.yB[k])}</td><td class="r num">${won(K.T.yB[k] - K.T.yA[k])}</td></tr>`;
  const net = k => K.T[k].in - K.T[k].out;
  const tbl = `<div class="panel"><h3>예산 대비 실적 <span class="dim">${esc(y)}년 ${mo}월 · 1~${mo}월 누계 · 원</span></h3>
    <div class="tblwrap"><table class="bud-t" id="budTbl"><thead><tr><th rowspan="2">항목</th><th colspan="3" class="c">${mo}월</th><th colspan="4" class="c">1~${mo}월 누계</th><th colspan="2" class="c">${esc(y)}년</th></tr>
      <tr><th class="r">예산</th><th class="r">실적</th><th>달성</th><th class="r">예산</th><th class="r">실적</th><th class="r">차이</th><th>달성</th><th class="r">예산</th><th class="r">남은 예산</th></tr></thead>
    <tbody>${K.R.map(row).join('')}</tbody>
    <tfoot>${tot('수입 합계', 'in', 'in')}${tot('지출 합계', 'out', '')}
      <tr class="net"><td>순이익</td><td class="r num">${won(net('mB'))}</td><td class="r num">${won(net('mA'))}</td><td></td><td class="r num">${won(net('cB'))}</td><td class="r num">${won(net('cA'))}</td><td class="r num">${won(net('cA') - net('cB'))}</td><td></td><td class="r num">${won(net('yB'))}</td><td></td></tr></tfoot></table></div>
    <p class="note">달성: 수입은 예산의 100% 이상 양호 · 90% 이상 주의, 지출은 100% 이하 양호 · 110% 이하 주의. 남은 예산 = 연간 예산 − 올해 실적(전체).</p></div>`;
  const mrow = r => `<tr class="${r.inn ? 'in' : ''}"><td>${esc(r.name)}</td>${r.B.map((b, i) => { const a = r.A[i], lv = b ? budLv(r.l, b, a)[0] : ''; return `<td class="r num ${i + 1 === mo ? 'cur' : ''}"><span class="bud-a ${i < mo ? lv : ''}">${a ? won(a) : b && i < mo ? '0' : '·'}</span><span class="dim bud-b">${b ? won(b) : ''}</span></td>`; }).join('')}</tr>`;
  const mx = `<div class="panel"><h3>월별 <span class="dim">위 = 실적 · 아래 = 예산 · 색 = 달성 판정</span></h3><div class="tblwrap"><table class="acc-mx bud-mx"><thead><tr><th>항목</th>${Array.from({ length: 12 }, (_, i) => `<th class="r"><button class="lnk ${i + 1 === mo ? 'on' : ''}" type="button" data-bmo="${i + 1}">${i + 1}월</button></th>`).join('')}</tr></thead>
    <tbody>${K.R.filter(r => r.yB || r.yA).map(mrow).join('')}</tbody></table></div></div>`;
  v.innerHTML = head + cards + `<div class="stack">${tips.length ? `<div class="panel fa-find">${tips.map(x => `<p>${x}</p>`).join('')}</div>` : ''}${tbl}${mx}</div>`;
  bindBudget(v);
}
function bindBudget(v) {
  const re = () => renderBudget(v);
  $$('[data-bud=year]', v).forEach(s => s.onchange = () => { S.bud.year = s.value; S.bud.month = 0; re(); });
  $$('[data-bud=month]', v).forEach(s => s.onchange = () => { S.bud.month = Number(s.value); re(); });
  $$('[data-bbasis] [data-b]', v).forEach(b => b.onclick = () => { S.acc.basis = b.dataset.b; re(); });
  $$('[data-bmo]', v).forEach(b => b.onclick = () => { S.bud.month = Number(b.dataset.bmo); re(); window.scrollTo({ top: 0 }); });
  $$('[data-budedit]', v).forEach(b => b.onclick = () => { S.bud.edit = true; S.bud.draft = null; re(); });
  $$('[data-budprev]', v).forEach(b => b.onclick = () => { S.bud.edit = true; S.bud.draft = budFromPrev(S.bud.year, basisList().includes(S.acc.basis) ? S.acc.basis : 'cash', 100); re(); });
  const x = $('[data-xls=bud]', v); if (x) x.onclick = () => exportBudget(S.bud.year, basisList().includes(S.acc.basis) ? S.acc.basis : 'cash', S.bud.month);
}
function budFromPrev(y, basis, p) {
  const prev = String(+y - 1), months = Array.from({ length: 12 }, (_, i) => accData(prev, i + 1, basis)), D = {};
  for (const l of budLines(prev, months)) { const a = months.map(d => Math.round(lineAct(l, d) * p / 100 / 1000) * 1000); if (a.some(Boolean)) D[l] = a; }
  if (!D.rev) D.rev = Array(12).fill(0);
  return D;
}
function budEditor(v, y, basis) {
  const Bd = S.bud;
  if (!Bd.draft) {
    Bd.draft = {};
    for (const b of S.budgets || []) if (b.year === Number(y)) (Bd.draft[b.line] || (Bd.draft[b.line] = Array(12).fill(0)))[b.month - 1] = Number(b.amount);
    for (const l of ['rev', 'out']) if (!Bd.draft[l]) Bd.draft[l] = Array(12).fill(0);
  }
  const D = Bd.draft, lines = Object.keys(D).sort(lineSort);
  const unused = S.accts.filter(a => a.active && !D['acct:' + a.id]);
  const row = l => `<tr data-bl="${esc(l)}" class="${lineIn(l) ? 'in' : ''}"><td class="nowrap"><b>${esc(lineName(l))}</b>${l === 'rev' || l === 'out' ? '' : ` <button class="x" type="button" data-bdel="${esc(l)}" title="빼기" aria-label="${esc(lineName(l))} 빼기">×</button>`}</td>
    ${D[l].map((a, i) => `<td><input class="bud-in" data-bm="${i}" data-money inputmode="decimal" value="${a ? won(a) : ''}" aria-label="${esc(lineName(l))} ${i + 1}월"></td>`).join('')}
    <td><input class="bud-in tot" data-byear data-money inputmode="decimal" value="${won(sum(D[l], x => x))}" aria-label="${esc(lineName(l))} 연간" title="연간 금액을 넣으면 12달로 나눕니다"></td></tr>`;
  v.innerHTML = `<div class="filters"><b>${esc(y)}년 예산 정하기</b><span class="dim" style="font-size:.8rem">공급가액 · 맨 오른쪽 연간 칸에 넣으면 12달로 똑같이 나눕니다</span></div>
    <div class="stack"><div class="panel">
      <div class="row gap" style="flex-wrap:wrap;align-items:flex-end;margin-bottom:10px">
        <label class="fld"><span>작년(${+y - 1}) 실적 ×</span><input id="budPct" inputmode="decimal" value="${Bd.pct}" style="width:80px"></label><span style="padding-bottom:8px">%</span>
        <button class="btn sm" type="button" id="budFill">작년 실적으로 채우기</button>
        <label class="fld"><span>계정과목 더하기</span><select id="budAdd">${opts(unused.map(a => [a.id, acctLabel(a)]), '', '— 선택 —')}</select></label>
        <span class="spacer"></span><button class="btn sm danger" type="button" id="budClear">모두 0으로</button>
      </div>
      <div class="tblwrap"><table class="bud-ed"><thead><tr><th>항목</th>${Array.from({ length: 12 }, (_, i) => `<th class="r">${i + 1}월</th>`).join('')}<th class="r">연간</th></tr></thead>
        <tbody>${lines.map(row).join('')}</tbody></table></div>
      <div class="foot-act"><button class="btn" type="button" id="budCancel">취소</button><button class="btn pri" type="button" id="budSave">예산 저장</button></div>
    </div></div>`;
  bindMoney(v);
  const re = () => renderBudget(v);
  const read = () => { for (const tr of $$('[data-bl]', v)) D[tr.dataset.bl] = $$('[data-bm]', tr).map(i => parseNum(i.value)); };
  $$('[data-bm]', v).forEach(i => i.addEventListener('change', () => { const tr = i.closest('tr'); $('[data-byear]', tr).value = won(sum($$('[data-bm]', tr), x => parseNum(x.value))); }));
  $$('[data-byear]', v).forEach(i => i.addEventListener('change', () => {
    const tr = i.closest('tr'), tot = parseNum(i.value), each = Math.floor(tot / 12 / 1000) * 1000;
    $$('[data-bm]', tr).forEach((x, k) => { x.value = won(k === 11 ? tot - each * 11 : each); });
  }));
  $$('[data-bdel]', v).forEach(b => b.onclick = () => { read(); delete D[b.dataset.bdel]; re(); });
  $('#budAdd', v).onchange = e => { if (!e.target.value) return; read(); D['acct:' + e.target.value] = Array(12).fill(0); re(); };
  $('#budFill', v).onclick = () => { Bd.pct = parseNum($('#budPct', v).value) || 100; Bd.draft = budFromPrev(y, basis, Bd.pct); re(); };
  $('#budClear', v).onclick = () => { for (const l of Object.keys(D)) D[l] = Array(12).fill(0); re(); };
  $('#budCancel', v).onclick = () => { Bd.edit = false; Bd.draft = null; re(); };
  $('#budSave', v).onclick = async () => {
    read();
    const items = [];
    for (const [l, a] of Object.entries(D)) a.forEach((amt, i) => { if (amt > 0) items.push({ month: i + 1, line: l, amount: amt }); });
    try { await run(sb.rpc('set_budget', { p_year: Number(y), p: items }), `${y}년 예산을 저장했습니다.`); } catch { return; }
    Bd.edit = false; Bd.draft = null; await refresh();
  };
}
function exportBudget(y, basis, mo) {
  const K = budCalc(y, basis, mo), head = ['항목', `${mo}월 예산`, `${mo}월 실적`, '누계 예산', '누계 실적', '차이', '달성률', '연간 예산', '남은 예산'];
  const rows = [head, ...K.R.map(r => [r.name, r.mB, r.mA, r.cB, r.cA, r.cA - r.cB, r.cB ? Math.round(r.cA / r.cB * 1000) / 10 + '%' : '', r.yB, r.yB ? r.yB - r.yA : ''])];
  const mB = [['항목', ...Array.from({ length: 12 }, (_, i) => `${i + 1}월`), '합계'], ...K.R.map(r => [r.name, ...r.B, r.yB])];
  const mA = [['항목', ...Array.from({ length: 12 }, (_, i) => `${i + 1}월`), '합계'], ...K.R.map(r => [r.name, ...r.A, r.yA])];
  const n13 = Array.from({ length: 13 }, (_, i) => i + 1);
  saveBook([['예산 대비 실적', rows, { numCols: [1, 2, 3, 4, 5, 7, 8], widths: [20, 13, 13, 14, 14, 13, 8, 14, 14] }], ['월별 예산', mB, { numCols: n13, widths: [20] }], ['월별 실적', mA, { numCols: n13, widths: [20] }]],
    `한길_예산대비실적_${y}_${BASES[basis].name}.xlsx`);
}

/* =========================================================
 * 📅 자금 계획에 더하는 항목 (cashplan.js 의 cashItems 가 부름)
 *  · 반복 경비 틀: 아직 기록 안 한 앞으로의 달 (틀이 있는 계정과목은 "최근 평균 추정"에서 뺌)
 *  · 승인됐지만 아직 환급 안 한 경비 청구 (개인 돈) → 이번 주
 *  · 월 정기 계약: 아직 프로젝트로 만들지 않은 달의 입금
 * ======================================================= */
const recurAccts = () => new Set((S.recurs || []).filter(r => r.active).map(r => r.account_id));
function extraCashItems(from, to, vatOn) {
  const out = [], have = new Set(S.exps.filter(e => e.recur_id).map(e => e.recur_id + '|' + e.period));
  for (const r of S.recurs || []) {
    if (!r.active) continue;
    const amt = Math.round(Number(r.amount) * (vatOn && acctVat(r.account_id) ? 1.1 : 1));
    for (let m = ymOf(from), k = 0; k < 60; k++, m = ymAdd(m, 1)) {
      const d = ymDay(m, r.day);
      if (d > to || (r.end_on && d > r.end_on)) break;
      if (d < from || d < r.start_on || have.has(r.id + '|' + m)) continue;
      out.push({ date: d, dir: 'out', amt, label: acctOf(r.account_id).name + (partyOf(r) ? ' · ' + partyOf(r) : ''), sub: '반복 경비', src: 'rec' });
    }
  }
  for (const c of S.claims || []) {
    if (c.status !== '승인' || c.kind !== 'personal' || c.reimbursed_on) continue;
    out.push({ date: from, dir: 'out', amt: Number(c.amount), label: `${memberName(c.claimant)} 경비 환급`, sub: `${c.payee} · ${c.purpose}`, src: 'claim' });
  }
  if (typeof contractCashItems === 'function') out.push(...contractCashItems(from, to, vatOn));
  return out;
}
