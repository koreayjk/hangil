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
