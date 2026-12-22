/**
 * 문의 파일 읽기와 마스킹 — 순수 함수. 브라우저에서만 돈다(서버는 결과 문자열만 받는다).
 *
 * 원본 파일은 서버·맥미니로 가지 않는다. 이 모듈이 하는 일:
 *   1) 파일을 읽어 표(머리글 + 행)로 만든다(csv/xlsx, UTF-8/EUC-KR).
 *   2) 이름·연락처 같은 열을 머리글로 지우고, 값이 연락처로 가득한 열도 지운다.
 *   3) 남은 글에서 전화·주민번호·이메일·카드 패턴을 가린다.
 *   4) 최근 문의 약 2,000건만 고른다.
 *
 * 자유 입력란에 적힌 이름은 다 잡지 못한다. 안전해졌다고 말하지 않는다 — INQUIRY_CONSENT_TEXT 참조.
 * Edge/Node/브라우저 어디서나 import 되도록 DOM·Node 전용 API 를 쓰지 않는다(File 은 구조적으로만 쓴다).
 */
import Papa from "papaparse";

export const MAX_ROWS = 2000;
export const MAX_ROW_CHARS = 1000;
const MAX_FILE_BYTES = 40 * 1024 * 1024;

/** 동의 문구 — 위탁 계약·민감정보·해외 전송 고지는 변호사 회신 뒤 확정한다(spec 9장). */
export const INQUIRY_CONSENT_TEXT =
  "문의 파일은 이 브라우저 안에서만 읽습니다. 이름·연락처 열을 지우고 전화번호·주민번호·이메일 모양의 글을 가린 " +
  "문장만 서버로 보내며, 원본 파일은 보내지 않습니다. 보낸 문장은 AI(해외 서비스 포함)로 주제를 요약하는 데에만 쓰고, " +
  "요약이 끝나면 지웁니다. 자동으로 가리기 때문에 글 속에 적힌 이름이 일부 남아 있을 수 있습니다. " +
  "위 내용을 확인했고 보내는 데 동의합니다.";

/** 동의 문구를 바꿀 때 함께 올린다. 서버가 동의 기록(consent_text_version)에 이 값을 남긴다. */
export const INQUIRY_CONSENT_VERSION = "2026-11-v1";

export type InquiryParseError = "encrypted" | "empty" | "unreadable" | "merged_header";

export const INQUIRY_PARSE_MESSAGES: Record<InquiryParseError, string> = {
  encrypted:
    "암호가 걸린 파일이라 읽을 수 없습니다. 암호를 풀어 다시 올리시거나, 파일 없이 그대로 진행하셔도 됩니다.",
  empty: "파일에 문의 내용이 없습니다. 다른 파일을 올리시거나, 파일 없이 그대로 진행하셔도 됩니다.",
  unreadable:
    "파일을 읽지 못했습니다. xlsx 또는 csv 파일인지 확인해 주세요. 파일 없이 그대로 진행하셔도 됩니다.",
  merged_header:
    "첫 줄에 셀이 합쳐져 있어 열을 구분할 수 없습니다. 첫 줄을 열 이름 한 줄로 고쳐 다시 올리시거나, 파일 없이 그대로 진행하셔도 됩니다.",
};

// ---------- 패턴 마스킹 ----------

const SEP = String.raw`[-.\s]?`;
const PATTERNS: Array<{ re: RegExp; token: string }> = [
  { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, token: "[이메일]" },
  // 주민등록번호: 6-7자리, 뒷자리를 별표로 가린 모양, 구분자 없는 13자리
  { re: /(?<!\d)\d{6}(?:\s*[-–—]\s*|\s+)[1-8][\d*●○Xx]{6}(?![\d*])/g, token: "[주민번호]" },
  { re: /(?<!\d)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[1-8]\d{6}(?!\d)/g, token: "[주민번호]" },
  // 카드번호: 4-4-4-3~4 또는 구분자 없는 16자리
  { re: /(?<!\d)\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{3,4}(?!\d)/g, token: "[카드번호]" },
  { re: /(?<!\d)\d{16}(?!\d)/g, token: "[카드번호]" },
  // 휴대전화: 010/011/016/017/018/019, +82 형식
  {
    re: new RegExp(String.raw`(?<!\d)(?:\+82${SEP}0?1[016789]|01[016789])${SEP}\d{3,4}${SEP}\d{4}(?!\d)`, "g"),
    token: "[전화번호]",
  },
  // 유선: 02, 031~064, 070, 050x — 마지막 묶음 앞에는 구분자가 있어야 한다
  {
    re: /(?<!\d)\(?0(?:2|[3-6][1-5]|70|50\d?)\)?[-.\s]?\s?\d{3,4}[-.\s]\d{4}(?!\d)/g,
    token: "[전화번호]",
  },
  // 대표번호(1588-1234)와 국번 없이 적힌 번호(123-4567)
  { re: /(?<!\d)1[5-8]\d{2}[-.\s]\d{4}(?!\d)/g, token: "[전화번호]" },
  { re: /(?<![\d-])\d{3,4}-\d{4}(?![\d-])/g, token: "[전화번호]" },
  // 남은 8자리 이상 숫자(차트번호·등록번호 등)
  { re: /(?<!\d)\d{8,}(?!\d)/g, token: "[번호]" },
];

/** 글 속 전화·주민번호·이메일·카드 모양을 가린다. 가린 횟수도 돌려준다. */
export function maskPatterns(input: string): { text: string; count: number } {
  let text = input;
  let count = 0;
  for (const { re, token } of PATTERNS) {
    text = text.replace(re, () => {
      count += 1;
      return token;
    });
  }
  return { text, count };
}

/** 값 하나에 연락처 모양이 들어 있는가(열 전체 판정용). */
function hasPersonalPattern(value: string): boolean {
  return maskPatterns(value).count > 0;
}

// ---------- 머리글 판정 ----------

const compact = (value: string) => value.toLowerCase().replace(/[\s_\-()[\]/·.:,]+/g, "");

/** 항상 지우는 열(이름·연락처·식별자). */
const STRONG_PII_KO = [
  "이름", "성명", "성함", "환자명", "고객명", "보호자명", "환자이름", "고객이름", "연락처", "전화", "휴대", "핸드폰",
  "주민", "생년", "생일", "주소", "이메일", "메일", "차트", "계좌", "카드", "아이디", "닉네임", "여권", "면허",
  "등록번호", "환자번호", "고객번호", "회원번호",
];
/** 사람을 가리키는 낱말 — 머리글에 문의 낱말이 같이 있어도(문의자) 지운다. */
const PERSON_KO = [
  "문의자", "질문자", "요청자", "상담자", "작성자", "예약자", "수진자", "내원자", "방문자", "의뢰인", "담당자",
  "신청자", "접수자", "고객", "회원", "본인", "닉네임",
];
const PERSON_EN = new Set([
  "name", "names", "phone", "mobile", "cell", "tel", "telephone", "email", "mail", "address", "birth", "birthday",
  "dob", "ssn", "rrn", "chart", "id", "uid", "passport", "account", "card", "contact", "user", "username", "sender",
  "author", "writer", "customer", "member", "nickname", "nick", "applicant", "patient", "guardian", "parent",
]);
/** 문의 머리글이 같이 있으면 남기는 약한 신호(예: "환자 증상"). */
const WEAK_PII_KO = ["환자", "보호자"];

const INQUIRY_KO = ["문의", "내용", "상담", "메모", "증상", "제목", "질문", "요청", "사유", "후기", "의견", "비고"];
const INQUIRY_EN = new Set([
  "inquiry", "enquiry", "question", "message", "msg", "content", "memo", "note", "notes", "symptom", "symptoms",
  "title", "subject", "comment", "comments", "request", "consult", "consultation", "text", "body", "description", "desc",
]);

const DATE_KO = ["일시", "일자", "날짜", "등록일", "접수일", "문의일", "작성일", "상담일", "시간", "방문일"];
const DATE_EN = new Set(["date", "time", "created", "timestamp", "datetime", "regdate"]);

/** snake_case·kebab-case·camelCase 를 낱말로 쪼갠다. */
function enTokens(header: string): string[] {
  return header
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchesKo(header: string, words: string[]): boolean {
  const key = compact(header);
  return words.some((word) => key.includes(word));
}
const hasEn = (header: string, set: Set<string>) => enTokens(header).some((t) => set.has(t));

function isInquiryHeader(header: string): boolean {
  return matchesKo(header, INQUIRY_KO) || hasEn(header, INQUIRY_EN);
}
function isPersonHeader(header: string): boolean {
  return matchesKo(header, STRONG_PII_KO) || matchesKo(header, PERSON_KO) || hasEn(header, PERSON_EN);
}
function isWeakPiiHeader(header: string): boolean {
  return matchesKo(header, WEAK_PII_KO);
}
function isDateHeader(header: string): boolean {
  return matchesKo(header, DATE_KO) || hasEn(header, DATE_EN);
}

/** 값이 대체로 사람 이름(한글 2~4자, 띄어쓰기 없음)이나 아이디(영숫자 한 덩어리)로 보이는가. */
function looksLikeNamesOrIds(values: string[]): boolean {
  if (values.length < 3) return false;
  return share(values, (v) => !/\s/.test(v) && (/^[가-힣]{2,4}$/.test(v) || /^[A-Za-z0-9_.@-]{3,24}$/.test(v))) >= 0.6;
}

// ---------- 날짜 ----------

/** 날짜로 읽히면 ms, 아니면 null. 엑셀 일련번호는 날짜 머리글 열에서만 쓴다. */
export function parseDateValue(raw: string, allowSerial = false): number | null {
  const value = raw.trim();
  if (!value) return null;
  if (allowSerial && /^\d{5}(\.\d+)?$/.test(value)) {
    const serial = Number(value);
    if (serial > 20000 && serial < 80000) return Date.UTC(1899, 11, 30) + Math.round(serial * 86400000);
  }
  let m = value.match(/^(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0", s = "0"] = m;
    const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return Number.isFinite(t) && Number(mo) >= 1 && Number(mo) <= 12 ? t : null;
  }
  m = value.match(/^(\d{2})[-./](\d{1,2})[-./](\d{1,2})$/);
  if (m) return Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m && Number(m[2]) <= 12 && Number(m[3]) <= 31) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return null;
}

// ---------- 열 분류와 마스킹 ----------

export interface MaskOptions {
  maxRows?: number;
  /** 문의 열을 못 찾았을 때 담당자가 직접 고른 열(candidates 의 index). 고르기 전에는 아무것도 보내지 않는다. */
  pickColumn?: number;
}

export interface PickCandidate {
  index: number;
  name: string;
  /** 패턴을 가린 예시 값 몇 개(화면 표시용). */
  samples: string[];
}

export interface MaskResult {
  /** 전송할 문장. 최신 문의부터. 열은 " / " 로 이어 붙이고 1,000자로 자른다. */
  masked: string[];
  /** 화면에만 보여 준다 — 서버로 보내지 않는다(머리글 없는 파일은 값이 열 이름이 될 수 있다). */
  removedColumns: string[];
  keptColumns: string[];
  /** 문의 글이 아니라서 보내지 않는 열(숫자·날짜·문의 열이 따로 있을 때의 짧은 분류 열). */
  droppedColumns: string[];
  dateColumn: string | null;
  /** date: 날짜 열 기준 최신순, tail: 날짜 열이 없어 마지막 행부터. */
  newestBy: "date" | "tail";
  totalRows: number;
  /** 패턴으로 가린 횟수. */
  maskedCount: number;
  /** 문의 열을 자동으로 못 찾았다 — candidates 중 하나를 골라야 보낼 수 있다(기본은 아무것도 안 보냄). */
  needsPick: boolean;
  candidates: PickCandidate[];
}

const columnName = (headers: string[], i: number) => headers[i]?.trim() || `열 ${i + 1}`;

function isNumeric(value: string): boolean {
  return /^[\d,.\-+\s%원]+$/.test(value);
}

function share<T>(items: T[], test: (item: T) => boolean): number {
  return items.length === 0 ? 0 : items.filter(test).length / items.length;
}

export function maskRows(rows: string[][], headers: string[], options: MaskOptions = {}): MaskResult {
  const maxRows = Math.max(1, options.maxRows ?? MAX_ROWS);
  let width = headers.length;
  for (const row of rows) if (row.length > width) width = row.length; // 큰 배열에 spread 를 쓰지 않는다
  const cell = (row: string[], i: number) => (row[i] ?? "").toString();
  const column = (i: number) => {
    const out: string[] = [];
    for (const row of rows) {
      const v = cell(row, i).trim();
      if (v) out.push(v);
    }
    return out;
  };

  const removed: number[] = [];
  const dropped: number[] = [];
  const candidates: number[] = [];
  let dateIndex = -1;

  for (let i = 0; i < width; i++) {
    const header = headers[i] ?? "";
    const values = column(i);
    if (values.length === 0 && !header.trim()) continue; // 완전히 빈 열
    // 1) 머리글이 사람·연락처·식별자를 가리키면 문의 낱말이 섞여 있어도(문의자) 지운다.
    if (isPersonHeader(header)) {
      removed.push(i);
      continue;
    }
    const sample = values.slice(0, 200);
    // 2) 값이 연락처로 가득하면 머리글과 상관없이 지운다.
    if (sample.length >= 3 && share(sample, hasPersonalPattern) >= 0.5) {
      removed.push(i);
      continue;
    }
    const weak = isWeakPiiHeader(header);
    if (weak && !isInquiryHeader(header)) {
      removed.push(i);
      continue;
    }
    const headerDate = isDateHeader(header);
    const valueDate = share(sample, (v) => parseDateValue(v, headerDate) !== null) >= 0.7 && sample.length > 0;
    if (headerDate || valueDate) {
      if (dateIndex < 0) dateIndex = i;
      dropped.push(i);
      continue;
    }
    if (sample.length > 0 && share(sample, isNumeric) >= 0.8) {
      dropped.push(i);
      continue;
    }
    // 3) 값이 대체로 이름·아이디 모양이면 머리글이 "문의내용"이어도 지운다.
    if (looksLikeNamesOrIds(sample)) {
      removed.push(i);
      continue;
    }
    candidates.push(i);
  }

  const names = (list: number[]) => [...list].sort((a, b) => a - b).map((i) => columnName(headers, i));
  const inquiryColumns = candidates.filter((i) => isInquiryHeader(headers[i] ?? ""));
  const picked =
    inquiryColumns.length === 0 && options.pickColumn !== undefined && candidates.includes(options.pickColumn)
      ? [options.pickColumn]
      : [];
  const kept = inquiryColumns.length > 0 ? inquiryColumns : picked;
  const needsPick = kept.length === 0;
  for (const i of candidates) if (!kept.includes(i)) dropped.push(i);

  const base = {
    removedColumns: names(removed),
    keptColumns: names(kept),
    droppedColumns: needsPick ? [] : names(dropped),
    totalRows: rows.length,
    needsPick,
    candidates: needsPick
      ? candidates.map((i) => ({
          index: i,
          name: columnName(headers, i),
          samples: column(i).slice(0, 3).map((v) => maskPatterns(v.replace(/\s+/g, " ")).text.slice(0, 60)),
        }))
      : [],
  };
  if (needsPick) {
    return { ...base, masked: [], dateColumn: null, newestBy: "tail", maskedCount: 0 };
  }

  // 최근 maxRows 건 고르기 — 결과는 항상 최신 문의부터
  const indexed = rows.map((row, position) => ({ row, position }));
  const dateAllowsSerial = dateIndex >= 0 && isDateHeader(headers[dateIndex] ?? "");
  let selected: typeof indexed;
  let newestBy: MaskResult["newestBy"] = "tail";
  if (dateIndex >= 0) {
    newestBy = "date";
    const stamp = (row: string[]) => parseDateValue(cell(row, dateIndex), dateAllowsSerial);
    selected = indexed.sort((a, b) => {
      const ta = stamp(a.row);
      const tb = stamp(b.row);
      if (ta === null && tb === null) return b.position - a.position;
      if (ta === null) return 1; // 날짜를 못 읽은 행은 가장 오래된 것으로 본다
      if (tb === null) return -1;
      return tb - ta || b.position - a.position;
    });
  } else {
    selected = indexed.reverse();
  }

  let maskedCount = 0;
  const masked: string[] = [];
  for (const { row } of selected) {
    if (masked.length >= maxRows) break;
    const joined = kept
      .map((i) => cell(row, i).replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" / ");
    if (!joined) continue;
    const result = maskPatterns(joined);
    maskedCount += result.count;
    const text = result.text.slice(0, MAX_ROW_CHARS).trim();
    if (text) masked.push(text);
  }

  return { ...base, masked, dateColumn: dateIndex >= 0 ? columnName(headers, dateIndex) : null, newestBy, maskedCount };
}

// ---------- 파일 읽기 ----------

export interface ParsedInquiryTable {
  headers: string[];
  rows: string[][];
}

/** File 처럼 생긴 것이면 된다(시험에서 Node 의 File 을 그대로 쓴다). */
interface FileLike {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const startsWith = (bytes: Uint8Array, magic: number[]) => magic.every((b, i) => bytes[i] === b);
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** OLE 컨테이너 안에 EncryptedPackage(UTF-16) 스트림 이름이 있으면 암호가 걸린 xlsx 다. */
function hasEncryptedPackage(bytes: Uint8Array): boolean {
  const name = "EncryptedPackage";
  outer: for (let i = 0; i + name.length * 2 <= bytes.length; i++) {
    if (bytes[i] !== 0x45) continue; // 'E'
    for (let j = 0; j < name.length; j++) {
      if (bytes[i + j * 2] !== name.charCodeAt(j) || bytes[i + j * 2 + 1] !== 0) continue outer;
    }
    return true;
  }
  return false;
}

/** UTF-8 을 엄격하게 먼저 시도하고, 깨지면 EUC-KR(CP949) 로 읽는다. */
export function decodeText(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("euc-kr").decode(bytes);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

type RawCell = string | number | boolean | Date | null | undefined;

function cellToString(value: RawCell): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  return String(value);
}

function toTable(raw: string[][]): ParsedInquiryTable | { error: InquiryParseError } {
  const nonEmpty = raw.filter((row) => row.some((v) => v.trim() !== ""));
  if (nonEmpty.length < 2) return { error: "empty" };
  const [headerRow, ...data] = nonEmpty;
  // 첫 줄에 전화번호·이메일 같은 값이 있으면 머리글 없는 파일이다 — 첫 줄도 데이터로 쓰고 열 이름은 번호로 둔다.
  if (headerRow.some((v) => hasPersonalPattern(v))) {
    return { headers: headerRow.map((_, i) => `열 ${i + 1}`), rows: nonEmpty };
  }
  const headers = headerRow.map((v) => v.trim());
  if (hasMergedHeader(headers, data)) return { error: "merged_header" };
  return { headers, rows: data };
}

/** 머리글 칸이 비었는데 아래 행들은 그 칸을 채우고 있으면, 합쳐진 머리글(또는 제목 줄)이다. */
function hasMergedHeader(headers: string[], data: string[][]): boolean {
  const sample = data.slice(0, 50);
  if (sample.length === 0) return false;
  const width = Math.max(headers.length, ...sample.map((row) => row.length)); // 최대 50행
  for (let i = 0; i < width; i++) {
    if ((headers[i] ?? "").trim() !== "") continue;
    const filled = sample.filter((row) => (row[i] ?? "").trim() !== "").length;
    if (filled / sample.length >= 0.3) return true;
  }
  return false;
}

export async function parseInquiryFile(
  file: FileLike,
): Promise<ParsedInquiryTable | { error: InquiryParseError }> {
  if (file.size === 0) return { error: "empty" };
  if (file.size > MAX_FILE_BYTES) return { error: "unreadable" };
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { error: "unreadable" };
  }
  const bytes = new Uint8Array(buffer);

  if (startsWith(bytes, OLE_MAGIC)) {
    return { error: hasEncryptedPackage(bytes) ? "encrypted" : "unreadable" };
  }

  let raw: string[][];
  if (startsWith(bytes, ZIP_MAGIC)) {
    try {
      const { readSheet } = await import("read-excel-file/browser");
      const sheet = (await readSheet(buffer)) as RawCell[][];
      raw = sheet.map((row) => row.map(cellToString));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      return { error: code === "NO_DATA" ? "empty" : "unreadable" };
    }
  } else {
    try {
      const parsed = Papa.parse<string[]>(decodeText(bytes), { skipEmptyLines: "greedy" });
      raw = parsed.data.map((row) => row.map((v) => String(v ?? "")));
    } catch {
      return { error: "unreadable" };
    }
  }
  return toTable(raw);
}
