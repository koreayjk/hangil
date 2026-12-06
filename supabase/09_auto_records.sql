-- ============================================================
-- 09_auto_records.sql — 🏦 거래내역 올리기(통장 · 카드 · 홈택스) + 📅 자금 계획 + 미수금 알림
-- 실행 위치: Supabase SQL Editor (08 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) import_lines: 올린 거래 한 줄 한 줄의 처리 기록
--     · 같은 파일(또는 기간이 겹치는 파일)을 다시 올려도 이미 처리한 줄은 다시 기록하지 않음 (fp = 줄 고유값)
--     · 어떤 기록(입금 · 외주 지급 · 경비 · 세금계산서)으로 만들었는지 연결 → 그 기록을 지우면 이 줄도 지워져 다시 처리 가능
--     · 거래처 이름별로 마지막 처리 방법을 기억해 다음에 자동 추천
--     · 대표·재무만 보고 입력 (직원에게는 0행, 비로그인 차단)
--  2) apply_import_lines(): 화면에서 확인한 줄들을 한 번에 기록 (전부 되거나 전부 안 됨)
--     · security invoker: 부른 사람의 권한(RLS)이 그대로 적용
--  3) 입금 예정일(project_money.pay_due) · 지급 예정일(outsourcing_money.pay_due)
--  4) cash_plans: 자금 계획에 직접 넣는 예정 입출금 (대출 상환 · 세금 납부 등, 매월 반복 가능)
--  5) 변경 이력(05)에 자금 계획 항목도 기록 (금액 이력 → 대표·재무만 봄)
-- ============================================================

-- 1) 입금 · 지급 예정일 ----------------------------------------------
alter table public.project_money     add column if not exists pay_due date;   -- 남은 금액을 받을 예정일
alter table public.outsourcing_money add column if not exists pay_due date;   -- 남은 외주비를 줄 예정일

-- 2) 올린 거래 처리 기록 --------------------------------------------
create table if not exists public.import_lines (
  id          bigint generated always as identity primary key,
  source      text not null check (source in ('bank','card','tax_sale','tax_buy')),
  fp          text not null unique,                 -- 줄 고유값 (통장: 날짜·시간·금액·잔액·내용, 세금계산서: 승인번호)
  txn_on      date not null,
  amount      numeric not null,                     -- 통장: 입금 + / 출금 −, 카드: 결제 + / 취소 −, 세금계산서: 공급가액
  party       text,                                 -- 보낸 분 · 받는 분 · 가맹점 · 거래처 상호
  memo        text,
  balance     numeric,                              -- 통장 거래 후 잔액 (자금 계획 시작 잔액)
  action      text not null check (action in ('payment','opayment','expense','invoice','link','skip')),
  vat         boolean,                              -- 부가세를 빼고(÷1.1) 기록했는지 → 같은 거래처 다음 추천
  account_id  bigint references public.account_codes(id) on delete set null,
  payment_id  bigint references public.project_payments(id)     on delete cascade,
  opayment_id bigint references public.outsourcing_payments(id) on delete cascade,
  expense_id  bigint references public.expenses(id)             on delete cascade,
  invoice_id  bigint references public.tax_invoices(id)         on delete cascade,
  created_at  timestamptz not null default now(),
  created_by  uuid default auth.uid(),
  check (num_nonnulls(payment_id, opayment_id, expense_id, invoice_id) <= 1),
  check (action not in ('skip') or num_nonnulls(payment_id, opayment_id, expense_id, invoice_id) = 0)
);
create index if not exists import_lines_party_idx on public.import_lines(party);
create index if not exists import_lines_txn_idx   on public.import_lines(txn_on);
create index if not exists import_lines_pay_idx   on public.import_lines(payment_id)  where payment_id  is not null;
create index if not exists import_lines_opay_idx  on public.import_lines(opayment_id) where opayment_id is not null;
create index if not exists import_lines_exp_idx   on public.import_lines(expense_id)  where expense_id  is not null;
create index if not exists import_lines_inv_idx   on public.import_lines(invoice_id)  where invoice_id  is not null;

alter table public.import_lines enable row level security;
drop policy if exists il_all on public.import_lines;
create policy il_all on public.import_lines for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.import_lines from anon, authenticated;
grant select, insert, update, delete on public.import_lines to authenticated;   -- 화면은 apply_import_lines() 로 기록

-- 3) 한 번에 기록 ------------------------------------------------------
-- p: [{source, fp, txn_on, amount, party, memo, balance, action, vat, account_id,
--      project_id, kind, outsourcing_id, vendor_id, method, rec_amount, rec_memo,
--      payment_id | opayment_id | expense_id | invoice_id (action = link 일 때)}]
create or replace function public.apply_import_lines(p jsonb) returns jsonb
  language plpgsql security invoker set search_path = public as $$
declare
  r jsonb; lid bigint; rid bigint; act text;
  n_new int := 0; n_dup int := 0; cnt jsonb := '{}';
begin
  if not public.is_finance() then
    raise exception '거래내역 올리기는 대표·재무만 할 수 있습니다.' using errcode = '42501';
  end if;
  if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) > 3000 then
    raise exception '한 번에 3,000줄까지 기록할 수 있습니다.';
  end if;

  for r in select * from jsonb_array_elements(p) loop
    act := r->>'action';
    if act = 'link' and num_nonnulls(nullif(r->>'payment_id', ''), nullif(r->>'opayment_id', ''),
                                     nullif(r->>'expense_id', ''), nullif(r->>'invoice_id', '')) <> 1 then
      raise exception '연결할 기존 기록이 없습니다 (%)', r->>'party';
    end if;

    insert into import_lines(source, fp, txn_on, amount, party, memo, balance, action, vat, account_id)
    values (r->>'source', r->>'fp', (r->>'txn_on')::date, (r->>'amount')::numeric,
            nullif(btrim(r->>'party'), ''), nullif(btrim(r->>'memo'), ''), nullif(r->>'balance', '')::numeric,
            act, (r->>'vat')::boolean, nullif(r->>'account_id', '')::bigint)
    on conflict (fp) do nothing
    returning id into lid;
    if lid is null then n_dup := n_dup + 1; continue; end if;   -- 이미 처리한 줄

    rid := null;
    if act = 'payment' then
      insert into project_payments(project_id, kind, amount, paid_on, method, memo)
      values ((r->>'project_id')::bigint, coalesce(nullif(r->>'kind', ''), '잔금'), (r->>'rec_amount')::numeric,
              (r->>'txn_on')::date, coalesce(nullif(r->>'method', ''), '계좌이체'), nullif(btrim(r->>'rec_memo'), ''))
      returning id into rid;
      update import_lines set payment_id = rid where id = lid;
    elsif act = 'opayment' then
      insert into outsourcing_payments(outsourcing_id, amount, paid_on, method, memo)
      values ((r->>'outsourcing_id')::bigint, (r->>'rec_amount')::numeric, (r->>'txn_on')::date,
              coalesce(nullif(r->>'method', ''), '계좌이체'), nullif(btrim(r->>'rec_memo'), ''))
      returning id into rid;
      update import_lines set opayment_id = rid where id = lid;
    elsif act = 'expense' then
      insert into expenses(spent_on, account_id, amount, vendor_id, payee, project_id, method, memo)
      values ((r->>'txn_on')::date, (r->>'account_id')::bigint, (r->>'rec_amount')::numeric,
              nullif(r->>'vendor_id', '')::bigint, case when nullif(r->>'vendor_id', '') is null then nullif(btrim(r->>'party'), '') end,
              nullif(r->>'project_id', '')::bigint, nullif(r->>'method', ''), nullif(btrim(r->>'rec_memo'), ''))
      returning id into rid;
      update import_lines set expense_id = rid where id = lid;
    elsif act = 'invoice' then
      insert into tax_invoices(project_id, issued_on, amount, memo)
      values ((r->>'project_id')::bigint, (r->>'txn_on')::date, (r->>'rec_amount')::numeric, nullif(btrim(r->>'rec_memo'), ''))
      returning id into rid;
      update import_lines set invoice_id = rid where id = lid;
    elsif act = 'link' then
      update import_lines set payment_id  = nullif(r->>'payment_id', '')::bigint,
                              opayment_id = nullif(r->>'opayment_id', '')::bigint,
                              expense_id  = nullif(r->>'expense_id', '')::bigint,
                              invoice_id  = nullif(r->>'invoice_id', '')::bigint
       where id = lid;
    end if;

    n_new := n_new + 1;
    cnt := cnt || jsonb_build_object(act, coalesce((cnt->>act)::int, 0) + 1);
  end loop;
  return jsonb_build_object('saved', n_new, 'dup', n_dup, 'by', cnt);
end $$;
revoke execute on function public.apply_import_lines(jsonb) from public, anon;
grant  execute on function public.apply_import_lines(jsonb) to authenticated;

-- 4) 자금 계획: 직접 넣는 예정 입출금 -----------------------------------
create table if not exists public.cash_plans (
  id         bigint generated always as identity primary key,
  due_on     date not null,
  dir        text not null check (dir in ('in','out')),       -- 들어올 돈 / 나갈 돈
  amount     numeric not null check (amount > 0),             -- 통장에 실제로 오가는 금액 (부가세 포함)
  memo       text not null check (btrim(memo) <> ''),
  monthly    boolean not null default false,                  -- 매월 같은 날 반복
  until_on   date,                                            -- 반복 끝 (비우면 계속)
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  check (until_on is null or until_on >= due_on)
);
alter table public.cash_plans enable row level security;
drop policy if exists cpl_all on public.cash_plans;
create policy cpl_all on public.cash_plans for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.cash_plans from anon, authenticated;
grant select, insert, update, delete on public.cash_plans to authenticated;

-- 5) 변경 이력: 08 의 audit_trg 와 같고, 금액 이력 목록에 cash_plans 만 추가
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
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments','expenses','fin_balances','tax_invoices','cash_plans'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

drop trigger if exists audit_cash_plans on public.cash_plans;
create trigger audit_cash_plans after insert or update or delete on public.cash_plans
  for each row execute function public.audit_trg();

notify pgrst, 'reload schema';
