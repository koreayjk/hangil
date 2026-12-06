/* 한길 관리 — 📑 계약 관리 · 🧾 경비 청구(결재)
 *  · 계약: 한 번 / 월 정기 · 기간 · 끝나기 전 알림 · 자동 연장 · 계약서 파일 (대표·재무)
 *    월 정기 계약은 달마다 프로젝트(수주액 · 입금 예정일 포함)를 만들어 미수금 · 세금계산서 · 통장 입금 매칭이 그대로 이어짐
 *  · 경비 청구: 직원이 쓴 돈(개인 돈 · 법인카드)을 영수증과 함께 청구 → 대표·재무가 승인(경비 기록) · 반려(사유) → 환급
 * supabase/10_planning.sql 필요. (plan.js 다음에 불러옴)
 */
'use strict';

/* =========================================================
 * 📑 계약
 * ======================================================= */
S.ctr = { edit: null, show: 'live' };
const CT_BUCKET = 'contract-files', RC_BUCKET = 'receipts';
const fileExt = name => ((String(name).match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0]).toLowerCase();
const rndKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
// 자동 연장 계약은 지난 끝 날짜를 같은 길이만큼 늘려서 지금 기간을 계산
function ctEnd(c, D = today()) {
  if (!c.end_on || !c.auto_renew || c.end_on >= D) return c.end_on;
  const len = Math.max(1, (+c.end_on.slice(0, 4) - +c.start_on.slice(0, 4)) * 12 + (+c.end_on.slice(5, 7) - +c.start_on.slice(5, 7)) + 1);
  let e = c.end_on;
  for (let k = 0; k < 100 && e < D; k++) e = addDays(addMonths(addDays(e, 1), len), -1);
  return e;
}
const ctLive = c => c.status === '진행';
const ctProjects = c => S.projects.filter(p => p.contract_id === c.id);
// 월 정기 계약: 시작 달 ~ (끝 달 또는 upto 달) 중 아직 프로젝트가 없는 달
function ctMissing(c, upto = thisYm()) {
  if (c.kind !== 'monthly' || !ctLive(c)) return [];
  const have = new Set([...S.projects, ...S.trash].filter(p => p.contract_id === c.id).map(p => p.contract_ym)), e = ctEnd(c), out = [];
  for (let m = ymOf(c.start_on), k = 0; k < 240 && m <= upto; k++, m = ymAdd(m, 1)) {
    if (e && m > ymOf(e)) break;
    if (!have.has(m)) out.push(m);
  }
  return out;
}
function ctAlerts(D = today()) {
  const out = [];
  for (const c of S.contracts || []) {
    if (!ctLive(c)) continue;
    const e = ctEnd(c, D);
    if (e && e < D) out.push({ c, kind: 'ended', days: daysBetween(e, D), text: `끝난 지 ${daysBetween(e, D)}일 — 종료 처리하거나 기간을 늘려 주세요` });
    else if (e && daysBetween(D, e) <= c.notice_days) out.push({ c, kind: 'soon', days: daysBetween(D, e), text: c.auto_renew ? `${daysBetween(D, e)}일 뒤 자동 연장 — 조건을 바꿀지 확인` : `${daysBetween(D, e)}일 뒤 끝남 — 재계약 여부 확인` });
    const miss = ctMissing(c);
    if (miss.length) out.push({ c, kind: 'make', miss, text: `프로젝트를 만들지 않은 달 ${miss.length}개 (${miss.map(ymLabel).join(', ')})` });
  }
  return out;
}
function ctValue(c) {
  if (c.kind === 'once') return Number(c.amount);
  const e = c.end_on; if (!e) return null;
  const n = (+e.slice(0, 4) - +c.start_on.slice(0, 4)) * 12 + (+e.slice(5, 7) - +c.start_on.slice(5, 7)) + 1;
  return n * Number(c.amount);
}
function ctTerm(c) {
  const e = ctEnd(c);
  return `${fmtDate(c.start_on)} ~ ${e ? fmtDate(e) : '끝 없음'}${c.auto_renew ? ' · 자동 연장' : ''}${e && c.end_on && e !== c.end_on ? ` <span class="dim">(처음 끝 ${fmtDate(c.end_on)})</span>` : ''}`;
}
function ctDday(c) {
  if (!ctLive(c)) return `<span class="lv">${esc(c.status)}</span>`;
  const e = ctEnd(c), t = today();
  if (!e) return '<span class="lv good">진행</span>';
  const d = daysBetween(t, e);
  return d < 0 ? `<span class="lv bad">${-d}일 지남</span>` : d <= c.notice_days ? `<span class="lv warn">D-${d}</span>` : `<span class="lv good">D-${d}</span>`;
}

function renderContracts(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  if (S.planOff) { v.innerHTML = `<div class="empty">${esc(NEED_10)}</div>`; return; }
  const X = S.ctr, L = S.contracts || [], t = today();
  const live = L.filter(ctLive), monthly = live.filter(c => c.kind === 'monthly');
  const al = ctAlerts(), soon = al.filter(a => a.kind === 'soon' || a.kind === 'ended'), mk = al.filter(a => a.kind === 'make');
  const yEnd = `${t.slice(0, 4)}-12`;
  const rest = sum(monthly, c => { let n = 0; const e = ctEnd(c); for (let m = thisYm(); m <= yEnd; m = ymAdd(m, 1)) if (m >= ymOf(c.start_on) && (!e || m <= ymOf(e))) n++; return n * Number(c.amount); });
  const E = X.edit && X.edit !== 'new' ? L.find(c => c.id === X.edit) : null;
  const pj = S.projects.filter(p => !p.contract_id || (E && p.id === E.project_id));
  const form = X.edit ? `<div class="panel"><h3>${E ? '계약 수정' : '계약 추가'} <span class="dim">금액은 공급가액(부가세 별도)</span></h3>
    <form class="addrow acc-form" id="ctForm" autocomplete="off">
      <label class="fld"><span>고객사</span><select name="client_id" id="ctClient">${opts(S.clients.map(c => [c.id, c.name]), E ? E.client_id : '', '— 고객사 —')}<option value="__new">+ 새 고객사</option></select>
        <input class="newname" id="ctClientNew" placeholder="새 고객사 이름" hidden></label>
      <label class="fld"><span>계약 이름</span><input name="title" required value="${esc(E ? E.title : '')}" placeholder="예: SNS 운영 대행"></label>
      <label class="fld"><span>구분</span><select name="kind" id="ctKind">${opts([['monthly', '월 정기 (매달 같은 금액)'], ['once', '한 번 (프로젝트 1건)']], E ? E.kind : 'monthly')}</select></label>
      <label class="fld"><span>업무 종류</span><select name="work_type">${opts(WORK_TYPES, E ? E.work_type : '', '—')}</select></label>
      <label class="fld"><span>담당자</span><select name="manager_id">${opts(approvedMembers().map(m => [m.id, m.name || m.email]), E ? E.manager_id : '', '—')}</select></label>
      <label class="fld"><span>시작일</span><input type="date" name="start_on" required value="${esc(E ? E.start_on : t)}"></label>
      <label class="fld"><span>끝나는 날 <span class="dim">(없으면 비움)</span></span><input type="date" name="end_on" value="${esc(E ? E.end_on || '' : '')}"></label>
      <label class="fld"><span id="ctAmtL">${!E || E.kind === 'monthly' ? '월 금액' : '계약 금액'} <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" required value="${E ? won(E.amount) : ''}"></label>
      <label class="fld ct-m"><span>매달 입금일</span><select name="pay_day">${opts(Array.from({ length: 31 }, (_, i) => [i + 1, i === 30 ? '말일' : `${i + 1}일`]), E ? E.pay_day : 25, '—')}</select></label>
      <label class="fld ct-o"><span>연결할 프로젝트</span><select name="project_id">${opts(pj.map(p => [p.id, `${p.title} · ${clientName(p.client_id) || '고객사 미지정'}`]), E ? E.project_id : '', '— 없음 —')}</select></label>
      <label class="fld"><span>알림</span><select name="notice_days">${opts([[7, '7일 전'], [14, '14일 전'], [30, '30일 전'], [60, '60일 전'], [90, '90일 전']], E ? E.notice_days : 30)}</select></label>
      <label class="fld chk-f"><span>자동 연장</span><label class="chk"><input type="checkbox" name="auto_renew" ${E && E.auto_renew ? 'checked' : ''}> 끝나면 같은 기간으로 연장</label></label>
      ${E ? `<label class="fld"><span>상태</span><select name="status">${opts(['진행', '종료', '해지'], E.status)}</select></label>` : ''}
      <label class="fld"><span>계약서 파일 <span class="dim">(20MB까지)</span></span><input type="file" name="file" accept=".pdf,.jpg,.jpeg,.png,.hwp,.hwpx,.doc,.docx"></label>
      <label class="fld"><span>메모</span><input name="memo" value="${esc(E ? E.memo || '' : '')}"></label>
      <div class="row gap"><button class="btn" type="button" data-ctcancel>취소</button><button class="btn pri" type="submit">${E ? '수정 저장' : '+ 계약 추가'}</button></div>
    </form></div>` : '';
  const rows = L.filter(c => X.show === 'all' || ctLive(c)).sort((a, b) => (ctLive(b) - ctLive(a)) || (ctEnd(a) || '9999').localeCompare(ctEnd(b) || '9999'));
  const tbl = L.length ? `<div class="panel"><h3>계약 목록 <span class="spacer"></span><div class="seg inline" data-ctshow><button type="button" data-s="live" class="${X.show === 'live' ? 'on' : ''}">진행 중</button><button type="button" data-s="all" class="${X.show === 'all' ? 'on' : ''}">전체</button></div></h3>
    <div class="tblwrap"><table id="ctTbl"><thead><tr><th>계약</th><th>고객사</th><th>기간</th><th class="r">금액</th><th>남은 기간</th><th>프로젝트</th><th>계약서</th><th></th></tr></thead><tbody>
    ${rows.map(c => { const ps = ctProjects(c), v2 = ctValue(c); return `<tr data-ct="${c.id}"><td><b>${esc(c.title)}</b><div class="dim" style="font-size:.78rem">${c.kind === 'monthly' ? '월 정기' : '한 번'}${c.work_type ? ' · ' + esc(c.work_type) : ''}${c.manager_id ? ' · ' + esc(memberName(c.manager_id)) : ''}</div></td>
      <td>${esc(clientName(c.client_id) || '—')}</td><td class="nowrap" style="font-size:.84rem">${ctTerm(c)}</td>
      <td class="r num">${c.kind === 'monthly' ? `월 ${won(c.amount)}${c.pay_day ? `<div class="dim" style="font-size:.76rem">매달 ${c.pay_day === 31 ? '말일' : c.pay_day + '일'} 입금${v2 ? ` · 총 ${fmtShort(v2)}` : ''}</div>` : ''}` : won(c.amount)}</td>
      <td>${ctDday(c)}</td>
      <td>${c.kind === 'monthly' ? `${ps.length}개월${ps.length ? ` <span class="dim">~ ${esc(ymLabel(ps.map(p => p.contract_ym).sort().pop()))}</span>` : ''}` : c.project_id ? `<button class="lnk" type="button" data-ctp="${c.project_id}">${esc((S.projects.find(p => p.id === c.project_id) || {}).title || '프로젝트')}</button>` : '<span class="dim">—</span>'}</td>
      <td>${c.file_path ? `<button class="lnk" type="button" data-ctfile="${c.id}">📎 ${esc(c.file_name || '파일')}</button>` : '<span class="dim">—</span>'}</td>
      <td class="r nowrap"><button class="btn xs" type="button" data-ctedit="${c.id}">수정</button> <button class="btn xs danger" type="button" data-ctdel="${c.id}">삭제</button></td></tr>`; }).join('')}
    </tbody></table></div></div>` : (X.edit ? '' : '<div class="empty">아직 등록한 계약이 없습니다. 월 정기 계약(SNS 운영 · 광고 대행 등)을 넣으면 매달 프로젝트를 만들고, 끝나기 전에 알려 줍니다.</div>');
  const alertP = al.length ? `<div class="panel fa-find" id="ctAlerts">${soon.map(a => `<p>${a.kind === 'ended' ? '⚠' : '⏰'} <b>${esc(a.c.title)}</b> <span class="dim">${esc(clientName(a.c.client_id))}</span> — ${esc(a.text)}</p>`).join('')}
      ${mk.length ? `<p>📑 월 정기 계약 ${mk.length}건에 프로젝트를 만들지 않은 달이 있습니다 (${sum(mk, a => a.miss.length)}개월). <button class="btn xs pri" type="button" data-ctmake>확인하고 만들기</button></p>` : ''}</div>` : '';
  v.innerHTML = `<div class="filters"><button class="btn sm pri" type="button" data-ctnew>+ 계약 추가</button><span class="dim" style="font-size:.8rem">대표·재무만 봅니다 · 월 정기 계약은 매달 프로젝트로 만들어 미수금 · 세금계산서 · 입금이 이어집니다</span>
      ${L.length ? '<button class="btn sm xls" type="button" data-xls="ct">⬇ 엑셀</button>' : ''}</div>
    <div class="cards">
      <div class="kpi"><div class="l">진행 중인 계약</div><div class="n">${live.length}건</div><div class="s">월 정기 ${monthly.length} · 한 번 ${live.length - monthly.length}</div></div>
      <div class="kpi acc"><div class="l">월 정기 매출</div><div class="n">${fmtMoney(sum(monthly, c => c.amount))}</div><div class="s">한 달 합계 · 공급가액</div></div>
      <div class="kpi"><div class="l">올해 남은 정기 매출</div><div class="n">${fmtMoney(rest)}</div><div class="s">이번 달 ~ 12월</div></div>
      <div class="kpi ${soon.length ? 'warn' : 'good'}"><div class="l">곧 끝나거나 지난 계약</div><div class="n">${soon.length}건</div><div class="s">알림 기준일 안</div></div>
    </div><div class="stack">${alertP}${form}${tbl}</div>`;
  bindContracts(v);
}
function bindContracts(v) {
  bindMoney(v);
  const re = () => renderContracts(v);
  $$('[data-ctnew]', v).forEach(b => b.onclick = () => { S.ctr.edit = 'new'; re(); window.scrollTo({ top: 0 }); });
  $$('[data-ctedit]', v).forEach(b => b.onclick = () => { S.ctr.edit = Number(b.dataset.ctedit); re(); window.scrollTo({ top: 0 }); });
  $$('[data-ctcancel]', v).forEach(b => b.onclick = () => { S.ctr.edit = null; re(); });
  $$('[data-ctshow] [data-s]', v).forEach(b => b.onclick = () => { S.ctr.show = b.dataset.s; re(); });
  $$('[data-ctp]', v).forEach(b => b.onclick = () => projectModal(Number(b.dataset.ctp)));
  $$('[data-ctmake]', v).forEach(b => b.onclick = ctMakeModal);
  $$('[data-ctfile]', v).forEach(b => b.onclick = async () => {
    const c = S.contracts.find(x => x.id === Number(b.dataset.ctfile));
    const { data, error } = await sb.storage.from(CT_BUCKET).createSignedUrl(c.file_path, 600, { download: c.file_name || true });
    if (error) { toast(errMsg(error), true); return; }
    location.href = data.signedUrl;
  });
  $$('[data-ctdel]', v).forEach(b => b.onclick = async () => {
    const c = S.contracts.find(x => x.id === Number(b.dataset.ctdel)), n = ctProjects(c).length;
    if (!confirm(`"${c.title}" 계약을 삭제할까요?${n ? `\n이 계약으로 만든 프로젝트 ${n}개는 그대로 남고 계약 연결만 풀립니다.` : ''}\n끝난 계약은 삭제 대신 상태를 "종료"로 바꾸면 기록이 남습니다.`)) return;
    await run(sb.from('contracts').delete().eq('id', c.id), '삭제했습니다.');
    if (c.file_path) await sb.storage.from(CT_BUCKET).remove([c.file_path]);
    await refresh();
  });
  const f = $('#ctForm', v);
  if (!f) { const x = $('[data-xls=ct]', v); if (x) x.onclick = exportContracts; return; }
  const kind = $('#ctKind', f), sync = () => { const m = kind.value === 'monthly'; $$('.ct-m', f).forEach(e => e.hidden = !m); $$('.ct-o', f).forEach(e => e.hidden = m); $('#ctAmtL', f).firstChild.textContent = m ? '월 금액 ' : '계약 금액 '; };
  kind.onchange = sync; sync();
  wireNewOption($('#ctClient', f), $('#ctClientNew', f));
  f.onsubmit = async e => {
    e.preventDefault();
    const d = formData(f), amt = parseNum(d.amount), file = f.file.files[0];
    if (d.end_on && d.end_on < d.start_on) { toast('끝나는 날이 시작일보다 앞입니다.', true); return; }
    if (file && file.size > 20 * 1024 * 1024) { toast('계약서 파일은 20MB까지 올릴 수 있습니다.', true); return; }
    let client_id; try { client_id = await ensureEntity('clients', $('#ctClient', f), $('#ctClientNew', f)); } catch { return; }
    const m = d.kind === 'monthly';
    const row = { client_id: client_id || null, title: d.title.trim(), kind: d.kind, work_type: nz(d.work_type), manager_id: nz(d.manager_id), start_on: d.start_on, end_on: nz(d.end_on),
      amount: amt, pay_day: m && d.pay_day ? Number(d.pay_day) : null, project_id: !m && d.project_id ? Number(d.project_id) : null, notice_days: Number(d.notice_days), auto_renew: !!d.auto_renew, memo: nz(d.memo.trim()) };
    if (d.status) row.status = d.status;
    const id = S.ctr.edit, old = id !== 'new' ? S.contracts.find(c => c.id === id) : null;
    let saved;
    try { saved = await run(id === 'new' ? sb.from('contracts').insert(row).select().single() : sb.from('contracts').update(row).eq('id', id).select().single()); } catch { return; }
    if (file) {
      const path = `${saved.id}/${rndKey()}${fileExt(file.name)}`;
      const up = await sb.storage.from(CT_BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
      if (up.error) toast('계약은 저장했지만 파일을 올리지 못했습니다: ' + errMsg(up.error), true);
      else {
        await run(sb.from('contracts').update({ file_path: path, file_name: file.name }).eq('id', saved.id));
        if (old && old.file_path) await sb.storage.from(CT_BUCKET).remove([old.file_path]);
      }
    }
    toast('저장했습니다.');
    S.ctr.edit = null; await refresh();
  };
}
function ctMakeModal() {
  const list = [];
  for (const c of (S.contracts || []).filter(c => c.kind === 'monthly')) for (const m of ctMissing(c)) list.push({ c, m });
  const body = openModal('📑 월 정기 계약 → 프로젝트 만들기', `<p class="dim" style="font-size:.86rem">달마다 프로젝트(진행 · 수주액 = 월 금액 · 입금 예정일 = 그 달 입금일)를 만듭니다. 이미 그 달 프로젝트를 손으로 만들었으면 체크를 빼세요.</p>
    <div class="tblwrap"><table class="mini"><thead><tr><th></th><th>달</th><th>프로젝트 이름</th><th>고객사</th><th class="r">수주액</th><th>입금 예정일</th></tr></thead><tbody>
    ${list.map((x, i) => `<tr><td><input type="checkbox" data-mk="${i}" checked aria-label="${esc(x.c.title)} ${x.m}"></td><td class="num">${esc(ymLabel(x.m))}</td>
      <td><input data-mkt="${i}" value="${esc(`${x.c.title} ${ymLabel(x.m)}`)}" style="width:100%"></td><td>${esc(clientName(x.c.client_id))}</td><td class="r num">${won(x.c.amount)}</td>
      <td class="num">${x.c.pay_day ? esc(ymDay(x.m, x.c.pay_day)) : '<span class="dim">—</span>'}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="foot-act"><button class="btn" type="button" data-mclose>닫기</button><button class="btn pri" type="button" id="mkGo">프로젝트 만들기</button></div>`, 'wide');
  $('[data-mclose]', body).onclick = closeModal;
  $('#mkGo', body).onclick = async () => {
    const p = list.map((x, i) => ({ x, i })).filter(({ i }) => $(`[data-mk="${i}"]`, body).checked).map(({ x, i }) => ({
      contract_id: x.c.id, ym: x.m, title: $(`[data-mkt="${i}"]`, body).value.trim(),
      ordered_on: x.c.start_on > x.m + '-01' ? x.c.start_on : x.m + '-01', due_date: ymEnd(x.m), pay_due: x.c.pay_day ? ymDay(x.m, x.c.pay_day) : null }));
    if (!p.length) { closeModal(); return; }
    let n; try { n = await run(sb.rpc('make_contract_projects', { p })); } catch { return; }
    toast(`프로젝트 ${n}개를 만들었습니다.`); closeModal(); await refresh();
  };
}
function exportContracts() {
  const rows = [['계약', '고객사', '구분', '업무', '담당자', '시작일', '끝나는 날', '지금 기간 끝', '자동 연장', '금액', '매달 입금일', '총 계약 금액', '상태', '만든 프로젝트', '메모'],
    ...(S.contracts || []).map(c => [c.title, clientName(c.client_id), c.kind === 'monthly' ? '월 정기' : '한 번', c.work_type || '', memberName(c.manager_id), c.start_on, c.end_on || '', ctEnd(c) || '', c.auto_renew ? '예' : '',
      Number(c.amount), c.pay_day || '', ctValue(c) ?? '', c.status, ctProjects(c).length, c.memo || ''])];
  saveBook([['계약', rows, { numCols: [9, 11], widths: [24, 16, 8, 12, 10, 11, 11, 11, 8, 13, 9, 14, 6, 10, 20] }]], `한길_계약_${today()}.xlsx`);
}
// 📅 자금 계획: 아직 프로젝트를 만들지 않은 앞으로의 정기 입금
function contractCashItems(from, to, vatOn) {
  const out = [];
  for (const c of S.contracts || []) {
    if (c.kind !== 'monthly' || !ctLive(c) || !(Number(c.amount) > 0)) continue;
    const have = new Set([...S.projects, ...S.trash].filter(p => p.contract_id === c.id).map(p => p.contract_ym)), e = ctEnd(c, to) || null;
    for (let m = ymOf(from), k = 0; k < 60; k++, m = ymAdd(m, 1)) {
      const d = ymDay(m, c.pay_day || 25);
      if (d > to) break;
      if (d < from || m < ymOf(c.start_on) || (e && m > ymOf(e)) || have.has(m)) continue;
      out.push({ date: d, dir: 'in', amt: Math.round(Number(c.amount) * (vatOn ? 1.1 : 1)), label: c.title, sub: `${clientName(c.client_id) || '고객사 미지정'} · 월 정기 계약 (프로젝트 만들기 전)`, src: 'ct', est: true });
    }
  }
  return out;
}

/* =========================================================
 * 🧾 경비 청구 · 결재
 * ======================================================= */
S.clm = { tab: null, form: null };
const CLM_KIND = { personal: '개인 돈 → 환급', corp_card: '법인카드' };
const clmLv = c => c.status === '승인' ? (c.kind === 'personal' && !c.reimbursed_on ? ['warn', '승인 · 환급 전'] : ['good', c.reimbursed_on ? '환급 완료' : '승인']) : c.status === '반려' ? ['bad', '반려'] : ['', '결재 대기'];
const myClaims = () => (S.claims || []).filter(c => c.claimant === S.user.id);
function claimCounts() {
  if (S.planOff || !S.member) return 0;
  return isFin() ? (S.claims || []).filter(c => c.status === '대기').length : myClaims().filter(c => c.status === '반려').length;
}
function renderClaims(v) {
  if (S.planOff) { v.innerHTML = `<div class="empty">${esc(NEED_10)}</div>`; return; }
  const X = S.clm, fin = isFin(), all = S.claims || [];
  const tabs = fin ? [['todo', '결재할 것', all.filter(c => c.status === '대기').length], ['pay', '환급할 것', all.filter(c => c.status === '승인' && c.kind === 'personal' && !c.reimbursed_on).length], ['all', '전체', all.length], ['mine', '내 청구', myClaims().length]]
    : [['mine', '내 청구', myClaims().length]];
  if (!tabs.some(t => t[0] === X.tab)) X.tab = fin && tabs[0][2] ? 'todo' : fin ? 'all' : 'mine';
  const list = (X.tab === 'todo' ? all.filter(c => c.status === '대기') : X.tab === 'pay' ? all.filter(c => c.status === '승인' && c.kind === 'personal' && !c.reimbursed_on) : X.tab === 'mine' ? myClaims() : all)
    .sort((a, b) => b.spent_on.localeCompare(a.spent_on) || b.id - a.id);
  const E = X.form && X.form !== 'new' ? all.find(c => c.id === X.form) : null;
  const mine = myClaims(), wait = mine.filter(c => c.status === '대기'), rej = mine.filter(c => c.status === '반려'), owed = mine.filter(c => c.status === '승인' && c.kind === 'personal' && !c.reimbursed_on);
  const form = X.form ? `<div class="panel"><h3>${E ? '청구 고치기' : '경비 청구'} <span class="dim">영수증 금액 그대로(부가세 포함) · 사진을 찍어 올려도 됩니다</span></h3>
    ${E && E.status === '반려' ? `<p class="imp-msgs bad">반려 사유: ${esc(E.reject_reason)} — 고쳐서 저장하면 다시 결재 대기로 갑니다.</p>` : ''}
    <form class="addrow acc-form" id="clmForm" autocomplete="off">
      <label class="fld"><span>어떻게 냈나요</span><select name="kind">${opts(Object.entries(CLM_KIND), E ? E.kind : 'personal')}</select></label>
      <label class="fld"><span>쓴 날</span><input type="date" name="spent_on" required max="${today()}" value="${esc(E ? E.spent_on : today())}"></label>
      <label class="fld"><span>금액 <span class="dim">(영수증 그대로)</span></span><input name="amount" data-money inputmode="decimal" required value="${E ? won(E.amount) : ''}" placeholder="0"></label>
      <label class="fld"><span>쓴 곳</span><input name="payee" required value="${esc(E ? E.payee : '')}" placeholder="예: 카카오T · 다이소"></label>
      <label class="fld"><span>무엇에 썼나요</span><input name="purpose" required value="${esc(E ? E.purpose : '')}" placeholder="예: 고객 미팅 이동"></label>
      <label class="fld"><span>프로젝트 <span class="dim">(관련 있으면)</span></span><select name="project_id">${opts(S.projects.filter(p => !['완료', '취소'].includes(p.status) || (E && E.project_id === p.id)).map(p => [p.id, `${p.title} · ${clientName(p.client_id) || ''}`]), E ? E.project_id : '', '— 없음 —')}</select></label>
      <label class="fld"><span>영수증 ${E && E.receipt_path ? '<span class="dim">(새로 올리면 바뀜)</span>' : ''}</span><input type="file" name="file" accept="image/*,.pdf"></label>
      <div class="row gap"><button class="btn" type="button" data-clmcancel>취소</button><button class="btn pri" type="submit">${E ? (E.status === '반려' ? '고쳐서 다시 올리기' : '수정 저장') : '청구하기'}</button></div>
    </form></div>` : '';
  const row = c => {
    const [lv, lt] = clmLv(c), me = c.claimant === S.user.id, canEdit = me && c.status !== '승인';
    return `<tr data-clm="${c.id}"><td class="num">${esc(c.spent_on)}</td>${fin ? `<td>${esc(memberName(c.claimant))}</td>` : ''}
      <td><b>${esc(c.payee)}</b><div class="dim" style="font-size:.8rem">${esc(c.purpose)}${c.project_id ? ' · ' + esc((S.projects.find(p => p.id === c.project_id) || {}).title || '') : ''}</div></td>
      <td class="dim" style="font-size:.82rem">${CLM_KIND[c.kind]}</td><td class="r num"><b>${won(c.amount)}</b></td>
      <td>${lvBadge2(lv, lt)}${c.status === '반려' ? `<div class="neg" style="font-size:.78rem">${esc(c.reject_reason)}</div>` : ''}${c.status === '승인' && c.account_id ? `<div class="dim" style="font-size:.76rem">${esc(acctOf(c.account_id).name)}${c.reimbursed_on ? ' · 환급 ' + esc(fmtDate(c.reimbursed_on)) : ''}</div>` : ''}</td>
      <td>${c.receipt_path ? `<button class="lnk" type="button" data-rcpt="${c.id}">🧾 보기</button>` : '<span class="dim">없음</span>'}</td>
      <td class="r nowrap">${fin && c.status === '대기' ? `<button class="btn xs pri" type="button" data-clmok="${c.id}">승인</button> <button class="btn xs" type="button" data-clmno="${c.id}">반려</button> ` : ''}
        ${fin && c.status === '승인' && c.kind === 'personal' && !c.reimbursed_on ? `<button class="btn xs pri" type="button" data-clmpay="${c.id}">환급 완료</button> ` : ''}
        ${canEdit ? `<button class="btn xs" type="button" data-clmedit="${c.id}">고치기</button> ` : ''}
        ${canEdit || (fin && c.status !== '승인') ? `<button class="btn xs danger" type="button" data-clmdel="${c.id}">삭제</button>` : ''}</td></tr>`;
  };
  const tbl = list.length ? `<div class="tblwrap"><table id="clmTbl"><thead><tr><th>쓴 날</th>${fin ? '<th>청구한 사람</th>' : ''}<th>쓴 곳 · 용도</th><th>낸 방법</th><th class="r">금액</th><th>상태</th><th>영수증</th><th></th></tr></thead>
    <tbody>${list.map(row).join('')}</tbody><tfoot><tr><td colspan="${fin ? 4 : 3}">${list.length}건</td><td class="r num">${won(sum(list, c => c.amount))}</td><td colspan="3"></td></tr></tfoot></table></div>`
    : `<div class="empty">${X.tab === 'todo' ? '결재할 청구가 없습니다.' : X.tab === 'pay' ? '환급할 것이 없습니다.' : '아직 청구한 경비가 없습니다. 업무로 쓴 돈은 영수증과 함께 청구하세요.'}</div>`;
  v.innerHTML = `<div class="filters"><button class="btn sm pri" type="button" data-clmnew>+ 경비 청구</button>
      <span class="dim" style="font-size:.8rem">${fin ? '직원이 올린 청구를 승인하면 📒 회계 경비로 기록됩니다 · 개인 돈은 환급까지' : '업무로 쓴 돈을 영수증과 함께 올리면 대표·재무가 확인 후 환급해 줍니다'}</span>
      ${fin && all.length ? '<button class="btn sm xls" type="button" data-xls="clm">⬇ 엑셀</button>' : ''}</div>
    <div class="cards">
      <div class="kpi"><div class="l">내 결재 대기</div><div class="n">${wait.length}건</div><div class="s">${fmtMoney(sum(wait, c => c.amount))}</div></div>
      <div class="kpi ${rej.length ? 'bad' : ''}"><div class="l">반려 (고쳐서 다시)</div><div class="n">${rej.length}건</div><div class="s">${rej.length ? '사유를 확인해 주세요' : '없음'}</div></div>
      <div class="kpi ${owed.length ? 'warn' : ''}"><div class="l">받을 환급금</div><div class="n">${fmtMoney(sum(owed, c => c.amount))}</div><div class="s">승인됐고 아직 안 받은 것 ${owed.length}건</div></div>
      ${fin ? `<div class="kpi ${tabs[0][2] ? 'warn' : 'good'}"><div class="l">결재할 것 (전체)</div><div class="n">${tabs[0][2]}건</div><div class="s">환급할 것 ${tabs[1][2]}건 · ${fmtMoney(sum(all.filter(c => c.status === '승인' && c.kind === 'personal' && !c.reimbursed_on), c => c.amount))}</div></div>` : ''}
    </div>
    <div class="stack">${form}<div class="panel">${tabs.length > 1 ? `<div class="seg inline" data-clmtab style="margin-bottom:10px">${tabs.map(([k, l, n]) => `<button type="button" data-t="${k}" class="${X.tab === k ? 'on' : ''}">${l} ${n}</button>`).join('')}</div>` : ''}${tbl}</div></div>`;
  bindClaims(v);
}
function bindClaims(v) {
  bindMoney(v);
  const re = () => renderClaims(v), C = id => S.claims.find(c => c.id === Number(id));
  $$('[data-clmnew]', v).forEach(b => b.onclick = () => { S.clm.form = 'new'; re(); window.scrollTo({ top: 0 }); });
  $$('[data-clmedit]', v).forEach(b => b.onclick = () => { S.clm.form = Number(b.dataset.clmedit); re(); window.scrollTo({ top: 0 }); });
  $$('[data-clmcancel]', v).forEach(b => b.onclick = () => { S.clm.form = null; re(); });
  $$('[data-clmtab] [data-t]', v).forEach(b => b.onclick = () => { S.clm.tab = b.dataset.t; re(); });
  $$('[data-rcpt]', v).forEach(b => b.onclick = () => openReceipt(C(b.dataset.rcpt)));
  $$('[data-clmok]', v).forEach(b => b.onclick = () => approveModal(C(b.dataset.clmok)));
  $$('[data-clmno]', v).forEach(b => b.onclick = async () => {
    const r = prompt('반려 사유를 적어 주세요 (청구한 사람에게 보입니다)');
    if (r == null) return; if (!r.trim()) { toast('반려 사유가 필요합니다.', true); return; }
    await run(sb.from('expense_claims').update({ status: '반려', reject_reason: r.trim() }).eq('id', Number(b.dataset.clmno)), '반려했습니다.');
    await refresh();
  });
  $$('[data-clmpay]', v).forEach(b => b.onclick = async () => {
    const c = C(b.dataset.clmpay), d = prompt(`${memberName(c.claimant)}님에게 ${won(c.amount)}원 환급한 날`, today());
    if (d == null) return; if (!/^\d{4}-\d{2}-\d{2}$/.test(d.trim())) { toast('날짜는 2026-12-06 처럼 적어 주세요.', true); return; }
    await run(sb.from('expense_claims').update({ reimbursed_on: d.trim() }).eq('id', c.id), '환급 완료로 표시했습니다.');
    await refresh();
  });
  $$('[data-clmdel]', v).forEach(b => b.onclick = async () => {
    const c = C(b.dataset.clmdel);
    if (!confirm(`${c.payee} ${won(c.amount)}원 청구를 삭제할까요?`)) return;
    await run(sb.from('expense_claims').delete().eq('id', c.id), '삭제했습니다.');
    if (c.receipt_path) await sb.storage.from(RC_BUCKET).remove([c.receipt_path]);
    await refresh();
  });
  const x = $('[data-xls=clm]', v); if (x) x.onclick = exportClaims;
  const f = $('#clmForm', v);
  if (f) f.onsubmit = async e => {
    e.preventDefault();
    const d = formData(f), amt = parseNum(d.amount), file = f.file.files[0];
    if (!(amt > 0)) { toast('금액을 넣어 주세요.', true); return; }
    if (file && file.size > 10 * 1024 * 1024) { toast('영수증 파일은 10MB까지 올릴 수 있습니다.', true); return; }
    const row = { kind: d.kind, spent_on: d.spent_on, amount: amt, payee: d.payee.trim(), purpose: d.purpose.trim(), project_id: d.project_id ? Number(d.project_id) : null };
    const id = S.clm.form, old = id !== 'new' ? C(id) : null;
    const btn = f.querySelector('[type=submit]'); btn.disabled = true;
    let saved;
    try { saved = await run(id === 'new' ? sb.from('expense_claims').insert(row).select().single() : sb.from('expense_claims').update(row).eq('id', id).select().single()); } catch { btn.disabled = false; return; }
    if (file) {
      const path = `${S.user.id}/${saved.id}/${rndKey()}${fileExt(file.name)}`;
      const up = await sb.storage.from(RC_BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
      if (up.error) toast('청구는 저장했지만 영수증을 올리지 못했습니다: ' + errMsg(up.error), true);
      else {
        await run(sb.from('expense_claims').update({ receipt_path: path, receipt_name: file.name }).eq('id', saved.id));
        if (old && old.receipt_path) await sb.storage.from(RC_BUCKET).remove([old.receipt_path]);
      }
    }
    toast(old && old.status === '반려' ? '다시 결재 대기로 올렸습니다.' : '청구했습니다.');
    S.clm.form = null; await refresh();
  };
}
async function openReceipt(c) {
  const { data, error } = await sb.storage.from(RC_BUCKET).createSignedUrl(c.receipt_path, 600);
  if (error) { toast(errMsg(error), true); return; }
  const img = /\.(jpe?g|png|gif|webp|heic)$/i.test(c.receipt_path);
  const body = openModal(`🧾 ${c.payee} · ${won(c.amount)}원`, `${img ? `<img src="${esc(data.signedUrl)}" alt="영수증" class="rcpt-img">` : `<p><a class="btn" href="${esc(data.signedUrl)}" target="_blank" rel="noopener">📕 ${esc(c.receipt_name || '영수증 파일')} 열기</a></p>`}
    <div class="foot-act"><button class="btn" type="button" data-mclose>닫기</button></div>`, img ? 'wide' : 'sm');
  $('[data-mclose]', body).onclick = closeModal;
}
function approveModal(c) {
  const guess = (typeof kwAcct === 'function' && kwAcct(`${c.payee} ${c.purpose}`)) || null;
  const last = S.claims.filter(x => x.status === '승인' && x.account_id && x.payee.trim() === c.payee.trim()).sort((a, b) => b.id - a.id)[0];
  const acc = last ? last.account_id : guess ? guess.id : '';
  const supply = a => a && acctVat(Number(a)) ? Math.round(Number(c.amount) / 1.1) : Number(c.amount);
  const body = openModal('🧾 경비 승인', `<p><b>${esc(memberName(c.claimant))}</b> · ${esc(c.spent_on)} · ${esc(c.payee)} · ${esc(c.purpose)} · <b>${won(c.amount)}원</b> <span class="dim">(${CLM_KIND[c.kind]})</span>
      ${c.receipt_path ? ` <button class="lnk" type="button" id="apRc">🧾 영수증 보기</button>` : ' <span class="warnc">영수증 없음</span>'}</p>
    <form class="addrow acc-form" id="apForm" autocomplete="off">
      <label class="fld"><span>계정과목</span><select name="account_id" required>${acctOptions(acc, false)}</select></label>
      <label class="fld"><span>장부 금액 <span class="vat">공급가액</span></span><input name="amount" data-money inputmode="decimal" required value="${won(supply(acc))}"></label>
      <label class="fld"><span>프로젝트</span><select name="project_id">${opts(S.projects.map(p => [p.id, `${p.title} · ${clientName(p.client_id) || ''}`]), c.project_id || '', '— 회사 공통 —')}</select></label>
      <label class="fld"><span>메모</span><input name="memo" value="${esc(c.purpose)}"></label>
      <div class="row gap"><button class="btn" type="button" data-mclose>취소</button><button class="btn pri" type="submit">승인 · 경비 기록</button></div>
    </form><p class="note">영수증 금액에 부가세가 들어 있으면 공급가액(÷1.1)으로 기록합니다. 급여 · 경조사비 · 보험 · 세금처럼 부가세가 없는 과목은 그대로입니다.${c.kind === 'corp_card' ? ' 법인카드 이용내역을 🏦 거래내역 올리기로 올리면 이 경비와 연결되어 두 번 기록되지 않습니다.' : ' 승인 후 "환급할 것"에서 돈을 보낸 날을 표시하세요.'}</p>`, 'wide');
  bindMoney(body);
  $$('[data-mclose]', body).forEach(b => b.onclick = closeModal);
  if ($('#apRc', body)) $('#apRc', body).onclick = () => openReceipt(c);
  const f = $('#apForm', body), amtIn = f.amount;
  f.account_id.onchange = () => { amtIn.value = won(supply(f.account_id.value)); };
  f.onsubmit = async e => {
    e.preventDefault();
    const d = formData(f), amt = parseNum(d.amount);
    if (!(amt > 0)) { toast('금액을 넣어 주세요.', true); return; }
    try { await run(sb.rpc('approve_expense_claim', { p_id: c.id, p_account_id: Number(d.account_id), p_amount: amt, p_project_id: d.project_id ? Number(d.project_id) : null, p_memo: d.memo }), '승인하고 경비로 기록했습니다.'); } catch { return; }
    closeModal(); await refresh();
  };
}
function exportClaims() {
  const rows = [['쓴 날', '청구한 사람', '쓴 곳', '용도', '낸 방법', '금액 (영수증)', '상태', '계정과목', '장부 금액', '환급일', '반려 사유', '결재자', '결재 시각'],
    ...(S.claims || []).map(c => { const e = S.exps.find(x => x.id === c.expense_id); return [c.spent_on, memberName(c.claimant), c.payee, c.purpose, CLM_KIND[c.kind], Number(c.amount), clmLv(c)[1],
      c.account_id ? acctOf(c.account_id).name : '', e ? Number(e.amount) : '', c.reimbursed_on || '', c.reject_reason || '', memberName(c.reviewer), c.reviewed_at ? c.reviewed_at.slice(0, 16).replace('T', ' ') : '']; })];
  saveBook([['경비 청구', rows, { numCols: [5, 8], widths: [11, 10, 16, 22, 13, 13, 12, 12, 12, 11, 16, 10, 16] }]], `한길_경비청구_${today()}.xlsx`);
}
