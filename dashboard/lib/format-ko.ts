/**
 * 결정적 한국어 날짜 포맷터.
 *
 * Intl.DateTimeFormat("ko-KR")은 서버(Node ICU)와 브라우저가 오전/오후 표기를
 * 다르게 렌더할 수 있어 SSR 하이드레이션 불일치를 일으킨다 ("PM 07:00" vs
 * "오후 07:00"). SSR 로 그려지는 화면의 날짜는 반드시 이 모듈을 쓴다.
 */

function toDate(value: string): Date | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function ampmHour(date: Date): { period: "오전" | "오후"; hour12: number } {
  const hours = date.getHours();
  const period = hours < 12 ? "오전" : "오후";
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return { period, hour12 };
}

/** "7월 6일" */
export function koMonthDay(value: string): string {
  const date = toDate(value);
  if (!date) return value;
  return `${date.getMonth() + 1}월 ${date.getDate()}일`;
}

/** "7월 20일 오후 7:00" */
export function koMonthDayTime(value: string): string {
  const date = toDate(value);
  if (!date) return value;
  const { period, hour12 } = ampmHour(date);
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${koMonthDay(value)} ${period} ${hour12}:${minutes}`;
}

/** "7월 27일 오후 7시" */
export function koMonthDayHour(value: string): string {
  const date = toDate(value);
  if (!date) return value;
  const { period, hour12 } = ampmHour(date);
  return `${koMonthDay(value)} ${period} ${hour12}시`;
}

/** "2026년 7월 26일" */
export function koFullDate(value: string): string {
  const date = toDate(value);
  if (!date) return value;
  return `${date.getFullYear()}년 ${date.getMonth() + 1}월 ${date.getDate()}일`;
}
