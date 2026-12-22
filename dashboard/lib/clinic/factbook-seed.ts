import { isDeepStrictEqual } from "node:util";
import {
  confirmFactbook,
  factbookEntryCount,
  loadFactbook,
  saveFactbook,
  type FactbookPayload,
} from "../brands/factbook";

/**
 * 온보딩의 팩트북 시드. 이 제품에는 운영자 확인 단계가 없고 팩트북은 공개 조사 결과를 고객이 확인·수정해
 * 제출한 답으로 만들어진다(buildFactbookPayload). 그래서 고객 제출을 곧 확인으로 친다.
 * 확인이 없으면 콘텐츠 생성이 병원 사실을 하나도 쓸 수 없다.
 *
 * 저장과 확인 사이에 죽어도 같은 내용이면 다음 실행이 확인을 마친다. 한 번 확인된 뒤 운영자가 고친 판은 다시 찍지 않는다.
 * 그 판은 운영자가 확인해야 하며, 그전까지 콘텐츠 배치는 factbook_unconfirmed 로 멈춘다.
 */
export interface FactbookSeedIo {
  load: typeof loadFactbook;
  save: typeof saveFactbook;
  confirm: typeof confirmFactbook;
}

const DEFAULT_IO: FactbookSeedIo = {
  load: loadFactbook,
  save: saveFactbook,
  confirm: confirmFactbook,
};

export async function seedOnboardingFactbook(
  brand: string,
  actorId: string,
  payload: FactbookPayload,
  io: FactbookSeedIo = DEFAULT_IO,
): Promise<string> {
  const existing = await io.load(brand);
  if (!existing.availability) return "저장소 미적용 — 건너뜀";
  const current = existing.factbook;
  if (factbookEntryCount(current.payload) === 0) {
    const saved = await io.save(brand, actorId, payload, current.version);
    await io.confirm(brand, actorId, saved.version);
    return `생성·확인 (${factbookEntryCount(payload)}개 항목)`;
  }
  if (current.confirmed_version !== null) return "이미 확인됨 — 건너뜀";
  // 지난 실행이 저장만 하고 죽은 경우만 마무리한다. 내용이 다르면 고객이 제출한 것이 아니므로 찍지 않는다.
  if (!isDeepStrictEqual(current.payload, payload)) return "제출 내용과 달라 확인하지 않음";
  await io.confirm(brand, actorId, current.version);
  return "저장된 제출 내용 확인 처리";
}
