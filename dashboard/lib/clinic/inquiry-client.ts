/**
 * 마스킹이 끝난 문의 글을 서버로 보낸다. 브라우저 전용 얇은 래퍼.
 *
 * 보내는 것은 JSON 문자열 하나뿐이다 — 파일 객체나 멀티파트 본문을 쓰지 않으므로 원본 파일은 이 호출로 나가지 않는다.
 * 본문 키는 masked / consent / consentVersion 세 개로 고정이다. 지운 열의 이름은 보내지 않는다(머리글 없는 파일은 값이 열 이름이 된다).
 */
import { INQUIRY_CONSENT_VERSION } from "./inquiry-mask";

export interface InquiryUploadInput {
  masked: string[];
}

export type InquiryUploadResult =
  | { ok: true; uploadId: string; rowCount: number }
  | { ok: false; error: string };

const inquiriesUrl = (brand: string) => `/api/brands/${encodeURIComponent(brand)}/inquiries`;

export async function sendInquiryUpload(
  brand: string,
  input: InquiryUploadInput,
  fetchImpl: typeof fetch = fetch,
): Promise<InquiryUploadResult> {
  const payload = JSON.stringify({
    masked: input.masked,
    consent: true,
    consentVersion: INQUIRY_CONSENT_VERSION,
  });
  try {
    const response = await fetchImpl(inquiriesUrl(brand), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    const body = (await response.json().catch(() => ({}))) as {
      uploadId?: string;
      rowCount?: number;
      error?: string;
    };
    if (!response.ok) return { ok: false, error: body.error ?? `http_${response.status}` };
    return { ok: true, uploadId: String(body.uploadId ?? ""), rowCount: Number(body.rowCount ?? 0) };
  } catch {
    return { ok: false, error: "network" };
  }
}

/** 병원에 문의 첨부가 켜져 있는가. 못 읽으면 꺼진 것으로 본다(칸을 숨긴다). */
export async function fetchInquiryEnabled(
  brand: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(inquiriesUrl(brand), { method: "GET" });
    if (!response.ok) return false;
    const body = (await response.json()) as { enabled?: unknown };
    return body.enabled === true;
  } catch {
    return false;
  }
}
