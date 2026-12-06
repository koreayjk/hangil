-- ============================================================
-- 10_planning.sql — 🎯 예산 · 🔁 반복 경비 · 🏗 고정자산 · 📑 계약 · 🧾 경비 청구(결재)
-- 실행 위치: Supabase SQL Editor (09 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) budgets            연 · 월 · 항목(매출 / 외주비 / 계정과목)별 예산 — 대표·재무
--  2) recurring_expenses 매달 나가는 경비 틀 (임차료 · 구독료 등) — 대표·재무
--     expenses.recur_id + period(YYYY-MM): 같은 틀 · 같은 달은 한 번만 기록됨
--  3) fixed_assets       고정자산 대장 (취득가 · 내용연수 · 정액/정률 · 처분) — 대표·재무
--     expenses.asset_id + period: 같은 자산 · 같은 달 감가상각은 한 번만 기록됨 (자산을 지우면 그 감가상각 기록도 지워짐)
--  4) contracts          계약 (한 번 / 월 정기 · 기간 · 갱신 알림 · 계약서 파일) — 대표·재무
--     projects.contract_id + contract_ym: 월 정기 계약에서 만든 프로젝트 (같은 달은 한 번만)
--     make_contract_projects(): 프로젝트 + 수주액 + 입금 예정일을 한 번에 (전부 또는 전부 취소)
--  5) expense_claims     경비 청구 → 결재 — 승인된 직원 누구나 본인 것 청구 · 조회, 대표·재무가 승인 · 반려 · 환급
--     approve_expense_claim(): 승인하면서 경비 기록 (한 번에)
--     영수증 파일: 비공개 저장소 receipts/{청구한 사람 id}/… (본인 + 대표·재무만)
--  6) 변경 이력(05)에 위 표들도 기록 (금액 이력 → 대표·재무만 봄)
-- ============================================================

-- 1) 예산 ------------------------------------------------------------
create table if not exists public.budgets (
  id         bigint generated always as identity primary key,
  year       int  not null check (year between 2000 and 2100),
  month      int  not null check (month between 1 and 12),
  line       text not null check (line ~ '^(rev|out|acct:[0-9]+)$'),   -- rev 매출 · out 외주비 · acct:<계정과목 id>
  amount     numeric not null check (amount >= 0),                    -- 공급가액
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  unique (year, month, line)
);
alter table public.budgets enable row level security;
drop policy if exists bg_all on public.budgets;
create policy bg_all on public.budgets for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.budgets from anon, authenticated;
grant select, insert, update, delete on public.budgets to authenticated;

-- 한 해 예산을 통째로 바꿈 (전부 또는 전부 취소). p: [{month, line, amount}]
create or replace function public.set_budget(p_year int, p jsonb) returns int
  language plpgsql security invoker set search_path = public as $$
declare n int;
begin
  if not public.is_finance() then
    raise exception '예산은 대표·재무만 정할 수 있습니다.' using errcode = '42501';
  end if;
  if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) > 2400 then
    raise exception '예산 항목이 너무 많습니다.';
  end if;
  delete from budgets where year = p_year;
  insert into budgets(year, month, line, amount)
  select p_year, (x->>'month')::int, x->>'line', (x->>'amount')::numeric
    from jsonb_array_elements(p) x where (x->>'amount')::numeric > 0;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.set_budget(int, jsonb) from public, anon;
grant  execute on function public.set_budget(int, jsonb) to authenticated;

-- 2) 반복 경비 ----------------------------------------------------------
create table if not exists public.recurring_expenses (
  id         bigint generated always as identity primary key,
  account_id bigint not null references public.account_codes(id) on delete restrict,
  amount     numeric not null check (amount > 0),                       -- 공급가액 (부가세 별도)
  vendor_id  bigint references public.vendors(id) on delete set null,
  payee      text,
  project_id bigint references public.projects(id) on delete set null,
  method     text,
  memo       text,
  day        int  not null default 25 check (day between 1 and 31),     -- 매달 나가는 날 (31 = 말일)
  start_on   date not null default date_trunc('month', current_date)::date,
  end_on     date,
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  check (end_on is null or end_on >= start_on)
);
alter table public.recurring_expenses enable row level security;
drop policy if exists re_all on public.recurring_expenses;
create policy re_all on public.recurring_expenses for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.recurring_expenses from anon, authenticated;
grant select, insert, update, delete on public.recurring_expenses to authenticated;

-- 3) 고정자산 ------------------------------------------------------------
create table if not exists public.fixed_assets (
  id              bigint generated always as identity primary key,
  name            text not null check (btrim(name) <> ''),
  kind            text not null default 'tangible' check (kind in ('tangible','intangible')),   -- 유형 / 무형
  category        text,                                    -- 비품 · 컴퓨터 · 차량 · 인테리어 · 소프트웨어 …
  acquired_on     date not null,
  cost            numeric not null check (cost > 0),       -- 취득가 (공급가액)
  salvage         numeric not null default 0 check (salvage >= 0),
  life_years      int  not null default 5 check (life_years between 1 and 50),
  method          text not null default 'sl' check (method in ('sl','db')),   -- 정액법 / 정률법
  disposed_on     date,
  disposal_amount numeric check (disposal_amount >= 0),
  vendor_id       bigint references public.vendors(id) on delete set null,
  memo            text,
  created_at      timestamptz not null default now(),
  created_by      uuid default auth.uid(),
  check (salvage < cost),
  check (disposed_on is null or disposed_on >= acquired_on)
);
alter table public.fixed_assets enable row level security;
drop policy if exists fa_all on public.fixed_assets;
create policy fa_all on public.fixed_assets for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.fixed_assets from anon, authenticated;
grant select, insert, update, delete on public.fixed_assets to authenticated;

-- 경비 ↔ 반복 경비 · 감가상각 연결
alter table public.expenses add column if not exists recur_id bigint references public.recurring_expenses(id) on delete set null;
alter table public.expenses add column if not exists asset_id bigint references public.fixed_assets(id) on delete cascade;
alter table public.expenses add column if not exists period   text;
do $$ begin
  alter table public.expenses add constraint expenses_period_chk
    check ((period is null or period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
       and (recur_id is null or period is not null) and (asset_id is null or period is not null)
       and (recur_id is null or asset_id is null));
exception when duplicate_object then null; end $$;
create unique index if not exists expenses_recur_period_uq on public.expenses(recur_id, period) where recur_id is not null;
create unique index if not exists expenses_asset_period_uq on public.expenses(asset_id, period) where asset_id is not null;

-- 4) 계약 ------------------------------------------------------------
create table if not exists public.contracts (
  id          bigint generated always as identity primary key,
  client_id   bigint references public.clients(id) on delete restrict,
  title       text not null check (btrim(title) <> ''),
  kind        text not null default 'monthly' check (kind in ('once','monthly')),   -- 한 번 / 월 정기
  work_type   text,
  manager_id  uuid references public.members(id) on delete set null,
  start_on    date not null,
  end_on      date,                                  -- 비우면 끝 날짜 없음
  amount      numeric not null default 0 check (amount >= 0),   -- 한 번: 계약 금액 / 월 정기: 월 금액 (공급가액)
  pay_day     int check (pay_day between 1 and 31),  -- 월 정기: 매달 입금일 (31 = 말일)
  auto_renew  boolean not null default false,        -- 끝나면 같은 조건으로 자동 연장
  notice_days int not null default 30 check (notice_days between 0 and 365),   -- 끝나기 며칠 전부터 알림
  status      text not null default '진행' check (status in ('진행','종료','해지')),
  project_id  bigint references public.projects(id) on delete set null,          -- 한 번 계약: 연결한 프로젝트
  file_path   text,                                  -- 계약서 파일 (저장소 contract-files)
  file_name   text,
  memo        text,
  created_at  timestamptz not null default now(),
  created_by  uuid default auth.uid(),
  check (end_on is null or end_on >= start_on)
);
alter table public.contracts enable row level security;
drop policy if exists ct_all on public.contracts;
create policy ct_all on public.contracts for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.contracts from anon, authenticated;
grant select, insert, update, delete on public.contracts to authenticated;

alter table public.projects add column if not exists contract_id bigint references public.contracts(id) on delete set null;
alter table public.projects add column if not exists contract_ym text;
do $$ begin
  alter table public.projects add constraint projects_contract_ym_chk
    check (contract_ym is null or contract_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
exception when duplicate_object then null; end $$;
create unique index if not exists projects_contract_ym_uq on public.projects(contract_id, contract_ym) where contract_id is not null and contract_ym is not null;

-- 계약 연결 칸은 대표·재무만 바꿈 (직원은 프로젝트를 고칠 수 있어도 이 두 칸은 그대로)
create or replace function public.projects_contract_guard() returns trigger
  language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_finance() then
    if tg_op = 'INSERT' then new.contract_id := null; new.contract_ym := null;
    else new.contract_id := old.contract_id; new.contract_ym := old.contract_ym; end if;
  end if;
  return new;
end $$;
revoke execute on function public.projects_contract_guard() from public, anon, authenticated;
drop trigger if exists projects_contract_guard on public.projects;
create trigger projects_contract_guard before insert or update on public.projects
  for each row execute function public.projects_contract_guard();

-- 월 정기 계약 → 그 달 프로젝트 만들기. p: [{contract_id, ym, title, ordered_on, due_date, pay_due}]
create or replace function public.make_contract_projects(p jsonb) returns int
  language plpgsql security invoker set search_path = public as $$
declare r jsonb; c contracts; pid bigint; n int := 0;
begin
  if not public.is_finance() then
    raise exception '계약 프로젝트는 대표·재무만 만들 수 있습니다.' using errcode = '42501';
  end if;
  if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) > 500 then raise exception '한 번에 500건까지 만들 수 있습니다.'; end if;
  for r in select * from jsonb_array_elements(p) loop
    select * into c from contracts where id = (r->>'contract_id')::bigint;
    if c.id is null then raise exception '계약을 찾을 수 없습니다.'; end if;
    if exists(select 1 from projects where contract_id = c.id and contract_ym = r->>'ym') then continue; end if;
    insert into projects(client_id, title, work_type, manager_id, status, ordered_on, start_date, due_date, contract_id, contract_ym, memo)
    values (c.client_id, coalesce(nullif(btrim(r->>'title'), ''), c.title || ' ' || replace(r->>'ym', '-', '.')), c.work_type, c.manager_id, '진행',
            (r->>'ordered_on')::date, (r->>'ordered_on')::date, nullif(r->>'due_date', '')::date, c.id, r->>'ym', '📑 계약: ' || c.title)
    returning id into pid;
    insert into project_money(project_id, amount, pay_due) values (pid, c.amount, nullif(r->>'pay_due', '')::date);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function public.make_contract_projects(jsonb) from public, anon;
grant  execute on function public.make_contract_projects(jsonb) to authenticated;

-- 5) 경비 청구 · 결재 ---------------------------------------------------
create table if not exists public.expense_claims (
  id            bigint generated always as identity primary key,
  claimant      uuid not null default auth.uid() references public.members(id) on delete cascade,
  kind          text not null default 'personal' check (kind in ('personal','corp_card')),   -- 개인 돈(환급) / 법인카드 영수증
  spent_on      date not null,
  amount        numeric not null check (amount > 0),        -- 영수증 금액 그대로 (부가세 포함)
  payee         text not null check (btrim(payee) <> ''),   -- 쓴 곳
  purpose       text not null check (btrim(purpose) <> ''), -- 무엇에 썼는지
  project_id    bigint references public.projects(id) on delete set null,
  account_id    bigint references public.account_codes(id) on delete set null,   -- 승인할 때 정함
  receipt_path  text,
  receipt_name  text,
  status        text not null default '대기' check (status in ('대기','승인','반려')),
  reviewer      uuid references public.members(id) on delete set null,
  reviewed_at   timestamptz,
  reject_reason text,
  expense_id    bigint references public.expenses(id) on delete set null,
  reimbursed_on date,                                       -- 환급한 날 (개인 돈)
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (status <> '반려' or btrim(coalesce(reject_reason, '')) <> ''),
  check (reimbursed_on is null or (status = '승인' and kind = 'personal'))
);
create index if not exists expense_claims_claimant_idx on public.expense_claims(claimant, created_at desc);
create index if not exists expense_claims_status_idx   on public.expense_claims(status);

-- 직원은 본인 것만, 대기 · 반려 상태에서만 고칠 수 있고 결재 칸은 못 건드림
create or replace function public.expense_claims_guard() returns trigger
  language plpgsql set search_path = public as $$
declare fin boolean := auth.uid() is null or public.is_finance();
begin
  if tg_op = 'INSERT' then
    new.claimant := coalesce(auth.uid(), new.claimant);
    new.created_at := now();
    if not fin or new.status is null then new.status := '대기'; end if;
    if new.status = '대기' then
      new.reviewer := null; new.reviewed_at := null; new.reject_reason := null; new.expense_id := null; new.reimbursed_on := null;
    end if;
  else
    new.claimant := old.claimant; new.created_at := old.created_at;
    if not fin then
      if old.status = '승인' then raise exception '승인된 청구는 고칠 수 없습니다.' using errcode = '42501'; end if;
      new.status := '대기';                                  -- 반려된 것을 고치면 다시 결재 대기
      new.reviewer := null; new.reviewed_at := null; new.reject_reason := null;
      new.expense_id := null; new.reimbursed_on := null; new.account_id := old.account_id;
    end if;
  end if;
  if new.status in ('승인','반려') and (tg_op = 'INSERT' or new.status is distinct from old.status) then
    new.reviewer := auth.uid(); new.reviewed_at := now();
  end if;
  if new.status = '대기' then new.reviewer := null; new.reviewed_at := null; new.reject_reason := null; end if;
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.expense_claims_guard() from public, anon, authenticated;
drop trigger if exists expense_claims_guard on public.expense_claims;
create trigger expense_claims_guard before insert or update on public.expense_claims
  for each row execute function public.expense_claims_guard();

alter table public.expense_claims enable row level security;
drop policy if exists ec_read   on public.expense_claims;
drop policy if exists ec_insert on public.expense_claims;
drop policy if exists ec_update on public.expense_claims;
drop policy if exists ec_delete on public.expense_claims;
create policy ec_read on public.expense_claims for select to authenticated
  using (public.is_finance() or (public.is_approved() and claimant = auth.uid()));
create policy ec_insert on public.expense_claims for insert to authenticated
  with check (public.is_approved() and claimant = auth.uid());
create policy ec_update on public.expense_claims for update to authenticated
  using (public.is_finance() or (public.is_approved() and claimant = auth.uid() and status in ('대기','반려')))
  with check (public.is_finance() or (public.is_approved() and claimant = auth.uid()));
create policy ec_delete on public.expense_claims for delete to authenticated
  using (public.is_finance() or (public.is_approved() and claimant = auth.uid() and status in ('대기','반려')));
revoke all on public.expense_claims from anon, authenticated;
grant select, insert, update, delete on public.expense_claims to authenticated;

-- 승인 = 경비 기록 + 청구 상태 바꾸기 (한 번에). p_amount: 장부에 올릴 공급가액
create or replace function public.approve_expense_claim(p_id bigint, p_account_id bigint, p_amount numeric,
                                                        p_project_id bigint default null, p_memo text default null) returns bigint
  language plpgsql security invoker set search_path = public as $$
declare c expense_claims; eid bigint; who text;
begin
  if not public.is_finance() then
    raise exception '경비 승인은 대표·재무만 할 수 있습니다.' using errcode = '42501';
  end if;
  select * into c from expense_claims where id = p_id for update;
  if c.id is null then raise exception '청구를 찾을 수 없습니다.'; end if;
  if c.status <> '대기' then raise exception '결재 대기 중인 청구만 승인할 수 있습니다.'; end if;
  select coalesce(name, email) into who from members where id = c.claimant;
  insert into expenses(spent_on, account_id, amount, payee, project_id, method, memo)
  values (c.spent_on, p_account_id, p_amount, c.payee, coalesce(p_project_id, c.project_id),
          case c.kind when 'corp_card' then '법인카드' else '개인 지출(환급)' end,
          coalesce(nullif(btrim(p_memo), ''), c.purpose) || ' · 청구: ' || coalesce(who, ''))
  returning id into eid;
  update expense_claims set status = '승인', account_id = p_account_id, expense_id = eid,
         project_id = coalesce(p_project_id, project_id), reject_reason = null
   where id = p_id;
  return eid;
end $$;
revoke execute on function public.approve_expense_claim(bigint, bigint, numeric, bigint, text) from public, anon;
grant  execute on function public.approve_expense_claim(bigint, bigint, numeric, bigint, text) to authenticated;

-- 파일 저장소: 영수증(본인 폴더 + 대표·재무) · 계약서(대표·재무)
insert into storage.buckets (id, name, public, file_size_limit)
values ('receipts', 'receipts', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;
insert into storage.buckets (id, name, public, file_size_limit)
values ('contract-files', 'contract-files', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

drop policy if exists rc_read   on storage.objects;
drop policy if exists rc_upload on storage.objects;
drop policy if exists rc_delete on storage.objects;
create policy rc_read on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and (public.is_finance()
         or (public.is_approved() and (storage.foldername(name))[1] = auth.uid()::text)));
create policy rc_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and public.is_approved() and (storage.foldername(name))[1] = auth.uid()::text);
create policy rc_delete on storage.objects for delete to authenticated
  using (bucket_id = 'receipts' and (public.is_finance()
         or (public.is_approved() and (storage.foldername(name))[1] = auth.uid()::text)));

drop policy if exists cf_read   on storage.objects;
drop policy if exists cf_upload on storage.objects;
drop policy if exists cf_delete on storage.objects;
create policy cf_read   on storage.objects for select to authenticated using (bucket_id = 'contract-files' and public.is_finance());
create policy cf_upload on storage.objects for insert to authenticated with check (bucket_id = 'contract-files' and public.is_finance());
create policy cf_delete on storage.objects for delete to authenticated using (bucket_id = 'contract-files' and public.is_finance());

-- 6) 변경 이력: 09 의 audit_trg 와 같고, 금액 이력 목록에 새 표들을 추가
create or replace function public.audit_trg() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  r jsonb := coalesce(n, o);
  skip text[] := array['id','created_at','created_by','updated_at','updated_by'];
  ch jsonb := '{}'::jsonb; k text; pid bigint; rid bigint;
begin
  for k in select jsonb_object_keys(r) loop
    continue when k = any(skip);
    if tg_op = 'UPDATE' then
      if (o->k) is distinct from (n->k) then ch := ch || jsonb_build_object(k, jsonb_build_array(o->k, n->k)); end if;
    elsif tg_op = 'INSERT' then
      if (n->k) is not null and (n->k) <> 'null'::jsonb then ch := ch || jsonb_build_object(k, jsonb_build_array(null, n->k)); end if;
    else
      if (o->k) is not null and (o->k) <> 'null'::jsonb then ch := ch || jsonb_build_object(k, jsonb_build_array(o->k, null)); end if;
    end if;
  end loop;
  if tg_op = 'UPDATE' and ch = '{}'::jsonb then return null; end if;

  rid := case when r ? 'id' then (r->>'id')::bigint
              when r ? 'project_id' then (r->>'project_id')::bigint
              else (r->>'outsourcing_id')::bigint end;
  pid := case tg_table_name
           when 'projects' then (r->>'id')::bigint
           when 'outsourcing_money' then (select project_id from outsourcings where id = (r->>'outsourcing_id')::bigint)
           when 'outsourcing_payments' then (select project_id from outsourcings where id = (r->>'outsourcing_id')::bigint)
           else (r->>'project_id')::bigint end;
  if tg_op = 'DELETE' and tg_table_name <> 'projects' then
    if tg_table_name in ('outsourcing_money','outsourcing_payments') then
      if not exists(select 1 from outsourcings where id = (r->>'outsourcing_id')::bigint) then return null; end if;
    elsif pid is not null and not exists(select 1 from projects where id = pid) then return null; end if;
  end if;
  insert into audit_log(actor, actor_name, tbl, op, row_id, project_id, money, changes)
  values (auth.uid(), (select coalesce(name, email) from members where id = auth.uid()),
          tg_table_name, tg_op, rid, pid,
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments','expenses','fin_balances',
                            'tax_invoices','cash_plans','budgets','recurring_expenses','fixed_assets','contracts','expense_claims'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

drop trigger if exists audit_recurring_expenses on public.recurring_expenses;
create trigger audit_recurring_expenses after insert or update or delete on public.recurring_expenses
  for each row execute function public.audit_trg();
drop trigger if exists audit_fixed_assets on public.fixed_assets;
create trigger audit_fixed_assets after insert or update or delete on public.fixed_assets
  for each row execute function public.audit_trg();
drop trigger if exists audit_contracts on public.contracts;
create trigger audit_contracts after insert or update or delete on public.contracts
  for each row execute function public.audit_trg();
drop trigger if exists audit_expense_claims on public.expense_claims;
create trigger audit_expense_claims after insert or update or delete on public.expense_claims
  for each row execute function public.audit_trg();
-- 예산은 한 해를 통째로 바꾸는 방식이라 줄마다 기록하지 않음 (이력이 지나치게 많아짐)

notify pgrst, 'reload schema';
