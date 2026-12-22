/** 병원 정보 변경 요청 계약. 클라이언트 컴포넌트도 쓰므로 서버 전용 import 금지. */
export const INFO_CHANGE_KIND = "info_change_request";
export const INFO_CHANGE_NOTE_MAX = 1000;
export const INFO_CHANGE_MAX_OPEN = 5;

export interface OpenInfoChangeRequest {
  id: string;
  note: string;
  createdAt: string;
}
