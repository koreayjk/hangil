/* 한길 관리 — 프로젝트 · 외주 · 정산
 * 데이터: Supabase (public 스키마, RLS)
 * 금액(수주액·입금·외주비·지급)은 대표·재무만 DB에서 읽을 수 있습니다. (supabase/01_schema.sql)
 */
'use strict';

const CFG = window.HANGIL_CONFIG || {};
const STAGES = ['수주', '진행', '검수', '완료'];
const OTHER = ['보류', '취소'];
const STATUSES = [...STAGES, ...OTHER];
const PAY_KINDS = ['계약금', '중도금', '잔금', '환불', '기타'];
const CURRENCIES = ['KRW', 'USD', 'JPY', 'EUR'];
const WORK_TYPES = ['SNS 운영', '광고 집행', '콘텐츠 제작', '영상 제작', '디자인', '웹·랜딩페이지', '인플루언서', '언론홍보', '행사·프로모션', '컨설팅', '기타'];
const ROLE_LABEL = { owner: '대표', finance: '재무', staff: '직원' };
const STATUS_LABEL = { pending: '승인 대기', approved: '승인', rejected: '거절' };
const VIEWS = {
  list: '📋 리스트', board: '🗂 작업진행', analysis: '📈 분석', money: '💰 돈 관리', cash: '📅 자금 계획', contracts: '📑 계약', claims: '🧾 경비 청구', acc: '📒 회계', budget: '🎯 예산 대비 실적', fa: '📊 재무분석', assets: '🏗 고정자산',
  clients: '🏢 고객사', vendors: '🤝 외주업체', bank: '🏦 거래내역 올리기', import: '📥 엑셀 올리기', members: '👥 직원', trash: '🗑 휴지통', settings: '⚙ 설정'
};
// 메뉴 하나 안의 탭: 메뉴에는 첫 화면만 보이고, 위쪽 탭으로 오갑니다 (#cash · #budget · #assets 주소도 그대로 열림)
const TABS = {
  money: [['money', '💵 받을 돈 · 줄 돈'], ['cash', '📅 앞으로 (자금 계획)']],
  acc: [['acc', '📒 장부'], ['budget', '🎯 예산 대비 실적'], ['assets', '🏗 고정자산']]
};
const TAB_OF = Object.fromEntries(Object.entries(TABS).flatMap(([g, ts]) => ts.map(([k]) => [k, g])));

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sum = (arr, f) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const by = (arr, key) => Object.fromEntries(arr.map(x => [x[key], x]));

let sb = null;
const S = {
  user: null, member: null,
  members: [], clients: [], vendors: [], projects: [], trash: [], outs: [], refs: [],
  fin: {}, ofin: {}, money: {}, pays: [], omoney: {}, opays: [], vacc: {}, accts: [], exps: [], bals: [], invs: [], lines: [], plans: [], budgets: [], recurs: [], assets: [], contracts: [], claims: [],
  view: 'list',
  f: { q: '', client: '', manager: '', status: 'open', from: '', to: '' },
  cur: 'KRW', year: String(new Date().getFullYear()), period: 'year',
  boardDoneAll: false
};
const isFin = () => S.member && S.member.status === 'approved' && ['owner', 'finance'].includes(S.member.role);
const isOwner = () => S.member && S.member.status === 'approved' && S.member.role === 'owner';

/* ---------- 날짜 · 숫자 ---------- */
function today() { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }
function fmtDate(d) { return d ? d.slice(2).replace(/-/g, '.') : ''; }
function fmtMoney(n, cur = 'KRW') {
  n = Number(n) || 0;
  try { return new Intl.NumberFormat('ko-KR', { style: 'currency', currency: cur, maximumFractionDigits: cur === 'KRW' || cur === 'JPY' ? 0 : 2 }).format(n); }
  catch { return n.toLocaleString('ko-KR'); }
}
function fmtShort(n, cur = 'KRW') {
  n = Number(n) || 0;
  if (cur !== 'KRW') return fmtMoney(n, cur);
  const a = Math.abs(n), s = n < 0 ? '-' : '';
  if (a >= 1e8) return s + (a / 1e8).toFixed(a >= 1e9 ? 0 : 1).replace(/\.0$/, '') + '억';
  if (a >= 1e4) return s + Math.round(a / 1e4).toLocaleString('ko-KR') + '만';
  return s + a.toLocaleString('ko-KR');
}
function parseNum(v) { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; }
function pct(n) { return n == null ? '—' : Number(n).toFixed(1) + '%'; }
function ddayHTML(p) {
  if (!p.due_date || ['완료', '취소'].includes(p.status)) return p.due_date ? `<span class="dday norm">${fmtDate(p.due_date)}</span>` : '<span class="dim">—</span>';
  const d = daysBetween(today(), p.due_date);
  const cls = d < 0 ? 'over' : d <= 3 ? 'soon' : 'norm';
  const txt = d < 0 ? `${-d}일 지연` : d === 0 ? 'D-DAY' : `D-${d}`;
  return `<span class="dday ${cls}" title="마감 ${esc(p.due_date)}">${txt}</span>`;
}
const isLate = p => p.due_date && !['완료', '취소', '보류'].includes(p.status) && p.due_date < today();

/* ---------- UI 도우미 ---------- */
let toastT;
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastT); toastT = setTimeout(() => { t.className = 'toast' + (err ? ' err' : ''); }, err ? 4200 : 2200);
}
function errMsg(e) {
  const m = (e && (e.message || e.error_description || e.msg)) || String(e);
  if (/row-level security|permission denied/i.test(m)) return '권한이 없습니다.';
  if (/duplicate key.*(clients|vendors)_name/i.test(m)) return '같은 이름이 이미 있습니다.';
  if (/violates foreign key.*projects_client/i.test(m) || /clients.*still referenced/i.test(m)) return '이 고객사의 프로젝트가 있어 삭제할 수 없습니다.';
  if (/violates foreign key.*outsourcings_vendor/i.test(m) || /vendors.*still referenced/i.test(m)) return '이 업체의 외주 기록이 있어 삭제할 수 없습니다.';
  if (/Invalid login credentials/i.test(m)) return '이메일 또는 비밀번호가 맞지 않습니다.';
  if (/Email not confirmed/i.test(m)) return '메일함에서 인증을 먼저 완료해 주세요.';
  if (/already registered/i.test(m)) return '이미 가입된 이메일입니다. 로그인해 주세요.';
  return m;
}
async function run(promise, okMsg) {
  const { data, error } = await promise;
  if (error) { toast(errMsg(error), true); throw error; }
  if (okMsg) toast(okMsg);
  return data;
}
function openModal(title, html, size = '') {
  $('#mTitle').textContent = title;
  $('#mBody').innerHTML = html;
  $('.mbox').className = 'mbox ' + size;
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
  return $('#mBody');
}
function closeModal() { $('#modal').hidden = true; document.body.style.overflow = ''; S.openPid = null; S.histOpen = null; }
function opts(list, sel, blank) {
  return (blank != null ? `<option value="">${esc(blank)}</option>` : '') +
    list.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}"${String(v) === String(sel ?? '') ? ' selected' : ''}>${esc(l)}</option>`; }).join('');
}
function moneyInput(el) {
  el.addEventListener('input', () => {
    const raw = el.value.replace(/[^\d.]/g, '');
    if (!raw) { el.value = ''; return; }
    const [i, f] = raw.split('.');
    el.value = Number(i || 0).toLocaleString('ko-KR') + (f != null ? '.' + f.slice(0, 2) : '');
  });
}
function bindMoney(root) { $$('input[data-money]', root).forEach(moneyInput); $$('input[data-vat]', root).forEach(vatButton); }
// 모든 금액은 공급가액(부가세 별도). 통장 금액(부가세 포함)을 넣었으면 ÷1.1 버튼으로 공급가로 바꿈
function vatButton(el) {
  if (el.nextElementSibling && el.nextElementSibling.classList.contains('vatbtn')) return;
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'vatbtn'; b.textContent = '÷1.1';
  b.title = '부가세 포함 금액(통장 금액)을 넣었으면 눌러서 공급가액으로 바꿉니다';
  b.setAttribute('aria-label', '부가세 포함 금액을 공급가액으로 바꾸기');
  b.onclick = () => { const n = parseNum(el.value); if (!(n > 0)) { el.focus(); return; } el.value = Math.round(n / 1.1).toLocaleString('ko-KR'); el.dispatchEvent(new Event('change', { bubbles: true })); };
  el.after(b);
}
function formData(form) { return Object.fromEntries(new FormData(form).entries()); }
const nz = v => (v === '' || v == null ? null : v);

/* ---------- 데이터 ---------- */
async function fetchAll(table, order = [['id', true]]) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select('*').range(from, from + 999);
    for (const [col, asc] of order) q = q.order(col, { ascending: asc });
    const { data, error } = await q;
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}
async function loadAll() {
  const [members, clients, vendors, projects, outs, refs] = await Promise.all([
    fetchAll('members', [['created_at', true]]),
    fetchAll('clients', [['name', true]]),
    fetchAll('vendors', [['name', true]]),
    fetchAll('projects', [['ordered_on', false], ['id', false]]),
    fetchAll('outsourcings', [['id', true]]),
    // 참고 자료 표(03_project_refs.sql)가 아직 없으면 그 칸만 안내하고 나머지는 정상 동작
    fetchAll('project_refs', [['created_at', true], ['id', true]]).then(r => { S.refsOff = false; return r; }, () => { S.refsOff = true; return []; })
  ]);
  Object.assign(S, { members, clients, vendors, outs, refs });
  S.projects = projects.filter(p => !p.deleted_at);
  S.trash = projects.filter(p => p.deleted_at);
  const meRow = members.find(x => x.id === S.user.id); if (meRow) S.member = meRow;
  if (isFin()) {
    const [fin, ofin, money, pays, omoney, opays, vacc, accts, exps, bals, invs, lines, plans, ...R10] = await Promise.all([
      fetchAll('project_finance', [['project_id', true]]),
      fetchAll('outsourcing_finance', [['outsourcing_id', true]]),
      fetchAll('project_money', [['project_id', true]]),
      fetchAll('project_payments', [['paid_on', true], ['id', true]]),
      fetchAll('outsourcing_money', [['outsourcing_id', true]]),
      fetchAll('outsourcing_payments', [['paid_on', true], ['id', true]]),
      fetchAll('vendor_accounts', [['vendor_id', true]]),
      // 📒 회계 표(06_accounting.sql)가 아직 없으면 회계 화면만 안내
      fetchAll('account_codes', [['sort', true], ['id', true]]).then(r => { S.accOff = false; return r; }, () => { S.accOff = true; return []; }),
      fetchAll('expenses', [['spent_on', true], ['id', true]]).catch(() => []),
      // 📊 재무분석 표(07_financials.sql)가 아직 없으면 재무분석 화면만 안내
      fetchAll('fin_balances', [['as_of', true]]).then(r => { S.faOff = false; return r; }, () => { S.faOff = true; return []; }),
      // 🧾 세금계산서 표(08_tax_invoices.sql)가 아직 없으면 세금계산서 칸 · 기준만 숨김
      fetchAll('tax_invoices', [['issued_on', true], ['id', true]]).then(r => { S.invOff = false; return r; }, () => { S.invOff = true; return []; }),
      // 🏦 거래내역 · 📅 자금 계획 표(09_auto_records.sql)가 아직 없으면 그 화면만 안내
      fetchAll('import_lines', [['id', true]]).then(r => { S.lineOff = false; return r; }, () => { S.lineOff = true; return []; }),
      fetchAll('cash_plans', [['due_on', true], ['id', true]]).catch(() => []),
      // 🎯 예산 · 🔁 반복 경비 · 🏗 고정자산 · 📑 계약 · 🧾 경비 청구 표(10_planning.sql)가 아직 없으면 그 화면만 안내
      fetchAll('contracts', [['start_on', true], ['id', true]]).then(r => { S.planOff = false; return r; }, () => { S.planOff = true; return []; }),
      fetchAll('budgets', [['year', true], ['month', true], ['id', true]]).catch(() => []),
      fetchAll('recurring_expenses', [['id', true]]).catch(() => []),
      fetchAll('fixed_assets', [['acquired_on', true], ['id', true]]).catch(() => []),
      fetchAll('expense_claims', [['spent_on', false], ['id', false]]).catch(() => [])
    ]);
    Object.assign(S, { fin: by(fin, 'project_id'), ofin: by(ofin, 'outsourcing_id'), money: by(money, 'project_id'), pays, omoney: by(omoney, 'outsourcing_id'), opays, vacc: by(vacc, 'vendor_id'), accts, exps, bals, invs, lines, plans,
      contracts: R10[0], budgets: R10[1], recurs: R10[2], assets: R10[3], claims: R10[4] });
  } else {
    // 직원: 본인 경비 청구만 (DB 권한으로 본인 것만 옴)
    const claims = await fetchAll('expense_claims', [['spent_on', false], ['id', false]]).then(r => { S.planOff = false; return r; }, () => { S.planOff = true; return []; });
    Object.assign(S, { fin: {}, ofin: {}, money: {}, pays: [], omoney: {}, opays: [], vacc: {}, accts: [], exps: [], bals: [], invs: [], lines: [], plans: [], budgets: [], recurs: [], assets: [], contracts: [], claims });
  }
  const curs = currencies();
  if (!curs.includes(S.cur)) S.cur = curs[0] || 'KRW';
}
async function refresh() {
  try { await loadAll(); } catch (e) { toast(errMsg(e), true); return; }
  renderChrome(); render();
  if (S.openPid && !$('#modal').hidden) projectModal(S.openPid, true);
}
const clientName = id => (S.clients.find(c => c.id === id) || {}).name || '';
const vendorName = id => (S.vendors.find(v => v.id === id) || {}).name || '';
const memberName = id => { const m = S.members.find(x => x.id === id); return m ? (m.name || m.email) : ''; };
const projCur = pid => (S.money[pid] || {}).currency || 'KRW';
const finOf = pid => S.fin[pid] || { amount: 0, paid: 0, receivable: 0, out_cost: 0, out_paid: 0, out_unpaid: 0, margin: 0, margin_rate: null, currency: projCur(pid) };
const outsOf = pid => S.outs.filter(o => o.project_id === pid);
const refsOf = pid => S.refs.filter(r => r.project_id === pid);
const BUCKET = 'project-files', MAX_FILE = 20 * 1024 * 1024;
function fmtSize(n) { n = Number(n) || 0; return n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : n >= 1024 ? Math.round(n / 1024) + 'KB' : n + 'B'; }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }
function normUrl(v) { v = (v || '').trim(); if (v && !/^[a-z][a-z0-9+.-]*:/i.test(v)) v = 'https://' + v; return v; }
const fileIcon = r => /^image\//.test(r.mime || '') ? '🖼' : /pdf/.test(r.mime || '') || /\.pdf$/i.test(r.file_name || '') ? '📕' : /(sheet|excel|csv)/.test(r.mime || '') ? '📊' : /(presentation|powerpoint)/.test(r.mime || '') ? '📽' : /^video\//.test(r.mime || '') ? '🎬' : '📄';
function currencies() {
  const set = new Set(Object.values(S.money).map(m => m.currency));
  set.add('KRW');
  return CURRENCIES.filter(c => set.has(c));
}
const approvedMembers = () => S.members.filter(m => m.status === 'approved');

/* ---------- 인증 ---------- */
function gateShow(which) {
  $('#gate').hidden = false; $('#app').hidden = true;
  for (const id of ['gLoading', 'gLogin', 'gWait', 'gSetup']) $('#' + id).hidden = id !== which;
}
let gMode = 'login';
function setGateMode(mode) {
  gMode = mode;
  $$('[data-gtab]').forEach(b => b.classList.toggle('on', b.dataset.gtab === mode));
  $('.sname').hidden = mode !== 'signup';
  $('#gLogin [name=name]').required = mode === 'signup';
  $('#gLogin [name=password]').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  $('#gSubmit').textContent = mode === 'signup' ? '가입 신청' : '로그인';
  $('#gForgot').hidden = mode !== 'login';
  $('#gErr').textContent = ''; $('#gErr').className = 'gerr';
}
async function onGateSubmit(e) {
  e.preventDefault();
  const f = formData(e.target), btn = $('#gSubmit'), out = $('#gErr');
  btn.disabled = true; out.textContent = ''; out.className = 'gerr';
  try {
    if (gMode === 'signup') {
      const { data, error } = await sb.auth.signUp({ email: f.email.trim(), password: f.password, options: { data: { name: f.name.trim() }, emailRedirectTo: location.href.split('#')[0] } });
      if (error) throw error;
      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) throw new Error('already registered');
      if (!data.session) {
        setGateMode('login');
        out.className = 'gerr ok'; out.textContent = '가입 신청 완료! 메일함의 인증 링크를 누른 뒤 로그인해 주세요.';
      }
    } else {
      const { error } = await sb.auth.signInWithPassword({ email: f.email.trim(), password: f.password });
      if (error) throw error;
    }
  } catch (err) { out.textContent = errMsg(err); }
  btn.disabled = false;
}
async function onForgot() {
  const email = $('#gLogin [name=email]').value.trim(), out = $('#gErr');
  if (!email) { out.textContent = '이메일을 먼저 입력해 주세요.'; return; }
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.href.split('#')[0] });
  out.className = error ? 'gerr' : 'gerr ok';
  out.textContent = error ? errMsg(error) : '비밀번호 재설정 메일을 보냈습니다.';
}
async function onSession(session) {
  if (!session) { S.user = null; S.member = null; gateShow('gLogin'); return; }
  S.user = session.user;
  const { data: m, error } = await sb.from('members').select('*').eq('id', S.user.id).maybeSingle();
  if (error) { gateShow('gLogin'); $('#gErr').textContent = errMsg(error); return; }
  S.member = m;
  if (!m || m.status !== 'approved') {
    gateShow('gWait');
    $('#gWaitMsg').textContent = m && m.status === 'rejected'
      ? '가입이 승인되지 않았습니다. 대표에게 문의해 주세요.'
      : `${S.user.email} — 대표가 승인하면 바로 사용할 수 있습니다.`;
    return;
  }
  try { await loadAll(); } catch (e) { toast(errMsg(e), true); }
  $('#gate').hidden = true; $('#app').hidden = false;
  const want = (location.hash || '').slice(1);
  go(VIEWS[want] ? want : S.view, true);
}

/* ---------- 화면 틀 ---------- */
function renderChrome() {
  $$('[data-fin]').forEach(el => { el.hidden = !isFin(); });
  $$('[data-owner]').forEach(el => { el.hidden = !isOwner(); });
  $('#meName').textContent = S.member.name || S.user.email;
  $('#meRole').textContent = ROLE_LABEL[S.member.role] + ' · ' + S.user.email;
  const pend = S.members.filter(m => m.status === 'pending').length;
  $('#pendingCnt').hidden = !(isOwner() && pend); $('#pendingCnt').textContent = pend;
  const od = overdueRecv().length;   // ⚠ 입금 예정일 지난 미수금 (cashplan.js)
  $('#overdueCnt').hidden = !od; $('#overdueCnt').textContent = od;
  const cc = claimCounts();   // 🧾 대표·재무: 결재 대기 · 직원: 반려된 내 청구 (work.js)
  $('#claimCnt').hidden = !cc; $('#claimCnt').textContent = cc;
  const ct = isFin() && !S.planOff ? ctAlerts().length : 0;   // 📑 끝나 가는 계약 · 프로젝트 안 만든 달
  $('#ctrCnt').hidden = !ct; $('#ctrCnt').textContent = ct;
}
function go(view, replace) {
  if ((['money', 'cash', 'bank', 'import', 'acc', 'fa', 'budget', 'assets', 'contracts'].includes(view) && !isFin()) || (['members', 'trash', 'settings'].includes(view) && !isOwner())) view = 'list';
  S.view = view;
  if (replace) history.replaceState(null, '', '#' + view); else history.pushState(null, '', '#' + view);
  renderChrome(); render();
}
function render() {
  const grp = TAB_OF[S.view] || S.view, tabs = TABS[grp];
  $$('#nav [data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === grp));
  $('#viewTitle').textContent = VIEWS[grp];
  const tb = $('#vtabs'), od = overdueRecv().length;
  tb.hidden = !tabs;
  tb.innerHTML = tabs ? tabs.map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${k === S.view}" class="${k === S.view ? 'on' : ''}">${l}${k === 'money' && od ? ` <span class="cnt" title="입금 예정일이 지난 미수금">${od}</span>` : ''}</button>`).join('') : '';
  $$('[data-tab]', tb).forEach(b => b.onclick = () => { if (b.dataset.tab !== S.view) go(b.dataset.tab); });
  const v = $('#view');
  ({ list: renderList, board: renderBoard, analysis: renderAnalysis, money: renderMoney, clients: renderClients, vendors: renderVendors, members: renderMembers, trash: renderTrash, import: v => renderImport(v), settings: v => renderSettings(v), acc: v => renderAcc(v), fa: v => renderFa(v), cash: v => renderCash(v), bank: v => renderBank(v), budget: v => renderBudget(v), assets: v => renderAssets(v), contracts: v => renderContracts(v), claims: v => renderClaims(v) })[S.view](v);
  if (S.view === 'list') addOverdueBanner(v);   // 💰 돈 관리에서는 미수금 표 맨 위에 같은 내용이 있음
}

/* ---------- 📋 리스트 ---------- */
function filtered(f = S.f) {
  const q = f.q.trim().toLowerCase();
  return S.projects.filter(p => {
    if (f.client && String(p.client_id) !== f.client) return false;
    if (f.manager === '_none' ? p.manager_id : (f.manager && p.manager_id !== f.manager)) return false;
    if (f.status === 'open' && ['완료', '취소'].includes(p.status)) return false;
    if (f.status === 'late' && !isLate(p)) return false;
    if (STATUSES.includes(f.status) && p.status !== f.status) return false;
    if (f.from && p.ordered_on < f.from) return false;
    if (f.to && p.ordered_on > f.to) return false;
    if (q) {
      const hay = [p.title, clientName(p.client_id), p.client_contact_name, p.work_type, memberName(p.manager_id), p.memo, ...outsOf(p.id).map(o => vendorName(o.vendor_id)), ...refsOf(p.id).map(r => (r.title || '') + ' ' + (r.memo || ''))].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
function renderList(v) {
  const f = S.f, fin = isFin(), rows = filtered();
  // 기본 필터(진행 중)에 가려진 완료 · 취소 건 — 엑셀로 올린 지난 프로젝트가 안 보인다고 느끼지 않게 알려 줌
  const hid = f.status === 'open' ? filtered({ ...f, status: '' }).length - rows.length : 0;
  const hidMsg = hid ? `<div class="list-hid"><span>완료 · 취소된 프로젝트 <b>${hid}건</b>은 숨겨져 있습니다 (상태: 진행 중)</span><button class="btn xs" type="button" data-showall>모두 보기</button></div>` : '';
  v.innerHTML = `
  <div class="filters">
    <input class="q" type="search" placeholder="검색: 프로젝트·고객사·담당자·외주업체" value="${esc(f.q)}" data-f="q" aria-label="검색">
    <select data-f="client" aria-label="고객사">${opts(S.clients.map(c => [c.id, c.name]), f.client, '고객사 전체')}</select>
    <select data-f="manager" aria-label="담당자">${opts([...approvedMembers().map(m => [m.id, m.name || m.email]), ['_none', '담당자 없음']], f.manager, '담당자 전체')}</select>
    <select data-f="status" aria-label="상태">${opts([['', '상태 전체'], ['open', '진행 중 (완료·취소 제외)'], ['late', '⚠ 지연'], ...STATUSES], f.status)}</select>
    <span class="dates">수주일 <input type="date" data-f="from" value="${esc(f.from)}" aria-label="수주일 시작"> ~ <input type="date" data-f="to" value="${esc(f.to)}" aria-label="수주일 끝"></span>
    ${f.q || f.client || f.manager || f.status !== 'open' || f.from || f.to ? '<button class="lnk" data-reset>필터 초기화</button>' : ''}
    <button class="btn sm xls" type="button" data-xls="list" title="지금 보이는 프로젝트를 엑셀로 내려받기">⬇ 엑셀</button>
  </div>
  ${fin ? listSummary(rows) : ''}
  ${hidMsg}
  <div class="tblwrap"><table>
    <thead><tr><th>수주일</th><th>프로젝트 · 고객사</th><th>업무 유형</th><th>담당자</th><th>상태</th><th>마감</th>
      ${fin ? '<th class="r">수주액</th><th class="r">미수금</th><th class="r">외주 미지급</th><th class="r">마진</th>' : '<th>외주</th>'}</tr></thead>
    <tbody>${rows.map(p => {
      const x = finOf(p.id), cur = x.currency, os = outsOf(p.id);
      return `<tr class="click" data-pid="${p.id}">
        <td class="num dim">${fmtDate(p.ordered_on)}</td>
        <td class="pt"><b>${esc(p.title)}${isLate(p) ? '<span class="tag">지연</span>' : ''}</b><span>${esc(clientName(p.client_id) || '고객사 미지정')}${p.client_contact_name ? ' · ' + esc(p.client_contact_name) : ''}</span></td>
        <td>${esc(p.work_type || '')}</td>
        <td>${esc(memberName(p.manager_id)) || '<span class="dim">—</span>'}</td>
        <td><span class="badge st-${esc(p.status)}">${esc(p.status)}</span></td>
        <td>${ddayHTML(p)}</td>
        ${fin ? `<td class="r num">${x.amount ? fmtMoney(x.amount, cur) : '<span class="dim">—</span>'}</td>
          <td class="r num ${x.receivable > 0 && p.status !== '취소' ? 'warnc' : 'dim'}">${p.status === '취소' ? '취소' : x.receivable > 0 ? fmtMoney(x.receivable, cur) : x.amount ? '완납' : '—'}</td>
          <td class="r num ${x.out_unpaid > 0 ? 'warnc' : 'dim'}">${x.out_unpaid > 0 ? fmtMoney(x.out_unpaid, cur) : x.out_cost ? '지급 완료' : '—'}</td>
          <td class="r num"><span class="${x.margin < 0 ? 'neg' : ''}">${x.amount || x.out_cost ? fmtMoney(x.margin, cur) : '—'}</span>${x.margin_rate != null ? `<br><span class="dim">${pct(x.margin_rate)}</span>` : ''}</td>`
        : `<td class="dim">${os.length ? esc(os.map(o => vendorName(o.vendor_id)).join(', ')) : '—'}</td>`}
      </tr>`;
    }).join('') || `<tr><td colspan="10" class="empty">${S.projects.length ? '조건에 맞는 프로젝트가 없습니다.' : '아직 프로젝트가 없습니다. 오른쪽 위 “+ 새 프로젝트”로 시작하세요.'}</td></tr>`}</tbody>
  </table></div>
  <p class="note">${rows.length}건 표시 · 행을 누르면 상세(입금·외주 기록)가 열립니다.${fin && currencies().length > 1 ? ' 합계 카드는 원화(KRW) 기준입니다.' : ''}</p>`;
  $$('[data-f]', v).forEach(el => el.addEventListener(el.tagName === 'INPUT' && el.type === 'search' ? 'input' : 'change', () => {
    S.f[el.dataset.f] = el.value;
    if (el.dataset.f === 'q') { renderListRows(); return; }
    renderList(v);
  }));
  $('[data-xls=list]', v).onclick = exportList;
  const r = $('[data-reset]', v); if (r) r.onclick = () => { S.f = { q: '', client: '', manager: '', status: 'open', from: '', to: '' }; renderList(v); };
  const sa = $('[data-showall]', v); if (sa) sa.onclick = () => { S.f.status = ''; renderList(v); };
  $$('tr[data-pid]', v).forEach(tr => tr.onclick = () => projectModal(Number(tr.dataset.pid)));
}
// 검색어 입력 중에는 입력칸 포커스를 유지하려고 표 부분만 다시 그림
function renderListRows() {
  const v = $('#view'), q = $('input[data-f=q]', v), pos = q.selectionStart;
  renderList(v);
  const n = $('input[data-f=q]', v); n.focus(); try { n.setSelectionRange(pos, pos); } catch { }
}
function listSummary(rows) {
  const ks = rows.filter(p => projCur(p.id) === 'KRW' && p.status !== '취소').map(p => finOf(p.id));
  const amount = sum(ks, x => x.amount), recv = sum(ks, x => Math.max(0, x.receivable)), ou = sum(ks, x => Math.max(0, x.out_unpaid)), mg = sum(ks, x => x.margin);
  return `<div class="cards">
    <div class="kpi"><div class="l">수주액 합계</div><div class="n">${fmtMoney(amount)}</div><div class="s">${rows.length}건 (취소 제외)</div></div>
    <div class="kpi warn"><div class="l">미수금</div><div class="n">${fmtMoney(recv)}</div></div>
    <div class="kpi warn"><div class="l">외주 미지급</div><div class="n">${fmtMoney(ou)}</div></div>
    <div class="kpi good"><div class="l">마진</div><div class="n">${fmtMoney(mg)}</div><div class="s">마진율 ${amount ? pct(mg / amount * 100) : '—'}</div></div>
  </div>`;
}

/* ---------- 🗂 작업진행 (보드) ---------- */
function renderBoard(v) {
  const ps = S.projects, late = ps.filter(isLate), t = today();
  const week = ps.filter(p => p.due_date && !['완료', '취소', '보류'].includes(p.status) && p.due_date >= t && daysBetween(t, p.due_date) <= 7);
  const card = p => {
    const os = outsOf(p.id);
    return `<div class="card${isLate(p) ? ' late' : ''}" draggable="true" data-pid="${p.id}">
      <div class="t">${esc(p.title)}</div>
      <div class="m"><span>${esc(clientName(p.client_id) || '고객사 미지정')}</span>${p.work_type ? `<span>· ${esc(p.work_type)}</span>` : ''}</div>
      <div class="m">${ddayHTML(p)}${p.manager_id ? `<span>👤 ${esc(memberName(p.manager_id))}</span>` : ''}${os.length ? `<span>🤝 외주 ${os.length}</span>` : ''}${refsOf(p.id).length ? `<span>📎 ${refsOf(p.id).length}</span>` : ''}</div>
      ${p.status === '보류' || p.status === '취소' ? (p.hold_reason ? `<div class="m">사유: ${esc(p.hold_reason)}</div>` : '') : ''}
    </div>`;
  };
  const col = (st, list, extra = '') => `<div class="col" data-st="${st}"><div class="colh"><span class="badge st-${st}">${st}</span><span class="c">${list.length}건</span></div>${list.map(card).join('')}${extra}</div>`;
  const doneAll = ps.filter(p => p.status === '완료').sort((a, b) => (b.done_on || '').localeCompare(a.done_on || ''));
  const doneShow = S.boardDoneAll ? doneAll : doneAll.slice(0, 8);
  const sortDue = l => l.sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999'));
  v.innerHTML = `
  <div class="cards">
    <div class="kpi"><div class="l">진행 중</div><div class="n">${ps.filter(p => ['수주', '진행', '검수'].includes(p.status)).length}건</div></div>
    <div class="kpi ${late.length ? 'bad' : ''}"><div class="l">마감 지연</div><div class="n">${late.length}건</div></div>
    <div class="kpi ${week.length ? 'warn' : ''}"><div class="l">7일 안에 마감</div><div class="n">${week.length}건</div></div>
    <div class="kpi"><div class="l">보류 · 취소</div><div class="n">${ps.filter(p => OTHER.includes(p.status)).length}건</div></div>
  </div>
  <div class="board">
    ${col('수주', sortDue(ps.filter(p => p.status === '수주')))}
    ${col('진행', sortDue(ps.filter(p => p.status === '진행')))}
    ${col('검수', sortDue(ps.filter(p => p.status === '검수')))}
    ${col('완료', doneShow, doneAll.length > 8 ? `<button class="more" data-more>${S.boardDoneAll ? '최근 8건만 보기' : `완료 ${doneAll.length}건 모두 보기`}</button>` : '')}
  </div>
  <div class="holdrow">${col('보류', ps.filter(p => p.status === '보류'))}</div>
  <div class="holdrow">${col('취소', ps.filter(p => p.status === '취소'))}</div>
  <p class="note">카드를 끌어서 다른 단계로 옮기면 상태가 바로 바뀝니다. 카드를 누르면 상세가 열립니다. 빨간 테두리 = 마감 지연.</p>`;
  const m = $('[data-more]', v); if (m) m.onclick = () => { S.boardDoneAll = !S.boardDoneAll; renderBoard(v); };
  let dragId = null;
  $$('.card', v).forEach(c => {
    c.onclick = () => projectModal(Number(c.dataset.pid));
    c.ondragstart = e => { dragId = Number(c.dataset.pid); c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.dataset.pid); };
    c.ondragend = () => c.classList.remove('dragging');
  });
  $$('.col', v).forEach(col => {
    col.ondragover = e => { e.preventDefault(); col.classList.add('drag'); };
    col.ondragleave = () => col.classList.remove('drag');
    col.ondrop = async e => {
      e.preventDefault(); col.classList.remove('drag');
      const pid = dragId || Number(e.dataTransfer.getData('text/plain')), st = col.dataset.st;
      const p = S.projects.find(x => x.id === pid);
      if (!p || p.status === st) return;
      let patch = { status: st };
      if (OTHER.includes(st)) {
        const why = prompt(`${st} 사유 (선택)`, p.hold_reason || '');
        if (why === null) return;
        patch.hold_reason = why.trim() || null;
      }
      try { await run(sb.from('projects').update(patch).eq('id', pid), `“${p.title}” → ${st}`); } catch { return; }
      refresh();
    };
  });
}

/* ---------- 📈 분석 ---------- */
function periodRange() {
  const y = new Date().getFullYear(), t = today();
  if (S.period === 'year') return [`${y}-01-01`, `${y}-12-31`];
  if (S.period === 'last') return [`${y - 1}-01-01`, `${y - 1}-12-31`];
  if (S.period === '12m') { const d = new Date(); d.setMonth(d.getMonth() - 11, 1); return [d.toISOString().slice(0, 8) + '01', t]; }
  return ['0000-01-01', '9999-12-31'];
}
function monthsBetween(a, b) {
  const out = []; let [y, m] = a.slice(0, 7).split('-').map(Number); const [Y, M] = b.slice(0, 7).split('-').map(Number);
  while (y < Y || (y === Y && m <= M)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } if (out.length > 240) break; }
  return out;
}
function curPicker() {
  const cs = currencies();
  return cs.length > 1 ? `<div class="seg inline" data-cur>${cs.map(c => `<button type="button" data-c="${c}" class="${c === S.cur ? 'on' : ''}">${c}</button>`).join('')}</div>` : '';
}
function bindCur(v, fn) { $$('[data-cur] [data-c]', v).forEach(b => b.onclick = () => { S.cur = b.dataset.c; fn(v); }); }
function barList(rows, valKey, fmt, sub) {
  if (!rows.length) return '<div class="empty">데이터가 없습니다.</div>';
  const max = Math.max(...rows.map(r => Math.abs(r[valKey])), 1);
  return rows.map(r => `<div class="bar"><div class="bl"><span>${esc(r.name)}</span><span class="num">${fmt(r[valKey])}${sub ? ` <span class="dim">${sub(r)}</span>` : ''}</span></div>
    <div class="bt"><i style="width:${Math.max(0, r[valKey]) / max * 100}%"></i></div></div>`).join('');
}
function renderAnalysis(v) {
  const fin = isFin(), [a, b] = periodRange(), cur = S.cur;
  const ps = S.projects.filter(p => p.ordered_on >= a && p.ordered_on <= b);
  const live = ps.filter(p => p.status !== '취소');
  const money = live.filter(p => projCur(p.id) === cur);
  const head = `<div class="filters">
    <div class="seg inline" data-period>${[['year', '올해'], ['last', '작년'], ['12m', '최근 12개월'], ['all', '전체']].map(([k, l]) => `<button type="button" data-p="${k}" class="${S.period === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${fin ? curPicker() : ''}<span class="dim" style="font-size:.8rem">수주일 기준 · 취소 건 제외</span></div>`;

  const group = (list, keyFn, nameFn) => {
    const m = new Map();
    for (const p of list) {
      for (const k of [].concat(keyFn(p))) {
        if (!m.has(k)) m.set(k, { name: nameFn(k), n: 0, amount: 0, margin: 0, late: 0, open: 0 });
        const g = m.get(k), x = finOf(p.id);
        g.n++; g.amount += x.amount; g.margin += x.margin; if (isLate(p)) g.late++; if (['수주', '진행', '검수'].includes(p.status)) g.open++;
      }
    }
    return [...m.values()];
  };
  const byClient = group(fin ? money : live, p => p.client_id ?? 0, k => clientName(k) || '고객사 미지정');
  const byMgr = group(fin ? money : live, p => p.manager_id ?? '_', k => k === '_' ? '담당자 없음' : memberName(k) || '(퇴사·삭제)');
  // 외주업체별
  const vend = new Map();
  for (const o of S.outs) {
    const p = S.projects.find(x => x.id === o.project_id);
    if (!p || p.status === '취소' || p.ordered_on < a || p.ordered_on > b) continue;
    if (fin && projCur(p.id) !== cur) continue;
    if (!vend.has(o.vendor_id)) vend.set(o.vendor_id, { name: vendorName(o.vendor_id), n: 0, cost: 0, paid: 0, unpaid: 0 });
    const g = vend.get(o.vendor_id), x = S.ofin[o.id] || { cost: 0, paid: 0, unpaid: 0 };
    g.n++; g.cost += Number(x.cost); g.paid += Number(x.paid); g.unpaid += Number(x.unpaid);
  }
  const byVendor = [...vend.values()];
  const amount = sum(money, p => finOf(p.id).amount), margin = sum(money, p => finOf(p.id).margin);
  const months = monthsBetween(S.period === 'all' ? (live.map(p => p.ordered_on).sort()[0] || today()) : a, S.period === 'year' || S.period === 'last' ? b : today());

  const tbl = (rows, cols) => rows.length ? `<div class="tblwrap"><table><thead><tr>${cols.map(c => `<th class="${c.r ? 'r' : ''}">${c.h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr>${cols.map(c => `<td class="${c.r ? 'r num' : ''}">${c.f(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<div class="empty">데이터가 없습니다.</div>';

  let html = head + `<div class="cards">
    <div class="kpi"><div class="l">수주 건수</div><div class="n">${live.length}건</div><div class="s">진행 중 ${live.filter(p => ['수주', '진행', '검수'].includes(p.status)).length} · 완료 ${live.filter(p => p.status === '완료').length}</div></div>
    <div class="kpi ${live.filter(isLate).length ? 'bad' : ''}"><div class="l">마감 지연</div><div class="n">${live.filter(isLate).length}건</div></div>
    ${fin ? `<div class="kpi acc"><div class="l">수주액</div><div class="n">${fmtMoney(amount, cur)}</div></div>
    <div class="kpi good"><div class="l">마진 · 마진율</div><div class="n">${fmtMoney(margin, cur)}</div><div class="s">${amount ? pct(margin / amount * 100) : '—'}</div></div>` : ''}
  </div><div class="grid2">`;

  if (fin) {
    const monthly = months.map(mo => { const l = money.filter(p => p.ordered_on.startsWith(mo)); return { mo, amount: sum(l, p => finOf(p.id).amount), margin: sum(l, p => finOf(p.id).margin), n: l.length }; });
    html += `<div class="panel wide"><h3>월별 추이 <span class="dim">수주액 · 마진 (${cur})</span></h3>${monthChart(monthly, cur)}</div>
    <div class="panel"><h3>고객사별 <span class="dim">수주액 순</span></h3>${tbl(byClient.sort((x, y) => y.amount - x.amount), [
      { h: '고객사', f: r => esc(r.name) }, { h: '건수', r: 1, f: r => r.n }, { h: '수주액', r: 1, f: r => fmtMoney(r.amount, cur) },
      { h: '마진', r: 1, f: r => `<span class="${r.margin < 0 ? 'neg' : ''}">${fmtMoney(r.margin, cur)}</span>` }, { h: '마진율', r: 1, f: r => r.amount ? pct(r.margin / r.amount * 100) : '—' }])}</div>
    <div class="panel"><h3>외주업체별 <span class="dim">외주비 순</span></h3>${tbl(byVendor.sort((x, y) => y.cost - x.cost), [
      { h: '외주업체', f: r => esc(r.name) }, { h: '건수', r: 1, f: r => r.n }, { h: '외주비', r: 1, f: r => fmtMoney(r.cost, cur) },
      { h: '지급', r: 1, f: r => fmtMoney(r.paid, cur) }, { h: '미지급', r: 1, f: r => `<span class="${r.unpaid > 0 ? 'warnc' : 'dim'}">${fmtMoney(r.unpaid, cur)}</span>` }])}</div>
    <div class="panel wide"><h3>내부 담당자별</h3>${tbl(byMgr.sort((x, y) => y.amount - x.amount), [
      { h: '담당자', f: r => esc(r.name) }, { h: '건수', r: 1, f: r => r.n }, { h: '진행 중', r: 1, f: r => r.open }, { h: '지연', r: 1, f: r => r.late ? `<span class="neg">${r.late}</span>` : 0 },
      { h: '수주액', r: 1, f: r => fmtMoney(r.amount, cur) }, { h: '마진', r: 1, f: r => fmtMoney(r.margin, cur) }, { h: '마진율', r: 1, f: r => r.amount ? pct(r.margin / r.amount * 100) : '—' }])}</div>`;
  } else {
    const monthly = months.map(mo => ({ mo, amount: live.filter(p => p.ordered_on.startsWith(mo)).length, margin: 0 }));
    html += `<div class="panel wide"><h3>월별 수주 건수</h3>${monthChart(monthly, null)}</div>
    <div class="panel"><h3>고객사별 건수</h3>${barList(byClient.sort((x, y) => y.n - x.n), 'n', n => n + '건')}</div>
    <div class="panel"><h3>외주업체별 건수</h3>${barList(byVendor.sort((x, y) => y.n - x.n), 'n', n => n + '건')}</div>
    <div class="panel wide"><h3>내부 담당자별</h3>${tbl(byMgr.sort((x, y) => y.n - x.n), [
      { h: '담당자', f: r => esc(r.name) }, { h: '건수', r: 1, f: r => r.n }, { h: '진행 중', r: 1, f: r => r.open }, { h: '지연', r: 1, f: r => r.late ? `<span class="neg">${r.late}</span>` : 0 }])}</div>`;
  }
  v.innerHTML = html + '</div>';
  $$('[data-period] [data-p]', v).forEach(bt => bt.onclick = () => { S.period = bt.dataset.p; renderAnalysis(v); });
  bindCur(v, renderAnalysis);
}
function monthChart(rows, cur) {
  if (!rows.length) return '<div class="empty">데이터가 없습니다.</div>';
  const avail = ($('#view').clientWidth || 900) - 40;
  const W = Math.max(560, rows.length * 44, avail), H = 220, pl = 54, pb = 26, pt = 10, ih = H - pb - pt, iw = W - pl - 10;
  const max = Math.max(...rows.map(r => Math.max(r.amount, r.margin)), 1), min = Math.min(0, ...rows.map(r => r.margin));
  const span = max - min, y = val => pt + (max - val) / span * ih, bw = iw / rows.length;
  const two = cur != null, w = two ? Math.min(18, bw * .32) : Math.min(28, bw * .5);
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const val = min + span * i / 4, yy = y(val);
    g += `<line x1="${pl}" x2="${W - 10}" y1="${yy}" y2="${yy}" stroke="rgba(20,20,30,.08)"/><text x="${pl - 6}" y="${yy + 4}" text-anchor="end" font-size="10" fill="rgba(29,29,31,.5)">${cur ? fmtShort(val, cur) : Math.round(val)}</text>`;
  }
  rows.forEach((r, i) => {
    const cx = pl + bw * i + bw / 2, z = y(0);
    const bar = (val, x, color, label) => { const yy = y(Math.max(val, 0)), h = Math.abs(y(val) - z); return `<rect x="${x}" y="${val >= 0 ? yy : z}" width="${w}" height="${Math.max(h, val ? 1 : 0)}" rx="3" fill="${color}"><title>${r.mo} ${label} ${cur ? fmtMoney(val, cur) : val + '건'}</title></rect>`; };
    g += two ? bar(r.amount, cx - w - 1, '#f5a83a', '수주액') + bar(r.margin, cx + 1, r.margin < 0 ? '#d9334a' : '#1f9d63', '마진') : bar(r.amount, cx - w / 2, '#f5a83a', '수주');
    g += `<text x="${cx}" y="${H - 8}" text-anchor="middle" font-size="10.5" fill="rgba(29,29,31,.6)">${r.mo.slice(2).replace('-', '.')}</text>`;
  });
  return `${two ? '<div class="legend"><span><i style="background:#f5a83a"></i>수주액</span><span><i style="background:#1f9d63"></i>마진</span></div>' : ''}
    <div class="chart"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="월별 추이">${g}</svg></div>`;
}

/* ---------- 💰 매출 · 정산 ---------- */
function renderMoney(v) {
  if (!isFin()) { v.innerHTML = '<div class="empty">대표·재무 권한이 필요합니다.</div>'; return; }
  const cur = S.cur, t = today();
  const years = [...new Set([String(new Date().getFullYear()), ...S.projects.map(p => p.ordered_on.slice(0, 4)), ...S.pays.map(x => x.paid_on.slice(0, 4))])].sort().reverse();
  if (!years.includes(S.year)) S.year = years[0];
  const ps = S.projects.filter(p => projCur(p.id) === cur);
  const live = ps.filter(p => p.status !== '취소');
  const pmap = by(S.projects, 'id');
  const pays = S.pays.filter(x => pmap[x.project_id] && projCur(x.project_id) === cur);
  const omap = by(S.outs, 'id');
  const opays = S.opays.filter(x => omap[x.outsourcing_id] && pmap[omap[x.outsourcing_id].project_id] && projCur(omap[x.outsourcing_id].project_id) === cur);
  const signed = x => x.kind === '환불' ? -Number(x.amount) : Number(x.amount);

  // 연간 합계
  const yl = live.filter(p => p.ordered_on.startsWith(S.year));
  const yAmount = sum(yl, p => finOf(p.id).amount), yCost = sum(yl, p => finOf(p.id).out_cost);
  const yIn = sum(pays.filter(x => x.paid_on.startsWith(S.year)), signed), yOut = sum(opays.filter(x => x.paid_on.startsWith(S.year)), x => x.amount);
  // 전체 미수 · 미지급 (기간 무관)
  // 미수금: 입금 예정일 기준 — 지난 것(오래된 순) → 다가오는 것(가까운 순) → 예정일 없음 (📅 자금 계획과 같은 예정일)
  const recv = live.map(p => ({ p, x: finOf(p.id), e: expectIn(p) })).filter(r => r.x.receivable > 0)
    .map(r => ({ ...r, dd: r.e.date ? daysBetween(t, r.e.date) : null }))
    .sort((a, b) => (a.dd == null) - (b.dd == null) || (a.dd ?? 0) - (b.dd ?? 0) || a.p.ordered_on.localeCompare(b.p.ordered_on) || a.p.id - b.p.id);
  const recvOver = recv.filter(r => r.dd != null && r.dd < 0);
  const unpaid = S.outs.map(o => ({ o, p: pmap[o.project_id], x: S.ofin[o.id] || { cost: 0, paid: 0, unpaid: 0 } }))
    .filter(r => r.p && projCur(r.p.id) === cur && Number(r.x.unpaid) > 0)
    .sort((a, b) => a.o.created_at.localeCompare(b.o.created_at));
  const recvSum = sum(recv, r => r.x.receivable), unpaidSum = sum(unpaid, r => r.x.unpaid);

  const months = Array.from({ length: 12 }, (_, i) => `${S.year}-${String(i + 1).padStart(2, '0')}`);
  const mrows = months.map(mo => {
    const l = live.filter(p => p.ordered_on.startsWith(mo));
    return { mo, n: l.length, amount: sum(l, p => finOf(p.id).amount), cost: sum(l, p => finOf(p.id).out_cost), margin: sum(l, p => finOf(p.id).margin),
      inn: sum(pays.filter(x => x.paid_on.startsWith(mo)), signed), out: sum(opays.filter(x => x.paid_on.startsWith(mo)), x => x.amount) };
  });
  const F = n => fmtMoney(n, cur);
  S.mx = { cur, year: S.year, yl, yAmount, yCost, yIn, yOut, recv, unpaid, recvSum, unpaidSum, mrows };   // ⬇ 엑셀 (extras.js)

  v.innerHTML = `
  <div class="filters">
    <select data-year aria-label="연도">${opts(years.map(y => [y, y + '년']), S.year)}</select>
    ${curPicker()}
    <span class="dim" style="font-size:.8rem">수주·외주비·마진 = 수주일 기준 · 입금·지급 = 실제 날짜 기준 · 취소 건 제외</span>
    <button class="btn sm xls" type="button" data-xls="money" title="요약·미수금·외주 미지급·월별을 엑셀로 내려받기">⬇ 엑셀</button>
  </div>
  <div class="cards">
    <div class="kpi acc"><div class="l">${S.year}년 수주액</div><div class="n">${F(yAmount)}</div><div class="s">${yl.length}건</div></div>
    <div class="kpi"><div class="l">${S.year}년 입금</div><div class="n">${F(yIn)}</div><div class="s">환불 차감</div></div>
    <div class="kpi"><div class="l">${S.year}년 외주비</div><div class="n">${F(yCost)}</div><div class="s">지급 ${F(yOut)}</div></div>
    <div class="kpi good"><div class="l">${S.year}년 마진</div><div class="n">${F(yAmount - yCost)}</div><div class="s">마진율 ${yAmount ? pct((yAmount - yCost) / yAmount * 100) : '—'}</div></div>
    <div class="kpi ${recvSum ? 'warn' : ''}"><div class="l">미수금 (전체)</div><div class="n">${F(recvSum)}</div><div class="s">${recv.length}건</div></div>
    <div class="kpi ${unpaidSum ? 'warn' : ''}"><div class="l">외주 미지급 (전체)</div><div class="n">${F(unpaidSum)}</div><div class="s">${unpaid.length}건</div></div>
  </div>
  <div class="stack">
    <div class="panel recv-t" id="recvPanel"><h3>미수금 <span class="dim">입금 예정일 지난 것부터 · 예정일을 바꾸면 바로 저장되고 📅 자금 계획에 반영됩니다</span></h3>
      ${recvOver.length ? `<div class="recv-sum">⚠ 예정일 지난 미수금 <b>${recvOver.length}건 · ${F(sum(recvOver, r => r.x.receivable))}</b> — 연락하고, 받을 날짜를 다시 정하세요</div>` : ''}
      ${recv.length ? `<div class="tblwrap"><table><thead><tr><th>입금 예정</th><th>프로젝트 · 고객사</th><th>고객 담당자</th><th class="r">수주액</th><th class="r">입금</th><th class="r">미수금</th><th>예정일 바꾸기</th><th></th></tr></thead><tbody>
      ${recv.map(({ p, x, e, dd }) => { const od = dd != null && dd < 0, d0 = daysBetween(p.ordered_on, t); return `<tr class="click ${od ? 'od a' + (-dd > 60 ? 3 : -dd > 30 ? 2 : 1) : ''}" data-pid="${p.id}">
        <td class="num">${dd == null ? '<span class="dim">예정일 없음</span>' : od ? `<b>${-dd}일 지남</b>` : dd === 0 ? '<b class="warnc">오늘</b>' : dd <= 7 ? `<b>D-${dd}</b>` : `D-${dd}`}<br><span class="dim">${e.date ? fmtDate(e.date) + (e.est ? ' 추정' : '') : ''}</span></td>
        <td class="pt"><b>${esc(p.title)}</b><span>${esc(clientName(p.client_id) || '고객사 미지정')} · <span class="badge st-${esc(p.status)}">${esc(p.status)}</span> · 수주 ${d0}일 전</span></td>
        <td>${esc(p.client_contact_name || '')}${p.client_contact_phone ? `<br><a class="dim" href="tel:${esc(p.client_contact_phone)}">${esc(p.client_contact_phone)}</a>` : ''}</td>
        <td class="r num">${F(x.amount)}</td><td class="r num">${F(x.paid)}${x.last_paid_on ? `<br><span class="dim">${fmtDate(x.last_paid_on)}</span>` : ''}</td><td class="r num warnc"><b>${F(x.receivable)}</b></td>
        <td><input type="date" data-due-p="${p.id}" value="${esc((S.money[p.id] || {}).pay_due || '')}" aria-label="입금 예정일"></td>
        <td><button class="btn xs" data-quickpay="${p.id}">입금 기록</button></td></tr>`; }).join('')}
      </tbody><tfoot><tr><td colspan="5">합계 ${recv.length}건</td><td class="r num">${F(recvSum)}</td><td colspan="2"></td></tr></tfoot></table></div>` : '<div class="empty">미수금이 없습니다. 👍</div>'}
    </div>
    <div class="panel"><h3>외주 미지급 <span class="dim">오래된 순 · 경과일 = 외주 등록일부터</span></h3>
      ${unpaid.length ? `<div class="tblwrap"><table><thead><tr><th>경과</th><th>외주업체 · 담당자</th><th>프로젝트</th><th>업무 내용</th><th class="r">외주비</th><th class="r">지급</th><th class="r">미지급</th><th></th></tr></thead><tbody>
      ${unpaid.map(({ o, p, x }) => { const d = daysBetween(o.created_at.slice(0, 10), t); return `<tr class="click" data-pid="${p.id}">
        <td class="num ${d > 60 ? 'neg' : d > 30 ? 'warnc' : ''}"><b>${d}일</b></td>
        <td class="pt"><b>${esc(vendorName(o.vendor_id))}</b><span>${esc(o.vendor_contact_name || '')}${o.vendor_contact_phone ? ' · ' + esc(o.vendor_contact_phone) : ''}</span></td>
        <td class="pt"><b>${esc(p.title)}</b><span>${esc(clientName(p.client_id))}</span></td>
        <td>${esc(o.task || '')}</td>
        <td class="r num">${F(x.cost)}</td><td class="r num">${F(x.paid)}</td><td class="r num warnc"><b>${F(x.unpaid)}</b></td>
        <td><button class="btn xs" data-quickopay="${o.id}">지급 기록</button></td></tr>`; }).join('')}
      </tbody><tfoot><tr><td colspan="6">합계 ${unpaid.length}건</td><td class="r num">${F(unpaidSum)}</td><td></td></tr></tfoot></table></div>` : '<div class="empty">외주 미지급이 없습니다. 👍</div>'}
    </div>
    <div class="panel"><h3>${S.year}년 월별 <span class="dim">${cur}</span></h3>
      <div class="tblwrap"><table><thead><tr><th>월</th><th class="r">수주 건</th><th class="r">수주액</th><th class="r">입금</th><th class="r">외주비</th><th class="r">외주 지급</th><th class="r">마진</th><th class="r">마진율</th></tr></thead><tbody>
      ${mrows.map(r => `<tr><td>${Number(r.mo.slice(5))}월</td><td class="r num">${r.n || '<span class="dim">0</span>'}</td><td class="r num">${r.amount ? F(r.amount) : '<span class="dim">—</span>'}</td>
        <td class="r num">${r.inn ? F(r.inn) : '<span class="dim">—</span>'}</td><td class="r num">${r.cost ? F(r.cost) : '<span class="dim">—</span>'}</td>
        <td class="r num">${r.out ? F(r.out) : '<span class="dim">—</span>'}</td><td class="r num ${r.margin < 0 ? 'neg' : ''}">${r.amount || r.cost ? F(r.margin) : '<span class="dim">—</span>'}</td>
        <td class="r num">${r.amount ? pct(r.margin / r.amount * 100) : '<span class="dim">—</span>'}</td></tr>`).join('')}
      </tbody><tfoot><tr><td>합계</td><td class="r num">${sum(mrows, r => r.n)}</td><td class="r num">${F(yAmount)}</td><td class="r num">${F(yIn)}</td><td class="r num">${F(yCost)}</td><td class="r num">${F(yOut)}</td><td class="r num">${F(yAmount - yCost)}</td><td class="r num">${yAmount ? pct((yAmount - yCost) / yAmount * 100) : '—'}</td></tr></tfoot></table></div>
    </div>
  </div>`;
  $('[data-year]', v).onchange = e => { S.year = e.target.value; renderMoney(v); };
  bindCur(v, renderMoney);
  $('[data-xls=money]', v).onclick = exportMoney;
  $$('tr[data-pid]', v).forEach(tr => tr.onclick = e => { if (e.target.closest('button,input,a')) return; projectModal(Number(tr.dataset.pid)); });
  $$('[data-due-p]', v).forEach(i => i.onchange = () => saveDue('project_money', 'project_id', Number(i.dataset.dueP), i.value));   // cashplan.js
  $$('[data-quickpay]', v).forEach(b => b.onclick = () => projectModal(Number(b.dataset.quickpay), false, 'pay'));
  $$('[data-quickopay]', v).forEach(b => b.onclick = () => { const o = S.outs.find(x => x.id === Number(b.dataset.quickopay)); projectModal(o.project_id, false, 'opay-' + o.id); });
}

/* ---------- 프로젝트 상세 ---------- */
function projectModal(pid, keepScroll, focus) {
  const isNew = !pid, p = isNew ? { status: '수주', ordered_on: today(), manager_id: S.user.id } : S.projects.find(x => x.id === pid) || S.trash.find(x => x.id === pid);
  if (!p) { toast('프로젝트를 찾을 수 없습니다.', true); return; }
  const fin = isFin(), x = isNew ? null : finOf(pid), cur = isNew ? 'KRW' : projCur(pid), trashed = !!p.deleted_at;
  const scroll = keepScroll ? $('#mBody').scrollTop : 0;
  S.openPid = pid || null;
  const mem = approvedMembers().map(m => [m.id, m.name || m.email]);
  if (p.manager_id && !mem.some(m => m[0] === p.manager_id)) mem.push([p.manager_id, memberName(p.manager_id) || '(삭제된 직원)']);

  let html = `${trashed ? '<div class="sect" style="border-color:rgba(255,122,138,.4)"><b class="neg">휴지통에 있는 프로젝트입니다.</b> <span class="dim">복구하면 다시 목록에 나타납니다.</span></div>' : ''}
  <form class="form" id="pForm" autocomplete="off">
    <label class="fld s2"><span>고객사</span>
      <select name="client_id">${opts(S.clients.map(c => [c.id, c.name]), p.client_id, '— 선택 —')}<option value="__new">+ 새 고객사 등록…</option></select>
      <input class="newname" name="new_client" placeholder="새 고객사 이름" hidden></label>
    <label class="fld"><span>고객 담당자</span><input name="client_contact_name" value="${esc(p.client_contact_name)}"></label>
    <label class="fld"><span>담당자 연락처</span><input name="client_contact_phone" value="${esc(p.client_contact_phone)}" inputmode="tel"></label>
    <label class="fld s2"><span>프로젝트명 *</span><input name="title" required value="${esc(p.title)}"></label>
    <label class="fld"><span>업무 유형</span><input name="work_type" list="workTypes" value="${esc(p.work_type)}"><datalist id="workTypes">${WORK_TYPES.map(w => `<option value="${esc(w)}">`).join('')}</datalist></label>
    <label class="fld"><span>내부 담당자</span><select name="manager_id">${opts(mem, p.manager_id, '— 없음 —')}</select></label>
    <label class="fld"><span>상태</span><select name="status">${opts(STATUSES, p.status)}</select></label>
    <label class="fld"><span>수주일</span><input type="date" name="ordered_on" required value="${esc(p.ordered_on)}"></label>
    <label class="fld"><span>시작일</span><input type="date" name="start_date" value="${esc(p.start_date)}"></label>
    <label class="fld"><span>마감일</span><input type="date" name="due_date" value="${esc(p.due_date)}"></label>
    <label class="fld s4 holdf" ${OTHER.includes(p.status) ? '' : 'hidden'}><span>보류·취소 사유</span><input name="hold_reason" value="${esc(p.hold_reason)}"></label>
    ${isNew && fin ? `<label class="fld s2"><span>수주액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" placeholder="0"></label>
      <label class="fld"><span>통화</span><select name="currency">${opts(CURRENCIES, 'KRW')}</select></label>` : ''}
    <label class="fld s4"><span>메모</span><textarea name="memo" rows="2">${esc(p.memo)}</textarea></label>
    <div class="act">${isNew ? '' : `<span class="dim" style="font-size:.76rem;margin-right:auto;align-self:center">등록 ${esc((p.created_at || '').slice(0, 10))} · ${esc(memberName(p.created_by) || '')}${p.done_on ? ` · 완료 ${esc(p.done_on)}` : ''}</span>`}
      <button class="btn pri" type="submit">${isNew ? '프로젝트 등록' : '기본 정보 저장'}</button></div>
  </form>`;

  if (!isNew) {
    if (fin) {
      const pays = S.pays.filter(y => y.project_id === pid);
      html += `<div class="sect" id="secPay"><h3>💰 수주액 · 입금 <span class="dim" style="font-weight:500;font-size:.78rem">대표·재무만 보입니다</span>${docButtons(pid)}</h3>
        <div class="chips">
          <div class="chip">수주액<b>${fmtMoney(x.amount, cur)}</b></div>
          <div class="chip">입금 합계<b>${fmtMoney(x.paid, cur)}</b></div>
          <div class="chip ${x.receivable > 0 ? 'warn' : 'good'}">미수금<b>${fmtMoney(x.receivable, cur)}</b></div>${x.receivable > 0 && p.status !== '취소' ? (() => { const e = expectIn(p), late = e.date && e.date < today(); return `<div class="chip ${late ? 'bad' : ''}" id="dueChip">입금 예정<b>${dueText(e)}${late ? ` · ${daysBetween(e.date, today())}일 지남` : ''}</b></div>`; })() : ''}
          <div class="chip">외주비 합계<b>${fmtMoney(x.out_cost, cur)}</b></div>
          <div class="chip ${x.out_unpaid > 0 ? 'warn' : ''}">외주 미지급<b>${fmtMoney(x.out_unpaid, cur)}</b></div>
          <div class="chip ${x.margin < 0 ? 'bad' : 'good'}">마진 · 마진율<b>${fmtMoney(x.margin, cur)} · ${pct(x.margin_rate)}</b></div>${projExpChips(pid, cur)}
        </div>
        <form class="row gap" id="amtForm">
          <label class="fld" style="flex:1 1 200px"><span>수주액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" value="${x.amount ? Number(x.amount).toLocaleString('ko-KR') : ''}" placeholder="0"></label>
          <label class="fld" style="width:110px"><span>통화</span><select name="currency">${opts(CURRENCIES, cur)}</select></label>
          <label class="fld" style="width:160px"><span>입금 예정일 <span class="dim">(남은 금액)</span></span><input type="date" name="pay_due" value="${esc((S.money[pid] || {}).pay_due || '')}"></label>
          <button class="btn" type="submit" style="align-self:flex-end">수주액 저장</button>
        </form>
        <table class="mini"><thead><tr><th>날짜</th><th>구분</th><th class="r">금액</th><th>방법</th><th>메모</th><th></th></tr></thead><tbody>
          ${pays.map(y => `<tr><td class="num">${esc(y.paid_on)}</td><td>${esc(y.kind)}</td><td class="r num ${y.kind === '환불' ? 'neg' : ''}">${y.kind === '환불' ? '−' : ''}${fmtMoney(y.amount, cur)}</td><td>${esc(y.method || '')}</td><td class="dim">${esc(y.memo || '')}</td>
            <td class="r"><button class="btn xs danger" type="button" data-delpay="${y.id}" aria-label="입금 기록 삭제">삭제</button></td></tr>`).join('') || '<tr><td colspan="6" class="dim">입금 기록이 없습니다.</td></tr>'}
        </tbody></table>
        <form class="addrow" id="payForm">
          <label class="fld"><span>구분</span><select name="kind">${opts(PAY_KINDS, x.paid > 0 ? '잔금' : '계약금')}</select></label>
          <label class="fld"><span>입금액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" required placeholder="${x.receivable > 0 ? Number(x.receivable).toLocaleString('ko-KR') : '0'}"></label>
          <label class="fld"><span>입금일</span><input type="date" name="paid_on" value="${today()}" required></label>
          <label class="fld"><span>방법</span><input name="method" list="payMethods" placeholder="계좌이체"><datalist id="payMethods"><option value="계좌이체"><option value="카드"><option value="현금"><option value="세금계산서 발행 후 이체"></datalist></label>
          <label class="fld"><span>메모</span><input name="memo"></label>
          <button class="btn pri" type="submit">+ 입금 기록</button>
        </form>
      </div>${invSection(pid, x, cur)}`;
    }
    const os = outsOf(pid);
    html += `<div class="sect" id="secOut"><h3>🤝 외주 <span class="dim" style="font-weight:500">${os.length}건</span></h3>
      ${os.map(o => {
        const ox = S.ofin[o.id] || { cost: 0, paid: 0, unpaid: 0 }, op = S.opays.filter(y => y.outsourcing_id === o.id);
        return `<div class="os" id="os-${o.id}">
          <div class="os-h"><div style="flex:1;min-width:200px"><div class="t">${esc(vendorName(o.vendor_id))}</div>
            <div class="d">${esc(o.vendor_contact_name || '담당자 미입력')}${o.vendor_contact_phone ? ' · ' + esc(o.vendor_contact_phone) : ''}${o.due_date ? ' · 마감 ' + esc(o.due_date) : ''}</div>
            ${o.task ? `<div style="font-size:.86rem;margin-top:4px">${esc(o.task)}</div>` : ''}${o.memo ? `<div class="d">${esc(o.memo)}</div>` : ''}</div>
            <div class="row gap"><button class="btn xs" type="button" data-editos="${o.id}">수정</button>${fin ? `<button class="btn xs danger" type="button" data-delos="${o.id}">삭제</button>` : ''}</div></div>
          ${fin ? `<div class="chips" style="margin:10px 0 6px">
              <div class="chip">외주비<b>${fmtMoney(ox.cost, cur)}</b></div><div class="chip">지급<b>${fmtMoney(ox.paid, cur)}</b></div>
              <div class="chip ${ox.unpaid > 0 ? 'warn' : 'good'}">미지급<b>${fmtMoney(ox.unpaid, cur)}</b></div></div>
            <form class="row gap" data-costform="${o.id}"><label class="fld" style="flex:1 1 180px"><span>외주비 (${cur}) <span class="vat">부가세 별도</span></span><input name="cost" data-money data-vat inputmode="decimal" value="${ox.cost ? Number(ox.cost).toLocaleString('ko-KR') : ''}" placeholder="0"></label>
              <label class="fld" style="width:160px"><span>지급 예정일 <span class="dim">(미지급)</span></span><input type="date" name="pay_due" value="${esc((S.omoney[o.id] || {}).pay_due || '')}"></label>
              <button class="btn sm" type="submit" style="align-self:flex-end">외주비 저장</button></form>
            ${op.length ? `<table class="mini"><tbody>${op.map(y => `<tr><td class="num">${esc(y.paid_on)}</td><td class="r num">${fmtMoney(y.amount, cur)}</td><td>${esc(y.method || '')}</td><td class="dim">${esc(y.memo || '')}</td>
              <td class="r"><button class="btn xs danger" type="button" data-delopay="${y.id}">삭제</button></td></tr>`).join('')}</tbody></table>` : ''}
            <form class="addrow" data-opayform="${o.id}">
              <label class="fld"><span>지급액 <span class="vat">부가세 별도</span></span><input name="amount" data-money data-vat inputmode="decimal" required placeholder="${ox.unpaid > 0 ? Number(ox.unpaid).toLocaleString('ko-KR') : '0'}"></label>
              <label class="fld"><span>지급일</span><input type="date" name="paid_on" value="${today()}" required></label>
              <label class="fld"><span>방법</span><input name="method" list="payMethods" placeholder="계좌이체"></label>
              <label class="fld"><span>메모</span><input name="memo"></label>
              <button class="btn sm pri" type="submit">+ 지급 기록</button></form>` : ''}
        </div>`;
      }).join('') || '<p class="dim" style="font-size:.86rem;margin-bottom:10px">등록된 외주가 없습니다.</p>'}
      <details ${os.length ? '' : 'open'}><summary class="btn sm" style="list-style:none;display:inline-flex">+ 외주 추가</summary>
        <form class="form" id="osForm" style="margin-top:12px" autocomplete="off">
          <label class="fld s2"><span>외주업체 *</span><select name="vendor_id" required>${opts(S.vendors.map(v => [v.id, v.name]), '', '— 선택 —')}<option value="__new">+ 새 업체 등록…</option></select>
            <input class="newname" name="new_vendor" placeholder="새 업체 이름" hidden></label>
          <label class="fld"><span>외주 담당자</span><input name="vendor_contact_name"></label>
          <label class="fld"><span>연락처</span><input name="vendor_contact_phone" inputmode="tel"></label>
          <label class="fld s2"><span>업무 내용</span><input name="task" placeholder="예: 인스타 피드 디자인 12장"></label>
          <label class="fld"><span>외주 마감</span><input type="date" name="due_date"></label>
          ${fin ? `<label class="fld"><span>외주비 (${cur}) <span class="vat">부가세 별도</span></span><input name="cost" data-money data-vat inputmode="decimal" placeholder="0"></label>` : '<span></span>'}
          <label class="fld s4"><span>메모</span><input name="memo"></label>
          <div class="act"><button class="btn pri" type="submit">외주 등록</button></div>
        </form></details>
    </div>`;
    html += refsSection(pid);
    html += histSection(pid);
    if (isOwner()) {
      html += `<div class="foot-act">${trashed
        ? `<button class="btn" type="button" data-restore>↩ 복구</button><button class="btn danger" type="button" data-purge>영구 삭제</button>`
        : `<span></span><button class="btn danger" type="button" data-trash>🗑 휴지통으로 이동</button>`}</div>`;
    }
  }

  const body = openModal(isNew ? '새 프로젝트' : p.title, html);
  bindMoney(body);
  if (keepScroll) $('#mBody').scrollTop = scroll;
  bindProjectModal(body, p, isNew, cur);
  if (focus === 'pay') { const el = $('#payForm [name=amount]', body); if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); } }
  if (focus && focus.startsWith('opay-')) { const el = $(`[data-opayform="${focus.slice(5)}"] [name=amount]`, body); if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); } }
}

function wireNewOption(sel, input, onPick) {
  sel.addEventListener('change', () => {
    input.hidden = sel.value !== '__new'; input.required = sel.value === '__new';
    if (sel.value === '__new') input.focus(); else onPick && onPick(sel.value);
  });
}
async function ensureEntity(table, sel, nameInput) {
  if (sel.value !== '__new') return nz(sel.value) && Number(sel.value);
  const name = nameInput.value.trim();
  if (!name) { toast('새 이름을 입력해 주세요.', true); throw new Error('no name'); }
  const exist = S[table].find(x => x.name.trim().toLowerCase() === name.toLowerCase());
  if (exist) return exist.id;
  const row = await run(sb.from(table).insert({ name }).select().single());
  S[table].push(row);
  return row.id;
}

function bindProjectModal(body, p, isNew, cur) {
  const pf = $('#pForm', body), pid = p.id;
  const csel = $('[name=client_id]', pf);
  wireNewOption(csel, $('[name=new_client]', pf), id => {
    const c = S.clients.find(x => String(x.id) === id); if (!c) return;
    if (!pf.client_contact_name.value) pf.client_contact_name.value = c.contact_name || '';
    if (!pf.client_contact_phone.value) pf.client_contact_phone.value = c.contact_phone || '';
  });
  $('[name=status]', pf).addEventListener('change', e => { $('.holdf', pf).hidden = !OTHER.includes(e.target.value); });
  pf.onsubmit = async e => {
    e.preventDefault();
    const btn = $('button[type=submit]', pf); btn.disabled = true;
    try {
      const f = formData(pf);
      const row = {
        client_id: await ensureEntity('clients', csel, $('[name=new_client]', pf)) || null,
        client_contact_name: nz(f.client_contact_name?.trim()), client_contact_phone: nz(f.client_contact_phone?.trim()),
        title: f.title.trim(), work_type: nz(f.work_type?.trim()), manager_id: nz(f.manager_id), status: f.status,
        ordered_on: f.ordered_on || today(), start_date: nz(f.start_date), due_date: nz(f.due_date),
        hold_reason: OTHER.includes(f.status) ? nz(f.hold_reason?.trim()) : p.hold_reason ?? null, memo: nz(f.memo?.trim())
      };
      if (isNew) {
        const created = await run(sb.from('projects').insert(row).select().single());
        if (isFin() && parseNum(f.amount) > 0) await run(sb.from('project_money').insert({ project_id: created.id, amount: parseNum(f.amount), currency: f.currency || 'KRW' }));
        toast('프로젝트를 등록했습니다.');
        await loadAll(); renderChrome(); render();
        projectModal(created.id);
      } else {
        await run(sb.from('projects').update(row).eq('id', pid), '저장했습니다.');
        refresh();
      }
    } catch (err) { /* run() 이 이미 알림 */ }
    btn.disabled = false;
  };
  if (isNew) return;

  const amtForm = $('#amtForm', body);
  if (amtForm) amtForm.onsubmit = async e => {
    e.preventDefault();
    const f = formData(amtForm);
    const row = { project_id: pid, amount: parseNum(f.amount), currency: f.currency };
    if (!S.lineOff) row.pay_due = nz(f.pay_due);   // 09 적용 전이면 예정일 칸 없음
    try { await run(sb.from('project_money').upsert(row), '수주액을 저장했습니다.'); } catch { return; }
    refresh();
  };
  const payForm = $('#payForm', body);
  if (payForm) payForm.onsubmit = async e => {
    e.preventDefault();
    const f = formData(payForm), amount = parseNum(f.amount);
    if (!(amount > 0)) { toast('금액을 입력해 주세요.', true); return; }
    try { await run(sb.from('project_payments').insert({ project_id: pid, kind: f.kind, amount, paid_on: f.paid_on, method: nz(f.method?.trim()), memo: nz(f.memo?.trim()) }), '입금을 기록했습니다.'); } catch { return; }
    refresh();
  };
  bindInvoices(body, pid);
  $$('[data-delpay]', body).forEach(b => b.onclick = async () => {
    if (!confirm('이 입금 기록을 삭제할까요?')) return;
    try { await run(sb.from('project_payments').delete().eq('id', b.dataset.delpay), '삭제했습니다.'); } catch { return; }
    refresh();
  });

  // 외주
  const osForm = $('#osForm', body), vsel = $('[name=vendor_id]', osForm);
  wireNewOption(vsel, $('[name=new_vendor]', osForm), id => {
    const v = S.vendors.find(x => String(x.id) === id); if (!v) return;
    if (!osForm.vendor_contact_name.value) osForm.vendor_contact_name.value = v.contact_name || '';
    if (!osForm.vendor_contact_phone.value) osForm.vendor_contact_phone.value = v.contact_phone || '';
  });
  osForm.onsubmit = async e => {
    e.preventDefault();
    const btn = $('button[type=submit]', osForm); btn.disabled = true;
    try {
      const f = formData(osForm);
      const vendor_id = await ensureEntity('vendors', vsel, $('[name=new_vendor]', osForm));
      if (!vendor_id) { toast('외주업체를 선택해 주세요.', true); throw new Error('no vendor'); }
      const o = await run(sb.from('outsourcings').insert({ project_id: pid, vendor_id, vendor_contact_name: nz(f.vendor_contact_name?.trim()), vendor_contact_phone: nz(f.vendor_contact_phone?.trim()), task: nz(f.task?.trim()), due_date: nz(f.due_date), memo: nz(f.memo?.trim()) }).select().single());
      if (isFin() && parseNum(f.cost) > 0) await run(sb.from('outsourcing_money').insert({ outsourcing_id: o.id, cost: parseNum(f.cost) }));
      toast('외주를 등록했습니다.');
      refresh();
    } catch { btn.disabled = false; }
  };
  $$('[data-costform]', body).forEach(fm => fm.onsubmit = async e => {
    e.preventDefault();
    const f = formData(fm), row = { outsourcing_id: Number(fm.dataset.costform), cost: parseNum(f.cost) };
    if (!S.lineOff) row.pay_due = nz(f.pay_due);
    try { await run(sb.from('outsourcing_money').upsert(row), '외주비를 저장했습니다.'); } catch { return; }
    refresh();
  });
  $$('[data-opayform]', body).forEach(fm => fm.onsubmit = async e => {
    e.preventDefault();
    const f = formData(fm), amount = parseNum(f.amount);
    if (!(amount > 0)) { toast('지급액을 입력해 주세요.', true); return; }
    try { await run(sb.from('outsourcing_payments').insert({ outsourcing_id: Number(fm.dataset.opayform), amount, paid_on: f.paid_on, method: nz(f.method?.trim()), memo: nz(f.memo?.trim()) }), '지급을 기록했습니다.'); } catch { return; }
    refresh();
  });
  $$('[data-delopay]', body).forEach(b => b.onclick = async () => {
    if (!confirm('이 지급 기록을 삭제할까요?')) return;
    try { await run(sb.from('outsourcing_payments').delete().eq('id', b.dataset.delopay), '삭제했습니다.'); } catch { return; }
    refresh();
  });
  $$('[data-delos]', body).forEach(b => b.onclick = async () => {
    if (!confirm('이 외주 건을 삭제할까요? 외주비·지급 기록도 함께 삭제됩니다.')) return;
    try { await run(sb.from('outsourcings').delete().eq('id', b.dataset.delos), '외주 건을 삭제했습니다.'); } catch { return; }
    refresh();
  });
  $$('[data-editos]', body).forEach(b => b.onclick = () => editOutsourcing(Number(b.dataset.editos)));
  bindRefs(body, pid);
  bindExtras(body, pid);

  const tr = $('[data-trash]', body);
  if (tr) tr.onclick = async () => {
    if (!confirm(`“${p.title}” 을(를) 휴지통으로 옮길까요?\n(휴지통에서 복구할 수 있습니다)`)) return;
    try { await run(sb.from('projects').update({ deleted_at: new Date().toISOString() }).eq('id', pid), '휴지통으로 옮겼습니다.'); } catch { return; }
    closeModal(); refresh();
  };
  const rs = $('[data-restore]', body);
  if (rs) rs.onclick = async () => { try { await run(sb.from('projects').update({ deleted_at: null }).eq('id', pid), '복구했습니다.'); } catch { return; } closeModal(); refresh(); };
  const pg = $('[data-purge]', body);
  if (pg) pg.onclick = () => purgeProject(p);
}
async function purgeProject(p) {
  if (!confirm(`“${p.title}” 을(를) 영구 삭제할까요?\n입금·외주·지급 기록과 참고 자료 파일까지 모두 지워지며 되돌릴 수 없습니다.`)) return;
  const paths = refsOf(p.id).filter(r => r.kind === 'file').map(r => r.file_path);
  if (paths.length) { const { error } = await sb.storage.from(BUCKET).remove(paths); if (error) { toast('첨부 파일 삭제 실패: ' + errMsg(error), true); return; } }
  try { await run(sb.from('projects').delete().eq('id', p.id), '영구 삭제했습니다.'); } catch { return; }
  closeModal(); refresh();
}
/* ---------- 📎 참고 자료 ---------- */
function refsSection(pid) {
  if (S.refsOff) return `<div class="sect" id="secRefs"><h3>📎 참고 자료</h3>
    <p class="dim" style="font-size:.86rem">참고 자료 기능을 쓰려면 대표가 Supabase SQL Editor에서 <b>supabase/03_project_refs.sql</b>을 한 번 실행해야 합니다.</p></div>`;
  const refs = refsOf(pid), me = S.user.id;
  const row = r => {
    const who = memberName(r.created_by), canDel = r.created_by === me || isOwner();
    const meta = [r.kind === 'link' ? esc(hostOf(r.url)) : esc(fmtSize(r.file_size)), who ? esc(who) : '', esc((r.created_at || '').slice(0, 10))].filter(Boolean).join(' · ');
    const title = esc(r.title || (r.kind === 'link' ? hostOf(r.url) : r.file_name));
    return `<li class="ref">
      <span class="ri" aria-hidden="true">${r.kind === 'link' ? '🔗' : fileIcon(r)}</span>
      <div class="rb">${r.kind === 'link'
        ? `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${title}</a>`
        : `<a class="rlink" href="#" data-openref="${r.id}" target="_blank" rel="noopener noreferrer">${title}</a>`}
        ${r.memo ? `<div class="rm">${esc(r.memo)}</div>` : ''}<div class="d">${meta}</div></div>
      <div class="row gap">${r.kind === 'file' ? `<button class="btn xs" type="button" data-dlref="${r.id}" title="내려받기">⬇</button>` : ''}
        ${canDel ? `<button class="btn xs danger" type="button" data-delref="${r.id}">삭제</button>` : ''}</div></li>`;
  };
  return `<div class="sect" id="secRefs"><h3>📎 참고 자료 <span class="dim" style="font-weight:500">${refs.length}건</span>
      <span class="spacer"></span><span class="dim" style="font-weight:500;font-size:.78rem">참고 사이트 · 시안 · 브리프 · 계약서 등</span></h3>
    ${refs.length ? `<ul class="refs">${refs.map(row).join('')}</ul>` : '<p class="dim" style="font-size:.86rem;margin-bottom:10px">아직 저장한 자료가 없습니다. 링크를 붙여 넣거나 파일을 이 칸에 끌어다 놓으세요.</p>'}
    <div class="seg inline" data-reftab style="margin-top:4px"><button type="button" class="on" data-t="link">🔗 링크</button><button type="button" data-t="file">📄 파일</button></div>
    <form class="refrow" id="refLinkForm" autocomplete="off">
      <label class="fld"><span>주소 *</span><input name="url" required placeholder="https://… 또는 naver.com" inputmode="url"></label>
      <label class="fld"><span>제목</span><input name="title" placeholder="비우면 사이트 주소로"></label>
      <label class="fld"><span>메모</span><input name="memo" placeholder="왜 참고하는지 등"></label>
      <button class="btn pri" type="submit">+ 링크 저장</button></form>
    <form class="refrow" id="refFileForm" hidden>
      <label class="fld"><span>파일 * <span class="dim">(여러 개 가능, 파일당 20MB까지)</span></span><input type="file" name="files" multiple required></label>
      <label class="fld"><span>메모</span><input name="memo"></label>
      <button class="btn pri" type="submit">+ 파일 올리기</button></form>
  </div>`;
}
// 파일 하나를 프로젝트 폴더에 올리고 자료 기록을 남김. 실패하면 오류 문구를 돌려줌
async function uploadOneRef(pid, f, title, memo) {
  if (f.size > MAX_FILE) return '20MB를 넘어서 올릴 수 없습니다.';
  const ext = ((f.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0]).toLowerCase();
  const path = `${pid}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  const up = await sb.storage.from(BUCKET).upload(path, f, { contentType: f.type || 'application/octet-stream', upsert: false });
  if (up.error) return errMsg(up.error);
  const ins = await sb.from('project_refs').insert({ project_id: pid, kind: 'file', title: title || f.name, file_path: path, file_name: f.name, file_size: f.size, mime: f.type || null, memo: nz(memo) });
  if (ins.error) { await sb.storage.from(BUCKET).remove([path]); return errMsg(ins.error); }
  return null;
}
async function uploadRefFiles(pid, files, memo) {
  let ok = 0;
  for (const f of files) {
    const e = await uploadOneRef(pid, f, f.name, memo);
    if (e) toast(`${f.name}: ${e}`, true); else ok++;
  }
  if (ok) toast(`파일 ${ok}개를 올렸습니다.`);
  return ok;
}
// 파일 링크: 자료 칸이 열릴 때 1시간짜리 서명 주소를 한 번에 받아 일반 링크로 걸어 둠 (팝업 차단 걱정 없음)
async function signFileLinks(sec) {
  const links = $$('a[data-openref]', sec);
  const paths = links.map(a => (S.refs.find(r => r.id === Number(a.dataset.openref)) || {}).file_path).filter(Boolean);
  if (!paths.length) return;
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
  if (error) { toast('파일 주소를 받지 못했습니다: ' + errMsg(error), true); return; }
  const map = Object.fromEntries((data || []).filter(x => x.signedUrl).map(x => [x.path, x.signedUrl]));
  links.forEach(a => { const r = S.refs.find(x => x.id === Number(a.dataset.openref)); if (r && map[r.file_path]) a.href = map[r.file_path]; });
}
async function downloadRefFile(r) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(r.file_path, 300, { download: r.file_name || true });
  if (error) { toast(errMsg(error), true); return; }
  const a = document.createElement('a'); a.href = data.signedUrl; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
}
function bindRefs(body, pid) {
  const sec = $('#secRefs', body); if (!sec) return;
  const lf = $('#refLinkForm', sec), ff = $('#refFileForm', sec); if (!lf) return;
  $$('[data-reftab] [data-t]', sec).forEach(b => b.onclick = () => {
    $$('[data-reftab] [data-t]', sec).forEach(x => x.classList.toggle('on', x === b));
    lf.hidden = b.dataset.t !== 'link'; ff.hidden = b.dataset.t !== 'file';
  });
  lf.onsubmit = async e => {
    e.preventDefault();
    const f = formData(lf), url = normUrl(f.url);
    if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(url)) { toast('http:// 또는 https:// 로 시작하는 주소만 저장할 수 있습니다.', true); return; }
    try { await run(sb.from('project_refs').insert({ project_id: pid, kind: 'link', url, title: nz(f.title.trim()), memo: nz(f.memo.trim()) }), '링크를 저장했습니다.'); } catch { return; }
    refresh();
  };
  ff.onsubmit = async e => {
    e.preventDefault();
    const btn = $('button[type=submit]', ff), files = [...ff.files.files];
    if (!files.length) return;
    btn.disabled = true; btn.textContent = '올리는 중…';
    await uploadRefFiles(pid, files, ff.memo.value.trim());
    refresh();
  };
  // 파일을 자료 칸에 끌어다 놓기
  sec.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); sec.classList.add('drop'); } });
  sec.addEventListener('dragleave', e => { if (!sec.contains(e.relatedTarget)) sec.classList.remove('drop'); });
  sec.addEventListener('drop', async e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); sec.classList.remove('drop');
    toast('올리는 중…');
    await uploadRefFiles(pid, [...e.dataTransfer.files], '');
    refresh();
  });
  const byId = id => S.refs.find(r => r.id === Number(id));
  $$('a[data-openref]', sec).forEach(a => a.addEventListener('click', e => { if (a.getAttribute('href') === '#') { e.preventDefault(); toast('파일 주소를 준비 중입니다. 잠시 후 다시 눌러 주세요.'); } }));
  signFileLinks(sec);
  $$('[data-dlref]', sec).forEach(b => b.onclick = () => downloadRefFile(byId(b.dataset.dlref)));
  $$('[data-delref]', sec).forEach(b => b.onclick = async () => {
    const r = byId(b.dataset.delref); if (!r) return;
    if (!confirm(`“${r.title || r.file_name || r.url}” 자료를 삭제할까요?`)) return;
    const { data, error } = await sb.from('project_refs').delete().eq('id', r.id).select('id');
    if (error) { toast(errMsg(error), true); return; }
    if (!data.length) { toast('올린 본인 또는 대표만 삭제할 수 있습니다.', true); return; }
    if (r.kind === 'file') { const rm = await sb.storage.from(BUCKET).remove([r.file_path]); if (rm.error) toast('기록은 지웠지만 파일 삭제에 실패했습니다: ' + errMsg(rm.error), true); else toast('삭제했습니다.'); }
    else toast('삭제했습니다.');
    refresh();
  });
}

function editOutsourcing(oid) {
  const o = S.outs.find(x => x.id === oid); if (!o) return;
  const pid = o.project_id;
  const body = openModal('외주 수정', `<form class="form" id="oeForm">
    <label class="fld s2"><span>외주업체</span><select name="vendor_id">${opts(S.vendors.map(v => [v.id, v.name]), o.vendor_id)}</select></label>
    <label class="fld"><span>외주 담당자</span><input name="vendor_contact_name" value="${esc(o.vendor_contact_name)}"></label>
    <label class="fld"><span>연락처</span><input name="vendor_contact_phone" value="${esc(o.vendor_contact_phone)}"></label>
    <label class="fld s2"><span>업무 내용</span><input name="task" value="${esc(o.task)}"></label>
    <label class="fld"><span>외주 마감</span><input type="date" name="due_date" value="${esc(o.due_date)}"></label><span></span>
    <label class="fld s4"><span>메모</span><input name="memo" value="${esc(o.memo)}"></label>
    <div class="act"><button class="btn" type="button" data-back>취소</button><button class="btn pri" type="submit">저장</button></div></form>`, 'sm');
  $('[data-back]', body).onclick = () => projectModal(pid);
  $('#oeForm', body).onsubmit = async e => {
    e.preventDefault();
    const f = formData(e.target);
    try { await run(sb.from('outsourcings').update({ vendor_id: Number(f.vendor_id), vendor_contact_name: nz(f.vendor_contact_name.trim()), vendor_contact_phone: nz(f.vendor_contact_phone.trim()), task: nz(f.task.trim()), due_date: nz(f.due_date), memo: nz(f.memo.trim()) }).eq('id', oid), '저장했습니다.'); } catch { return; }
    await loadAll(); render(); projectModal(pid);
  };
}

/* ---------- 🏢 고객사 · 🤝 외주업체 ---------- */
function renderClients(v) {
  const fin = isFin();
  const rows = S.clients.map(c => {
    const ps = S.projects.filter(p => p.client_id === c.id), live = ps.filter(p => p.status !== '취소' && projCur(p.id) === 'KRW');
    return { c, n: ps.length, open: ps.filter(p => ['수주', '진행', '검수'].includes(p.status)).length, amount: sum(live, p => finOf(p.id).amount), recv: sum(live, p => Math.max(0, finOf(p.id).receivable)) };
  });
  v.innerHTML = `<div class="filters"><input class="q" type="search" placeholder="고객사 검색" data-q aria-label="고객사 검색"><button class="btn pri sm" data-add>+ 고객사 추가</button></div>
  <div class="tblwrap"><table><thead><tr><th>고객사</th><th>담당자</th><th>연락처</th><th class="r">프로젝트</th><th class="r">진행 중</th>${fin ? '<th class="r">수주액 (KRW)</th><th class="r">미수금</th>' : ''}<th>메모</th></tr></thead>
  <tbody>${rows.map(({ c, n, open, amount, recv }) => `<tr class="click" data-id="${c.id}" data-name="${esc(c.name.toLowerCase())}"><td><b>${esc(c.name)}</b></td><td>${esc(c.contact_name || '')}</td>
    <td>${esc(c.contact_phone || '')}${c.contact_email ? `<br><span class="dim">${esc(c.contact_email)}</span>` : ''}</td><td class="r num">${n}</td><td class="r num">${open}</td>
    ${fin ? `<td class="r num">${amount ? fmtMoney(amount) : '—'}</td><td class="r num ${recv ? 'warnc' : 'dim'}">${recv ? fmtMoney(recv) : '—'}</td>` : ''}<td class="dim">${esc(c.memo || '')}</td></tr>`).join('')
    || '<tr><td colspan="8" class="empty">등록된 고객사가 없습니다.</td></tr>'}</tbody></table></div>`;
  bindEntityList(v, 'clients');
}
function renderVendors(v) {
  const fin = isFin();
  const rows = S.vendors.map(vd => {
    const os = S.outs.filter(o => o.vendor_id === vd.id);
    return { vd, n: os.length, cost: sum(os, o => (S.ofin[o.id] || {}).cost), unpaid: sum(os, o => (S.ofin[o.id] || {}).unpaid) };
  });
  v.innerHTML = `<div class="filters"><input class="q" type="search" placeholder="외주업체 검색" data-q aria-label="외주업체 검색"><button class="btn pri sm" data-add>+ 외주업체 추가</button></div>
  <div class="tblwrap"><table><thead><tr><th>외주업체</th><th>담당자</th><th>연락처</th><th class="r">외주 건</th>${fin ? '<th class="r">외주비</th><th class="r">미지급</th><th>정산 계좌</th>' : ''}<th>메모</th></tr></thead>
  <tbody>${rows.map(({ vd, n, cost, unpaid }) => `<tr class="click" data-id="${vd.id}" data-name="${esc(vd.name.toLowerCase())}"><td><b>${esc(vd.name)}</b></td><td>${esc(vd.contact_name || '')}</td>
    <td>${esc(vd.contact_phone || '')}${vd.contact_email ? `<br><span class="dim">${esc(vd.contact_email)}</span>` : ''}</td><td class="r num">${n}</td>
    ${fin ? `<td class="r num">${cost ? fmtMoney(cost) : '—'}</td><td class="r num ${unpaid ? 'warnc' : 'dim'}">${unpaid ? fmtMoney(unpaid) : '—'}</td><td class="dim">${esc((S.vacc[vd.id] || {}).bank_memo || '')}</td>` : ''}<td class="dim">${esc(vd.memo || '')}</td></tr>`).join('')
    || '<tr><td colspan="8" class="empty">등록된 외주업체가 없습니다.</td></tr>'}</tbody></table></div>
  ${fin && currencies().length > 1 ? '<p class="note">외주비·미지급은 통화 구분 없이 단순 합계입니다.</p>' : ''}`;
  bindEntityList(v, 'vendors');
}
function bindEntityList(v, table) {
  $('[data-q]', v).oninput = e => { const q = e.target.value.trim().toLowerCase(); $$('tr[data-id]', v).forEach(tr => { tr.hidden = q && !tr.dataset.name.includes(q); }); };
  $('[data-add]', v).onclick = () => entityModal(table, null);
  $$('tr[data-id]', v).forEach(tr => tr.onclick = () => entityModal(table, Number(tr.dataset.id)));
}
function entityModal(table, id) {
  const isV = table === 'vendors', e = id ? S[table].find(x => x.id === id) : {}, label = isV ? '외주업체' : '고객사';
  const showBank = isV && isFin();
  const body = openModal(id ? e.name : `새 ${label}`, `<form class="form" id="eForm" autocomplete="off">
    <label class="fld s2"><span>${label}명 *</span><input name="name" required value="${esc(e.name)}"></label>
    <label class="fld"><span>담당자</span><input name="contact_name" value="${esc(e.contact_name)}"></label>
    <label class="fld"><span>연락처</span><input name="contact_phone" value="${esc(e.contact_phone)}" inputmode="tel"></label>
    <label class="fld s2"><span>이메일</span><input type="email" name="contact_email" value="${esc(e.contact_email)}"></label>
    ${showBank ? `<label class="fld s2"><span>정산 계좌 메모 <span class="dim">(대표·재무만)</span></span><input name="bank_memo" value="${esc((S.vacc[id] || {}).bank_memo)}" placeholder="은행 · 계좌번호 · 예금주"></label>` : '<span class="s2"></span>'}
    <label class="fld s4"><span>메모</span><textarea name="memo" rows="2">${esc(e.memo)}</textarea></label>
    <div class="act">${id && isOwner() ? '<button class="btn danger" type="button" data-del style="margin-right:auto">삭제</button>' : ''}<button class="btn" type="button" data-close>취소</button><button class="btn pri" type="submit">저장</button></div>
  </form>`, 'sm');
  $('#eForm', body).onsubmit = async ev => {
    ev.preventDefault();
    const f = formData(ev.target), row = { name: f.name.trim(), contact_name: nz(f.contact_name.trim()), contact_phone: nz(f.contact_phone.trim()), contact_email: nz(f.contact_email.trim()), memo: nz(f.memo.trim()) };
    try {
      let rid = id;
      if (id) await run(sb.from(table).update(row).eq('id', id));
      else rid = (await run(sb.from(table).insert(row).select().single())).id;
      if (showBank && (f.bank_memo.trim() || S.vacc[rid])) await run(sb.from('vendor_accounts').upsert({ vendor_id: rid, bank_memo: nz(f.bank_memo.trim()) }));
      toast('저장했습니다.');
    } catch { return; }
    closeModal(); refresh();
  };
  const d = $('[data-del]', body);
  if (d) d.onclick = async () => {
    if (!confirm(`“${e.name}” 을(를) 삭제할까요?`)) return;
    try { await run(sb.from(table).delete().eq('id', id), '삭제했습니다.'); } catch { return; }
    closeModal(); refresh();
  };
}

/* ---------- 👥 직원 ---------- */
function renderMembers(v) {
  const order = { pending: 0, approved: 1, rejected: 2 };
  const rows = [...S.members].sort((a, b) => order[a.status] - order[b.status] || a.created_at.localeCompare(b.created_at));
  v.innerHTML = `<div class="tblwrap"><table><thead><tr><th>이름</th><th>이메일</th><th>상태</th><th>권한</th><th>가입일</th><th></th></tr></thead><tbody>
    ${rows.map(m => { const self = m.id === S.user.id; return `<tr data-id="${m.id}">
      <td><b>${esc(m.name || '(이름 없음)')}</b>${self ? ' <span class="dim">(나)</span>' : ''}</td><td>${esc(m.email)}</td>
      <td><span class="badge ${m.status === 'pending' ? 'st-진행' : m.status === 'approved' ? 'st-완료' : 'st-취소'}">${STATUS_LABEL[m.status]}</span></td>
      <td>${self ? ROLE_LABEL[m.role] : `<select data-role aria-label="권한">${opts(Object.entries(ROLE_LABEL), m.role)}</select>`}</td>
      <td class="num dim">${fmtDate(m.created_at.slice(0, 10))}</td>
      <td class="r">${self ? '' : m.status === 'approved' ? '<button class="btn xs danger" data-st="rejected">사용 중지</button>'
        : `<button class="btn xs pri" data-st="approved">승인</button>${m.status === 'pending' ? ' <button class="btn xs danger" data-st="rejected">거절</button>' : ''}`}</td></tr>`; }).join('')}
  </tbody></table></div>
  <p class="note">권한 — <b>대표</b>: 모든 기능 + 직원 승인·휴지통 · <b>재무</b>: 금액(수주액·입금·외주비·마진) 보기·입력 · <b>직원</b>: 프로젝트·외주 관리 (금액은 안 보임)<br>본인의 권한·상태는 바꿀 수 없습니다(실수로 잠기는 것 방지).</p>`;
  $$('tr[data-id]', v).forEach(tr => {
    const id = tr.dataset.id, sel = $('[data-role]', tr);
    if (sel) sel.onchange = async () => { try { await run(sb.from('members').update({ role: sel.value }).eq('id', id), '권한을 바꿨습니다.'); } catch { } refresh(); };
    $$('[data-st]', tr).forEach(b => b.onclick = async () => {
      if (b.dataset.st === 'rejected' && !confirm('이 직원의 사용을 중지할까요?')) return;
      try { await run(sb.from('members').update({ status: b.dataset.st }).eq('id', id), b.dataset.st === 'approved' ? '승인했습니다.' : '처리했습니다.'); } catch { } refresh();
    });
  });
}

/* ---------- 🗑 휴지통 ---------- */
function renderTrash(v) {
  v.innerHTML = S.trash.length ? `<div class="tblwrap"><table><thead><tr><th>삭제일</th><th>프로젝트 · 고객사</th><th>상태</th><th>삭제한 사람</th><th></th></tr></thead><tbody>
    ${S.trash.map(p => `<tr><td class="num dim">${fmtDate(p.deleted_at.slice(0, 10))}</td><td class="pt"><b>${esc(p.title)}</b><span>${esc(clientName(p.client_id))}</span></td>
      <td><span class="badge st-${esc(p.status)}">${esc(p.status)}</span></td><td>${esc(memberName(p.deleted_by))}</td>
      <td class="r"><button class="btn xs" data-open="${p.id}">보기</button> <button class="btn xs" data-restore="${p.id}">↩ 복구</button> <button class="btn xs danger" data-purge="${p.id}">영구 삭제</button></td></tr>`).join('')}
  </tbody></table></div>` : '<div class="empty">휴지통이 비어 있습니다.</div>';
  $$('[data-open]', v).forEach(b => b.onclick = () => projectModal(Number(b.dataset.open)));
  $$('[data-restore]', v).forEach(b => b.onclick = async () => { try { await run(sb.from('projects').update({ deleted_at: null }).eq('id', b.dataset.restore), '복구했습니다.'); } catch { return; } refresh(); });
  $$('[data-purge]', v).forEach(b => b.onclick = () => purgeProject(S.trash.find(p => p.id === Number(b.dataset.purge))));
}

/* ---------- 시작 ---------- */
function init() {
  if (!window.supabase || !CFG.url || /YOUR-/.test(CFG.url + CFG.key)) { gateShow('gSetup'); return; }
  sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true } });

  $$('[data-gtab]').forEach(b => b.onclick = () => setGateMode(b.dataset.gtab));
  $('#gLogin').onsubmit = onGateSubmit;
  $('#gForgot').onclick = onForgot;
  $('#gRecheck').onclick = async () => { const { data } = await sb.auth.getSession(); onSession(data.session); };
  $$('[data-logout]').forEach(b => b.onclick = async () => { await sb.auth.signOut(); location.hash = ''; });
  $$('#nav [data-view]').forEach(b => b.onclick = () => go(b.dataset.view));
  $('#newProjectBtn').onclick = () => projectModal(null);
  $('#reloadBtn').onclick = async () => { await refresh(); toast('최신 내용으로 바꿨습니다.'); };
  $('#meBtn').onclick = async () => {
    const n = prompt('표시할 이름', S.member.name || ''); if (n == null || !n.trim()) return;
    try { await run(sb.rpc('set_my_name', { p_name: n.trim() }), '이름을 바꿨습니다.'); } catch { return; } refresh();
  };
  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal' || e.target.closest('[data-close]')) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });
  window.addEventListener('popstate', () => { const want = (location.hash || '').slice(1); if (S.member && S.member.status === 'approved' && VIEWS[want]) go(want, true); });

  let lastUid;
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') {
      setTimeout(async () => {
        const pw = prompt('새 비밀번호 (6자 이상)'); if (!pw) return;
        const { error } = await sb.auth.updateUser({ password: pw });
        toast(error ? errMsg(error) : '비밀번호를 바꿨습니다.', !!error);
      }, 0);
    }
    const uid = session && session.user.id;
    if (event === 'TOKEN_REFRESHED' || (event === 'SIGNED_IN' && uid === lastUid && S.member)) return;
    lastUid = uid;
    setTimeout(() => onSession(session), 0);   // 콜백 안에서 바로 DB 호출하면 supabase-js 가 멈출 수 있어 분리
  });
  setGateMode('login');
}
init();
