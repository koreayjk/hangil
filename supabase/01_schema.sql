-- ============================================================
-- 01_schema.sql — 한길 관리 프로그램 기본 스키마
-- 실행 위치: 한길 전용 Supabase 프로젝트 (public 스키마)
-- 상태: 미적용 (대표 승인 후 적용)
--
--  1) 직원(members) + 가입 → 대표 승인
--  2) 고객사 · 외주업체 (재사용 목록)
--  3) 프로젝트(수주 건) + 외주 건            → 승인된 직원 모두
--  4) 금액 테이블(수주액·입금·외주비·지급)    → 대표·재무만
--     ※ RLS 는 "행" 단위라 칸만 숨길 수 없어서 금액은 별도 테이블로 분리
--  5) 계산 뷰: 미수금 · 외주 미지급 · 마진    → 대표·재무만
--  6) 휴지통: 프로젝트 휴지통 이동·복구·영구삭제는 대표만
--  7) 비로그인(anon)은 아무것도 읽거나 쓸 수 없음
--
-- 통화: 외주비·지급은 그 프로젝트의 통화와 같은 통화로 기록합니다.
-- ============================================================

-- 0) 설정 (대표 이메일) ---------------------------------------
create table if not exists public.app_config (
  id          boolean primary key default true check (id),
  owner_email text
);
insert into public.app_config(id) values (true) on conflict do nothing;

-- 1) 직원 ----------------------------------------------------
create table if not exists public.members (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  name        text,
  role        text not null default 'staff'   check (role in ('owner','finance','staff')),
  status      text not null default 'pending' check (status in ('pending','approved','rejected')),
  created_at  timestamptz not null default now(),
  approved_at timestamptz,
  approved_by uuid
);

-- 판별 함수 (SECURITY DEFINER → members 정책의 무한 재귀 방지)
create or replace function public.is_approved() returns boolean
  language sql security definer stable set search_path = public as $$
  select exists(select 1 from public.members where id = auth.uid() and status = 'approved');
$$;
create or replace function public.is_owner() returns boolean
  language sql security definer stable set search_path = public as $$
  select exists(select 1 from public.members where id = auth.uid() and status = 'approved' and role = 'owner');
$$;
create or replace function public.is_finance() returns boolean
  language sql security definer stable set search_path = public as $$
  select exists(select 1 from public.members where id = auth.uid() and status = 'approved' and role in ('owner','finance'));
$$;

-- 가입 시 대기 상태로 자동 등록. app_config.owner_email 과 같으면 (대표가 아직 없을 때만) 대표로 승인
create or replace function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path = public as $$
declare is_boss boolean;
begin
  select lower(new.email) = lower(c.owner_email)
         and not exists(select 1 from public.members where role = 'owner')
    into is_boss from public.app_config c where c.id;
  insert into public.members(id, email, name, role, status, approved_at)
  values (new.id, new.email, nullif(btrim(new.raw_user_meta_data->>'name'),''),
          case when coalesce(is_boss,false) then 'owner' else 'staff' end,
          case when coalesce(is_boss,false) then 'approved' else 'pending' end,
          case when coalesce(is_boss,false) then now() end)
  on conflict (id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- 직원 행 수정 검사: 본인 권한·상태는 못 바꿈(대표가 실수로 자기를 잠그는 것 방지), 이메일·id 고정
create or replace function public.members_guard() returns trigger
  language plpgsql set search_path = public as $$
begin
  if new.id <> old.id or new.email is distinct from old.email then
    raise exception '직원 id·이메일은 바꿀 수 없습니다.' using errcode = '42501';
  end if;
  if old.id = auth.uid() and (new.role <> old.role or new.status <> old.status) then
    raise exception '본인의 권한·상태는 바꿀 수 없습니다.' using errcode = '42501';
  end if;
  if new.status = 'approved' and old.status <> 'approved' then
    new.approved_at := now(); new.approved_by := auth.uid();
  end if;
  return new;
end $$;
drop trigger if exists members_guard on public.members;
create trigger members_guard before update on public.members
  for each row execute function public.members_guard();

-- 본인 이름 변경 (권한 칸은 건드리지 않음)
create or replace function public.set_my_name(p_name text) returns void
  language sql security definer set search_path = public as $$
  update public.members set name = nullif(btrim(p_name),'') where id = auth.uid();
$$;

alter table public.members enable row level security;
drop policy if exists mem_read   on public.members;
drop policy if exists mem_update on public.members;
create policy mem_read on public.members for select to authenticated
  using (id = auth.uid() or public.is_owner() or (public.is_approved() and status = 'approved'));
create policy mem_update on public.members for update to authenticated
  using (public.is_owner()) with check (public.is_owner());
-- insert 는 트리거(definer)가, 삭제는 하지 않음(거절 상태로 관리)

-- 2) 고객사 · 외주업체 ---------------------------------------
create table if not exists public.clients (
  id            bigint generated always as identity primary key,
  name          text not null,
  contact_name  text,
  contact_phone text,
  contact_email text,
  memo          text,
  created_at    timestamptz not null default now()
);
create unique index if not exists clients_name_key on public.clients (lower(btrim(name)));

create table if not exists public.vendors (
  id            bigint generated always as identity primary key,
  name          text not null,
  contact_name  text,
  contact_phone text,
  contact_email text,
  memo          text,
  created_at    timestamptz not null default now()
);
create unique index if not exists vendors_name_key on public.vendors (lower(btrim(name)));

-- 정산 계좌 메모는 대표·재무만
create table if not exists public.vendor_accounts (
  vendor_id  bigint primary key references public.vendors(id) on delete cascade,
  bank_memo  text,
  updated_at timestamptz not null default now()
);

-- 3) 프로젝트 · 외주 ------------------------------------------
create table if not exists public.projects (
  id                   bigint generated always as identity primary key,
  client_id            bigint references public.clients(id) on delete restrict,
  client_contact_name  text,
  client_contact_phone text,
  title                text not null,
  work_type            text,
  manager_id           uuid references public.members(id) on delete set null,
  status               text not null default '수주'
                       check (status in ('수주','진행','검수','완료','보류','취소')),
  ordered_on           date not null default current_date,   -- 수주일
  start_date           date,
  due_date             date,
  done_on              date,
  hold_reason          text,
  memo                 text,
  created_at           timestamptz not null default now(),
  created_by           uuid default auth.uid(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz,
  deleted_by           uuid
);
create index if not exists projects_client_idx  on public.projects(client_id);
create index if not exists projects_manager_idx on public.projects(manager_id);

create table if not exists public.outsourcings (
  id                   bigint generated always as identity primary key,
  project_id           bigint not null references public.projects(id) on delete cascade,
  vendor_id            bigint not null references public.vendors(id) on delete restrict,
  vendor_contact_name  text,
  vendor_contact_phone text,
  task                 text,          -- 업무 내용
  due_date             date,
  memo                 text,
  created_at           timestamptz not null default now(),
  created_by           uuid default auth.uid()
);
create index if not exists outsourcings_project_idx on public.outsourcings(project_id);
create index if not exists outsourcings_vendor_idx  on public.outsourcings(vendor_id);

-- 4) 금액 (대표·재무 전용) ------------------------------------
create table if not exists public.project_money (
  project_id bigint primary key references public.projects(id) on delete cascade,
  amount     numeric not null default 0 check (amount >= 0),     -- 수주액
  currency   text not null default 'KRW' check (currency in ('KRW','USD','JPY','EUR')),
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);

create table if not exists public.project_payments (               -- 입금 기록
  id         bigint generated always as identity primary key,
  project_id bigint not null references public.projects(id) on delete cascade,
  kind       text not null default '잔금' check (kind in ('계약금','중도금','잔금','환불','기타')),
  amount     numeric not null check (amount > 0),                 -- 환불도 양수로 입력, 계산 시 차감
  paid_on    date not null default current_date,
  method     text,
  memo       text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid()
);
create index if not exists project_payments_project_idx on public.project_payments(project_id);

create table if not exists public.outsourcing_money (
  outsourcing_id bigint primary key references public.outsourcings(id) on delete cascade,
  cost           numeric not null default 0 check (cost >= 0),    -- 외주비 (프로젝트 통화)
  updated_at     timestamptz not null default now(),
  updated_by     uuid default auth.uid()
);

create table if not exists public.outsourcing_payments (           -- 외주 지급 기록
  id             bigint generated always as identity primary key,
  outsourcing_id bigint not null references public.outsourcings(id) on delete cascade,
  amount         numeric not null check (amount > 0),
  paid_on        date not null default current_date,
  method         text,
  memo           text,
  created_at     timestamptz not null default now(),
  created_by     uuid default auth.uid()
);
create index if not exists outsourcing_payments_os_idx on public.outsourcing_payments(outsourcing_id);

-- 5) 저장 검사 트리거 ------------------------------------------
create or replace function public.touch_updated() returns trigger
  language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists project_money_touch on public.project_money;
create trigger project_money_touch before update on public.project_money
  for each row execute function public.touch_updated();
drop trigger if exists outsourcing_money_touch on public.outsourcing_money;
create trigger outsourcing_money_touch before update on public.outsourcing_money
  for each row execute function public.touch_updated();

create or replace function public.vendor_accounts_touch() returns trigger
  language plpgsql set search_path = public as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists vendor_accounts_touch on public.vendor_accounts;
create trigger vendor_accounts_touch before update on public.vendor_accounts
  for each row execute function public.vendor_accounts_touch();

create or replace function public.projects_guard() returns trigger
  language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.created_by := auth.uid();
    new.updated_at := now();
    new.deleted_at := null; new.deleted_by := null;
  else
    if new.deleted_at is distinct from old.deleted_at then
      if not public.is_owner() and auth.uid() is not null then
        raise exception '휴지통 이동·복구는 대표만 할 수 있습니다.' using errcode = '42501';
      end if;
      new.deleted_by := case when new.deleted_at is null then null else auth.uid() end;
    else
      new.deleted_by := old.deleted_by;
    end if;
    new.created_at := old.created_at;
    new.created_by := old.created_by;
    new.updated_at := now();
  end if;
  if new.status = '완료' and new.done_on is null then new.done_on := current_date; end if;
  if new.status <> '완료' and tg_op = 'UPDATE' and old.status = '완료' then new.done_on := null; end if;
  return new;
end $$;
drop trigger if exists projects_guard on public.projects;
create trigger projects_guard before insert or update on public.projects
  for each row execute function public.projects_guard();

-- 6) RLS -----------------------------------------------------
alter table public.app_config           enable row level security;  -- 정책 없음 = API로 접근 불가
alter table public.clients              enable row level security;
alter table public.vendors              enable row level security;
alter table public.vendor_accounts      enable row level security;
alter table public.projects             enable row level security;
alter table public.outsourcings         enable row level security;
alter table public.project_money        enable row level security;
alter table public.project_payments     enable row level security;
alter table public.outsourcing_money    enable row level security;
alter table public.outsourcing_payments enable row level security;

do $$ declare p record; begin
  for p in select policyname, tablename from pg_policies
            where schemaname = 'public'
              and tablename in ('clients','vendors','vendor_accounts','projects','outsourcings',
                                'project_money','project_payments','outsourcing_money','outsourcing_payments') loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- 고객사·외주업체: 승인 직원 조회·등록·수정, 삭제는 대표
create policy cl_read   on public.clients for select to authenticated using (public.is_approved());
create policy cl_insert on public.clients for insert to authenticated with check (public.is_approved());
create policy cl_update on public.clients for update to authenticated using (public.is_approved()) with check (public.is_approved());
create policy cl_delete on public.clients for delete to authenticated using (public.is_owner());

create policy vd_read   on public.vendors for select to authenticated using (public.is_approved());
create policy vd_insert on public.vendors for insert to authenticated with check (public.is_approved());
create policy vd_update on public.vendors for update to authenticated using (public.is_approved()) with check (public.is_approved());
create policy vd_delete on public.vendors for delete to authenticated using (public.is_owner());

create policy va_all on public.vendor_accounts for all to authenticated
  using (public.is_finance()) with check (public.is_finance());

-- 프로젝트: 승인 직원 조회·등록·수정. 휴지통 행은 대표만 보임. 영구 삭제는 대표 + 휴지통에 있는 것만
create policy pj_read   on public.projects for select to authenticated
  using (public.is_approved() and (deleted_at is null or public.is_owner()));
create policy pj_insert on public.projects for insert to authenticated with check (public.is_approved());
create policy pj_update on public.projects for update to authenticated
  using (public.is_approved() and (deleted_at is null or public.is_owner()))
  with check (public.is_approved());
create policy pj_delete on public.projects for delete to authenticated
  using (public.is_owner() and deleted_at is not null);

-- 외주 건: 보이는 프로젝트에 한해 승인 직원 조회·등록·수정. 삭제는 대표·재무(금액 기록이 같이 지워지므로)
create policy os_read   on public.outsourcings for select to authenticated
  using (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id));
create policy os_insert on public.outsourcings for insert to authenticated
  with check (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id));
create policy os_update on public.outsourcings for update to authenticated
  using (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id))
  with check (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id));
create policy os_delete on public.outsourcings for delete to authenticated
  using (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id));

-- 금액: 대표·재무만 (보이는 프로젝트에 한해)
create policy pm_all on public.project_money for all to authenticated
  using (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id))
  with check (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id));
create policy pp_all on public.project_payments for all to authenticated
  using (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id))
  with check (public.is_finance() and exists(select 1 from public.projects p where p.id = project_id));
create policy om_all on public.outsourcing_money for all to authenticated
  using (public.is_finance() and exists(select 1 from public.outsourcings o where o.id = outsourcing_id))
  with check (public.is_finance() and exists(select 1 from public.outsourcings o where o.id = outsourcing_id));
create policy op_all on public.outsourcing_payments for all to authenticated
  using (public.is_finance() and exists(select 1 from public.outsourcings o where o.id = outsourcing_id))
  with check (public.is_finance() and exists(select 1 from public.outsourcings o where o.id = outsourcing_id));

-- 7) 계산 뷰 (security_invoker → 위 RLS 그대로 적용, 재무가 아니면 0행) ------
create or replace view public.project_finance with (security_invoker = true) as
select p.id                                                   as project_id,
       coalesce(m.currency, 'KRW')                            as currency,
       coalesce(m.amount, 0)                                  as amount,        -- 수주액
       coalesce(pp.paid, 0)                                   as paid,          -- 입금 합계(환불 차감)
       coalesce(m.amount, 0) - coalesce(pp.paid, 0)           as receivable,    -- 미수금
       pp.last_paid_on,
       coalesce(oc.cost, 0)                                   as out_cost,      -- 외주비 합계
       coalesce(op.paid, 0)                                   as out_paid,      -- 외주 지급 합계
       coalesce(oc.cost, 0) - coalesce(op.paid, 0)            as out_unpaid,    -- 외주 미지급
       coalesce(m.amount, 0) - coalesce(oc.cost, 0)           as margin,        -- 마진
       case when coalesce(m.amount, 0) > 0
            then round((m.amount - coalesce(oc.cost, 0)) / m.amount * 100, 1) end as margin_rate
  from public.projects p
  left join public.project_money m on m.project_id = p.id
  left join lateral (select sum(case when x.kind = '환불' then -x.amount else x.amount end) as paid,
                            max(x.paid_on) as last_paid_on
                       from public.project_payments x where x.project_id = p.id) pp on true
  left join lateral (select sum(om.cost) as cost
                       from public.outsourcings o join public.outsourcing_money om on om.outsourcing_id = o.id
                      where o.project_id = p.id) oc on true
  left join lateral (select sum(y.amount) as paid
                       from public.outsourcings o join public.outsourcing_payments y on y.outsourcing_id = o.id
                      where o.project_id = p.id) op on true
 where public.is_finance();

create or replace view public.outsourcing_finance with (security_invoker = true) as
select o.id                                       as outsourcing_id,
       o.project_id,
       coalesce(om.cost, 0)                       as cost,
       coalesce(y.paid, 0)                        as paid,
       coalesce(om.cost, 0) - coalesce(y.paid, 0) as unpaid,
       y.last_paid_on
  from public.outsourcings o
  left join public.outsourcing_money om on om.outsourcing_id = o.id
  left join lateral (select sum(z.amount) as paid, max(z.paid_on) as last_paid_on
                       from public.outsourcing_payments z where z.outsourcing_id = o.id) y on true
 where public.is_finance();

-- 8) 권한 정리 --------------------------------------------------
-- 비로그인(anon): 전부 차단
revoke all on all tables    in schema public from anon;
revoke all on all sequences in schema public from anon;
alter default privileges in schema public revoke all on tables    from anon;
alter default privileges in schema public revoke all on sequences from anon;
alter default privileges in schema public revoke execute on functions from anon, public;

-- 로그인 사용자: 필요한 것만 (실제 허용 여부는 RLS 가 결정)
revoke all on all tables in schema public from authenticated;
grant select, insert, update, delete on
  public.clients, public.vendors, public.vendor_accounts, public.projects, public.outsourcings,
  public.project_money, public.project_payments, public.outsourcing_money, public.outsourcing_payments
  to authenticated;
grant select, update on public.members to authenticated;
grant select on public.project_finance, public.outsourcing_finance to authenticated;
-- app_config 는 API 에서 접근 불가 (SQL Editor 에서만)

-- 함수: 내부용은 호출 차단, 판별 함수·이름 변경은 로그인 사용자만
revoke execute on function public.handle_new_user()       from public, anon, authenticated;
revoke execute on function public.members_guard()         from public, anon, authenticated;
revoke execute on function public.projects_guard()        from public, anon, authenticated;
revoke execute on function public.touch_updated()         from public, anon, authenticated;
revoke execute on function public.vendor_accounts_touch() from public, anon, authenticated;
revoke execute on function public.is_approved()           from public, anon;
revoke execute on function public.is_owner()              from public, anon;
revoke execute on function public.is_finance()            from public, anon;
revoke execute on function public.set_my_name(text)       from public, anon;
grant  execute on function public.is_approved()           to authenticated;
grant  execute on function public.is_owner()              to authenticated;
grant  execute on function public.is_finance()            to authenticated;
grant  execute on function public.set_my_name(text)       to authenticated;

notify pgrst, 'reload schema';
