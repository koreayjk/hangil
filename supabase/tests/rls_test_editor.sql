-- ============================================================
-- rls_test_editor.sql — Supabase SQL Editor 에 통째로 붙여 넣고 Run (자동 생성 파일, 직접 고치지 말 것)
-- 결과 읽는 법:
--   "✅ 권한 테스트 224개 모두 통과" 오류가 나오면 성공 (일부러 오류를 내서 전부 되돌림 → DB 변경 없음)
--   "FAIL: ..." 오류가 나오면 그 항목이 실패한 것 (역시 전부 되돌려짐)
-- ============================================================
-- ============================================================
-- tests/rls_test.sql — 권한 테스트 (전부 트랜잭션 안에서 실행 후 ROLLBACK → DB에 아무것도 남지 않음)
-- 사용법: psql ... -v ON_ERROR_STOP=1 -f tests/rls_test.sql   (01_schema.sql 을 \i 로 같이 불러옴)
--   대표 / 재무 / 일반 직원 / 승인 대기 / 비로그인 다섯 경우를 확인합니다.
-- ============================================================
begin;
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

-- ============================================================
-- 03_project_refs.sql — 프로젝트별 참고 자료 (링크 · 파일)
-- 실행 위치: Supabase SQL Editor (01_schema.sql 적용 후)
--
--  1) project_refs 테이블: 링크(주소·제목·메모) 또는 파일(저장 경로·이름·크기)
--  2) 파일 저장소: 비공개 버킷 project-files (파일당 최대 20MB)
--     경로 규칙: {프로젝트 id}/{임의 이름}  → 그 프로젝트를 볼 수 있는 직원만 읽기·올리기
--  3) 권한: 승인 직원은 조회·추가·수정, 삭제는 올린 본인 또는 대표
--     휴지통에 있는 프로젝트의 자료는 대표만 보임 (프로젝트 권한을 그대로 따름)
-- ============================================================

-- 1) 테이블 ----------------------------------------------------
create table if not exists public.project_refs (
  id         bigint generated always as identity primary key,
  project_id bigint not null references public.projects(id) on delete cascade,
  kind       text not null check (kind in ('link','file')),
  title      text,
  url        text check (url is null or url ~* '^https?://'),        -- javascript: 등 차단
  file_path  text,
  file_name  text,
  file_size  bigint,
  mime       text,
  memo       text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  constraint project_refs_shape check (
    (kind = 'link' and url is not null and file_path is null) or
    (kind = 'file' and file_path is not null and url is null))
);
create index if not exists project_refs_project_idx on public.project_refs(project_id);

-- 작성자·작성일은 서버가 정함
create or replace function public.project_refs_guard() returns trigger
  language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.created_by := auth.uid();
  else
    new.created_at := old.created_at;
    new.created_by := old.created_by;
    new.project_id := old.project_id;
    new.kind       := old.kind;
    new.file_path  := old.file_path;
  end if;
  return new;
end $$;
drop trigger if exists project_refs_guard on public.project_refs;
create trigger project_refs_guard before insert or update on public.project_refs
  for each row execute function public.project_refs_guard();

alter table public.project_refs enable row level security;
drop policy if exists pr_read   on public.project_refs;
drop policy if exists pr_insert on public.project_refs;
drop policy if exists pr_update on public.project_refs;
drop policy if exists pr_delete on public.project_refs;
create policy pr_read on public.project_refs for select to authenticated
  using (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id));
create policy pr_insert on public.project_refs for insert to authenticated
  with check (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id));
create policy pr_update on public.project_refs for update to authenticated
  using (public.is_approved() and exists(select 1 from public.projects p where p.id = project_id))
  with check (public.is_approved());
create policy pr_delete on public.project_refs for delete to authenticated
  using (public.is_approved() and (created_by = auth.uid() or public.is_owner())
         and exists(select 1 from public.projects p where p.id = project_id));

revoke all on public.project_refs from anon;
revoke all on public.project_refs from authenticated;
grant select, insert, update, delete on public.project_refs to authenticated;
revoke execute on function public.project_refs_guard() from public, anon, authenticated;

-- 2) 파일 저장소 ------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('project-files', 'project-files', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

-- 경로 첫 폴더가 "볼 수 있는 프로젝트 id" 인지 확인
create or replace function public.can_see_project_folder(p_name text) returns boolean
  language sql stable set search_path = public as $$
  select public.is_approved()
     and (storage.foldername(p_name))[1] ~ '^[0-9]+$'
     and exists(select 1 from public.projects p where p.id = ((storage.foldername(p_name))[1])::bigint);
$$;
revoke execute on function public.can_see_project_folder(text) from public, anon;
grant  execute on function public.can_see_project_folder(text) to authenticated;

drop policy if exists pf_read   on storage.objects;
drop policy if exists pf_upload on storage.objects;
drop policy if exists pf_delete on storage.objects;
create policy pf_read on storage.objects for select to authenticated
  using (bucket_id = 'project-files' and public.can_see_project_folder(name));
create policy pf_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'project-files' and public.can_see_project_folder(name));
create policy pf_delete on storage.objects for delete to authenticated
  using (bucket_id = 'project-files' and public.can_see_project_folder(name)
         and (owner_id = auth.uid()::text or public.is_owner()));

notify pgrst, 'reload schema';

-- ============================================================
-- 04_import.sql — 엑셀 올리기 (지난 프로젝트·입금·외주·지급·참고 링크 한 번에 등록)
-- 실행 위치: Supabase SQL Editor (01_schema.sql, 03_project_refs.sql 적용 후)
--
--  · 화면(📥 엑셀 올리기)이 엑셀을 읽어 검사한 뒤 이 함수 하나로 보냅니다.
--  · 함수 전체가 한 번에 처리되어, 중간에 하나라도 오류가 나면 아무것도 저장되지 않습니다.
--  · security invoker: 부른 사람의 권한(RLS)이 그대로 적용됩니다. 금액이 들어가므로 대표·재무만 가능.
--  · 고객사·외주업체는 이름이 같으면(대소문자·앞뒤 공백 무시) 기존 것을 쓰고, 없으면 새로 만듭니다.
--  · 첨부 파일은 이 함수가 끝난 뒤 화면이 프로젝트별 폴더에 따로 올립니다.
-- ============================================================

create or replace function public.import_projects(p jsonb) returns jsonb
  language plpgsql security invoker set search_path = public as $$
declare
  r jsonb; k text;
  v_cid bigint; v_vid bigint; v_pid bigint; v_oid bigint;
  pmap jsonb := '{}'; omap jsonb := '{}';
  n_cl int := 0; n_vd int := 0; n_pay int := 0; n_out int := 0; n_opay int := 0; n_link int := 0;
begin
  if not public.is_finance() then
    raise exception '엑셀 올리기는 대표·재무만 할 수 있습니다.' using errcode = '42501';
  end if;

  -- 1) 프로젝트 + 수주액
  for r in select * from jsonb_array_elements(coalesce(p->'projects', '[]')) loop
    k := nullif(btrim(r->>'key'), '');
    if k is null or pmap ? k then
      raise exception '프로젝트 시트: 프로젝트번호가 비었거나 중복입니다 (%)', coalesce(k, '빈칸');
    end if;
    v_cid := null;
    if nullif(btrim(r->>'client'), '') is not null then
      select id into v_cid from clients where lower(btrim(name)) = lower(btrim(r->>'client'));
      if v_cid is null then
        insert into clients(name) values (btrim(r->>'client')) returning id into v_cid;
        n_cl := n_cl + 1;
      end if;
    end if;
    insert into projects(client_id, client_contact_name, client_contact_phone, title, work_type, manager_id,
                         status, ordered_on, start_date, due_date, done_on, hold_reason, memo)
    values (v_cid, nullif(r->>'client_contact_name', ''), nullif(r->>'client_contact_phone', ''),
            btrim(r->>'title'), nullif(r->>'work_type', ''), nullif(r->>'manager_id', '')::uuid,
            coalesce(nullif(r->>'status', ''), '완료'), coalesce(nullif(r->>'ordered_on', '')::date, current_date),
            nullif(r->>'start_date', '')::date, nullif(r->>'due_date', '')::date, nullif(r->>'done_on', '')::date,
            nullif(r->>'hold_reason', ''), nullif(r->>'memo', ''))
    returning id into v_pid;
    insert into project_money(project_id, amount, currency)
    values (v_pid, coalesce(nullif(r->>'amount', '')::numeric, 0), coalesce(nullif(r->>'currency', ''), 'KRW'))
    on conflict (project_id) do update set amount = excluded.amount, currency = excluded.currency;
    pmap := pmap || jsonb_build_object(k, v_pid);
  end loop;

  -- 2) 입금
  for r in select * from jsonb_array_elements(coalesce(p->'payments', '[]')) loop
    v_pid := (pmap->>(r->>'project_key'))::bigint;
    if v_pid is null then raise exception '입금 시트: 프로젝트번호 %를 프로젝트 시트에서 찾을 수 없습니다', r->>'project_key'; end if;
    insert into project_payments(project_id, kind, amount, paid_on, method, memo)
    values (v_pid, coalesce(nullif(r->>'kind', ''), '잔금'), (r->>'amount')::numeric, (r->>'paid_on')::date,
            nullif(r->>'method', ''), nullif(r->>'memo', ''));
    n_pay := n_pay + 1;
  end loop;

  -- 3) 외주 + 외주비
  for r in select * from jsonb_array_elements(coalesce(p->'outsourcings', '[]')) loop
    k := nullif(btrim(r->>'key'), '');
    if k is null or omap ? k then
      raise exception '외주 시트: 외주번호가 비었거나 중복입니다 (%)', coalesce(k, '빈칸');
    end if;
    v_pid := (pmap->>(r->>'project_key'))::bigint;
    if v_pid is null then raise exception '외주 시트: 프로젝트번호 %를 프로젝트 시트에서 찾을 수 없습니다', r->>'project_key'; end if;
    select id into v_vid from vendors where lower(btrim(name)) = lower(btrim(r->>'vendor'));
    if v_vid is null then
      insert into vendors(name) values (btrim(r->>'vendor')) returning id into v_vid;
      n_vd := n_vd + 1;
    end if;
    insert into outsourcings(project_id, vendor_id, vendor_contact_name, vendor_contact_phone, task, due_date, memo)
    values (v_pid, v_vid, nullif(r->>'vendor_contact_name', ''), nullif(r->>'vendor_contact_phone', ''),
            nullif(r->>'task', ''), nullif(r->>'due_date', '')::date, nullif(r->>'memo', ''))
    returning id into v_oid;
    insert into outsourcing_money(outsourcing_id, cost)
    values (v_oid, coalesce(nullif(r->>'cost', '')::numeric, 0))
    on conflict (outsourcing_id) do update set cost = excluded.cost;
    omap := omap || jsonb_build_object(k, v_oid);
    n_out := n_out + 1;
  end loop;

  -- 4) 외주 지급
  for r in select * from jsonb_array_elements(coalesce(p->'out_payments', '[]')) loop
    v_oid := (omap->>(r->>'out_key'))::bigint;
    if v_oid is null then raise exception '외주지급 시트: 외주번호 %를 외주 시트에서 찾을 수 없습니다', r->>'out_key'; end if;
    insert into outsourcing_payments(outsourcing_id, amount, paid_on, method, memo)
    values (v_oid, (r->>'amount')::numeric, (r->>'paid_on')::date, nullif(r->>'method', ''), nullif(r->>'memo', ''));
    n_opay := n_opay + 1;
  end loop;

  -- 5) 참고 링크 (파일은 화면이 따로 올림)
  for r in select * from jsonb_array_elements(coalesce(p->'links', '[]')) loop
    v_pid := (pmap->>(r->>'project_key'))::bigint;
    if v_pid is null then raise exception '참고자료 시트: 프로젝트번호 %를 프로젝트 시트에서 찾을 수 없습니다', r->>'project_key'; end if;
    insert into project_refs(project_id, kind, url, title, memo)
    values (v_pid, 'link', r->>'url', nullif(r->>'title', ''), nullif(r->>'memo', ''));
    n_link := n_link + 1;
  end loop;

  return jsonb_build_object('projects', pmap, 'outsourcings', omap,
    'clients_created', n_cl, 'vendors_created', n_vd, 'payments', n_pay,
    'outsourcing_count', n_out, 'out_payments', n_opay, 'links', n_link);
end $$;

revoke execute on function public.import_projects(jsonb) from public, anon;
grant  execute on function public.import_projects(jsonb) to authenticated;

notify pgrst, 'reload schema';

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

-- ============================================================
-- 07_financials.sql — 📊 재무분석: 재무상태표 · 손익계산서 자동 분석
-- 실행 위치: Supabase SQL Editor (06 적용 후). 여러 번 실행해도 안전합니다.
--
--  1) account_codes 에 "손익 구분"(pl_class)과 "분석 표시"(tag) 추가
--     · 손익 구분: 매출원가 / 판매비와관리비 / 영업외수익 / 영업외비용 / 법인세비용
--     · 분석 표시: 인건비 · 이자비용 · 이자수익 · 감가상각비 · 무형자산상각비 · 조세공과 · 대손상각비
--     · 처음 한 번만 기본 과목에 구분을 넣고, 분석에 필요한 과목(이자비용·감가상각비 등 9개)을 추가
--       (대표가 ⚙ 설정에서 바꾼 값은 다시 실행해도 덮어쓰지 않음)
--  2) fin_balances: 기준일별 재무상태 잔액 (현금 · 차입금 · 자본금 등)
--     · 매출채권(미수금) · 매입채무(외주 미지급)는 비워 두면 앱이 프로젝트 기록에서 자동 계산
--     · 자본 합계 = 자산 − 부채 (이익잉여금 등은 자동으로 맞춰짐)
--     · 대표·재무만 보고 입력 (직원에게는 0행, 비로그인 차단)
--  3) 변경 이력(05)에 재무상태 잔액도 기록 (금액 이력 → 대표·재무만 봄)
-- ============================================================

-- 1) 계정과목: 손익 구분 · 분석 표시 --------------------------------
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'account_codes' and column_name = 'pl_class') then
    alter table public.account_codes
      add column pl_class text not null default 'sga'
        check (pl_class in ('cogs','sga','nonop_inc','nonop_exp','tax')),
      add column tag text
        check (tag in ('labor','interest','interest_inc','depr','amort','dues','bad_debt'));

    -- 처음 한 번만: 기본 과목 구분
    update public.account_codes set tag = 'labor'    where name in ('급여','연월차수당','상여금','경조금','기타후생비');
    update public.account_codes set tag = 'dues'     where name = '세금과공과';
    update public.account_codes set pl_class = 'nonop_exp' where name = '기부금';

    -- 분석에 필요한 과목 추가 (같은 이름이 있으면 구분만 맞춤)
    insert into public.account_codes(name, sort, pl_class, tag)
    select v.name, v.sort, v.pl_class, v.tag from (values
      ('퇴직급여',       300, 'sga',       'labor'),
      ('감가상각비',     310, 'sga',       'depr'),
      ('무형자산상각비', 320, 'sga',       'amort'),
      ('대손상각비',     330, 'sga',       'bad_debt'),
      ('이자수익',       400, 'nonop_inc', 'interest_inc'),
      ('잡이익',         410, 'nonop_inc', null),
      ('이자비용',       500, 'nonop_exp', 'interest'),
      ('잡손실',         510, 'nonop_exp', null),
      ('법인세비용',     600, 'tax',       null)
    ) as v(name, sort, pl_class, tag)
    where not exists (select 1 from public.account_codes a where lower(btrim(a.name)) = lower(v.name));
    update public.account_codes a set pl_class = v.pl_class, tag = v.tag
      from (values ('퇴직급여','sga','labor'), ('감가상각비','sga','depr'), ('무형자산상각비','sga','amort'),
                   ('대손상각비','sga','bad_debt'), ('이자수익','nonop_inc','interest_inc'), ('잡이익','nonop_inc',null),
                   ('이자비용','nonop_exp','interest'), ('잡손실','nonop_exp',null), ('법인세비용','tax',null)) as v(name, pl_class, tag)
     where lower(btrim(a.name)) = lower(v.name);
  end if;
end $$;

-- 2) 재무상태 잔액 --------------------------------------------------
create table if not exists public.fin_balances (
  id                bigint generated always as identity primary key,
  as_of             date not null unique,                      -- 기준일 (보통 월말·연말)
  -- 유동자산
  cash              numeric not null default 0 check (cash >= 0),              -- 현금및현금성자산 (통장 잔액 등)
  st_invest         numeric not null default 0 check (st_invest >= 0),         -- 단기금융상품 (정기예금 등)
  ar                numeric check (ar >= 0),                                   -- 매출채권 (비우면 자동: 수주액 − 입금)
  other_quick       numeric not null default 0 check (other_quick >= 0),       -- 기타 당좌자산 (선급금 · 미수금 · 부가세대급금 등)
  inventory         numeric not null default 0 check (inventory >= 0),         -- 재고자산
  -- 비유동자산
  invest            numeric not null default 0 check (invest >= 0),            -- 투자자산
  tangible          numeric not null default 0 check (tangible >= 0),          -- 유형자산 (장비 · 차량 · 비품, 상각 후)
  intangible        numeric not null default 0 check (intangible >= 0),        -- 무형자산
  other_noncur      numeric not null default 0 check (other_noncur >= 0),      -- 기타 비유동자산 (임차보증금 등)
  -- 유동부채
  ap                numeric check (ap >= 0),                                   -- 매입채무 (비우면 자동: 외주비 − 지급)
  st_borrow         numeric not null default 0 check (st_borrow >= 0),         -- 단기차입금
  other_cur_liab    numeric not null default 0 check (other_cur_liab >= 0),    -- 기타 유동부채 (미지급금 · 예수금 · 부가세예수금 등)
  -- 비유동부채
  lt_borrow         numeric not null default 0 check (lt_borrow >= 0),         -- 장기차입금
  bonds             numeric not null default 0 check (bonds >= 0),             -- 사채
  other_noncur_liab numeric not null default 0 check (other_noncur_liab >= 0), -- 기타 비유동부채 (퇴직급여충당부채 등)
  -- 자본 · 기타
  capital           numeric not null default 0 check (capital >= 0),           -- 자본금 (나머지 자본은 자산 − 부채로 자동)
  employees         numeric check (employees >= 0),                            -- 종업원 수 (비우면 승인된 직원 수)
  shares            numeric check (shares > 0),                                -- 발행주식수 (주당순이익용, 선택)
  dividends         numeric not null default 0 check (dividends >= 0),         -- 그 해 배당금 (지속가능성장률용)
  memo              text,
  created_at        timestamptz not null default now(),
  created_by        uuid default auth.uid(),
  updated_at        timestamptz not null default now(),
  updated_by        uuid
);

drop trigger if exists fin_balances_touch on public.fin_balances;
create trigger fin_balances_touch before update on public.fin_balances
  for each row execute function public.touch_updated();

alter table public.fin_balances enable row level security;
drop policy if exists fb_all on public.fin_balances;
create policy fb_all on public.fin_balances for all to authenticated
  using (public.is_finance()) with check (public.is_finance());
revoke all on public.fin_balances from anon, authenticated;
grant select, insert, update, delete on public.fin_balances to authenticated;

-- 3) 변경 이력 ------------------------------------------------------
--    06 의 audit_trg 와 같고, 금액 이력 목록에 fin_balances 만 추가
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
          tg_table_name in ('project_money','project_payments','outsourcing_money','outsourcing_payments','expenses','fin_balances'), ch);
  return null;
end $$;
revoke execute on function public.audit_trg() from public, anon, authenticated;

drop trigger if exists audit_fin_balances on public.fin_balances;
create trigger audit_fin_balances after insert or update or delete on public.fin_balances
  for each row execute function public.audit_trg();

notify pgrst, 'reload schema';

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


-- 테스트 도우미 ------------------------------------------------
create schema tst;
grant usage on schema tst to anon, authenticated;
create function tst.ok(label text, cond boolean) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL: %', label; end if;
  raise notice 'PASS: %', label;
end $$;
-- SQL 이 오류를 내면 true
create function tst.fails(q text) returns boolean language plpgsql as $$
begin execute q; return false; exception when others then return true; end $$;
-- 영향받은 행 수 (UPDATE/DELETE)
create function tst.affected(q text) returns integer language plpgsql as $$
declare n integer; begin execute q; get diagnostics n = row_count; return n; end $$;
create function tst.cnt(q text) returns bigint language plpgsql as $$
declare n bigint; begin execute format('select count(*) from (%s) s', q) into n; return n; end $$;
create function tst.as_user(email text) returns void language plpgsql security definer as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', (select id from auth.users u where u.email = as_user.email), 'role', 'authenticated')::text, true);
end $$;
grant execute on all functions in schema tst to anon, authenticated;

-- 실제 DB에 이미 대표·프로젝트가 있어도 빈 DB와 같은 조건에서 시험하도록,
-- 이 트랜잭션 안에서만 업무 데이터를 비움 → 마지막에 전부 되돌려져 원래 데이터는 그대로 남음
-- (로그인 계정 auth.users 는 건드리지 않음)
truncate public.members, public.clients, public.vendors, public.vendor_accounts, public.projects,
  public.outsourcings, public.project_money, public.project_payments,
  public.outsourcing_money, public.outsourcing_payments, public.project_refs, public.audit_log, public.expenses, public.fin_balances, public.tax_invoices, public.import_lines, public.cash_plans,
  public.budgets, public.recurring_expenses, public.fixed_assets, public.contracts, public.expense_claims;

-- 사용자 준비 ---------------------------------------------------
update public.app_config set owner_email = 'Boss@hangil.test' where id;
insert into auth.users(id, email, raw_user_meta_data) values
  (gen_random_uuid(), 'boss@hangil.test',    '{"name":"대표"}'),
  (gen_random_uuid(), 'fin@hangil.test',     '{"name":"재무"}'),
  (gen_random_uuid(), 'staff@hangil.test',   '{"name":"직원"}'),
  (gen_random_uuid(), 'pending@hangil.test', '{"name":"대기"}'),
  (gen_random_uuid(), 'other@hangil.test',   '{"name":"가짜대표"}');

select tst.ok('대표 이메일로 가입 → 자동 대표·승인',
  (select role = 'owner' and status = 'approved' from public.members where email = 'boss@hangil.test'));
select tst.ok('그 외 가입자 → 대기',
  (select bool_and(status = 'pending' and role = 'staff') from public.members where email <> 'boss@hangil.test'));

-- ============ 비로그인 =============
set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 프로젝트 읽기 차단',   tst.fails('select * from public.projects'));
select tst.ok('비로그인: 고객사 읽기 차단',     tst.fails('select * from public.clients'));
select tst.ok('비로그인: 직원 읽기 차단',       tst.fails('select * from public.members'));
select tst.ok('비로그인: 수주액 읽기 차단',     tst.fails('select * from public.project_money'));
select tst.ok('비로그인: 정산 뷰 읽기 차단',    tst.fails('select * from public.project_finance'));
select tst.ok('비로그인: 고객사 등록 차단',     tst.fails($q$insert into public.clients(name) values ('x')$q$));
select tst.ok('비로그인: 판별 함수 호출 차단',  tst.fails('select public.is_owner()'));
select tst.ok('비로그인: 설정 읽기 차단',       tst.fails('select * from public.app_config'));
reset role;

-- ============ 승인 대기 =============
set local role authenticated;
select tst.as_user('pending@hangil.test');
select tst.ok('대기: 직원 목록에 본인만',        tst.cnt('select * from public.members') = 1);
select tst.ok('대기: 프로젝트 등록 차단',        tst.fails($q$insert into public.projects(title) values ('x')$q$));
select tst.ok('대기: 고객사 등록 차단',          tst.fails($q$insert into public.clients(name) values ('x')$q$));
select tst.ok('대기: 스스로 승인 불가(0행)',     tst.affected($q$update public.members set status = 'approved'$q$) = 0);
reset role;

-- ============ 대표: 승인 처리 =============
set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 재무 승인',  tst.affected($q$update public.members set status='approved', role='finance' where email='fin@hangil.test'$q$) = 1);
select tst.ok('대표: 직원 승인',  tst.affected($q$update public.members set status='approved' where email='staff@hangil.test'$q$) = 1);
select tst.ok('대표: 본인 권한 변경 차단', tst.fails($q$update public.members set role='staff' where email='boss@hangil.test'$q$));
select tst.ok('승인 기록 남음',
  (select approved_by is not null and approved_at is not null from public.members where email='staff@hangil.test'));
reset role;

-- ============ 일반 직원 =============
set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 승인된 직원만 보임(대기·거절 안 보임)', tst.cnt('select * from public.members') = 3);
select tst.ok('직원: 다른 직원 권한 변경 불가(0행)', tst.affected($q$update public.members set role='owner'$q$) = 0);
select public.set_my_name('홍길동');
select tst.ok('직원: 본인 이름 변경', (select name = '홍길동' from public.members where email='staff@hangil.test'));
select tst.ok('직원: 설정 읽기 차단', tst.fails('select * from public.app_config'));

insert into public.clients(name, contact_name) values ('가나식품', '김과장');
insert into public.vendors(name, contact_name) values ('디자인랩', '이실장'), ('영상공방', '박PD');
insert into public.projects(client_id, title, work_type, status, deleted_at, created_by)
  select id, '봄 시즌 캠페인', 'SNS', '진행', now(), '00000000-0000-0000-0000-000000000000'
    from public.clients where name = '가나식품';
select tst.ok('직원: 프로젝트 등록 (휴지통·작성자 칸은 서버가 정리)',
  (select deleted_at is null and created_by = auth.uid() from public.projects where title = '봄 시즌 캠페인'));
insert into public.outsourcings(project_id, vendor_id, task)
  select p.id, v.id, v.name || ' 작업' from public.projects p, public.vendors v where p.title = '봄 시즌 캠페인';
select tst.ok('직원: 외주 건 등록·조회', tst.cnt('select * from public.outsourcings') = 2);

select tst.ok('직원: 수주액 0행',        tst.cnt('select * from public.project_money') = 0);
select tst.ok('직원: 입금 기록 0행',     tst.cnt('select * from public.project_payments') = 0);
select tst.ok('직원: 외주비 0행',        tst.cnt('select * from public.outsourcing_money') = 0);
select tst.ok('직원: 외주 지급 0행',     tst.cnt('select * from public.outsourcing_payments') = 0);
select tst.ok('직원: 정산 뷰 0행',       tst.cnt('select * from public.project_finance') = 0);
select tst.ok('직원: 외주 정산 뷰 0행',  tst.cnt('select * from public.outsourcing_finance') = 0);
select tst.ok('직원: 계좌 메모 0행',     tst.cnt('select * from public.vendor_accounts') = 0);
select tst.ok('직원: 수주액 입력 차단',
  tst.fails($q$insert into public.project_money(project_id, amount) select id, 1 from public.projects$q$));
select tst.ok('직원: 입금 입력 차단',
  tst.fails($q$insert into public.project_payments(project_id, amount) select id, 1 from public.projects$q$));
select tst.ok('직원: 외주비 입력 차단',
  tst.fails($q$insert into public.outsourcing_money(outsourcing_id, cost) select id, 1 from public.outsourcings$q$));
select tst.ok('직원: 계좌 메모 입력 차단',
  tst.fails($q$insert into public.vendor_accounts(vendor_id, bank_memo) select id, 'x' from public.vendors$q$));
select tst.ok('직원: 휴지통 이동 차단',
  tst.fails($q$update public.projects set deleted_at = now()$q$));
select tst.ok('직원: 프로젝트 영구삭제 불가(0행)', tst.affected('delete from public.projects') = 0);
select tst.ok('직원: 외주 건 삭제 불가(0행)',     tst.affected('delete from public.outsourcings') = 0);
select tst.ok('직원: 고객사 삭제 불가(0행)',       tst.affected('delete from public.clients') = 0);
select tst.ok('직원: 작성자 칸 변경 무시',
  tst.affected($q$update public.projects set created_by = null, status = '검수'$q$) = 1
  and (select created_by is not null from public.projects limit 1));
reset role;

-- ============ 참고 자료 (링크·파일) =============
set local role authenticated;
select tst.as_user('staff@hangil.test');
insert into public.project_refs(project_id, kind, title, url, created_by)
  select id, 'link', '경쟁사 인스타', 'https://instagram.com/example', null from public.projects;
select tst.ok('직원: 참고 링크 추가 (작성자는 서버가 기록)', (select created_by = auth.uid() from public.project_refs));
select tst.ok('직원: javascript: 주소 차단',
  tst.fails($q$insert into public.project_refs(project_id, kind, url) select id, 'link', 'javascript:alert(1)' from public.projects$q$));
select tst.ok('직원: 링크·파일 형식 검사',
  tst.fails($q$insert into public.project_refs(project_id, kind) select id, 'file' from public.projects$q$));
select tst.ok('직원: 프로젝트 폴더에 파일 올리기',
  tst.affected($q$insert into storage.objects(bucket_id, name) select 'project-files', id || '/a.pdf' from public.projects$q$) = 1);
select tst.ok('직원: 없는 프로젝트 폴더 업로드 차단',
  tst.fails($q$insert into storage.objects(bucket_id, name) values ('project-files', '999999999/x.pdf')$q$));
select tst.ok('직원: 폴더 없는 경로 업로드 차단',
  tst.fails($q$insert into storage.objects(bucket_id, name) values ('project-files', 'x.pdf')$q$));
insert into public.project_refs(project_id, kind, title, file_path, file_name)
  select id, 'file', '브리프', id || '/a.pdf', 'brief.pdf' from public.projects;
select tst.ok('직원: 파일 자료 기록', tst.cnt('select * from public.project_refs') = 2);
select tst.ok('직원: 파일 읽기', tst.cnt($q$select * from storage.objects where bucket_id = 'project-files'$q$) = 1);
insert into public.project_refs(project_id, kind, url) select id, 'link', 'https://example.com/tmp' from public.projects;
select tst.ok('직원: 본인 자료 삭제', tst.affected($q$delete from public.project_refs where url = 'https://example.com/tmp'$q$) = 1);
reset role;

set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 자료 조회', tst.cnt('select * from public.project_refs') = 2);
select tst.ok('재무: 남이 올린 자료 삭제 불가(0행)', tst.affected('delete from public.project_refs') = 0);
select tst.ok('재무: 자료 수정 시 작성자 변경 무시',
  tst.affected($q$update public.project_refs set created_by = auth.uid(), memo = '메모'$q$) = 2
  and (select bool_and(created_by <> auth.uid()) from public.project_refs));
reset role;

set local role authenticated;
select tst.as_user('pending@hangil.test');
select tst.ok('대기: 자료 0행', tst.cnt('select * from public.project_refs') = 0);
select tst.ok('대기: 파일 0개', tst.cnt('select * from storage.objects') = 0);
select tst.ok('대기: 파일 올리기 차단',
  tst.fails($q$insert into storage.objects(bucket_id, name) values ('project-files', '1/b.pdf')$q$));
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 자료 읽기 차단', tst.fails('select * from public.project_refs'));
select tst.ok('비로그인: 파일 0개', tst.cnt('select * from storage.objects') = 0);
reset role;

-- ============ 재무 =============
set local role authenticated;
select tst.as_user('fin@hangil.test');
insert into public.project_money(project_id, amount) select id, 10000000 from public.projects;
insert into public.project_payments(project_id, kind, amount, paid_on)
  select id, k, a, d from public.projects,
    (values ('계약금', 3000000, date '2026-10-01'), ('잔금', 2000000, date '2026-11-15'), ('환불', 500000, date '2026-11-20')) v(k, a, d);
insert into public.outsourcing_money(outsourcing_id, cost)
  select o.id, case v.name when '디자인랩' then 4000000 else 1000000 end
    from public.outsourcings o join public.vendors v on v.id = o.vendor_id;
insert into public.outsourcing_payments(outsourcing_id, amount)
  select o.id, 2500000 from public.outsourcings o join public.vendors v on v.id = o.vendor_id where v.name = '디자인랩';
insert into public.vendor_accounts(vendor_id, bank_memo) select id, '국민 000-00' from public.vendors where name = '디자인랩';

select tst.ok('재무: 입금 합계 = 3,000,000 + 2,000,000 − 환불 500,000', (select paid = 4500000 from public.project_finance));
select tst.ok('재무: 미수금 = 10,000,000 − 4,500,000',               (select receivable = 5500000 from public.project_finance));
select tst.ok('재무: 외주비 합계 5,000,000',                        (select out_cost = 5000000 from public.project_finance));
select tst.ok('재무: 외주 미지급 2,500,000',                        (select out_unpaid = 2500000 from public.project_finance));
select tst.ok('재무: 마진 5,000,000 / 50.0%',                       (select margin = 5000000 and margin_rate = 50.0 from public.project_finance));
select tst.ok('재무: 외주별 미지급 (디자인랩 1.5M, 영상공방 1M)',
  (select array_agg(unpaid order by unpaid) = array[1000000, 1500000]::numeric[] from public.outsourcing_finance));
select tst.ok('재무: 계좌 메모 조회', tst.cnt('select * from public.vendor_accounts') = 1);
select tst.ok('재무: 휴지통 이동 차단', tst.fails($q$update public.projects set deleted_at = now()$q$));
select tst.ok('재무: 직원 승인 불가(0행)', tst.affected($q$update public.members set status = 'approved'$q$) = 0);
select tst.ok('재무: 0원 입금 차단', tst.fails($q$insert into public.project_payments(project_id, amount) select id, 0 from public.projects$q$));
reset role;

-- ============ 대표: 휴지통 =============
set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 정산 뷰 조회', tst.cnt('select * from public.project_finance') = 1);
select tst.ok('대표: 휴지통 밖에서 영구삭제 불가(0행)', tst.affected('delete from public.projects') = 0);
select tst.ok('대표: 고객사 삭제(프로젝트 있음) 차단', tst.fails('delete from public.clients'));
select tst.ok('대표: 휴지통 이동', tst.affected($q$update public.projects set deleted_at = now()$q$) = 1);
select tst.ok('대표: 휴지통 기록(삭제자)', (select deleted_by = auth.uid() from public.projects));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 휴지통 프로젝트 안 보임', tst.cnt('select * from public.projects') = 0);
select tst.ok('직원: 휴지통 프로젝트의 외주도 안 보임', tst.cnt('select * from public.outsourcings') = 0);
select tst.ok('직원: 휴지통 프로젝트의 자료·파일 안 보임',
  tst.cnt('select * from public.project_refs') = 0 and tst.cnt('select * from storage.objects') = 0);
reset role;
set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 휴지통 프로젝트 금액 안 보임', tst.cnt('select * from public.project_money') = 0
  and tst.cnt('select * from public.project_finance') = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 복구', tst.affected($q$update public.projects set deleted_at = null$q$) = 1);
select tst.ok('대표: 남이 올린 자료 삭제', tst.affected($q$delete from public.project_refs where kind = 'link'$q$) = 1);
update public.projects set deleted_at = now();
select tst.ok('대표: 휴지통에서 영구삭제', tst.affected('delete from public.projects') = 1);
select tst.ok('영구삭제 시 외주·금액도 함께 삭제',
  tst.cnt('select * from public.outsourcings') = 0 and tst.cnt('select * from public.project_payments') = 0);
select tst.ok('영구삭제 시 자료 기록도 삭제', tst.cnt('select * from public.project_refs') = 0);
reset role;

-- ============ 엑셀 올리기 (import_projects) =============
create temp table imp_json as select $j${
 "projects":[
  {"key":"P1","client":"  가나식품 ","title":"지난 캠페인","status":"완료","ordered_on":"2025-10-21","done_on":"2025-11-30","amount":"2750000","currency":"KRW"},
  {"key":"P2","client":"새고객사","title":"홈페이지 관리","status":"진행","ordered_on":"2025-11-01","amount":"330000"}],
 "payments":[
  {"project_key":"P1","kind":"계약금","paid_on":"2025-10-21","amount":"1100000"},
  {"project_key":"P1","kind":"중도금","paid_on":"2025-11-15","amount":"550000"}],
 "outsourcings":[{"key":"O1","project_key":"P1","vendor":"디자인랩","task":"디자인","cost":"800000"},
                 {"key":"O2","project_key":"P1","vendor":"새외주처","task":"개발","cost":"500000"}],
 "out_payments":[{"out_key":"O1","paid_on":"2025-11-01","amount":"300000"}],
 "links":[{"project_key":"P1","url":"https://example.com/ref","title":"참고"}]
}$j$::jsonb j;
grant select on imp_json to authenticated;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 엑셀 올리기 차단', tst.fails('select public.import_projects((select j from imp_json))'));
reset role;
set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 엑셀 올리기 차단(금액 포함)', tst.fails('select public.import_projects((select j from imp_json))'));
select tst.ok('직원: 차단 후 아무것도 안 생김', tst.cnt('select * from public.projects') = 0);
reset role;

set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('엑셀: 없는 프로젝트번호 → 전체 취소',
  tst.fails($q$select public.import_projects('{"projects":[{"key":"P1","title":"a","ordered_on":"2025-01-01"}],"payments":[{"project_key":"P9","amount":"1","paid_on":"2025-01-01"}]}')$q$)
  and tst.cnt('select * from public.projects') = 0);
select tst.ok('엑셀: 0원 입금 → 전체 취소',
  tst.fails($q$select public.import_projects('{"projects":[{"key":"P1","title":"a","ordered_on":"2025-01-01"}],"payments":[{"project_key":"P1","amount":"0","paid_on":"2025-01-01"}]}')$q$)
  and tst.cnt('select * from public.projects') = 0 and tst.cnt('select * from public.clients') = 1);
select tst.ok('엑셀: javascript: 링크 → 전체 취소',
  tst.fails($q$select public.import_projects('{"projects":[{"key":"P1","title":"a","ordered_on":"2025-01-01"}],"links":[{"project_key":"P1","url":"javascript:alert(1)"}]}')$q$)
  and tst.cnt('select * from public.projects') = 0);
create temp table imp_res as select public.import_projects((select j from imp_json)) r;
select tst.ok('엑셀: 재무가 올리기 → 프로젝트 2·외주 2·입금 2·지급 1·링크 1',
  (select (r->>'payments')::int = 2 and (r->>'outsourcing_count')::int = 2 and (r->>'out_payments')::int = 1 and (r->>'links')::int = 1 from imp_res)
  and tst.cnt('select * from public.projects') = 2);
select tst.ok('엑셀: 같은 이름 고객사·업체는 재사용, 새 이름만 생성(고객 1·업체 1)',
  (select (r->>'clients_created')::int = 1 and (r->>'vendors_created')::int = 1 from imp_res)
  and tst.cnt('select * from public.clients') = 2 and tst.cnt('select * from public.vendors') = 3);
select tst.ok('엑셀: 미수금·외주 미지급·마진 바로 계산',
  (select receivable = 1100000 and out_cost = 1300000 and out_unpaid = 1000000 and margin = 1450000
     from public.project_finance f join public.projects p on p.id = f.project_id where p.title = '지난 캠페인'));
select tst.ok('엑셀: 상태·날짜·작성자 기록',
  (select status = '완료' and ordered_on = '2025-10-21' and done_on = '2025-11-30' and created_by = auth.uid()
     from public.projects where title = '지난 캠페인'));
reset role;
set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 올린 프로젝트는 보이지만 금액은 안 보임',
  tst.cnt('select * from public.projects') = 2 and tst.cnt('select * from public.project_money') = 0);
reset role;

-- ============ 변경 이력 · 회사 정보 =============
create temp table aud_p as select id from public.projects where title = '지난 캠페인';
grant select on aud_p to authenticated;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('이력: 엑셀로 올린 프로젝트도 기록(작성자 이름 재무)',
  tst.cnt($q$select * from public.audit_log where tbl = 'projects' and op = 'INSERT' and actor_name = '재무'$q$) = 2);
select tst.ok('이력: 직원에게 금액 기록은 안 보임',
  tst.cnt('select * from public.audit_log where money') = 0 and tst.cnt('select * from public.audit_log') > 0);
update public.projects set title = '지난 캠페인 (수정)' where id = (select id from aud_p);
select tst.ok('이력: 직원이 제목 수정 → 이전 값·새 값·이름 기록',
  (select changes->'title' = '["지난 캠페인", "지난 캠페인 (수정)"]'::jsonb and actor_name = (select name from public.members where id = auth.uid()) and actor = auth.uid()
     from public.audit_log where tbl = 'projects' and op = 'UPDATE' order by id desc limit 1));
update public.projects set title = title where id = (select id from aud_p);
select tst.ok('이력: 실제로 바뀐 게 없으면 기록 안 함',
  tst.cnt($q$select * from public.audit_log where tbl = 'projects' and op = 'UPDATE' and project_id = (select id from aud_p)$q$) = 1);
select tst.ok('이력: 직원 기록 추가 차단', tst.fails($q$insert into public.audit_log(tbl, op) values ('projects', 'UPDATE')$q$));
select tst.ok('이력: 직원 기록 수정 차단', tst.fails($q$update public.audit_log set actor_name = 'x'$q$));
select tst.ok('직원: 회사 정보 안 보임', tst.cnt('select * from public.company_profile') = 0);
reset role;

set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('이력: 재무는 금액 기록도 봄', tst.cnt('select * from public.audit_log where money') > 0);
update public.project_money set amount = 3000000 where project_id = (select id from aud_p);
select tst.ok('이력: 수주액 변경 기록 (2,750,000 → 3,000,000)',
  (select changes->'amount' = '[2750000, 3000000]'::jsonb and money
     from public.audit_log where tbl = 'project_money' and op = 'UPDATE' order by id desc limit 1));
select tst.ok('재무: 회사 정보 읽기', tst.cnt('select * from public.company_profile') = 1);
select tst.ok('재무: 회사 정보 수정 불가(0행)', tst.affected($q$update public.company_profile set name = 'x'$q$) = 0);
select tst.ok('이력: 재무도 기록 삭제 차단', tst.fails('delete from public.audit_log'));
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 회사 정보 수정', tst.affected($q$update public.company_profile set name = '한길', biz_no = '000-00-00000'$q$) = 1);
select tst.ok('대표: 회사 정보 줄 추가 차단', tst.fails($q$insert into public.company_profile(id) values (true)$q$));
select tst.ok('이력: 대표도 기록 삭제·수정 차단',
  tst.fails('delete from public.audit_log') and tst.fails($q$update public.audit_log set actor_name = 'x'$q$));
update public.projects set deleted_at = now() where id = (select id from aud_p);
select tst.ok('이력: 휴지통 이동 기록', tst.cnt($q$select * from public.audit_log where project_id = (select id from aud_p) and changes ? 'deleted_at'$q$) = 1);
delete from public.projects where id = (select id from aud_p);
select tst.ok('이력: 영구 삭제는 프로젝트 1건으로만 기록 (딸린 외주·입금·자료 제외)',
  tst.cnt($q$select * from public.audit_log where op = 'DELETE' and project_id = (select id from aud_p)$q$) = 1
  and (select tbl = 'projects' from public.audit_log where op = 'DELETE' and project_id = (select id from aud_p)));
select tst.ok('이력: 삭제된 프로젝트 기록은 대표가 봄', tst.cnt($q$select * from public.audit_log where project_id = (select id from aud_p)$q$) > 3);
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 삭제된 프로젝트 기록은 안 보임', tst.cnt($q$select * from public.audit_log where project_id = (select id from aud_p)$q$) = 0);
reset role;
set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 변경 이력·회사 정보 차단', tst.fails('select * from public.audit_log') and tst.fails('select * from public.company_profile'));
reset role;

-- ============ 📒 회계: 계정과목 · 경비 =============
create temp table acc_t (k text primary key, id bigint);
grant select, insert on acc_t to authenticated;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 계정과목·경비 안 보임', tst.cnt('select * from public.account_codes') = 0 and tst.cnt('select * from public.expenses') = 0);
select tst.ok('직원: 경비 입력 차단',
  tst.fails($q$insert into public.expenses(spent_on, account_id, amount) values (current_date, (select min(id) from public.account_codes), 1000)$q$));
reset role;

set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 기본 계정과목 28개 (급여 = 2001)',
  tst.cnt('select * from public.account_codes') = 28 and (select code from public.account_codes where name = '급여') = '2001');
insert into public.expenses(spent_on, account_id, amount, payee, memo)
  values ('2025-01-25', (select id from public.account_codes where name = '임차료'), 1500000, '건물주', '1월 사무실 월세');
insert into public.expenses(spent_on, account_id, amount, vendor_id, project_id)
  values ('2025-01-10', (select id from public.account_codes where name = '교통비'), 45000,
          (select min(id) from public.vendors), (select min(id) from public.projects));
insert into acc_t select 'free', id from public.expenses where payee = '건물주';
insert into acc_t select 'proj', id from public.expenses where project_id is not null;
select tst.ok('재무: 경비 입력 (회사 경비 · 프로젝트 직접 경비)', tst.cnt('select * from public.expenses') = 2);
select tst.ok('재무: 경비 수정', tst.affected($q$update public.expenses set amount = 1600000 where id = (select id from acc_t where k = 'free')$q$) = 1);
select tst.ok('재무: 0원 이하 경비 차단',
  tst.fails($q$insert into public.expenses(spent_on, account_id, amount) values (current_date, (select min(id) from public.account_codes), 0)$q$));
select tst.ok('재무: 계정과목 추가·수정 차단 (대표만)',
  tst.fails($q$insert into public.account_codes(name) values ('새과목')$q$)
  and tst.affected($q$update public.account_codes set name = 'x' where name = '급여'$q$) = 0);
select tst.ok('이력: 프로젝트 없는 경비도 기록되고 재무가 봄 (1,500,000 → 1,600,000)',
  (select changes->'amount' = '[1500000, 1600000]'::jsonb and money and project_id is null
     from public.audit_log where tbl = 'expenses' and op = 'UPDATE' order by id desc limit 1));
select tst.ok('재무: 경비 삭제 + 삭제 기록', tst.affected($q$delete from public.expenses where id = (select id from acc_t where k = 'proj')$q$) = 1
  and tst.cnt($q$select * from public.audit_log where tbl = 'expenses' and op = 'DELETE'$q$) = 1);
insert into public.expenses(spent_on, account_id, amount, project_id)
  values ('2025-02-03', (select id from public.account_codes where name = '소모품비'), 30000, (select min(id) from public.projects));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 경비 변경 이력 안 보임', tst.cnt($q$select * from public.audit_log where tbl = 'expenses'$q$) = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 계정과목 추가', tst.affected($q$insert into public.account_codes(code, name, sort) values ('2012', '통신비', 130)$q$) = 1);
select tst.ok('대표: 같은 이름·번호 과목 차단',
  tst.fails($q$insert into public.account_codes(name) values (' 통신비 ')$q$) and tst.fails($q$insert into public.account_codes(code, name) values ('2012', '다른이름')$q$));
select tst.ok('대표: 쓰인 과목은 삭제 불가 → 사용 안 함으로', tst.fails($q$delete from public.account_codes where name = '임차료'$q$)
  and tst.affected($q$update public.account_codes set active = false where name = '임차료'$q$) = 1);
select tst.ok('대표: 안 쓴 과목 삭제', tst.affected($q$delete from public.account_codes where name = '통신비'$q$) = 1);
-- 직접 경비가 붙은 프로젝트를 영구 삭제해도 경비는 남음
insert into acc_t select 'p', project_id from public.expenses where amount = 30000;
update public.projects set deleted_at = now() where id = (select id from acc_t where k = 'p');
delete from public.projects where id = (select id from acc_t where k = 'p');
select tst.ok('프로젝트 영구 삭제 → 경비는 남고 프로젝트 칸만 비워짐',
  (select count(*) = 1 and bool_and(project_id is null) from public.expenses where amount = 30000));
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 계정과목·경비 차단', tst.fails('select * from public.account_codes') and tst.fails('select * from public.expenses'));
reset role;

-- ============ 📊 재무분석: 손익 구분 · 재무상태 잔액 =============
set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 분석용 과목 구분 (이자비용 = 영업외비용·이자, 급여 = 인건비, 기부금 = 영업외비용)',
  (select pl_class = 'nonop_exp' and tag = 'interest' from public.account_codes where name = '이자비용')
  and (select tag = 'labor' from public.account_codes where name = '급여')
  and (select pl_class = 'nonop_exp' from public.account_codes where name = '기부금')
  and (select pl_class = 'tax' from public.account_codes where name = '법인세비용'));
select tst.ok('재무: 과목 구분 변경 차단 (대표만)', tst.affected($q$update public.account_codes set pl_class = 'cogs' where name = '급여'$q$) = 0);
select tst.ok('재무: 재무상태 잔액 입력', tst.affected($q$insert into public.fin_balances(as_of, cash, st_borrow, capital, lt_borrow) values ('2024-12-31', 50000000, 10000000, 10000000, 20000000)$q$) = 1);
select tst.ok('재무: 재무상태 잔액 수정', tst.affected($q$update public.fin_balances set cash = 60000000 where as_of = '2024-12-31'$q$) = 1);
select tst.ok('재무: 같은 기준일 두 번 입력 차단', tst.fails($q$insert into public.fin_balances(as_of) values ('2024-12-31')$q$));
select tst.ok('재무: 음수 잔액 차단', tst.fails($q$insert into public.fin_balances(as_of, cash) values ('2025-01-31', -1)$q$));
select tst.ok('이력: 재무상태 잔액 변경 기록 (50,000,000 → 60,000,000)',
  (select changes->'cash' = '[50000000, 60000000]'::jsonb and money and project_id is null
     from public.audit_log where tbl = 'fin_balances' and op = 'UPDATE' order by id desc limit 1));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 재무상태 잔액 안 보임', tst.cnt('select * from public.fin_balances') = 0);
select tst.ok('직원: 재무상태 잔액 입력 차단', tst.fails($q$insert into public.fin_balances(as_of, cash) values ('2025-06-30', 1)$q$));
select tst.ok('직원: 재무상태 수정·삭제 0건', tst.affected($q$update public.fin_balances set cash = 1$q$) = 0
  and tst.affected($q$delete from public.fin_balances$q$) = 0);
select tst.ok('직원: 재무상태 변경 이력 안 보임', tst.cnt($q$select * from public.audit_log where tbl = 'fin_balances'$q$) = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 과목 구분 변경', tst.affected($q$update public.account_codes set pl_class = 'cogs' where name = '광고선전비'$q$) = 1);
select tst.ok('대표: 잘못된 구분 차단', tst.fails($q$update public.account_codes set pl_class = 'xx' where name = '급여'$q$));
select tst.ok('대표: 재무상태 잔액 보기·삭제', tst.cnt('select * from public.fin_balances') = 1
  and tst.affected($q$delete from public.fin_balances where as_of = '2024-12-31'$q$) = 1);
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 재무상태 잔액 차단', tst.fails('select * from public.fin_balances')
  and tst.fails($q$insert into public.fin_balances(as_of) values ('2025-01-01')$q$));
reset role;

-- ============ 🧾 세금계산서 발행 기록 =============
set local role authenticated;
select tst.as_user('fin@hangil.test');
insert into public.projects(title) values ('세금계산서 테스트');
select tst.ok('재무: 세금계산서 발행 기록', tst.affected($q$insert into public.tax_invoices(project_id, issued_on, amount, memo) values ((select max(id) from public.projects where title = '세금계산서 테스트'), '2025-03-31', 1000000, '1차')$q$) = 1);
select tst.ok('재무: 수정세금계산서(음수) 기록', tst.affected($q$insert into public.tax_invoices(project_id, issued_on, amount) values ((select max(id) from public.projects where title = '세금계산서 테스트'), '2025-04-10', -100000)$q$) = 1);
select tst.ok('재무: 0원 세금계산서 차단', tst.fails($q$insert into public.tax_invoices(project_id, amount) values ((select max(id) from public.projects where title = '세금계산서 테스트'), 0)$q$));
select tst.ok('이력: 세금계산서 발행 기록 (금액 이력 · 프로젝트 연결)',
  (select count(*) = 2 and bool_and(money and project_id is not null) from public.audit_log where tbl = 'tax_invoices' and op = 'INSERT'));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 세금계산서 안 보임', tst.cnt('select * from public.tax_invoices') = 0);
select tst.ok('직원: 세금계산서 기록 차단', tst.fails($q$insert into public.tax_invoices(project_id, amount) values ((select min(id) from public.projects), 1000)$q$));
select tst.ok('직원: 세금계산서 변경 이력 안 보임', tst.cnt($q$select * from public.audit_log where tbl = 'tax_invoices'$q$) = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 세금계산서 보기 · 삭제', tst.cnt('select * from public.tax_invoices') = 2
  and tst.affected($q$delete from public.tax_invoices where amount < 0$q$) = 1);
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 세금계산서 차단', tst.fails('select * from public.tax_invoices')
  and tst.fails($q$insert into public.tax_invoices(project_id, amount) values (1, 1000)$q$));
reset role;

-- ============ 🏦 거래내역 올리기 · 📅 자금 계획 =============
set local role authenticated;
select tst.as_user('fin@hangil.test');
insert into public.projects(title) values ('자동기록 테스트');
insert into public.project_money(project_id, amount, pay_due) values ((select max(id) from public.projects where title = '자동기록 테스트'), 2000000, '2025-05-31');
select tst.ok('재무: 입금 예정일 저장', (select pay_due = '2025-05-31' from public.project_money where project_id = (select max(id) from public.projects where title = '자동기록 테스트')));
select tst.ok('재무: 거래내역 한 번에 기록 (입금 · 경비 · 세금계산서 · 건너뛰기)',
  (public.apply_import_lines(jsonb_build_array(
    jsonb_build_object('source','bank','fp','t-1','txn_on','2025-05-02','amount',1100000,'party','자동기록고객','action','payment','vat',true,
      'project_id',(select max(id) from public.projects where title = '자동기록 테스트'),'kind','계약금','rec_amount',1000000),
    jsonb_build_object('source','card','fp','t-2','txn_on','2025-05-03','amount',11000,'party','스타벅스','action','expense','vat',true,
      'account_id',(select id from public.account_codes where name = '기타후생비'),'rec_amount',10000,'method','카드'),
    jsonb_build_object('source','tax_sale','fp','t-3','txn_on','2025-05-04','amount',1000000,'party','자동기록고객','action','invoice',
      'project_id',(select max(id) from public.projects where title = '자동기록 테스트'),'rec_amount',1000000),
    jsonb_build_object('source','bank','fp','t-4','txn_on','2025-05-05','amount',-500000,'party','신한카드','action','skip')
  ))->>'saved')::int = 4);
select tst.ok('기록 결과: 입금 · 경비 · 세금계산서가 실제로 생기고 줄과 연결됨',
  (select count(*) = 3 from public.import_lines where num_nonnulls(payment_id, expense_id, invoice_id) = 1)
  and (select amount = 1000000 and method = '계좌이체' from public.project_payments where id = (select payment_id from public.import_lines where fp = 't-1'))
  and (select payee = '스타벅스' and amount = 10000 from public.expenses where id = (select expense_id from public.import_lines where fp = 't-2')));
select tst.ok('같은 줄을 다시 올리면 건너뜀 (중복 기록 없음)',
  (public.apply_import_lines(jsonb_build_array(jsonb_build_object('source','bank','fp','t-1','txn_on','2025-05-02','amount',1100000,'action','payment',
    'project_id',(select max(id) from public.projects where title = '자동기록 테스트'),'rec_amount',1000000)))->>'dup')::int = 1
  and (select count(*) = 1 from public.project_payments where project_id = (select max(id) from public.projects where title = '자동기록 테스트')));
select tst.ok('기존 기록과 연결 (link)',
  (public.apply_import_lines(jsonb_build_array(jsonb_build_object('source','bank','fp','t-5','txn_on','2025-05-03','amount',-11000,'party','스타벅스','action','link',
    'expense_id',(select expense_id from public.import_lines where fp = 't-2'))))->>'saved')::int = 1);
select tst.ok('연결할 기록 없는 link 는 거절', tst.fails($q$select public.apply_import_lines('[{"source":"bank","fp":"t-6","txn_on":"2025-05-03","amount":1,"action":"link"}]')$q$));
select tst.ok('중간에 하나라도 틀리면 전부 취소 (0원 입금)',
  tst.fails($q$select public.apply_import_lines(jsonb_build_array(
    jsonb_build_object('source','bank','fp','t-7','txn_on','2025-05-06','amount',1,'action','skip'),
    jsonb_build_object('source','bank','fp','t-8','txn_on','2025-05-06','amount',1,'action','payment','project_id',(select max(id) from public.projects),'rec_amount',0)))$q$)
  and not exists(select 1 from public.import_lines where fp = 't-7'));
select tst.ok('건너뛰기 줄에 기록 연결 차단', tst.fails($q$update public.import_lines set payment_id = (select payment_id from public.import_lines where fp = 't-1') where fp = 't-4'$q$));
select tst.ok('재무: 자동으로 만든 경비 삭제', tst.affected($q$delete from public.expenses where id = (select expense_id from public.import_lines where fp = 't-2')$q$) = 1);
select tst.ok('기록을 지우면 처리 줄도 지워짐 (다시 올릴 수 있음)', not exists(select 1 from public.import_lines where fp in ('t-2', 't-5')));
select tst.ok('재무: 건너뛴 줄 되살리기 (삭제)', tst.affected($q$delete from public.import_lines where fp = 't-4'$q$) = 1);
select tst.ok('재무: 자금 계획 항목 추가 (매월 반복)', tst.affected($q$insert into public.cash_plans(due_on, dir, amount, memo, monthly) values ('2025-06-25','out',300000,'대출 이자',true)$q$) = 1);
select tst.ok('재무: 0원 · 빈 메모 · 반복 끝이 시작보다 앞 차단',
  tst.fails($q$insert into public.cash_plans(due_on, dir, amount, memo) values ('2025-06-25','out',0,'x')$q$)
  and tst.fails($q$insert into public.cash_plans(due_on, dir, amount, memo) values ('2025-06-25','out',1,' ')$q$)
  and tst.fails($q$insert into public.cash_plans(due_on, dir, amount, memo, until_on) values ('2025-06-25','out',1,'x','2025-01-01')$q$));
select tst.ok('이력: 자금 계획 항목 기록 (금액 이력)', (select count(*) = 1 and bool_and(money) from public.audit_log where tbl = 'cash_plans'));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 거래내역 · 자금 계획 안 보임', tst.cnt('select * from public.import_lines') = 0 and tst.cnt('select * from public.cash_plans') = 0);
select tst.ok('직원: 거래내역 줄 직접 넣기 차단', tst.fails($q$insert into public.import_lines(source, fp, txn_on, amount, action) values ('bank','x','2025-01-01',1,'skip')$q$));
select tst.ok('직원: 거래내역 기록 함수 차단', tst.fails($q$select public.apply_import_lines('[{"source":"bank","fp":"s-1","txn_on":"2025-05-03","amount":1,"action":"skip"}]')$q$));
select tst.ok('직원: 자금 계획 추가 차단', tst.fails($q$insert into public.cash_plans(due_on, dir, amount, memo) values ('2025-06-25','in',1,'x')$q$));
select tst.ok('직원: 입금 예정일 못 봄', tst.cnt('select * from public.project_money') = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 거래내역 · 자금 계획 보기 · 삭제', tst.cnt('select * from public.import_lines') = 2
  and tst.affected($q$delete from public.cash_plans$q$) = 1);
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 거래내역 · 자금 계획 · 기록 함수 차단', tst.fails('select * from public.import_lines')
  and tst.fails('select * from public.cash_plans')
  and tst.fails($q$select public.apply_import_lines('[]')$q$));
reset role;

-- ============ 🎯 예산 · 🔁 반복 경비 · 🏗 고정자산 · 📑 계약 · 🧾 경비 청구 =============
set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 한 해 예산 저장 (0원 줄은 빼고)',
  public.set_budget(2025, jsonb_build_array(jsonb_build_object('month',1,'line','rev','amount',10000000),
    jsonb_build_object('month',1,'line','acct:' || (select id from public.account_codes where name = '임차료'),'amount',1000000),
    jsonb_build_object('month',2,'line','out','amount',0))) = 2);
select tst.ok('예산 다시 저장', public.set_budget(2025, '[{"month":3,"line":"rev","amount":5}]') = 1);
select tst.ok('다시 저장하면 그 해만 통째로 바뀜', (select count(*) = 1 and bool_and(month = 3) from public.budgets where year = 2025));
select tst.ok('예산: 잘못된 항목 · 마이너스 차단', tst.fails($q$select public.set_budget(2025, '[{"month":1,"line":"xx","amount":1}]')$q$)
  and tst.fails($q$select public.set_budget(2025, '[{"month":13,"line":"rev","amount":1}]')$q$)
  and (select count(*) = 1 from public.budgets where year = 2025));
insert into public.recurring_expenses(account_id, amount, payee, day, start_on) values ((select id from public.account_codes where name = '임차료'), 1000000, '건물주', 31, '2025-01-01');
select tst.ok('재무: 반복 경비 → 그 달 경비 기록 (틀 · 달 연결)',
  tst.affected($q$insert into public.expenses(spent_on, account_id, amount, payee, recur_id, period)
    select '2025-01-31', account_id, amount, payee, id, '2025-01' from public.recurring_expenses where payee = '건물주'$q$) = 1);
select tst.ok('같은 틀 · 같은 달은 한 번만', tst.fails($q$insert into public.expenses(spent_on, account_id, amount, recur_id, period)
    select '2025-01-30', account_id, amount, id, '2025-01' from public.recurring_expenses where payee = '건물주'$q$));
select tst.ok('반복 연결에 달(YYYY-MM)이 꼭 있어야 함', tst.fails($q$insert into public.expenses(spent_on, account_id, amount, recur_id)
    select '2025-02-28', account_id, amount, id from public.recurring_expenses where payee = '건물주'$q$));
select tst.ok('재무: 반복 틀 삭제', tst.affected($q$delete from public.recurring_expenses where payee = '건물주'$q$) = 1);
select tst.ok('반복 틀을 지워도 이미 기록한 경비는 남음', (select recur_id is null and period = '2025-01' from public.expenses where payee = '건물주' and spent_on = '2025-01-31'));
insert into public.fixed_assets(name, acquired_on, cost, life_years) values ('노트북', '2025-01-10', 2400000, 4);
select tst.ok('재무: 고정자산 → 감가상각 기록',
  tst.affected($q$insert into public.expenses(spent_on, account_id, amount, asset_id, period)
    select '2025-01-31', (select id from public.account_codes where name = '감가상각비'), 50000, id, '2025-01' from public.fixed_assets where name = '노트북'$q$) = 1);
select tst.ok('같은 자산 · 같은 달 감가상각은 한 번만', tst.fails($q$insert into public.expenses(spent_on, account_id, amount, asset_id, period)
    select '2025-01-31', (select id from public.account_codes where name = '감가상각비'), 50000, id, '2025-01' from public.fixed_assets where name = '노트북'$q$));
select tst.ok('고정자산: 잔존가액 ≥ 취득가 · 처분일 < 취득일 차단',
  tst.fails($q$insert into public.fixed_assets(name, acquired_on, cost, salvage) values ('x', '2025-01-01', 100, 100)$q$)
  and tst.fails($q$insert into public.fixed_assets(name, acquired_on, cost, disposed_on) values ('x', '2025-01-01', 100, '2024-12-31')$q$));
select tst.ok('재무: 고정자산 삭제', tst.affected($q$delete from public.fixed_assets where name = '노트북'$q$) = 1);
select tst.ok('자산을 지우면 그 감가상각 기록도 지워짐', not exists(select 1 from public.expenses where amount = 50000));
insert into public.clients(name) values ('정기고객');
insert into public.contracts(client_id, title, kind, start_on, end_on, amount, pay_day)
  values ((select id from public.clients where name = '정기고객'), 'SNS 월 운영', 'monthly', '2025-01-01', '2025-12-31', 2000000, 10);
select tst.ok('재무: 월 정기 계약 → 그 달 프로젝트 · 수주액 · 입금 예정일 한 번에',
  public.make_contract_projects(jsonb_build_array(jsonb_build_object('contract_id',(select id from public.contracts where title = 'SNS 월 운영'),
    'ym','2025-01','ordered_on','2025-01-01','due_date','2025-01-31','pay_due','2025-01-10'))) = 1);
select tst.ok('만든 프로젝트: 제목 · 진행 · 수주액 · 입금 예정일', (select m.amount = 2000000 and m.pay_due = '2025-01-10' and p.title = 'SNS 월 운영 2025.01' and p.status = '진행'
         from public.projects p join public.project_money m on m.project_id = p.id where p.contract_ym = '2025-01'));
select tst.ok('같은 계약 · 같은 달은 다시 만들지 않음',
  public.make_contract_projects(jsonb_build_array(jsonb_build_object('contract_id',(select id from public.contracts where title = 'SNS 월 운영'),
    'ym','2025-01','ordered_on','2025-01-01'))) = 0);
select tst.ok('계약: 끝이 시작보다 앞 · 빈 제목 차단',
  tst.fails($q$insert into public.contracts(title, start_on, end_on) values ('x', '2025-02-01', '2025-01-01')$q$)
  and tst.fails($q$insert into public.contracts(title, start_on) values (' ', '2025-02-01')$q$));
select tst.ok('재무: 계약서 파일 올리기', tst.affected($q$insert into storage.objects(bucket_id, name) values ('contract-files', '1/계약서.pdf')$q$) = 1);
reset role;

-- 직원: 경비 청구
set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 예산 · 반복 경비 · 고정자산 · 계약 안 보임',
  tst.cnt('select * from public.budgets') = 0 and tst.cnt('select * from public.recurring_expenses') = 0
  and tst.cnt('select * from public.fixed_assets') = 0 and tst.cnt('select * from public.contracts') = 0);
select tst.ok('직원: 예산 저장 · 계약 프로젝트 만들기 · 계약 추가 차단',
  tst.fails($q$select public.set_budget(2025, '[]')$q$)
  and tst.fails($q$select public.make_contract_projects('[]')$q$)
  and tst.fails($q$insert into public.contracts(title, start_on) values ('x', '2025-01-01')$q$));
select tst.ok('직원: 계약 연결 칸은 못 바꿈 (프로젝트는 고칠 수 있어도)',
  tst.affected($q$update public.projects set contract_id = null, contract_ym = null, memo = '직원 메모' where contract_ym = '2025-01'$q$) = 1);
select tst.ok('  → 계약 연결은 그대로 · 메모만 바뀜', (select contract_id is not null and contract_ym = '2025-01' and memo = '직원 메모' from public.projects where title = 'SNS 월 운영 2025.01'));
select tst.ok('직원: 계약서 파일 못 봄 · 못 올림', tst.cnt($q$select * from storage.objects where bucket_id = 'contract-files'$q$) = 0
  and tst.fails($q$insert into storage.objects(bucket_id, name) values ('contract-files', '1/x.pdf')$q$));
select tst.ok('직원: 경비 청구 (결재 칸을 넣어도 대기로)',
  tst.affected($q$insert into public.expense_claims(spent_on, amount, payee, purpose, status, reimbursed_on)
    values ('2025-03-02', 33000, '택시', '고객 미팅 이동', '대기', null)$q$) = 1);
select tst.ok('  → 대기 · 청구자 = 본인', (select status = '대기' and claimant = auth.uid() from public.expense_claims where payee = '택시'));
select tst.ok('직원: 스스로 승인 차단 (상태를 바꿔도 대기 그대로)',
  tst.affected($q$update public.expense_claims set status = '승인' where payee = '택시'$q$) = 1);
select tst.ok('  → 여전히 대기 · 결재자 없음', (select status = '대기' and reviewer is null from public.expense_claims where payee = '택시'));
select tst.ok('직원: 다른 사람 이름으로 청구해도 본인 것으로',
  tst.affected($q$insert into public.expense_claims(claimant, spent_on, amount, payee, purpose)
    values ((select id from public.members where email = 'boss@hangil.test'), '2025-03-03', 5000, '문구점', '비품')$q$) = 1);
select tst.ok('  → 청구자 = 본인', (select claimant = auth.uid() from public.expense_claims where payee = '문구점'));
select tst.ok('직원: 승인 함수 차단', tst.fails($q$select public.approve_expense_claim((select id from public.expense_claims where payee = '택시'),
    (select id from public.account_codes limit 1), 30000)$q$));
select tst.ok('직원: 내 영수증 폴더에 올리기', tst.affected($q$insert into storage.objects(bucket_id, name) values ('receipts', auth.uid()::text || '/1/영수증.jpg')$q$) = 1);
select tst.ok('직원: 남의 폴더에 올리기 차단', tst.fails($q$insert into storage.objects(bucket_id, name)
    values ('receipts', (select id::text from public.members where email = 'boss@hangil.test') || '/x.jpg')$q$));
reset role;

set local role authenticated;
select tst.as_user('pending@hangil.test');
select tst.ok('대기: 경비 청구 차단 · 0건', tst.fails($q$insert into public.expense_claims(spent_on, amount, payee, purpose) values ('2025-03-02', 1, 'x', 'x')$q$)
  and tst.cnt('select * from public.expense_claims') = 0);
reset role;

set local role authenticated;
select tst.as_user('fin@hangil.test');
select tst.ok('재무: 모든 청구 · 영수증 보기', tst.cnt('select * from public.expense_claims') = 2
  and tst.cnt($q$select * from storage.objects where bucket_id = 'receipts'$q$) = 1);
insert into public.expense_claims(spent_on, amount, payee, purpose) values ('2025-03-04', 11000, '재무카페', '회의');
select tst.ok('재무: 승인 → 경비 기록 (공급가 · 계정과목 · 청구자 메모) 한 번에',
  public.approve_expense_claim((select id from public.expense_claims where payee = '택시'), (select id from public.account_codes where name = '교통비'), 30000) > 0);
select tst.ok('승인 결과: 상태 · 결재자 · 경비 금액 · 방법 · 청구자 메모', (select c.status = '승인' and c.reviewer = auth.uid() and e.amount = 30000 and e.method = '개인 지출(환급)' and e.memo = '고객 미팅 이동 · 청구: ' || (select coalesce(name, email) from public.members where email = 'staff@hangil.test')
         from public.expense_claims c join public.expenses e on e.id = c.expense_id where c.payee = '택시'));
select tst.ok('이미 승인한 청구는 다시 승인 못 함', tst.fails($q$select public.approve_expense_claim((select id from public.expense_claims where payee = '택시'),
    (select id from public.account_codes where name = '교통비'), 30000)$q$));
select tst.ok('재무: 반려는 사유가 있어야 함', tst.fails($q$update public.expense_claims set status = '반려' where payee = '문구점'$q$)
  and tst.affected($q$update public.expense_claims set status = '반려', reject_reason = '영수증 없음' where payee = '문구점'$q$) = 1);
select tst.ok('재무: 환급 처리 (개인 돈 · 승인된 것만)', tst.affected($q$update public.expense_claims set reimbursed_on = '2025-03-10' where payee = '택시'$q$) = 1
  and tst.fails($q$update public.expense_claims set reimbursed_on = '2025-03-10' where payee = '문구점'$q$));
reset role;

set local role authenticated;
select tst.as_user('staff@hangil.test');
select tst.ok('직원: 내 청구만 보임 (재무 것은 안 보임)', tst.cnt('select * from public.expense_claims') = 2);
select tst.ok('직원: 승인된 청구는 못 고치고 못 지움', tst.affected($q$update public.expense_claims set amount = 1 where payee = '택시'$q$) = 0
  and tst.affected($q$delete from public.expense_claims where payee = '택시'$q$) = 0);
select tst.ok('직원: 반려된 것 고치면 다시 결재 대기', tst.affected($q$update public.expense_claims set purpose = '비품 (영수증 첨부)', receipt_path = 'x' where payee = '문구점'$q$) = 1);
select tst.ok('  → 대기로 돌아감 · 반려 사유 지워짐', (select status = '대기' and reject_reason is null from public.expense_claims where payee = '문구점'));
select tst.ok('직원: 대기 중인 내 청구 삭제', tst.affected($q$delete from public.expense_claims where payee = '문구점'$q$) = 1);
select tst.ok('직원: 경비 장부는 여전히 못 봄', tst.cnt('select * from public.expenses') = 0);
reset role;

set local role authenticated;
select tst.as_user('boss@hangil.test');
select tst.ok('대표: 이력에 계약 · 청구 기록 (금액 이력)', (select count(*) >= 1 and bool_and(money) from public.audit_log where tbl = 'contracts')
  and (select count(*) >= 2 from public.audit_log where tbl = 'expense_claims'));
select tst.ok('대표: 계약 삭제', tst.affected($q$delete from public.contracts where title = 'SNS 월 운영'$q$) = 1);
select tst.ok('계약을 지워도 프로젝트는 남고 연결만 풀림', (select contract_id is null from public.projects where title = 'SNS 월 운영 2025.01'));
reset role;

set local role anon;
select set_config('request.jwt.claims', '', true);
select tst.ok('비로그인: 예산 · 반복 경비 · 고정자산 · 계약 · 청구 · 함수 차단',
  tst.fails('select * from public.budgets') and tst.fails('select * from public.recurring_expenses') and tst.fails('select * from public.fixed_assets')
  and tst.fails('select * from public.contracts') and tst.fails('select * from public.expense_claims')
  and tst.fails($q$select public.set_budget(2025, '[]')$q$) and tst.fails($q$select public.make_contract_projects('[]')$q$)
  and tst.fails($q$select public.approve_expense_claim(1, 1, 1)$q$));
select tst.ok('비로그인: 영수증 · 계약서 파일 0개', tst.cnt($q$select * from storage.objects where bucket_id in ('receipts','contract-files')$q$) = 0);
reset role;

do $$ begin raise exception '✅ 권한 테스트 224개 모두 통과 — 테스트 데이터는 자동으로 되돌려졌습니다 (DB 변경 없음)'; end $$;
