/* 한길 관리 — ⬇ 엑셀 내보내기 · 🕘 변경 이력 · 📄 견적서·정산서 PDF · ⚙ 설정(회사 정보)
 * app.js · import.js 다음에 불러옵니다. (loadXLSX 는 import.js 에 있음)
 * 변경 이력·회사 정보는 supabase/05_history_company.sql 이 적용돼 있어야 합니다.
 */
'use strict';

const H2P_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
const NEED_05 = '이 기능을 쓰려면 Supabase SQL Editor 에서 supabase/05_history_company.sql 을 한 번 실행해 주세요.';
const missingTable = e => e && (e.code === 'PGRST205' || e.code === '42P01' || /does not exist|schema cache/i.test(e.message || ''));

/* =========================================================
 * ⬇ 엑셀 내보내기
 * ======================================================= */
const safeName = s => String(s || '').replace(/[\\/:*?"<>|\n\r]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
// aoa: 첫 줄은 칸 이름. numCols: 숫자 서식(#,##0)을 줄 칸 번호, pctCols: 0.0
function makeSheet(aoa, { numCols = [], pctCols = [], widths } = {}) {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 1; r < aoa.length; r++) {
    for (const c of numCols) { const cell = ws[XLSX.utils.encode_cell({ r, c })]; if (cell && cell.t === 'n') cell.z = '#,##0'; }
    for (const c of pctCols) { const cell = ws[XLSX.utils.encode_cell({ r, c })]; if (cell && cell.t === 'n') cell.z = '0.0'; }
  }
  ws['!cols'] = (widths || aoa[0].map(h => Math.max(8, String(h).length * 2 + 2))).map(w => ({ wch: w }));
  return ws;
}
async function saveBook(sheets, filename) {
  try { await loadXLSX(); } catch (e) { toast(e.message, true); return; }
  const wb = XLSX.utils.book_new();
  for (const [name, aoa, opt] of sheets) XLSX.utils.book_append_sheet(wb, makeSheet(aoa, opt), name);
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  saveBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename);
  toast('엑셀 파일을 내려받았습니다.');
}
// 파일 이름이 확실히 붙도록 링크를 문서에 붙였다가 지움
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = filename; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
const numOr = v => (v == null || v === '' ? '' : Number(v));

// 📋 리스트: 지금 보이는(필터된) 프로젝트
function exportList() {
  const fin = isFin(), rows = filtered();
  const head = ['수주일', '프로젝트', '고객사', '고객 담당자', '고객 연락처', '업무 유형', '담당자', '상태', '시작일', '마감일', '완료일', '보류·취소 사유', '외주업체', '메모'];
  const fh = ['통화', '수주액', '입금', '미수금', '외주비', '외주 지급', '외주 미지급', '마진', '마진율(%)'];
  const aoa = [fin ? [...head, ...fh] : head];
  for (const p of rows) {
    const base = [p.ordered_on, p.title, clientName(p.client_id), p.client_contact_name || '', p.client_contact_phone || '', p.work_type || '', memberName(p.manager_id),
      p.status, p.start_date || '', p.due_date || '', p.done_on || '', p.hold_reason || '', outsOf(p.id).map(o => vendorName(o.vendor_id)).join(', '), p.memo || ''];
    if (fin) {
      const x = finOf(p.id);
      base.push(projCur(p.id), Number(x.amount) || 0, Number(x.paid) || 0, Number(x.receivable) || 0, Number(x.out_cost) || 0, Number(x.out_paid) || 0,
        Number(x.out_unpaid) || 0, Number(x.margin) || 0, x.margin_rate == null ? '' : Math.round(Number(x.margin_rate) * 10) / 10);
    }
    aoa.push(base);
  }
  const n0 = head.length + 1;
  saveBook([['프로젝트', aoa, {
    numCols: fin ? [n0, n0 + 1, n0 + 2, n0 + 3, n0 + 4, n0 + 5, n0 + 6] : [], pctCols: fin ? [n0 + 7] : [],
    widths: [11, 30, 18, 12, 15, 13, 10, 7, 11, 11, 11, 18, 22, 30, ...(fin ? [6, 13, 13, 13, 13, 13, 13, 13, 9] : [])]
  }]], `한길_프로젝트_${today()}.xlsx`);
}

// 💰 돈 관리 › 받을 돈 · 줄 돈: 화면에 보이는 연도·통화 기준 (renderMoney 가 S.mx 에 계산 결과를 남김)
function exportMoney() {
  const m = S.mx; if (!m) return;
  const t = today(), pc = r => r.amount ? Math.round((r.margin / r.amount) * 1000) / 10 : '';
  const sum1 = [['항목', '값'], ['연도', `${m.year}년`], ['통화', m.cur], ['수주 건수', m.yl.length], ['수주액', m.yAmount], ['입금 (환불 차감)', m.yIn],
    ['외주비', m.yCost], ['외주 지급', m.yOut], ['마진', m.yAmount - m.yCost], ['마진율(%)', m.yAmount ? Math.round((m.yAmount - m.yCost) / m.yAmount * 1000) / 10 : ''],
    ['미수금 (전체 기간)', m.recvSum], ['외주 미지급 (전체 기간)', m.unpaidSum], ['내려받은 날', t], ['기준', '수주·외주비·마진 = 수주일 기준 / 입금·지급 = 실제 날짜 기준 / 취소 건 제외']];
  const recv = [['경과일', '수주일', '프로젝트', '고객사', '고객 담당자', '연락처', '상태', '수주액', '입금', '미수금', '최근 입금일', '입금 예정일', '예정일 지난 날'],
    ...m.recv.map(({ p, x, e, dd }) => [daysBetween(p.ordered_on, t), p.ordered_on, p.title, clientName(p.client_id), p.client_contact_name || '', p.client_contact_phone || '', p.status,
      Number(x.amount), Number(x.paid), Number(x.receivable), x.last_paid_on || '', e ? dueText(e) : '', dd != null && dd < 0 ? -dd : '']),
    ['합계', '', '', '', '', '', '', '', '', m.recvSum, '', '', '']];
  const unpaid = [['경과일', '외주 등록일', '외주업체', '업체 담당자', '연락처', '프로젝트', '고객사', '업무 내용', '외주비', '지급', '미지급', '정산 계좌 메모'],
    ...m.unpaid.map(({ o, p, x }) => [daysBetween(o.created_at.slice(0, 10), t), o.created_at.slice(0, 10), vendorName(o.vendor_id), o.vendor_contact_name || '', o.vendor_contact_phone || '',
      p.title, clientName(p.client_id), o.task || '', Number(x.cost), Number(x.paid), Number(x.unpaid), (S.vacc[o.vendor_id] || {}).bank_memo || '']),
    ['합계', '', '', '', '', '', '', '', '', '', m.unpaidSum, '']];
  const months = [['월', '수주 건', '수주액', '입금', '외주비', '외주 지급', '마진', '마진율(%)'],
    ...m.mrows.map(r => [`${Number(r.mo.slice(5))}월`, r.n, r.amount, r.inn, r.cost, r.out, r.margin, pc(r)]),
    ['합계', sum(m.mrows, r => r.n), m.yAmount, m.yIn, m.yCost, m.yOut, m.yAmount - m.yCost, pc({ amount: m.yAmount, margin: m.yAmount - m.yCost })]];
  saveBook([
    ['요약', sum1, { numCols: [1], widths: [24, 60] }],
    ['미수금', recv, { numCols: [7, 8, 9], widths: [8, 11, 30, 18, 12, 15, 7, 13, 13, 13, 11, 14, 10] }],
    ['외주 미지급', unpaid, { numCols: [8, 9, 10], widths: [8, 11, 18, 12, 15, 28, 18, 26, 13, 13, 13, 30] }],
    ['월별', months, { numCols: [2, 3, 4, 5, 6], pctCols: [7], widths: [7, 8, 14, 14, 14, 14, 14, 9] }]
  ], `한길_매출정산_${m.year}_${m.cur}_${t}.xlsx`);
}

// 📥 전체 백업: 엑셀 올리기 양식과 같은 칸 → 그대로 다시 올릴 수 있음 (첨부 파일 자체는 제외)
function exportBackup() {
  if (!isFin()) return;
  const pk = id => 'P' + id, ok = id => 'O' + id, alive = new Set(S.projects.map(p => p.id));
  const outs = S.outs.filter(o => alive.has(o.project_id)), outIds = new Set(outs.map(o => o.id));
  const guide = [['한길 관리 — 전체 백업'], [`내려받은 날: ${today()} · 휴지통 프로젝트는 빠져 있습니다.`],
    ['이 파일은 "📥 엑셀 올리기" 양식과 칸이 같아 그대로 다시 올릴 수 있습니다. (같은 고객사·프로젝트명이 이미 있으면 중복으로 건너뜀)'],
    ['참고자료 시트의 "파일"은 이름만 적혀 있습니다. 다시 올릴 때는 파일을 함께 선택해야 첨부됩니다.']];
  const projects = [['프로젝트번호*', '프로젝트명*', '고객사', '고객 담당자', '고객 연락처', '작업 유형', '내부 담당자', '상태', '수주일*', '시작일', '마감일', '완료일', '보류 사유', '수주액', '통화', '메모'],
    ...S.projects.map(p => [pk(p.id), p.title, clientName(p.client_id), p.client_contact_name || '', p.client_contact_phone || '', p.work_type || '', memberName(p.manager_id),
      p.status, p.ordered_on, p.start_date || '', p.due_date || '', p.done_on || '', p.hold_reason || '', numOr((S.money[p.id] || {}).amount), projCur(p.id), p.memo || ''])];
  const pays = [['프로젝트번호*', '구분*', '입금일*', '금액*', '입금 방법', '메모'],
    ...S.pays.filter(x => alive.has(x.project_id)).map(x => [pk(x.project_id), x.kind, x.paid_on, Number(x.amount), x.method || '', x.memo || ''])];
  const outsA = [['외주번호*', '프로젝트번호*', '외주업체*', '업체 담당자', '업체 연락처', '작업 내용', '외주 마감일', '외주비', '메모'],
    ...outs.map(o => [ok(o.id), pk(o.project_id), vendorName(o.vendor_id), o.vendor_contact_name || '', o.vendor_contact_phone || '', o.task || '', o.due_date || '',
      numOr((S.omoney[o.id] || {}).cost), o.memo || ''])];
  const opays = [['외주번호*', '지급일*', '금액*', '지급 방법', '메모'],
    ...S.opays.filter(x => outIds.has(x.outsourcing_id)).map(x => [ok(x.outsourcing_id), x.paid_on, Number(x.amount), x.method || '', x.memo || ''])];
  const refs = [['프로젝트번호*', '종류*', '주소 또는 파일 이름*', '제목', '메모'],
    ...S.refs.filter(r => alive.has(r.project_id)).map(r => [pk(r.project_id), r.kind === 'link' ? '링크' : '파일', r.kind === 'link' ? r.url : r.file_name, r.title || '', r.memo || ''])];
  saveBook([
    ['작성 안내', guide, { widths: [110] }],
    ['프로젝트', projects, { numCols: [13], widths: [12, 30, 18, 12, 15, 13, 11, 7, 11, 11, 11, 11, 16, 13, 6, 30] }],
    ['입금', pays, { numCols: [3], widths: [12, 8, 11, 13, 14, 26] }],
    ['외주', outsA, { numCols: [7], widths: [10, 12, 18, 12, 15, 28, 11, 13, 26] }],
    ['외주지급', opays, { numCols: [2], widths: [10, 11, 13, 14, 26] }],
    ['참고자료', refs, { widths: [12, 7, 45, 22, 26] }]
  ], `한길_전체백업_${today()}.xlsx`);
}

/* =========================================================
 * 🕘 변경 이력 (프로젝트 상세 안)
 * ======================================================= */
const HIST_COL = {
  title: '제목', client_id: '고객사', client_contact_name: '고객 담당자', client_contact_phone: '고객 연락처', work_type: '업무 유형', manager_id: '담당자',
  status: '상태', ordered_on: '수주일', start_date: '시작일', due_date: '마감일', done_on: '완료일', hold_reason: '보류·취소 사유', memo: '메모',
  amount: '금액', currency: '통화', kind: '구분', paid_on: '날짜', method: '방법', vendor_id: '외주업체', vendor_contact_name: '업체 담당자',
  vendor_contact_phone: '업체 연락처', task: '업무 내용', cost: '외주비', url: '주소', file_name: '파일', pay_due: '입금·지급 예정일'
};
const HIST_HIDE = new Set(['project_id', 'outsourcing_id', 'deleted_at', 'deleted_by', 'file_path', 'file_size', 'mime']);
function histSection(pid) {
  const open = S.histOpen === pid;
  return `<div class="sect" id="secHist"><details data-hist ${open ? 'open' : ''}>
    <summary><b>🕘 변경 이력</b> <span class="dim">누가 · 언제 · 무엇을 바꿨는지</span></summary>
    <div class="hist" data-histbody>${open ? '<p class="dim">불러오는 중…</p>' : ''}</div></details></div>`;
}
function histTime(at) {
  const d = new Date(at), p = n => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(2)}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function histVal(k, v, cur) {
  if (v == null || v === '') return '<span class="dim">(없음)</span>';
  if (k === 'client_id') return esc(clientName(v) || '삭제된 고객사');
  if (k === 'manager_id') return esc(memberName(v) || '삭제된 직원');
  if (k === 'vendor_id') return esc(vendorName(v) || '삭제된 업체');
  if (k === 'amount' || k === 'cost') return esc(fmtMoney(v, cur));
  const s = String(v);
  return esc(s.length > 80 ? s.slice(0, 80) + '…' : s);
}
function histHTML(logs, pid) {
  const cur = projCur(pid);
  // 지워진 외주도 업체 이름을 보여 주려고, 이력 안의 외주 등록 기록에서 업체를 찾아 둠
  const outVendor = {};
  for (const l of logs) if (l.tbl === 'outsourcings' && l.changes.vendor_id) outVendor[l.row_id] = l.changes.vendor_id[1] ?? l.changes.vendor_id[0];
  for (const o of S.outs) outVendor[o.id] = o.vendor_id;
  const vOf = oid => esc(vendorName(outVendor[oid]) || '외주');
  const pick = (c, k, op) => c[k] ? (op === 'DELETE' ? c[k][0] : c[k][1]) : null;
  const fields = (c) => Object.keys(c).filter(k => !HIST_HIDE.has(k)).map(k =>
    `<li><span class="hk">${esc(HIST_COL[k] || k)}</span> ${histVal(k, c[k][0], cur)} <span class="arr">→</span> ${histVal(k, c[k][1], cur)}</li>`).join('');
  const items = logs.map(l => {
    const c = l.changes || {}, op = l.op, g = k => pick(c, k, op);
    let what = '', detail = '';
    switch (l.tbl) {
      case 'projects':
        if (op === 'INSERT') what = '프로젝트 등록';
        else if (op === 'DELETE') what = '<span class="neg">프로젝트 영구 삭제</span>';
        else {
          if (c.deleted_at) what = c.deleted_at[1] ? '<span class="neg">휴지통으로 이동</span>' : '휴지통에서 복구';
          const rest = Object.fromEntries(Object.entries(c).filter(([k]) => !HIST_HIDE.has(k)));
          if (Object.keys(rest).length) { what = what || '기본 정보 수정'; detail = fields(rest); }
        }
        break;
      case 'project_money':
        what = '수주액'; detail = op === 'UPDATE' ? fields(c) : `<li>${histVal('amount', g('amount'), g('currency') || cur)}${op === 'DELETE' ? ' 삭제' : ''}</li>`; break;
      case 'project_payments':
        what = op === 'INSERT' ? '입금 기록 추가' : op === 'DELETE' ? '입금 기록 삭제' : '입금 기록 수정';
        detail = op === 'UPDATE' ? fields(c) : `<li>${esc(g('kind') || '')} ${histVal('amount', g('amount'), cur)} · ${esc(g('paid_on') || '')}${g('method') ? ' · ' + esc(g('method')) : ''}</li>`; break;
      case 'outsourcings': {
        const vn = esc(vendorName(g('vendor_id') ?? outVendor[l.row_id]) || '외주');
        what = op === 'INSERT' ? `외주 추가 · ${vn}` : op === 'DELETE' ? `외주 삭제 · ${vn}` : `외주 수정 · ${vn}`;
        detail = op === 'UPDATE' ? fields(c) : g('task') ? `<li>${esc(g('task'))}</li>` : ''; break;
      }
      case 'outsourcing_money':
        what = `외주비 · ${vOf(l.row_id)}`; detail = op === 'UPDATE' ? fields(c) : `<li>${histVal('cost', g('cost'), cur)}${op === 'DELETE' ? ' 삭제' : ''}</li>`; break;
      case 'outsourcing_payments': {
        const vn = vOf(g('outsourcing_id'));
        what = op === 'INSERT' ? `외주 지급 기록 추가 · ${vn}` : op === 'DELETE' ? `외주 지급 기록 삭제 · ${vn}` : `외주 지급 기록 수정 · ${vn}`;
        detail = op === 'UPDATE' ? fields(c) : `<li>${histVal('amount', g('amount'), cur)} · ${esc(g('paid_on') || '')}</li>`; break;
      }
      case 'project_refs': {
        const name = esc(g('title') || g('file_name') || g('url') || '');
        what = op === 'INSERT' ? '참고 자료 추가' : op === 'DELETE' ? '참고 자료 삭제' : '참고 자료 수정';
        detail = op === 'UPDATE' ? fields(c) : `<li>${g('kind') === 'file' ? '📎' : '🔗'} ${name}</li>`; break;
      }
      default: what = esc(l.tbl); detail = fields(c);
    }
    return `<li class="${l.money ? 'money' : ''}"><div class="hh"><span class="ht num">${histTime(l.at)}</span><b>${esc(l.actor_name || '시스템')}</b><span>${what}</span></div>${detail ? `<ul>${detail}</ul>` : ''}</li>`;
  });
  return items.length
    ? `<ul class="hist-list">${items.join('')}</ul>${logs.length >= 300 ? '<p class="note">최근 300건만 표시합니다.</p>' : ''}${isFin() ? '' : '<p class="note">금액 관련 기록은 대표·재무에게만 보입니다.</p>'}`
    : '<p class="dim">아직 기록이 없습니다. (이 기능을 켠 뒤의 변경부터 남습니다)</p>';
}
async function loadHist(body, pid) {
  const box = $('[data-histbody]', body); if (!box) return;
  box.innerHTML = '<p class="dim">불러오는 중…</p>';
  const { data, error } = await sb.from('audit_log').select('id,at,actor_name,tbl,op,row_id,money,changes').eq('project_id', pid).order('id', { ascending: false }).limit(300);
  if (S.openPid !== pid && S.histOpen !== pid) return;
  box.innerHTML = error ? `<p class="dim">${missingTable(error) ? esc(NEED_05) : esc(errMsg(error))}</p>` : histHTML(data, pid);
}

/* =========================================================
 * 📄 견적서 · 정산서
 * ======================================================= */
const DOC_DEFAULT_CP = { name: '한길', biz_no: '', ceo: '', address: '', phone: '', email: '', bank_info: '', quote_note: '' };
let DOC = null;
function docButtons(pid) {
  return `<span class="spacer"></span><button class="btn xs" type="button" data-doc="quote" data-docpid="${pid}">📄 견적서</button><button class="btn xs" type="button" data-doc="settle" data-docpid="${pid}">📄 정산서</button>`;
}
async function loadCompany() {
  const { data, error } = await sb.from('company_profile').select('*').maybeSingle();
  if (error) return { cp: { ...DOC_DEFAULT_CP }, warn: missingTable(error) ? NEED_05 : errMsg(error) };
  return { cp: { ...DOC_DEFAULT_CP, ...(data || {}) }, warn: '' };
}
function addDays(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
const krDate = d => d ? `${d.slice(0, 4)}년 ${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일` : '';
// 3300000 → 삼백삼십만
function hanNum(n) {
  const D = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'], U = ['', '십', '백', '천'], B = ['', '만', '억', '조'];
  n = Math.round(Math.abs(Number(n) || 0)); if (!n) return '영';
  let s = '';
  for (let i = 0; n > 0; i++, n = Math.floor(n / 10000)) {
    let chunk = n % 10000, c = '';
    for (let j = 0; chunk > 0; j++, chunk = Math.floor(chunk / 10)) { const x = chunk % 10; if (x) c = D[x] + U[j] + c; }
    if (c) s = c + B[i] + s;
  }
  return s;
}
async function openDoc(kind, pid) {
  const p = S.projects.find(x => x.id === pid) || S.trash.find(x => x.id === pid);
  if (!p || !isFin()) return;
  const { cp, warn } = await loadCompany();
  const x = finOf(pid), cur = projCur(pid), t = today();
  DOC = {
    kind, pid, cur, cp, warn, date: t, validDays: 30,
    to: clientName(p.client_id) || '', attn: p.client_contact_name || '', subject: p.title,
    vat: kind === 'quote' && cur === 'KRW' ? 'ex' : 'none',
    items: [{ name: p.work_type || p.title, spec: p.work_type ? p.title : '', qty: 1, price: Number(x.amount) || 0 }],
    note: kind === 'quote' ? (cp.quote_note || '') : ''
  };
  S.openPid = null;
  renderDocEditor();
}
function docCalc() {
  const raw = sum(DOC.items, i => Math.round((Number(i.qty) || 0) * (Number(i.price) || 0)));
  if (DOC.vat === 'in') { const supply = Math.round(raw / 1.1); return { supply, vat: raw - supply, total: raw }; }
  if (DOC.vat === 'ex') { const vat = Math.floor(raw * 0.1); return { supply: raw, vat, total: raw + vat }; }
  return { supply: raw, vat: 0, total: raw };
}
const docNum = (n, cur) => cur === 'KRW' ? (Math.round(Number(n) || 0)).toLocaleString('ko-KR') : fmtMoney(n, cur);
const VAT_LABEL = { ex: '부가세 별도', in: '부가세 포함', none: '부가세 없음' };
function docNo() { return (DOC.kind === 'quote' ? 'Q-' : 'S-') + DOC.date.replace(/-/g, '') + '-' + DOC.pid; }
function supplierHTML(cp) {
  const row = (l, v) => v || l === '상호' ? `<tr><th>${l}</th><td>${esc(v || '')}</td></tr>` : '';   // 빈 칸은 빼고
  return `<table class="doc-sup"><caption>공급자</caption>
    ${row('상호', cp.name)}${row('대표', cp.ceo)}${row('사업자번호', cp.biz_no)}${row('주소', cp.address)}${row('연락처', cp.phone)}${row('이메일', cp.email)}</table>`;
}
function paperHTML() {
  const d = DOC, cp = d.cp, cur = d.cur, p = S.projects.find(x => x.id === d.pid) || S.trash.find(x => x.id === d.pid) || {};
  const head = (title, meta) => `<div class="doc-h"><h1>${title}</h1><div class="doc-no">No. ${esc(docNo())}</div></div>
    <div class="doc-top"><div class="doc-to"><p class="to"><b>${esc(d.to || '　　　　')}</b> 귀하</p>${d.attn ? `<p>담당: ${esc(d.attn)}</p>` : ''}
      <p>건명: <b>${esc(d.subject)}</b></p>${meta}</div>${supplierHTML(cp)}</div>`;
  const words = (label, n) => `<div class="doc-total"><span>${label}</span><b>${cur === 'KRW' ? `일금 ${hanNum(n)}원정` : esc(fmtMoney(n, cur))}</b><em>(${esc(fmtMoney(n, cur))})</em></div>`;
  const note = d.note.trim() ? `<div class="doc-note"><h4>비고</h4><p>${esc(d.note)}</p></div>` : '';
  if (d.kind === 'quote') {
    const c = docCalc(), rows = d.items.map((it, i) => `<tr><td class="c">${i + 1}</td><td>${esc(it.name)}</td><td>${esc(it.spec)}</td><td class="r">${esc(String(it.qty))}</td>
      <td class="r">${docNum(it.price, cur)}</td><td class="r">${docNum(Math.round((Number(it.qty) || 0) * (Number(it.price) || 0)), cur)}</td></tr>`);
    while (rows.length < 5) rows.push('<tr class="blank"><td></td><td></td><td></td><td></td><td></td><td></td></tr>');
    return `<div class="doc">${head('견 적 서', `<p>견적일: ${krDate(d.date)}</p><p>유효기간: ${krDate(addDays(d.date, Number(d.validDays) || 0))}까지</p><p class="lead">아래와 같이 견적합니다.</p>`)}
      ${words(`합계 금액 (${VAT_LABEL[d.vat]})`, d.vat === 'ex' ? c.supply : c.total)}
      <table class="doc-items"><thead><tr><th class="c" style="width:7%">No</th><th style="width:23%">품목</th><th>내용</th><th class="r" style="width:8%">수량</th><th class="r" style="width:15%">단가</th><th class="r" style="width:16%">금액</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
      <tfoot><tr><th colspan="5" class="r">공급가액</th><td class="r">${docNum(c.supply, cur)}</td></tr>
        ${d.vat === 'none' ? '' : `<tr><th colspan="5" class="r">부가세 (10%)</th><td class="r">${docNum(c.vat, cur)}</td></tr>`}
        <tr class="sum"><th colspan="5" class="r">합계</th><td class="r">${docNum(c.total, cur)}</td></tr></tfoot></table>
      ${note}${cp.bank_info ? `<div class="doc-note"><h4>입금 계좌</h4><p>${esc(cp.bank_info)}</p></div>` : ''}
      <div class="doc-sign">${krDate(d.date)}<br><b>${esc(cp.name || '')}</b>${cp.ceo ? ` 대표 ${esc(cp.ceo)}` : ''}</div></div>`;
  }
  // 정산서
  const x = finOf(d.pid), signed = y => y.kind === '환불' ? -Number(y.amount) : Number(y.amount);
  const pays = S.pays.filter(y => y.project_id === d.pid).sort((a, b) => a.paid_on.localeCompare(b.paid_on) || a.id - b.id);
  const amount = Number(x.amount) || 0, paid = sum(pays, signed), rest = amount - paid;
  const period = [p.start_date || p.ordered_on, p.done_on || p.due_date].filter(Boolean);
  return `<div class="doc">${head('정 산 서', `<p>발행일: ${krDate(d.date)}</p>${period.length ? `<p>기간: ${period.map(krDate).join(' ~ ')}</p>` : ''}<p class="lead">아래와 같이 정산 내역을 알려 드립니다.</p>`)}
    ${rest > 0 ? words(`청구 금액 (잔액${d.vat === 'none' ? '' : ', ' + VAT_LABEL[d.vat]})`, rest) : `<div class="doc-total"><span>정산 결과</span><b>완납</b><em>(잔액 ${esc(fmtMoney(rest, cur))})</em></div>`}
    <table class="doc-items"><thead><tr><th style="width:40%">항목</th><th class="r">금액</th></tr></thead><tbody>
      <tr><td>계약 금액${d.vat === 'none' ? '' : ` (${VAT_LABEL[d.vat]})`}</td><td class="r">${docNum(amount, cur)}</td></tr>
      <tr><td>입금 합계</td><td class="r">${docNum(paid, cur)}</td></tr></tbody>
      <tfoot><tr class="sum"><th class="r">잔액</th><td class="r">${docNum(rest, cur)}</td></tr></tfoot></table>
    <h4 class="doc-sub">입금 내역</h4>
    <table class="doc-items"><thead><tr><th class="c" style="width:7%">No</th><th style="width:18%">입금일</th><th style="width:14%">구분</th><th>방법 · 메모</th><th class="r" style="width:20%">금액</th></tr></thead><tbody>
      ${pays.map((y, i) => `<tr><td class="c">${i + 1}</td><td>${esc(y.paid_on)}</td><td>${esc(y.kind)}</td><td>${esc([y.method, y.memo].filter(Boolean).join(' · '))}</td><td class="r">${y.kind === '환불' ? '−' : ''}${docNum(y.amount, cur)}</td></tr>`).join('')
        || '<tr><td colspan="5" class="c">입금 기록이 없습니다.</td></tr>'}</tbody></table>
    ${note}${cp.bank_info && rest > 0 ? `<div class="doc-note"><h4>입금 계좌</h4><p>${esc(cp.bank_info)}</p></div>` : ''}
    <div class="doc-sign">${krDate(d.date)}<br><b>${esc(cp.name || '')}</b>${cp.ceo ? ` 대표 ${esc(cp.ceo)}` : ''}</div></div>`;
}
function itemsEditorHTML() {
  return DOC.items.map((it, i) => `<tr data-i="${i}">
    <td><input data-it="name" value="${esc(it.name)}" aria-label="품목"></td><td><input data-it="spec" value="${esc(it.spec)}" aria-label="내용"></td>
    <td><input data-it="qty" inputmode="decimal" value="${esc(String(it.qty))}" aria-label="수량" class="r"></td>
    <td><input data-it="price" data-money inputmode="decimal" value="${it.price ? Number(it.price).toLocaleString('ko-KR') : ''}" aria-label="단가" class="r"></td>
    <td class="r num" data-amt>${docNum(Math.round((Number(it.qty) || 0) * (Number(it.price) || 0)), DOC.cur)}</td>
    <td><button class="btn xs danger" type="button" data-delit="${i}" aria-label="줄 삭제" ${DOC.items.length < 2 ? 'disabled' : ''}>✕</button></td></tr>`).join('');
}
function renderDocEditor() {
  const d = DOC, quote = d.kind === 'quote', title = quote ? '견적서' : '정산서';
  const p = S.projects.find(x => x.id === d.pid) || S.trash.find(x => x.id === d.pid) || {};
  const missing = !d.cp.biz_no || !d.cp.address;
  const html = `<div class="doc-ed">
    ${d.warn ? `<div class="imp-msgs bad"><p>${esc(d.warn)}</p></div>` : missing ? `<p class="note">⚠ 회사 정보(사업자번호·주소 등)가 비어 있습니다. ${isOwner() ? '<button class="lnk" type="button" data-gosettings>⚙ 설정에서 입력</button>' : '대표에게 ⚙ 설정 입력을 요청해 주세요.'}</p>` : ''}
    <form class="form" id="docForm" autocomplete="off">
      <label class="fld"><span>${quote ? '견적일' : '발행일'}</span><input type="date" name="date" value="${esc(d.date)}" required></label>
      ${quote ? `<label class="fld"><span>유효기간 (일)</span><input name="validDays" inputmode="numeric" value="${esc(String(d.validDays))}"></label>` : ''}
      <label class="fld"><span>받는 곳 (귀하)</span><input name="to" value="${esc(d.to)}"></label>
      <label class="fld"><span>받는 분</span><input name="attn" value="${esc(d.attn)}"></label>
      <label class="fld s2"><span>건명</span><input name="subject" value="${esc(d.subject)}"></label>
      <label class="fld"><span>${quote ? '부가세' : '부가세 표기'}</span><select name="vat">${opts(Object.entries(quote ? VAT_LABEL : { ...VAT_LABEL, none: '표시 안 함' }), d.vat)}</select></label>
      ${quote ? '' : `<span class="fld"><span>금액 출처</span><span class="dim" style="padding-top:8px">이 프로젝트의 수주액·입금 기록 (${esc(d.cur)})</span></span>`}
      ${quote ? `<div class="fld s4"><span>항목</span><div class="tblwrap"><table class="mini doc-it"><thead><tr><th>품목</th><th>내용</th><th class="r" style="width:70px">수량</th><th class="r" style="width:140px">단가</th><th class="r" style="width:130px">금액</th><th style="width:44px"></th></tr></thead>
        <tbody id="docItems">${itemsEditorHTML()}</tbody></table></div>
        <div class="row gap" style="margin-top:6px"><button class="btn xs" type="button" data-addit>+ 줄 추가</button><span class="dim" style="font-size:.78rem">${esc(d.cur)} · 수주액 ${esc(fmtMoney(finOf(d.pid).amount, d.cur))}</span></div></div>` : ''}
      <label class="fld s4"><span>비고</span><textarea name="note" rows="3">${esc(d.note)}</textarea></label>
      <div class="act"><button class="btn" type="button" data-docback>← 프로젝트로</button><span class="spacer" style="flex:1"></span>
        <button class="btn" type="button" data-docprint>🖨 인쇄</button><button class="btn pri" type="button" data-docpdf>⬇ PDF 내려받기</button></div>
    </form>
    <div class="doc-prev" id="docPrev"><div class="doc-scale">${paperHTML()}</div></div>
  </div>`;
  const body = openModal(`📄 ${title} — ${p.title || ''}`, html, 'wide');
  bindMoney(body);
  const form = $('#docForm', body), prev = $('#docPrev', body);
  const repaint = () => { $('.doc-scale', prev).innerHTML = paperHTML(); fitDoc(); };
  form.addEventListener('input', e => {
    const f = formData(form);
    Object.assign(DOC, { date: f.date || today(), to: f.to, attn: f.attn, subject: f.subject, vat: f.vat, note: f.note });
    if (quote) DOC.validDays = parseNum(f.validDays);
    const it = e.target.dataset.it;
    if (it) {
      const tr = e.target.closest('tr'), row = DOC.items[Number(tr.dataset.i)];
      row[it] = it === 'qty' || it === 'price' ? parseNum(e.target.value) : e.target.value;
      $('[data-amt]', tr).textContent = docNum(Math.round((Number(row.qty) || 0) * (Number(row.price) || 0)), DOC.cur);
    }
    repaint();
  });
  form.addEventListener('change', () => form.dispatchEvent(new Event('input')));
  form.onsubmit = e => e.preventDefault();
  const rebindItems = () => {
    $('#docItems', body).innerHTML = itemsEditorHTML(); bindMoney($('#docItems', body));
    $$('[data-delit]', body).forEach(b => b.onclick = () => { DOC.items.splice(Number(b.dataset.delit), 1); rebindItems(); repaint(); });
  };
  if (quote) {
    rebindItems();
    $('[data-addit]', body).onclick = () => { DOC.items.push({ name: '', spec: '', qty: 1, price: 0 }); rebindItems(); repaint(); };
  }
  $('[data-docback]', body).onclick = () => projectModal(DOC.pid);
  $('[data-docpdf]', body).onclick = e => downloadDocPDF(e.currentTarget);
  $('[data-docprint]', body).onclick = printDoc;
  const gs = $('[data-gosettings]', body); if (gs) gs.onclick = () => { closeModal(); go('settings'); };
  fitDoc();
}
// 미리보기를 모달 폭에 맞게 축소 (A4 = 794px)
function fitDoc() {
  const prev = $('#docPrev'); if (!prev) return;
  const cs = getComputedStyle(prev), inner = prev.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const sc = $('.doc-scale', prev), z = Math.min(1, inner / 794);
  sc.style.zoom = z;
}
window.addEventListener('resize', () => { if (!$('#modal').hidden) fitDoc(); });
function docFileName(ext) {
  const p = S.projects.find(x => x.id === DOC.pid) || S.trash.find(x => x.id === DOC.pid) || {};
  return safeName(`${DOC.kind === 'quote' ? '견적서' : '정산서'}_${DOC.to || clientName(p.client_id)}_${DOC.subject}_${DOC.date}`) + ext;
}
let h2pLoading = null;
function loadH2P() {
  if (window.html2pdf) return Promise.resolve();
  return h2pLoading || (h2pLoading = new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = H2P_SRC;
    s.onload = ok; s.onerror = () => { h2pLoading = null; no(new Error('PDF 만들기 도구를 불러오지 못했습니다. 인터넷 연결을 확인하거나 🖨 인쇄 → "PDF로 저장"을 써 주세요.')); };
    document.head.appendChild(s);
  }));
}
async function downloadDocPDF(btn) {
  btn.disabled = true; const label = btn.textContent; btn.textContent = 'PDF 만드는 중…';
  const host = document.createElement('div'); host.className = 'doc-host'; host.innerHTML = paperHTML();
  try {
    await loadH2P();
    document.body.appendChild(host);
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const blob = await html2pdf().set({
      margin: 0, image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }, pagebreak: { mode: ['css', 'legacy'], avoid: ['tr', '.doc-total', '.doc-sign'] }
    }).from(host.firstElementChild).outputPdf('blob');
    saveBlob(blob, docFileName('.pdf'));
    toast('PDF를 내려받았습니다.');
  } catch (e) { toast(e.message || 'PDF를 만들지 못했습니다.', true); }
  host.remove(); btn.disabled = false; btn.textContent = label;
}
function printDoc() {
  const f = document.createElement('iframe');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(f);
  const d = f.contentDocument;
  d.open();
  d.write(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(docFileName(''))}</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
    <style>${DOC_CSS}@page{size:A4;margin:0}html,body{margin:0;background:#fff}</style></head><body>${paperHTML()}</body></html>`);
  d.close();
  setTimeout(() => { try { f.contentWindow.focus(); f.contentWindow.print(); } catch { } setTimeout(() => f.remove(), 1500); }, 500);
}
// 문서(흰 종이)는 앱의 어두운 테마와 상관없이 항상 같은 모양 — 미리보기·PDF·인쇄 공용
const DOC_CSS = `
.doc{width:794px;box-sizing:border-box;padding:56px 60px 60px;background:#fff;color:#1d1d1f;font-family:'Pretendard',system-ui,'Apple SD Gothic Neo','Noto Sans KR',sans-serif;font-size:13px;line-height:1.55;word-break:keep-all}
.doc *{box-sizing:border-box}
.doc th,.doc td{color:#1d1d1f;text-transform:none;letter-spacing:0;font-size:inherit;background:none;position:static;white-space:normal}
.doc-h{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:3px solid #1d1d1f;padding-bottom:10px;margin-bottom:22px}
.doc-h h1{font-size:30px;font-weight:800;letter-spacing:.35em;margin:0}
.doc-no{font-size:11px;color:#666}
.doc-top{display:flex;gap:24px;align-items:flex-start;margin-bottom:20px}
.doc-to{flex:1;min-width:0}.doc-to p{margin:0 0 4px}.doc-to .to{font-size:18px;margin-bottom:10px;border-bottom:1px solid #1d1d1f;display:inline-block;padding:0 4px 2px}
.doc-to .lead{margin-top:12px;font-weight:600}
.doc-sup{width:330px;border-collapse:collapse;font-size:12px}
.doc-sup caption{caption-side:top;text-align:left;font-weight:800;font-size:12px;padding-bottom:4px}
.doc-sup th,.doc-sup td{border:1px solid #bbb;padding:5px 8px;text-align:left;vertical-align:top}
.doc .doc-sup th{width:78px;background:#f4f1ea;font-weight:700;white-space:nowrap}
.doc-total{display:flex;align-items:baseline;flex-wrap:wrap;gap:10px;background:#f7f2e7;border:1px solid #e3d6b8;border-radius:6px;padding:12px 16px;margin-bottom:18px}
.doc-total span{font-weight:700;color:#555}.doc-total b{font-size:18px}.doc-total em{font-style:normal;color:#555}
.doc-items{width:100%;border-collapse:collapse;margin-bottom:16px}
.doc-items th,.doc-items td{border:1px solid #bbb;padding:7px 8px;text-align:left}
.doc .doc-items thead th{background:#f4f1ea;font-weight:700}
.doc-items tr.blank td{height:30px}
.doc .doc-items tfoot th{background:#fafafa;font-weight:700}
.doc .doc-items tr.sum th,.doc .doc-items tr.sum td{font-weight:800;font-size:14px;background:#f7f2e7}
.doc .r{text-align:right}.doc .c{text-align:center}
.doc-sub{font-size:13px;font-weight:800;margin:18px 0 6px}
.doc-note{margin-top:14px}.doc-note h4{font-size:12px;font-weight:800;margin:0 0 4px}.doc-note p{margin:0;white-space:pre-line;color:#333}
.doc-sign{margin-top:36px;text-align:right;line-height:1.9}.doc-sign b{font-size:16px}
`;
(() => { const s = document.createElement('style'); s.id = 'docCss'; s.textContent = DOC_CSS; document.head.appendChild(s); })();

/* =========================================================
 * 프로젝트 상세에 붙이기 (app.js projectModal 에서 호출)
 * ======================================================= */
function bindExtras(body, pid) {
  $$('[data-doc]', body).forEach(b => b.onclick = () => openDoc(b.dataset.doc, pid));
  const det = $('[data-hist]', body);
  if (det) {
    det.addEventListener('toggle', () => { S.histOpen = det.open ? pid : null; if (det.open) loadHist(body, pid); });
    if (det.open) loadHist(body, pid);
  }
}

/* =========================================================
 * ⚙ 설정 — 회사 정보 (대표만 수정)
 * ======================================================= */
async function renderSettings(v) {
  if (!isOwner()) { v.innerHTML = '<div class="empty">대표만 볼 수 있습니다.</div>'; return; }
  v.innerHTML = '<div class="empty">불러오는 중…</div>';
  const { data, error } = await sb.from('company_profile').select('*').maybeSingle();
  if (S.view !== 'settings') return;
  if (error) { v.innerHTML = `<div class="empty">${esc(missingTable(error) ? NEED_05 : errMsg(error))}</div>`; return; }
  const cp = { ...DOC_DEFAULT_CP, ...(data || {}) };
  const fld = (name, label, cls = '', ph = '') => `<label class="fld ${cls}"><span>${label}</span><input name="${name}" value="${esc(cp[name])}" placeholder="${esc(ph)}"></label>`;
  v.innerHTML = `<div class="stack"><div class="panel"><h3>🏢 회사 정보 <span class="dim">견적서 · 정산서의 "공급자" 칸과 입금 계좌에 들어갑니다</span></h3>
    <form class="form" id="cpForm" autocomplete="off">
      ${fld('name', '상호 *', 's2')}${fld('ceo', '대표자')}${fld('biz_no', '사업자등록번호', '', '000-00-00000')}
      ${fld('address', '주소', 's4')}${fld('phone', '대표 연락처', '', '02-000-0000')}${fld('email', '이메일', 's2')}<span></span>
      ${fld('bank_info', '입금 계좌', 's4', '예: 국민은행 000000-00-000000 (예금주 한길)')}
      <label class="fld s4"><span>견적서 기본 비고</span><textarea name="quote_note" rows="4">${esc(cp.quote_note)}</textarea></label>
      <div class="act"><span class="dim" style="font-size:.76rem;margin-right:auto;align-self:center">${data ? `마지막 수정 ${esc(histTime(data.updated_at))}` : ''}</span>
        <button class="btn pri" type="submit">저장</button></div>
    </form></div>
    <p class="note">대표·재무가 견적서·정산서를 만들 때 이 정보를 읽습니다. 수정은 대표만 할 수 있습니다.</p>
    ${acctSettingsHTML()}</div>`;
  bindAcctSettings(v);
  $('#cpForm', v).onsubmit = async e => {
    e.preventDefault();
    const f = formData(e.target);
    if (!f.name.trim()) { toast('상호를 입력해 주세요.', true); return; }
    const row = Object.fromEntries(['name', 'ceo', 'biz_no', 'address', 'phone', 'email', 'bank_info', 'quote_note'].map(k => [k, nz(String(f[k] ?? '').trim())]));
    row.updated_at = new Date().toISOString();
    let res;
    try { res = await run(sb.from('company_profile').update(row).eq('id', true).select(), '회사 정보를 저장했습니다.'); } catch { return; }
    if (!res || !res.length) { toast('저장되지 않았습니다. 대표 권한을 확인해 주세요.', true); return; }
    renderSettings(v);
  };
}
