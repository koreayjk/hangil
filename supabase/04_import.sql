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
