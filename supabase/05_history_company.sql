-- ============================================================
-- 05_history_company.sql — 변경 이력 + 회사 정보(견적서·정산서에 들어감)
-- 실행 위치: Supabase SQL Editor (01·03·04 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) audit_log: 프로젝트·금액·입금·외주·지급·참고 자료가 바뀔 때마다 서버가 자동으로 기록
--     · 누가(이름 포함) · 언제 · 무엇을 · 어떻게(바뀐 칸만, 이전 값 → 새 값)
--     · 사용자는 읽기만 가능. 고치거나 지울 수 없음 (대표도 불가)
--     · 금액 관련 기록은 대표·재무만, 그 밖의 기록은 그 프로젝트를 볼 수 있는 직원이 봄
--     · 프로젝트를 영구 삭제할 때 딸려서 지워지는 외주·입금 등은 "프로젝트 삭제" 한 건으로만 남김
--  2) company_profile: 상호·사업자번호·대표·주소·연락처·입금 계좌 (대표만 수정, 대표·재무가 읽음)
-- ============================================================

-- 1) 변경 이력 ----------------------------------------------------
create table if not exists public.audit_log (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  actor      uuid,
  actor_name text,
  tbl        text not null,
  op         text not null check (op in ('INSERT','UPDATE','DELETE')),
  row_id     bigint,
  project_id bigint,            -- 프로젝트가 지워져도 기록은 남도록 외래키를 걸지 않음
  money      boolean not null default false,
  changes    jsonb not null default '{}'::jsonb   -- {칸: [이전 값, 새 값]}
);
create index if not exists audit_log_project_idx on public.audit_log(project_id, at desc);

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
  if tg_op = 'UPDATE' and ch = '{}'::jsonb then return null; end if;   -- 실제로 바뀐 게 없으면 기록 안 함

  rid := case when r ? 'id' then (r->>'id')::bigint
              when r ? 'project_id' then (r->>'project_id')::bigint
              else (r->>'outsourcing_id')::bigint end;
  pid := case tg_table_name
           when 'projects' then (r->>'id')::bigint
           when 'outsourcing_money' then (select project_id from outsourcings where id = (r->>'outsourcing_id')::bigint)
           when 'outsourcing_payments' then (select project_id from outsourcings where id = (r->>'outsourcing_id')::bigint)
           else (r->>'project_id')::bigint end;
  -- 프로젝트(또는 외주)를 지우면서 딸려 지워지는 줄은 따로 남기지 않음: 부모가 이미 없으면 건너뜀
  if tg_op = 'DELETE' and tg_table_name <> 'projects' then
    if tg_table_name in ('outsourcing_money','outsourcing_payments') then
      if not exists(select 1 from outsourcings where id = (r->>'outsourcing_id')::bigint) then return null; end if;
    elsif not exists(select 1 from projects where id = pid) then return null; end if;
  end if;
  insert into audit_log(actor, actor_name, tbl, op, row_id, project_id, money, changes)
  values (auth.uid(), (select coalesce(name, email) from members where id = auth.uid()),
          tg_table_name, tg_op, rid, pid,
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['projects','project_money','project_payments','outsourcings','outsourcing_money','outsourcing_payments','project_refs'] loop
    execute format('drop trigger if exists audit_%1$s on public.%1$I', t);
    execute format('create trigger audit_%1$s after insert or update or delete on public.%1$I for each row execute function public.audit_trg()', t);
  end loop;
end $$;

alter table public.audit_log enable row level security;
drop policy if exists al_read on public.audit_log;
create policy al_read on public.audit_log for select to authenticated
  using (public.is_owner()
         or (public.is_approved() and (not money or public.is_finance())
             and exists(select 1 from public.projects p where p.id = project_id)));
revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;     -- 쓰기·수정·삭제 권한 없음 (트리거만 기록)

-- 2) 회사 정보 ----------------------------------------------------
create table if not exists public.company_profile (
  id         boolean primary key default true check (id),   -- 한 줄만
  name       text,
  biz_no     text,
  ceo        text,
  address    text,
  phone      text,
  email      text,
  bank_info  text,          -- 예: 국민은행 000-00-0000 (예금주 한길)
  quote_note text,          -- 견적서 하단 기본 문구
  updated_at timestamptz not null default now()
);
insert into public.company_profile(id, name, quote_note)
values (true, '한길', '· 견적 유효기간: 견적일로부터 30일' || chr(10) || '· 결제 조건: 계약금 50%, 잔금 50% (완료 후)')
on conflict (id) do nothing;

alter table public.company_profile enable row level security;
drop policy if exists cp_read on public.company_profile;
drop policy if exists cp_update on public.company_profile;
create policy cp_read on public.company_profile for select to authenticated using (public.is_finance());
create policy cp_update on public.company_profile for update to authenticated using (public.is_owner()) with check (public.is_owner());
revoke all on public.company_profile from anon, authenticated;
grant select, update on public.company_profile to authenticated;

notify pgrst, 'reload schema';
