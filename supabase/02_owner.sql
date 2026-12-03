-- ============================================================
-- 02_owner.sql — 대표 계정 지정 (SQL Editor 에서 1회 실행)
-- 상태: 미적용
--
-- 아래 이메일을 대표 이메일로 바꿔서 실행하세요.
--  - 대표가 이미 가입했다면: 바로 대표(owner)·승인 상태가 됩니다.
--  - 아직 가입 전이라면: 그 이메일로 가입하는 순간 자동으로 대표·승인 처리됩니다.
-- ============================================================
update public.app_config set owner_email = 'OWNER@EXAMPLE.COM' where id;

update public.members m
   set role = 'owner', status = 'approved', approved_at = coalesce(m.approved_at, now())
  from public.app_config c
 where c.id and lower(m.email) = lower(c.owner_email);
