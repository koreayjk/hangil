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
