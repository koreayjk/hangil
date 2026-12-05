/* 한길 관리 — 📥 엑셀 올리기
 * 양식(templates/hangil-import-template.xlsx)을 읽어 검사 → 미리보기 → DB 함수 import_projects 한 번으로 등록
 * (전부 들어가거나 전부 안 들어감) → 참고자료 시트의 파일은 그 뒤에 프로젝트 폴더로 올림.
 * 칸 이름을 바꾸면 templates/make_template.py 도 같이 바꿔야 합니다.
 */
'use strict';

const XLSX_SRC = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
const TEMPLATE_URL = 'templates/hangil-import-template.xlsx';
// [칸 이름(공백·* 빼고), 필드, 종류, 필수]
const IMPORT_SHEETS = {
  프로젝트: [['프로젝트번호', 'key', 'key', 1], ['프로젝트명', 'title', 'text', 1], ['고객사', 'client'], ['고객담당자', 'client_contact_name'],
    ['고객연락처', 'client_contact_phone'], ['작업유형', 'work_type'], ['내부담당자', 'manager'], ['상태', 'status', 'status'],
    ['수주일', 'ordered_on', 'date', 1], ['시작일', 'start_date', 'date'], ['마감일', 'due_date', 'date'], ['완료일', 'done_on', 'date'],
    ['보류사유', 'hold_reason'], ['수주액', 'amount', 'money'], ['통화', 'currency', 'currency'], ['메모', 'memo']],
  입금: [['프로젝트번호', 'project_key', 'key', 1], ['구분', 'kind', 'paykind', 1], ['입금일', 'paid_on', 'date', 1], ['금액', 'amount', 'pos', 1],
    ['입금방법', 'method'], ['메모', 'memo']],
  외주: [['외주번호', 'key', 'key', 1], ['프로젝트번호', 'project_key', 'key', 1], ['외주업체', 'vendor', 'text', 1], ['업체담당자', 'vendor_contact_name'],
    ['업체연락처', 'vendor_contact_phone'], ['작업내용', 'task'], ['외주마감일', 'due_date', 'date'], ['외주비', 'cost', 'money'], ['메모', 'memo']],
  외주지급: [['외주번호', 'out_key', 'key', 1], ['지급일', 'paid_on', 'date', 1], ['금액', 'amount', 'pos', 1], ['지급방법', 'method'], ['메모', 'memo']],
  참고자료: [['프로젝트번호', 'project_key', 'key', 1], ['종류', 'kind', 'refkind'], ['주소또는파일이름', 'target', 'text', 1], ['제목', 'title'], ['메모', 'memo']]
};
const IMP = { wb: null, wbName: '', files: [], plan: null, allowDup: false, result: null, busy: false };

let xlsxLoading = null;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve();
  return xlsxLoading || (xlsxLoading = new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = XLSX_SRC;
    s.onload = ok; s.onerror = () => { xlsxLoading = null; no(new Error('엑셀 읽기 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.')); };
    document.head.appendChild(s);
  }));
}

/* ---------- 칸 값 바꾸기 ---------- */
const normHead = h => String(h ?? '').replace(/[*\s]/g, '');
const lc = s => String(s ?? '').trim().toLowerCase();
function cellDate(v) {
  if (v === '' || v == null) return null;
  let y, m, d;
  if (typeof v === 'number') { const c = XLSX.SSF.parse_date_code(v); if (!c) return undefined; ({ y, m, d } = c); }
  else {
    const t = String(v).trim(), r = /^(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})\s*일?\.?$/.exec(t);
    if (!r) return undefined; [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d || y < 1990 || y > 2100) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function cellMoney(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  const t = String(v).replace(/[,\s원₩]|KRW/gi, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
}
function convert(kind, v) {
  const s = String(v ?? '').trim();
  switch (kind) {
    case 'date': return cellDate(v);
    case 'money': { const n = cellMoney(v); return n === undefined || (n !== null && n < 0) ? undefined : n; }
    case 'pos': { const n = cellMoney(v); return n == null ? n : n > 0 ? n : undefined; }
    case 'status': return !s ? null : STATUSES.includes(s) ? s : undefined;
    case 'paykind': return !s ? null : PAY_KINDS.includes(s) ? s : undefined;
    case 'currency': { const c = s.toUpperCase(); return !s ? null : c === '원' ? 'KRW' : CURRENCIES.includes(c) ? c : undefined; }
    case 'refkind': return !s ? null : s === '링크' || s === '파일' ? s : undefined;
    default: return s || null;
  }
}
const KIND_HINT = { date: '날짜(2025-10-21)', money: '0 이상 숫자', pos: '0보다 큰 숫자', status: STATUSES.join('/'), paykind: PAY_KINDS.join('/'), currency: CURRENCIES.join('/'), refkind: '링크/파일' };

/* ---------- 엑셀 → 검사 결과 ---------- */
function readSheets(wb) {
  const out = {}, errors = [];
  for (const [sname, spec] of Object.entries(IMPORT_SHEETS)) {
    const ws = wb.Sheets[sname];
    out[sname] = [];
    if (!ws || !ws['!ref']) { if (sname === '프로젝트') errors.push({ s: sname, m: '"프로젝트" 시트가 없습니다. 한길 양식을 내려받아 작성해 주세요.' }); continue; }
    const base = XLSX.utils.decode_range(ws['!ref']).s.r + 1;   // 엑셀 줄 번호
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true });
    if (!rows.length) continue;
    const heads = rows[0].map(normHead), idx = {};
    for (const [h, field, , req] of spec) {
      const i = heads.indexOf(h);
      if (i < 0) { if (req) errors.push({ s: sname, m: `"${h}" 칸이 없습니다. 칸 이름을 바꾸지 말아 주세요.` }); continue; }
      idx[field] = i;
    }
    rows.slice(1).forEach((arr, i) => {
      const row = { _r: base + 1 + i, _s: sname }, bad = [];
      if (arr.every(c => String(c ?? '').trim() === '')) return;
      for (const [h, field, kind = 'text', req] of spec) {
        if (idx[field] == null) { row[field] = null; continue; }
        const raw = arr[idx[field]], val = convert(kind, raw);
        if (val === undefined) bad.push(`${h}: "${String(raw).trim()}" → ${KIND_HINT[kind]}로 적어 주세요`);
        else if (val == null && req) bad.push(`${h} 칸이 비었습니다`);
        row[field] = val ?? null;
      }
      if (['key', 'project_key', 'out_key'].some(f => String(row[f] || '').startsWith('예시'))) return;  // 예시 줄은 건너뜀
      row._bad = bad; out[sname].push(row);
    });
  }
  return { sheets: out, errors };
}

function buildPlan() {
  const { sheets, errors } = readSheets(IMP.wb);
  const warns = [], infos = [];
  const err = (row, m) => errors.push({ s: row._s, r: row._r, m });
  Object.values(sheets).flat().forEach(r => r._bad.forEach(m => err(r, m)));

  // 프로젝트
  const pk = {}, existing = new Set([...S.projects, ...S.trash].map(p => lc(clientName(p.client_id)) + '|' + lc(p.title)));
  const approved = S.members.filter(m => m.status === 'approved');
  for (const r of sheets.프로젝트) {
    if (r.key && pk[r.key]) { err(r, `프로젝트번호 ${r.key}가 ${pk[r.key]._r}번째 줄과 겹칩니다`); continue; }
    if (r.key) pk[r.key] = r;
    r._dup = existing.has(lc(r.client) + '|' + lc(r.title));
    if (r.manager) {
      const m = approved.filter(x => lc(x.name) === lc(r.manager));
      if (m.length === 1) r.manager_id = m[0].id;
      else warns.push({ s: r._s, r: r._r, m: `내부 담당자 "${r.manager}"${m.length ? '와 이름이 같은 직원이 여러 명이라' : '를 직원 목록에서 찾지 못해'} 담당자 없이 등록합니다` });
    }
  }
  const dups = sheets.프로젝트.filter(r => r._dup);
  if (dups.length) warns.push({ s: '프로젝트', m: `이미 있는 프로젝트(같은 고객사·프로젝트명) ${dups.length}건: ${dups.map(r => r.title).slice(0, 5).join(', ')}${dups.length > 5 ? ' …' : ''} — ${IMP.allowDup ? '그대로 한 번 더 추가합니다' : '건너뜁니다 (입금·외주·자료도 함께)'}` });
  const keep = r => r.key && pk[r.key] === r && (IMP.allowDup || !r._dup);
  const projects = sheets.프로젝트.filter(keep);
  const live = new Set(projects.map(r => r.key));
  // 다른 시트의 줄이 가리키는 번호 확인. 없는 번호면 오류, 건너뛴(중복) 프로젝트에 딸린 줄이면 조용히 뺌
  const linkedP = r => {
    if (!r.project_key) return false;
    if (!pk[r.project_key]) { err(r, `프로젝트번호 ${r.project_key}가 프로젝트 시트에 없습니다`); return false; }
    return live.has(r.project_key);
  };
  const payments = sheets.입금.filter(linkedP);
  // 외주
  const ok = {}, outs = [];
  for (const r of sheets.외주) {
    if (r.key && ok[r.key]) { err(r, `외주번호 ${r.key}가 ${ok[r.key]._r}번째 줄과 겹칩니다`); continue; }
    if (r.key) ok[r.key] = r;
    if (linkedP(r)) outs.push(r);
  }
  const liveOut = new Set(outs.map(r => r.key));
  const opays = sheets.외주지급.filter(r => {
    if (!r.out_key) return false;
    if (!ok[r.out_key]) { err(r, `외주번호 ${r.out_key}가 외주 시트에 없습니다`); return false; }
    return liveOut.has(r.out_key);
  });
  // 참고자료
  const fileMap = new Map(IMP.files.map(f => [f.name.normalize('NFC').toLowerCase(), f]));
  const usedFiles = new Set(), links = [], files = [];
  for (const r of sheets.참고자료) {
    if (!linkedP(r) || !r.target) continue;
    const kind = r.kind || (/^(https?:\/\/|www\.)/i.test(r.target) ? '링크' : '파일');
    if (kind === '링크') {
      const url = normUrl(r.target);
      if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(url)) { err(r, `"${r.target}"는 올바른 주소가 아닙니다`); continue; }
      links.push({ ...r, url });
    } else {
      const f = fileMap.get(r.target.normalize('NFC').toLowerCase());
      if (!f) { warns.push({ s: r._s, r: r._r, m: `파일 "${r.target}"을 선택하지 않아 건너뜁니다` }); continue; }
      if (f.size > MAX_FILE) { warns.push({ s: r._s, r: r._r, m: `파일 "${r.target}"이 20MB를 넘어 건너뜁니다` }); continue; }
      usedFiles.add(f); files.push({ ...r, file: f });
    }
  }
  const unused = IMP.files.filter(f => !usedFiles.has(f));
  if (unused.length) infos.push(`참고자료 시트에 이름이 없는 파일 ${unused.length}개는 올리지 않습니다: ${unused.map(f => f.name).slice(0, 4).join(', ')}${unused.length > 4 ? ' …' : ''}`);
  // 새로 생길 고객사·업체
  const haveC = new Set(S.clients.map(c => lc(c.name))), haveV = new Set(S.vendors.map(v => lc(v.name)));
  const newC = [...new Set(projects.map(r => r.client).filter(c => c && !haveC.has(lc(c))).map(c => c.trim()))];
  const newV = [...new Set(outs.map(r => r.vendor).filter(v => v && !haveV.has(lc(v))).map(v => v.trim()))];
  if (newC.length) infos.push(`새 고객사 ${newC.length}곳을 만듭니다: ${newC.slice(0, 6).join(', ')}${newC.length > 6 ? ' …' : ''}`);
  if (newV.length) infos.push(`새 외주업체 ${newV.length}곳을 만듭니다: ${newV.slice(0, 6).join(', ')}${newV.length > 6 ? ' …' : ''}`);
  const order = Object.keys(IMPORT_SHEETS);   // 시트 순서 → 줄 순서
  errors.sort((a, b) => order.indexOf(a.s) - order.indexOf(b.s) || (a.r || 0) - (b.r || 0));
  return { projects, payments, outs, opays, links, files, errors, warns, infos, dupCount: dups.length };
}

/* ---------- 화면 ---------- */
function renderImport(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다. (금액이 함께 들어가기 때문입니다)</div>'; return; }
  const P = IMP.plan;
  v.innerHTML = `<div class="stack">
    <div class="panel imp-steps">
      <div class="imp-step"><b>1</b><div><h3>양식 내려받기</h3><p class="dim">시트: 프로젝트 · 입금 · 외주 · 외주지급 · 참고자료. 첫 시트 "작성 안내"에 쓰는 법이 있습니다.</p>
        <a class="btn" href="${TEMPLATE_URL}" download="한길_엑셀올리기_양식.xlsx">⬇ 양식 내려받기 (.xlsx)</a></div></div>
      <div class="imp-step"><b>2</b><div><h3>작성한 엑셀 + 첨부 파일 선택</h3>
        <p class="dim">참고자료 시트에 "파일"로 적은 파일들을 함께 선택하면 그 프로젝트에 첨부됩니다. (파일당 20MB)</p>
        <div class="imp-pick" id="impDrop">
          <label class="fld"><span>엑셀 파일 *</span><input type="file" id="impXlsx" accept=".xlsx,.xls"></label>
          <label class="fld"><span>첨부 파일 <span class="dim">(여러 개 가능)</span></span><input type="file" id="impFiles" multiple></label>
        </div>
        <p class="note">${IMP.wbName ? `📊 <b>${esc(IMP.wbName)}</b>` : '엑셀 파일을 이 칸에 끌어다 놓아도 됩니다.'}${IMP.files.length ? ` · 📎 첨부 ${IMP.files.length}개` : ''}</p></div></div>
    </div>
    ${IMP.result ? resultHTML() : P ? previewHTML(P) : ''}
    <div class="panel"><h3>💾 현재 데이터 전체 내려받기 <span class="dim">백업용 · 위 양식과 칸이 같아 그대로 다시 올릴 수 있음</span></h3>
      <p class="dim" style="font-size:.86rem;margin-bottom:10px">프로젝트 · 입금 · 외주 · 외주지급 · 참고자료(링크와 파일 이름)를 한 파일로 받습니다. 첨부 파일 자체와 휴지통 프로젝트는 빠집니다.</p>
      <button class="btn" type="button" data-xls="backup">⬇ 전체 백업 (.xlsx)</button></div>
  </div>`;
  bindImport(v);
  $('[data-xls=backup]', v).onclick = exportBackup;
}
function previewHTML(P) {
  const F = n => fmtMoney(n, 'KRW');
  const byP = k => ({
    paid: sum(P.payments.filter(x => x.project_key === k), x => x.kind === '환불' ? -x.amount : x.amount),
    cost: sum(P.outs.filter(x => x.project_key === k), x => x.cost),
    refs: P.links.filter(x => x.project_key === k).length + P.files.filter(x => x.project_key === k).length
  });
  const list = (arr, cls) => arr.length ? `<ul class="imp-msgs ${cls}">${arr.slice(0, 30).map(e => `<li>${e.s ? `<b>${esc(e.s)}${e.r ? ` ${e.r}줄` : ''}</b> ` : ''}${esc(e.m || e)}</li>`).join('')}${arr.length > 30 ? `<li>… 외 ${arr.length - 30}건</li>` : ''}</ul>` : '';
  const can = !P.errors.length && P.projects.length && !IMP.busy;
  return `<div class="panel"><h3>3. 미리보기 <span class="dim">아직 저장되지 않았습니다</span></h3>
    <div class="chips">
      <div class="chip"><b>${P.projects.length}건</b>프로젝트</div>
      <div class="chip"><b>${P.payments.length}건</b>입금</div>
      <div class="chip"><b>${P.outs.length}건</b>외주</div>
      <div class="chip"><b>${P.opays.length}건</b>외주 지급</div>
      <div class="chip"><b>${P.links.length + P.files.length}개</b>참고 자료 (파일 ${P.files.length})</div>
      ${P.errors.length ? `<div class="chip bad"><b>${P.errors.length}건</b>고칠 곳</div>` : '<div class="chip good"><b>OK</b>오류 없음</div>'}
    </div>
    ${P.errors.length ? `<p class="neg" style="font-weight:700;margin:6px 0">아래를 엑셀에서 고친 뒤 파일을 다시 선택해 주세요. 하나라도 남아 있으면 올리지 않습니다.</p>${list(P.errors, 'bad')}` : ''}
    ${list(P.warns, 'warn')}${list(P.infos.map(m => ({ m })), '')}
    ${P.dupCount ? `<label class="imp-dup"><input type="checkbox" id="impDup" ${IMP.allowDup ? 'checked' : ''}> 이미 있는 프로젝트도 한 번 더 추가</label>` : ''}
    ${P.projects.length ? `<div class="tblwrap" style="margin-top:10px"><table><thead><tr><th>번호</th><th>프로젝트 · 고객사</th><th>상태</th><th>수주일</th><th class="r">수주액</th><th class="r">입금</th><th class="r">미수금</th><th class="r">외주비</th><th class="r">마진</th><th class="r">자료</th></tr></thead><tbody>
      ${P.projects.map(r => { const x = byP(r.key), a = r.amount || 0, cur = r.currency || 'KRW', M = n => fmtMoney(n, cur); return `<tr>
        <td class="num dim">${esc(r.key)}</td><td class="pt"><b>${esc(r.title)}</b><span>${esc(r.client || '고객사 없음')}${r._dup ? ' · <span class="warnc">중복</span>' : ''}</span></td>
        <td><span class="badge st-${esc(r.status || '완료')}">${esc(r.status || '완료')}</span></td><td class="num">${fmtDate(r.ordered_on)}</td>
        <td class="r num">${M(a)}</td><td class="r num">${M(x.paid)}</td><td class="r num ${a - x.paid > 0 ? 'warnc' : ''}">${M(a - x.paid)}</td>
        <td class="r num">${M(x.cost)}</td><td class="r num ${a - x.cost < 0 ? 'neg' : ''}">${M(a - x.cost)}</td><td class="r num">${x.refs || '<span class="dim">—</span>'}</td></tr>`; }).join('')}
    </tbody><tfoot><tr><td colspan="4">합계 ${P.projects.length}건 <span class="dim">(KRW 기준)</span></td>
      <td class="r num">${F(sum(P.projects.filter(r => (r.currency || 'KRW') === 'KRW'), r => r.amount))}</td><td colspan="5"></td></tr></tfoot></table></div>` : ''}
    <div class="foot-act" style="margin-top:14px"><span class="dim" id="impProg">${IMP.busy ? '올리는 중…' : ''}</span>
      <button class="btn pri" type="button" id="impGo" ${can ? '' : 'disabled'}>${IMP.busy ? '올리는 중…' : (P.projects.length ? `⬆ ${P.projects.length}건 올리기` : '올릴 새 프로젝트 없음')}</button></div>
  </div>`;
}
function resultHTML() {
  const R = IMP.result;
  return `<div class="panel"><h3>✅ 올리기 완료</h3>
    <div class="chips">
      <div class="chip good"><b>${R.projects}건</b>프로젝트</div><div class="chip"><b>${R.payments}건</b>입금</div>
      <div class="chip"><b>${R.outs}건</b>외주</div><div class="chip"><b>${R.opays}건</b>외주 지급</div>
      <div class="chip"><b>${R.links + R.filesOk}개</b>참고 자료</div>
      ${R.clients ? `<div class="chip"><b>${R.clients}곳</b>새 고객사</div>` : ''}${R.vendors ? `<div class="chip"><b>${R.vendors}곳</b>새 외주업체</div>` : ''}
      ${R.filesFail.length ? `<div class="chip bad"><b>${R.filesFail.length}개</b>파일 실패</div>` : ''}
    </div>
    ${R.filesFail.length ? `<ul class="imp-msgs bad">${R.filesFail.map(x => `<li><b>${esc(x.name)}</b> ${esc(x.err)} — 프로젝트 상세의 📎 참고 자료에서 다시 올려 주세요.</li>`).join('')}</ul>` : ''}
    <p class="note">미수금·외주 미지급·마진은 리스트와 💰 매출·정산에 바로 반영되었습니다.</p>
    <div class="row gap" style="margin-top:12px"><button class="btn pri" type="button" data-impgo="list">📋 리스트에서 보기</button>
      <button class="btn" type="button" id="impAgain">다른 파일 올리기</button></div></div>`;
}
function bindImport(v) {
  const reparse = async () => {
    if (!IMP.wb) { renderImport(v); return; }
    try { IMP.plan = buildPlan(); } catch (e) { IMP.plan = null; toast('엑셀을 읽지 못했습니다: ' + (e.message || e), true); }
    renderImport(v);
  };
  const readXlsx = async f => {
    if (!f) return;
    if (!/\.xlsx?$/i.test(f.name)) { toast('엑셀 파일(.xlsx)을 선택해 주세요.', true); return; }
    try {
      await loadXLSX();
      IMP.wb = XLSX.read(await f.arrayBuffer(), { type: 'array' }); IMP.wbName = f.name; IMP.result = null;
    } catch (e) { IMP.wb = null; IMP.wbName = ''; toast('엑셀을 읽지 못했습니다: ' + (e.message || e), true); }
    reparse();
  };
  $('#impXlsx', v).onchange = e => readXlsx(e.target.files[0]);
  $('#impFiles', v).onchange = e => { IMP.files = [...e.target.files]; IMP.result = null; reparse(); };
  const drop = $('#impDrop', v);
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drop'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drop'));
  drop.addEventListener('drop', e => {
    e.preventDefault(); drop.classList.remove('drop');
    const fs = [...e.dataTransfer.files], x = fs.find(f => /\.xlsx?$/i.test(f.name)), rest = fs.filter(f => f !== x);
    if (rest.length) IMP.files = [...IMP.files, ...rest];
    if (x) readXlsx(x); else reparse();
  });
  const dup = $('#impDup', v); if (dup) dup.onchange = () => { IMP.allowDup = dup.checked; reparse(); };
  const goBtn = $('#impGo', v); if (goBtn) goBtn.onclick = () => runImport(v);
  // 지난 프로젝트는 대부분 '완료'라 기본 필터(진행 중)에선 안 보임 → 상태 전체로 보여 줌
  $$('[data-impgo]', v).forEach(b => b.onclick = () => { Object.assign(S.f, { q: '', client: '', manager: '', status: '', from: '', to: '' }); go(b.dataset.impgo); });
  const again = $('#impAgain', v); if (again) again.onclick = () => { Object.assign(IMP, { wb: null, wbName: '', files: [], plan: null, result: null, allowDup: false }); renderImport(v); };
}
async function runImport(v) {
  const P = IMP.plan; if (!P || P.errors.length || !P.projects.length || IMP.busy) return;
  if (!confirm(`프로젝트 ${P.projects.length}건과 입금 ${P.payments.length}건, 외주 ${P.outs.length}건, 외주 지급 ${P.opays.length}건, 참고 자료 ${P.links.length + P.files.length}개를 올립니다.`)) return;
  IMP.busy = true; renderImport(v);
  const pick = (r, fields) => Object.fromEntries(fields.map(f => [f, r[f] ?? null]));
  const payload = {
    projects: P.projects.map(r => pick(r, ['key', 'client', 'client_contact_name', 'client_contact_phone', 'title', 'work_type', 'manager_id', 'status', 'ordered_on', 'start_date', 'due_date', 'done_on', 'hold_reason', 'amount', 'currency', 'memo'])),
    payments: P.payments.map(r => pick(r, ['project_key', 'kind', 'paid_on', 'amount', 'method', 'memo'])),
    outsourcings: P.outs.map(r => pick(r, ['key', 'project_key', 'vendor', 'vendor_contact_name', 'vendor_contact_phone', 'task', 'due_date', 'cost', 'memo'])),
    out_payments: P.opays.map(r => pick(r, ['out_key', 'paid_on', 'amount', 'method', 'memo'])),
    links: P.links.map(r => ({ project_key: r.project_key, url: r.url, title: r.title, memo: r.memo }))
  };
  const { data, error } = await sb.rpc('import_projects', { p: payload });
  if (error) {
    IMP.busy = false; renderImport(v);
    const m = errMsg(error);
    toast(/import_projects|PGRST202|schema cache/i.test(m) ? '엑셀 올리기를 쓰려면 대표가 SQL Editor에서 supabase/04_import.sql을 한 번 실행해야 합니다.' : '올리지 못했습니다 (아무것도 저장되지 않음): ' + m, true);
    return;
  }
  // 첨부 파일: 프로젝트가 생긴 뒤 각 폴더로
  const filesFail = []; let filesOk = 0;
  for (const [i, r] of P.files.entries()) {
    const prog = $('#impProg', v); if (prog) prog.textContent = `파일 올리는 중 ${i + 1}/${P.files.length} — ${r.file.name}`;
    const e = await uploadOneRef(data.projects[r.project_key], r.file, r.title || r.file.name, r.memo);
    if (e) filesFail.push({ name: r.file.name, err: e }); else filesOk++;
  }
  IMP.result = { projects: Object.keys(data.projects).length, payments: data.payments, outs: data.outsourcing_count, opays: data.out_payments,
    links: data.links, clients: data.clients_created, vendors: data.vendors_created, filesOk, filesFail };
  IMP.busy = false; IMP.plan = null; IMP.wb = null; IMP.files = [];
  try { await loadAll(); renderChrome(); } catch (e) { toast(errMsg(e), true); }
  if (S.view === 'import') renderImport(v);
  toast(`프로젝트 ${IMP.result.projects}건을 올렸습니다.`);
}
