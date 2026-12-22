/**
 * 이번 달 글의 상태를 한 곳에서 판정한다(순수 — 저장소 접근은 content-status-store.ts).
 * 홈과 콘텐츠 화면이 같은 문구를 쓰도록 문구도 여기서 만든다. 내부 사유(예산·판정 실패 등)는 고객 문구에 넣지 않는다.
 */

/** 한 달 일괄 생성 편수. content-slate 의 부족 5 + 강점 3 과 같아야 한다(테스트가 확인). */
export const CONTENT_BATCH_TOTAL = 8;
export const CONTENT_ETA_TEXT = "보통 30~40분";

export type ClinicContentPhase = "before" | "generating" | "held" | "ready";

export interface ContentBatchItemFact {
  status: string;
  version: number;
  qa_passed_version?: number | null;
}

export interface ContentStatusInput {
  /** 이번 달 일괄 생성 글(고객에게 보이는지와 무관) */
  batchItems: readonly ContentBatchItemFact[];
  /** 이번 달 글 중 고객에게 이미 공개된 수 */
  visibleCount: number;
  /** 가장 최근 generate_content 요청의 상태. 요청이 없으면 null */
  requestStatus: string | null;
  /** brand_ops.content_hold_reason */
  holdReason: string | null;
}

export interface ClinicContentStatus {
  phase: ClinicContentPhase;
  /** 통과한 편수(0~8). generating 에서만 의미가 있다. */
  done: number;
  total: number;
}

/** 현재 판이 판정을 통과했고 취소되지 않은 글 수. */
export function countPassed(items: readonly ContentBatchItemFact[]): number {
  return items.filter((item) => item.status !== "cancelled" && item.qa_passed_version === item.version).length;
}

export function judgeContentStatus(input: ContentStatusInput): ClinicContentStatus {
  const total = CONTENT_BATCH_TOTAL;
  const done = Math.min(total, countPassed(input.batchItems));
  const make = (phase: ClinicContentPhase): ClinicContentStatus => ({ phase, done, total });
  if (input.visibleCount > 0) return make("ready");
  const request = input.requestStatus;
  if (request === "running") return make("generating");
  if (input.holdReason) return make("held");
  if (request === "pending") return make("generating");
  if (request === "failed") return make("held");
  // 요청이 끝났는데(done) 글도 공개도 없으면 생성 전으로 본다. 글이 쌓이는 중이면 만드는 중.
  if (input.batchItems.length > 0) return make("generating");
  return make("before");
}

/** 홈 카드와 콘텐츠 화면이 같이 쓰는 문구. */
export function contentStatusText(status: ClinicContentStatus): { headline: string; detail: string } {
  switch (status.phase) {
    case "generating":
      return {
        headline: `만드는 중 · ${status.done}/${status.total}편 완료`,
        detail: `${CONTENT_ETA_TEXT} 걸립니다. 다 만들어지면 이곳에 ${status.total}편이 한꺼번에 나타납니다.`,
      };
    case "held":
      return {
        headline: "준비가 늦어지고 있어요",
        detail: "운영자가 확인 중입니다. 준비되면 메일로 알려 드립니다.",
      };
    case "before":
      return {
        headline: "아직 만들기 전이에요",
        detail: `진단 결과가 공개되면 이번 달 글 ${status.total}편을 만들기 시작합니다.`,
      };
    case "ready":
      return { headline: "", detail: "" };
  }
}

/** 홈 "게시할 글" 카드 문구. ready 면 null — 건수는 호출한 쪽이 센다. */
export function contentCardText(status: ClinicContentStatus): { value: string; hint: string; active: boolean } | null {
  switch (status.phase) {
    case "generating":
      return { value: "만드는 중", hint: `${status.done}/${status.total}편 완료 · ${CONTENT_ETA_TEXT}`, active: true };
    case "held":
      return { value: "준비 지연", hint: "운영자가 확인 중입니다", active: false };
    case "before":
      return { value: "준비 전", hint: "진단 결과가 공개되면 시작합니다", active: false };
    case "ready":
      return null;
  }
}
