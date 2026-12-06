-- ============================================================
-- tests/rls_test.sql — 권한 테스트 (전부 트랜잭션 안에서 실행 후 ROLLBACK → DB에 아무것도 남지 않음)
-- 사용법: psql ... -v ON_ERROR_STOP=1 -f tests/rls_test.sql   (01_schema.sql 을 \i 로 같이 불러옴)
--   대표 / 재무 / 일반 직원 / 승인 대기 / 비로그인 다섯 경우를 확인합니다.
-- ============================================================
\set QUIET on
\pset tuples_only on
\pset format unaligned
set client_min_messages = notice;
begin;
\i supabase/01_schema.sql
\i supabase/03_project_refs.sql
\i supabase/04_import.sql
\i supabase/05_history_company.sql
\i supabase/06_accounting.sql
\i supabase/07_financials.sql
\i supabase/08_tax_invoices.sql
\i supabase/09_auto_records.sql
\i supabase/10_planning.sql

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

\echo '=== 모든 권한 테스트 통과 — ROLLBACK (DB 변경 없음) ==='
rollback;
