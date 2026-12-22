-- 0023 — 비-한국어 질문의 한국어 뜻(prompt_text_ko).
--
-- 02 v9 부터 질문은 화자(페르소나)의 언어로 네이티브 생성된다(일본어·영어).
-- audit(03/04)은 원어 prompt_text 로 돌고, 대시보드·검수 화면은 prompt_text_ko 가 있으면
-- 그것을 보여준다(원어는 보조 표기). 한국어 질문은 빈칸.
alter table prompts add column if not exists prompt_text_ko text;
comment on column prompts.prompt_text_ko is '비-ko 질문의 한국어 뜻(표시·검수용). audit 은 prompt_text 원어로 실행.';
