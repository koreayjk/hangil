-- ============================================================
-- 06_accounting.sql — 📒 회계: 계정과목 + 경비(지출) 기록
-- 실행 위치: Supabase SQL Editor (05 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) account_codes: 계정과목 (은행 이체 "자금코드"와 같은 번호를 적어 둘 수 있음)
--     · 대표·재무가 읽고, 추가·수정·삭제는 대표만 (쓰인 과목은 삭제 불가 → 사용 안 함으로)
--  2) expenses: 경비 기록 (날짜 · 계정과목 · 금액 · 거래처 · 프로젝트(선택) · 방법 · 메모)
--     · 대표·재무만 보고 입력 (직원에게는 0행)
--     · 프로젝트에 연결하면 거래처별 순이익에 "직접 경비"로 들어감
--     · 프로젝트를 영구 삭제해도 경비 기록은 남음 (프로젝트 칸만 비워짐)
--  3) 변경 이력(05)에 경비도 기록
-- ============================================================

-- 1) 계정과목 -----------------------------------------------------
create table if not exists public.account_codes (
  id         bigint generated always as identity primary key,
  code       text,                          -- 예: 2001 (은행 자금코드). 비워도 됨
  name       text not null,
  sort       int  not null default 0,
  active     boolean not null default true, -- 안 쓰는 과목은 숨김
  created_at timestamptz not null default now()
);
create unique index if not exists account_codes_name_key on public.account_codes (lower(btrim(name)));
create unique index if not exists account_codes_code_key on public.account_codes (btrim(code)) where code is not null and btrim(code) <> '';

-- 처음 한 번만 기본 과목을 넣음 (이미 과목이 있으면 건너뜀)
insert into public.account_codes(code, name, sort)
select v.code, v.name, v.sort from (values
  ('2000', '기부금', 10), ('2001', '급여', 20), ('2002', '연월차수당', 30), ('2003', '상여금', 40),
  ('2004', '경조금', 50), ('2005', '기타후생비', 60), ('2006', '보험료', 70), ('2007', '전화료', 80),
  ('2008', '교통비', 90), ('2009', '차량유지비', 100), ('2010', '교육훈련비', 110), ('2011', '임차료', 120),
  (null, '광고선전비', 200), (null, '지급수수료', 210), (null, '소모품비', 220), (null, '세금과공과', 230),
  (null, '접대비', 240), (null, '도서인쇄비', 250), (null, '기타', 900)
) as v(code, name, sort)
where not exists (select 1 from public.account_codes);

-- 2) 경비 ---------------------------------------------------------
create table if not exists public.expenses (
  id         bigint generated always as identity primary key,
  spent_on   date not null default current_date,
  account_id bigint not null references public.account_codes(id) on delete restrict,
  amount     numeric not null check (amount > 0),
  vendor_id  bigint references public.vendors(id) on delete set null,   -- 거래처 (외주업체 목록에서)
  payee      text,                                                      -- 목록에 없는 거래처 이름
  project_id bigint references public.projects(id) on delete set null,  -- 직접 경비면 프로젝트 연결
  method     text,
  memo       text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
create index if not exists expenses_spent_idx   on public.expenses(spent_on);
create index if not exists expenses_project_idx on public.expenses(project_id);
create index if not exists expenses_account_idx on public.expenses(account_id);

drop trigger if exists expenses_touch on public.expenses;
create trigger expenses_touch before update on public.expenses
  for each row execute function public.touch_updated();

-- 3) 권한 ---------------------------------------------------------
alter table public.account_codes enable row level security;
alter table public.expenses      enable row level security;
drop policy if exists ac_read   on public.account_codes;
drop policy if exists ac_insert on public.account_codes;
drop policy if exists ac_update on public.account_codes;
drop policy if exists ac_delete on public.account_codes;
create policy ac_read   on public.account_codes for select to authenticated using (public.is_finance());
create policy ac_insert on public.account_codes for insert to authenticated with check (public.is_owner());
create policy ac_update on public.account_codes for update to authenticated using (public.is_owner()) with check (public.is_owner());
create policy ac_delete on public.account_codes for delete to authenticated using (public.is_owner());

drop policy if exists ex_all on public.expenses;
create policy ex_all on public.expenses for all to authenticated
  using (public.is_finance() and (project_id is null or exists(select 1 from public.projects p where p.id = project_id)))
  with check (public.is_finance() and (project_id is null or exists(select 1 from public.projects p where p.id = project_id)));

revoke all on public.account_codes, public.expenses from anon, authenticated;
grant select, insert, update, delete on public.account_codes, public.expenses to authenticated;

-- 4) 변경 이력(05)에 경비 추가 ------------------------------------
--    프로젝트에 안 묶인 경비도 기록되도록 "부모가 지워졌으면 건너뜀" 검사를 프로젝트가 있을 때만 함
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
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments','expenses'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

drop trigger if exists audit_expenses on public.expenses;
create trigger audit_expenses after insert or update or delete on public.expenses
  for each row execute function public.audit_trg();

-- 프로젝트에 안 묶인 경비 기록은 대표·재무가 봄
drop policy if exists al_read on public.audit_log;
create policy al_read on public.audit_log for select to authenticated
  using (public.is_owner()
         or (public.is_approved() and (not money or public.is_finance())
             and (exists(select 1 from public.projects p where p.id = project_id)
                  or (project_id is null and money))));

notify pgrst, 'reload schema';
