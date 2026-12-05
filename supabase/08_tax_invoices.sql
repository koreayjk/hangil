-- ============================================================
-- 08_tax_invoices.sql — 🧾 세금계산서 발행 기록 (매출 인식 기준)
-- 실행 위치: Supabase SQL Editor (07 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) tax_invoices: 프로젝트별 매출 세금계산서 발행 기록 (발행일 · 공급가액 · 메모)
--     · 금액은 공급가액(부가세 별도). 수정세금계산서(취소분)는 음수로 기록
--     · 대표·재무만 보고 입력 (직원에게는 0행, 비로그인 차단). 프로젝트를 영구 삭제하면 함께 삭제
--  2) 📒 회계 · 📊 재무분석의 "세금계산서 기준"은 이 발행일로 매출을 잡음 (세무 장부와 같은 기준)
--  3) 변경 이력(05)에 세금계산서 발행도 기록 (금액 이력 → 대표·재무만 봄)
-- ============================================================

create table if not exists public.tax_invoices (
  id         bigint generated always as identity primary key,
  project_id bigint not null references public.projects(id) on delete cascade,
  issued_on  date not null default current_date,
  amount     numeric not null check (amount <> 0),   -- 공급가액. 수정세금계산서는 음수
  memo       text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid()
);
create index if not exists tax_invoices_project_idx on public.tax_invoices(project_id);
create index if not exists tax_invoices_issued_idx  on public.tax_invoices(issued_on);

alter table public.tax_invoices enable row level security;
drop policy if exists ti_all on public.tax_invoices;
create policy ti_all on public.tax_invoices for all to authenticated
  using (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id))
  with check (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id));
revoke all on public.tax_invoices from anon, authenticated;
grant select, insert, update, delete on public.tax_invoices to authenticated;

-- 변경 이력: 07 의 audit_trg 와 같고, 금액 이력 목록에 tax_invoices 만 추가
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
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments','expenses','fin_balances','tax_invoices'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

drop trigger if exists audit_tax_invoices on public.tax_invoices;
create trigger audit_tax_invoices after insert or update or delete on public.tax_invoices
  for each row execute function public.audit_trg();

notify pgrst, 'reload schema';
