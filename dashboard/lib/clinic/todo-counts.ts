/**
 * 홈 할 일 집계 규칙(순수 — 저장소 접근은 주입). 값이 null 인 항목은 홈이 카드를 숨기고 "없음"이라고 말하지 않는다.
 */
export interface ClinicTodoCounts {
  /** 게시할 글: 고객에게 보이고 게시 주소가 아직 없는 글 */
  contentToPost: number | null;
  /** 수정할 홈페이지 항목 — 홈페이지 점검이 정상일 때만 숫자 */
  siteFixesOpen: number | null;
  /** 병원에 확인받을 일이 있음(질문 확인 대기) */
  needsConfirm: boolean | null;
}

export interface TodoLoaders {
  contentToPost: (brand: string) => Promise<number | null>;
  siteFixesOpen: (brand: string) => Promise<number | null>;
  needsConfirm: (brand: string) => Promise<boolean | null>;
}

/** 한 항목이 실패해도 다른 항목은 보인다. 하나도 읽지 못하면 null(카드 구역 전체를 숨긴다). */
export async function collectTodoCounts(brand: string, loaders: TodoLoaders): Promise<ClinicTodoCounts | null> {
  const safe = <T,>(name: string, run: () => Promise<T | null>) =>
    run().catch((error) => {
      console.error(`[clinic-home] ${name} unavailable`, error);
      return null;
    });
  const [contentToPost, siteFixesOpen, needsConfirm] = await Promise.all([
    safe("content count", () => loaders.contentToPost(brand)),
    safe("site fixes", () => loaders.siteFixesOpen(brand)),
    safe("confirm state", () => loaders.needsConfirm(brand)),
  ]);
  const todos: ClinicTodoCounts = { contentToPost, siteFixesOpen, needsConfirm };
  return Object.values(todos).every((value) => value === null) ? null : todos;
}
