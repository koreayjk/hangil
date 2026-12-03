# SQL Editor 용 권한 테스트 파일 생성: python3 supabase/tests/build_editor_test.py
# rls_test.sql 에서 psql 전용 명령을 빼고 \\i 로 부르는 SQL 파일(01, 03 …)을 안에 넣습니다.
# 마지막에 일부러 오류를 내서 트랜잭션 전체가 되돌려집니다(테스트 데이터·스키마 모두 남지 않음).
import pathlib
base = pathlib.Path(__file__).resolve().parent
root = base.parent.parent
src = (base / 'rls_test.sql').read_text(encoding='utf-8')
n = src.count('select tst.ok(')
out = ['-- ============================================================',
       '-- rls_test_editor.sql — Supabase SQL Editor 에 통째로 붙여 넣고 Run (자동 생성 파일, 직접 고치지 말 것)',
       '-- 결과 읽는 법:',
       f'--   "✅ 권한 테스트 {n}개 모두 통과" 오류가 나오면 성공 (일부러 오류를 내서 전부 되돌림 → DB 변경 없음)',
       '--   "FAIL: ..." 오류가 나오면 그 항목이 실패한 것 (역시 전부 되돌려짐)',
       '-- ============================================================']
for line in src.splitlines():
    s = line.strip()
    if s.startswith('\\i '):
        out.append((root / s[3:].strip()).read_text(encoding='utf-8'))
    elif s.startswith('\\echo'):
        out.append(f"do $$ begin raise exception '✅ 권한 테스트 {n}개 모두 통과 — 테스트 데이터는 자동으로 되돌려졌습니다 (DB 변경 없음)'; end $$;")
    elif s.startswith('\\') or s == 'rollback;' or s.startswith('set client_min_messages'):
        continue
    else:
        out.append(line)
(base / 'rls_test_editor.sql').write_text('\n'.join(out) + '\n', encoding='utf-8')
print('written', len(out), 'lines')
