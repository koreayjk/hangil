#!/usr/bin/env python3
"""한길 엑셀 올리기 양식 만들기 → templates/hangil-import-template.xlsx

칸 이름을 바꾸면 app.js 의 IMPORT_SHEETS 도 같이 바꿔야 합니다.
실행: python3 templates/make_template.py
"""
from pathlib import Path
from openpyxl import Workbook
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.datavalidation import DataValidation

OUT = Path(__file__).with_name('hangil-import-template.xlsx')
ROWS = 500  # 드롭다운·서식을 걸어 둘 줄 수

STATUSES = ['수주', '진행', '검수', '완료', '보류', '취소']
PAY_KINDS = ['계약금', '중도금', '잔금', '환불', '기타']
CURRENCIES = ['KRW', 'USD', 'JPY', 'EUR']
WORK_TYPES = ['SNS 운영', '광고 집행', '콘텐츠 제작', '영상 제작', '디자인', '웹·랜딩페이지', '인플루언서', '언론홍보', '행사·프로모션', '컨설팅', '기타']
REF_KINDS = ['링크', '파일']

# (칸 이름, 너비, 종류, 설명)   종류: text / date / money / list:<이름>
SHEETS = {
    '프로젝트': [
        ('프로젝트번호*', 13, 'text', '이 엑셀 안에서만 쓰는 번호 (P1, P2 …). 입금·외주·참고자료 시트에서 이 번호로 연결합니다.'),
        ('프로젝트명*', 28, 'text', ''),
        ('고객사', 18, 'text', '이름이 같으면 기존 고객사에 연결, 없으면 새로 만듭니다.'),
        ('고객 담당자', 12, 'text', ''),
        ('고객 연락처', 15, 'text', ''),
        ('작업 유형', 15, 'list:work', '목록에서 고르거나 직접 입력'),
        ('내부 담당자', 12, 'text', '한길 관리에 가입한 직원 이름과 같아야 연결됩니다. 다르면 빈칸으로 들어갑니다.'),
        ('상태', 9, 'list:status', '비우면 "완료"'),
        ('수주일*', 12, 'date', '2025-10-21 형식. 매출·분석의 기준 날짜입니다.'),
        ('시작일', 12, 'date', ''),
        ('마감일', 12, 'date', ''),
        ('완료일', 12, 'date', ''),
        ('보류 사유', 16, 'text', ''),
        ('수주액', 14, 'money', '공급가액(부가세 별도) · 숫자만 (쉼표·원 표시는 있어도 됨)'),
        ('통화', 8, 'list:currency', '비우면 KRW'),
        ('메모', 30, 'text', ''),
    ],
    '입금': [
        ('프로젝트번호*', 13, 'text', '프로젝트 시트의 번호'),
        ('구분*', 9, 'list:paykind', '계약금 / 중도금 / 잔금 / 환불 / 기타'),
        ('입금일*', 12, 'date', ''),
        ('금액*', 14, 'money', '공급가액(부가세 별도). 환불도 양수로 적습니다 (계산할 때 뺍니다).'),
        ('입금 방법', 12, 'text', '예: 계좌이체'),
        ('메모', 30, 'text', ''),
    ],
    '외주': [
        ('외주번호*', 11, 'text', '이 엑셀 안에서만 쓰는 번호 (O1, O2 …). 외주지급 시트에서 이 번호로 연결합니다.'),
        ('프로젝트번호*', 13, 'text', '프로젝트 시트의 번호'),
        ('외주업체*', 18, 'text', '이름이 같으면 기존 업체에 연결, 없으면 새로 만듭니다.'),
        ('업체 담당자', 12, 'text', ''),
        ('업체 연락처', 15, 'text', ''),
        ('작업 내용', 24, 'text', ''),
        ('외주 마감일', 12, 'date', ''),
        ('외주비', 14, 'money', '공급가액(부가세 별도) · 그 프로젝트의 통화로'),
        ('메모', 30, 'text', ''),
    ],
    '외주지급': [
        ('외주번호*', 11, 'text', '외주 시트의 번호'),
        ('지급일*', 12, 'date', ''),
        ('금액*', 14, 'money', '공급가액(부가세 별도)'),
        ('지급 방법', 12, 'text', ''),
        ('메모', 30, 'text', ''),
    ],
    '참고자료': [
        ('프로젝트번호*', 13, 'text', '프로젝트 시트의 번호'),
        ('종류*', 8, 'list:refkind', '링크 또는 파일'),
        ('주소 또는 파일 이름*', 40, 'text', '링크: https://… 주소\n파일: 올릴 파일 이름 그대로 (예: 브리프.pdf). 화면에서 엑셀과 함께 그 파일을 선택합니다.'),
        ('제목', 24, 'text', '비우면 주소·파일 이름'),
        ('메모', 30, 'text', ''),
    ],
}

EXAMPLES = {
    '프로젝트': [
        ['예시1', '봄 시즌 SNS 캠페인', '가나식품', '김과장', '010-0000-0000', 'SNS 운영', '홍길동', '완료',
         '2025-03-02', '2025-03-10', '2025-05-31', '2025-05-30', '', 12000000, 'KRW', '예시 줄은 올릴 때 자동으로 빠집니다'],
        ['예시2', '브랜드 홈페이지 관리 (월)', '다라상사', '', '', '웹·랜딩페이지', '', '진행',
         '2025-09-01', '2025-09-01', '', '', '', 3300000, 'KRW', ''],
    ],
    '입금': [
        ['예시1', '계약금', '2025-03-05', 6000000, '계좌이체', ''],
        ['예시1', '잔금', '2025-06-10', 6000000, '계좌이체', ''],
    ],
    '외주': [
        ['예시O1', '예시1', '디자인랩', '이실장', '', '콘텐츠 디자인', '2025-05-20', 4000000, ''],
        ['예시O2', '예시1', '영상공방', '박PD', '', '숏폼 영상 3편', '2025-05-25', 2500000, ''],
    ],
    '외주지급': [
        ['예시O1', '2025-04-10', 2000000, '계좌이체', '선금'],
        ['예시O1', '2025-06-15', 2000000, '계좌이체', '잔금'],
    ],
    '참고자료': [
        ['예시1', '링크', 'https://www.instagram.com/', '경쟁사 피드', '톤 참고'],
        ['예시1', '파일', '캠페인 브리프.pdf', '', '화면에서 이 파일을 함께 선택'],
    ],
}

GUIDE = [
    ('한길 관리 — 엑셀 올리기 양식', 'title'),
    ('지난 프로젝트를 이 양식에 적어서 한길 관리 › 📥 엑셀 올리기 메뉴에 올리면 한 번에 등록됩니다.', ''),
    ('', ''),
    ('작성 순서', 'h'),
    ('1. [프로젝트] 시트에 프로젝트를 한 줄에 하나씩 적습니다. 프로젝트번호는 P1, P2 … 처럼 이 파일 안에서만 쓰는 번호입니다.', ''),
    ('2. [입금] 시트에 받은 돈을 한 번 받을 때마다 한 줄씩 적습니다. (계약금·중도금·잔금 …)', ''),
    ('3. [외주] 시트에 프로젝트마다 맡긴 외주를 한 줄씩 적습니다. 외주번호는 O1, O2 …', ''),
    ('4. [외주지급] 시트에 외주업체에 준 돈을 한 번 줄 때마다 한 줄씩 적습니다.', ''),
    ('5. [참고자료] 시트에 참고 사이트 주소나 첨부할 파일 이름을 적습니다. (선택)', ''),
    ('6. 한길 관리 › 📥 엑셀 올리기에서 이 파일과 첨부 파일들을 선택 → 미리보기 확인 → [올리기]', ''),
    ('', ''),
    ('알아 두기', 'h'),
    ('· * 표시 칸은 꼭 채워야 합니다. 나머지는 비워도 됩니다.', ''),
    ('· 번호가 "예시"로 시작하는 줄은 올릴 때 자동으로 빠집니다. 지우지 않아도 됩니다.', ''),
    ('· 날짜는 2025-10-21 또는 2025.10.21 처럼 적습니다.', ''),
    ('· 모든 금액은 부가세를 뺀 공급가액으로 적습니다. (통장에 1,100,000원이 들어왔으면 1,000,000)', ''),
    ('· 금액은 숫자만 적습니다. 쉼표나 "원"이 붙어 있어도 됩니다. 환불도 양수로 적습니다.', ''),
    ('· 미수금 = 수주액 − 입금 합계,  외주 미지급 = 외주비 − 지급 합계,  마진 = 수주액 − 외주비 합계 (자동 계산)', ''),
    ('· 고객사·외주업체·담당자 이름이 이미 있는 것과 같으면 그대로 연결되고, 없는 고객사·업체는 새로 만들어집니다.', ''),
    ('· 같은 고객사에 같은 프로젝트명이 이미 있으면 중복으로 보고 건너뜁니다. (미리보기에서 표시)', ''),
    ('· 하나라도 잘못된 줄이 있으면 미리보기에서 알려 주고, 고칠 때까지 올리지 않습니다. 올릴 때도 전부 들어가거나 전부 안 들어갑니다.', ''),
    ('· 첨부 파일은 파일당 20MB까지입니다. 파일 이름은 [참고자료] 시트에 적은 이름과 똑같아야 합니다.', ''),
    ('· 금액이 들어가므로 대표·재무만 올릴 수 있습니다.', ''),
]

ACC = 'F5B14C'
HEAD_FILL = PatternFill('solid', fgColor=ACC)
REQ_FILL = PatternFill('solid', fgColor='FFE2B3')
EX_FONT = Font(color='8A8A8A', italic=True)
THIN = Side(style='thin', color='D9D9D9')


def main():
    wb = Workbook()
    g = wb.active
    g.title = '작성 안내'
    g.column_dimensions['A'].width = 120
    for i, (text, kind) in enumerate(GUIDE, start=1):
        c = g.cell(row=i, column=1, value=text)
        c.alignment = Alignment(wrap_text=True, vertical='center')
        if kind == 'title':
            c.font = Font(bold=True, size=16)
            g.row_dimensions[i].height = 28
        elif kind == 'h':
            c.font = Font(bold=True, size=12, color='B26B00')

    lists = wb.create_sheet('목록')
    for col, (name, vals) in enumerate([('상태', STATUSES), ('구분', PAY_KINDS), ('통화', CURRENCIES), ('작업 유형', WORK_TYPES), ('종류', REF_KINDS)], start=1):
        lists.cell(row=1, column=col, value=name).font = Font(bold=True)
        for r, v in enumerate(vals, start=2):
            lists.cell(row=r, column=col, value=v)
    ranges = {'status': "목록!$A$2:$A$7", 'paykind': "목록!$B$2:$B$6", 'currency': "목록!$C$2:$C$5",
              'work': "목록!$D$2:$D$12", 'refkind': "목록!$E$2:$E$3"}

    for sname, cols in SHEETS.items():
        ws = wb.create_sheet(sname)
        ws.freeze_panes = 'A2'
        ws.row_dimensions[1].height = 30
        for ci, (head, width, kind, note) in enumerate(cols, start=1):
            letter = ws.cell(row=1, column=ci).column_letter
            c = ws.cell(row=1, column=ci, value=head)
            c.font = Font(bold=True, color='1A1A1A')
            c.fill = HEAD_FILL if head.endswith('*') else REQ_FILL
            c.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
            c.border = Border(bottom=THIN)
            if note:
                c.comment = Comment(note, '한길')
            ws.column_dimensions[letter].width = width
            rng = f'{letter}2:{letter}{ROWS + 1}'
            if kind == 'date':
                for r in range(2, ROWS + 2):
                    ws.cell(row=r, column=ci).number_format = 'yyyy-mm-dd'
            elif kind == 'money':
                for r in range(2, ROWS + 2):
                    ws.cell(row=r, column=ci).number_format = '#,##0'
            elif kind.startswith('list:'):
                key = kind.split(':', 1)[1]
                dv = DataValidation(type='list', formula1='=' + ranges[key], allow_blank=True,
                                    showErrorMessage=key != 'work')  # 작업 유형은 직접 입력도 허용
                dv.error, dv.errorTitle = '목록에서 골라 주세요.', '입력값 확인'
                ws.add_data_validation(dv)
                dv.add(rng)
        for ri, row in enumerate(EXAMPLES[sname], start=2):
            for ci, val in enumerate(row, start=1):
                kind = cols[ci - 1][2]
                if kind == 'date' and val:
                    from datetime import date
                    y, m, d = map(int, val.split('-'))
                    val = date(y, m, d)
                c = ws.cell(row=ri, column=ci, value=val if val != '' else None)
                c.font = EX_FONT
    # 목록 시트는 맨 뒤로, 숨김
    wb.move_sheet('목록', offset=len(wb.sheetnames))
    lists.sheet_state = 'hidden'
    wb.active = 1  # 프로젝트 시트가 열리도록
    wb.save(OUT)
    print('written', OUT)


if __name__ == '__main__':
    main()
