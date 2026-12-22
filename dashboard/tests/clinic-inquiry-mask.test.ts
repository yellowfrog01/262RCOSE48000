import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { canUseBrandCapability } from "../lib/access";
import type { Session } from "../lib/auth";
import {
  INQUIRY_CONSENT_TEXT,
  INQUIRY_CONSENT_VERSION,
  INQUIRY_PARSE_MESSAGES,
  maskPatterns,
  maskRows,
  parseInquiryFile,
} from "../lib/clinic/inquiry-mask";
import { sendInquiryUpload } from "../lib/clinic/inquiry-client";
import { handleInquiryUpload, inquiryEnabled } from "../lib/clinic/inquiry-upload";
import { createFakeSupabase } from "./fixtures/fake-supabase";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

// 모든 값은 지어낸 것이다. 실제 사람·번호가 아니다.
const csvFile = (text: string, name = "inquiries.csv") => new File([text], name, { type: "text/csv" });

// ---------- 열 제거 ----------

test("removes name and phone columns by header", () => {
  const headers = ["이름", "연락처", "생년월일", "주소", "이메일", "문의내용", "접수일"];
  const rows = [
    ["가상일", "010-0000-1111", "900101", "가상시 가상구 1", "a@example.test", "주차가 되나요", "2026-10-01"],
    ["가상이", "010-0000-2222", "910202", "가상시 가상구 2", "b@example.test", "야간 진료 하나요", "2026-10-02"],
  ];
  const result = maskRows(rows, headers);
  assert.deepEqual(result.removedColumns, ["이름", "연락처", "생년월일", "주소", "이메일"]);
  assert.deepEqual(result.keptColumns, ["문의내용"]);
  assert.equal(result.dateColumn, "접수일");
  const joined = result.masked.join("\n");
  for (const secret of ["가상일", "가상이", "0000", "900101", "가상시", "example.test"]) {
    assert.ok(!joined.includes(secret), `${secret} must not survive`);
  }
  assert.equal(result.masked.length, 2);
});

test("english headers and patient/guardian words are detected, but an inquiry header wins over 환자/보호자 only", () => {
  const headers = ["Patient Name", "Phone", "Chart No", "Guardian", "환자 증상", "고객 문의", "ID"];
  const rows = [["x", "y", "z", "w", "열이 나요", "예약 변경", "u1"]];
  const result = maskRows(rows, headers);
  assert.deepEqual(
    result.removedColumns.sort(),
    ["Chart No", "Guardian", "ID", "Patient Name", "Phone", "고객 문의"].sort(),
  );
  assert.deepEqual(result.keptColumns, ["환자 증상"]);
});

test("when no inquiry-like header exists nothing is sent until the clinic picks one text column", () => {
  const headers = ["성명", "진료과", "방문횟수", "기타사항"];
  const rows = [
    ["가상일", "내과", "3", "수액 맞고 싶어요"],
    ["가상이", "피부과", "10", "주차 문의드려요"],
    ["가상삼", "내과", "1", "야간 가능한지 궁금해요"],
  ];
  const result = maskRows(rows, headers);
  assert.equal(result.needsPick, true);
  assert.deepEqual(result.masked, []);
  assert.deepEqual(result.removedColumns, ["성명", "진료과"]); // 진료과는 값이 이름처럼 짧아 안전 쪽으로 뺀다
  assert.deepEqual(result.candidates.map((c) => c.name), ["기타사항"]);
  assert.ok(result.candidates[0].samples[0].includes("수액"));
  const picked = maskRows(rows, headers, { pickColumn: result.candidates[0].index });
  assert.equal(picked.needsPick, false);
  assert.deepEqual(picked.keptColumns, ["기타사항"]);
  assert.equal(picked.masked.length, 3);
  assert.ok(picked.masked.every((m) => !m.includes("가상")));
  // 후보가 아닌 열(이름 열)은 골라도 받아들이지 않는다.
  assert.equal(maskRows(rows, headers, { pickColumn: 0 }).needsPick, true);
});

test("person-noun headers are removed even when they contain an inquiry word", () => {
  for (const person of ["문의자", "질문자", "요청자", "상담자", "작성자", "예약자", "수진자", "내원자", "방문자", "의뢰인", "담당자", "고객", "회원", "닉네임", "ID", "문의자 이름"]) {
    const result = maskRows(
      [["가상일", "주차 되나요 지금"], ["가상이", "야간 진료 하나요"], ["가상삼", "예약 변경하고 싶어요"]],
      [person, "문의내용"],
    );
    assert.deepEqual(result.removedColumns, [person], person);
    assert.ok(!result.masked.join("").includes("가상"), person);
    assert.equal(result.masked.length, 3, person);
  }
});

test("english, snake_case and camelCase headers are understood", () => {
  const rows = [
    ["가상일", "010-0000-1111", "주차 되나요 지금"],
    ["가상이", "010-0000-2222", "야간 진료 하나요"],
    ["가상삼", "010-0000-3333", "예약 변경하고 싶어요"],
  ];
  for (const headers of [
    ["customer_name", "phone_number", "inquiry_text"],
    ["customerName", "phoneNumber", "inquiryText"],
    ["Sender-Name", "contact", "message_body"],
    ["user", "Contact Info", "Description"],
  ]) {
    const result = maskRows(rows, headers);
    assert.equal(result.needsPick, false, headers.join());
    assert.deepEqual(result.keptColumns, [headers[2]], headers.join());
    assert.deepEqual(result.removedColumns.sort(), [headers[0], headers[1]].sort(), headers.join());
    assert.ok(!result.masked.join("").includes("가상"), headers.join());
  }
});

test("a header that lies: a column holding names is dropped by its values", () => {
  const rows = [
    ["가상일", "주차 되나요 지금"],
    ["가상이", "야간 진료 하나요"],
    ["가상삼", "예약 변경하고 싶어요"],
    ["가상사", "대기 시간이 긴가요"],
  ];
  const result = maskRows(rows, ["문의내용", "메모"]);
  assert.deepEqual(result.removedColumns, ["문의내용"]);
  assert.deepEqual(result.keptColumns, ["메모"]);
  assert.ok(!result.masked.join("").includes("가상"));
  // 아이디 모양 값도 같다.
  const ids = maskRows([["user001", "주차 되나요 지금"], ["user002", "야간 진료 하나요"], ["abc9999", "예약 변경해요 오늘"]], ["문의내용", "메모"]);
  assert.deepEqual(ids.removedColumns, ["문의내용"]);
});

test("a headerless file is detected, its first row is data, and nothing is sent by default", async () => {
  const parsed = await parseInquiryFile(
    csvFile("가상일,010-0000-1111,주차 되나요 지금\n가상이,010-0000-2222,야간 진료 하나요\n가상삼,010-0000-3333,예약 변경하고 싶어요\n"),
  );
  assert.ok(!("error" in parsed));
  if ("error" in parsed) return;
  assert.deepEqual(parsed.headers, ["열 1", "열 2", "열 3"]);
  assert.equal(parsed.rows.length, 3);
  const result = maskRows(parsed.rows, parsed.headers);
  assert.equal(result.needsPick, true);
  assert.deepEqual(result.masked, []);
  assert.deepEqual(result.removedColumns, ["열 1", "열 2"]);
  assert.deepEqual(result.candidates.map((c) => c.name), ["열 3"]);
  const picked = maskRows(parsed.rows, parsed.headers, { pickColumn: 2 });
  assert.equal(picked.masked.length, 3);
  assert.ok(!picked.masked.join("").includes("가상"));
});

test("a column full of phone numbers is removed even when its header looks harmless", () => {
  const headers = ["메모", "문의내용"];
  const rows = [
    ["010-0000-1111", "주차 되나요 지금"],
    ["010-0000-2222", "예약 변경하고 싶어요"],
    ["010-0000-3333", "야간 진료 하나요"],
  ];
  const result = maskRows(rows, headers);
  assert.deepEqual(result.removedColumns, ["메모"]);
  assert.ok(!result.masked.join("").includes("0000"));
});

// ---------- 본문 패턴 마스킹 ----------

test("masks phone and resident numbers in free text", () => {
  const cases: Array<[string, string]> = [
    ["제 번호는 010-1234-5678 입니다", "010-1234-5678"],
    ["01012345678로 연락주세요", "01012345678"],
    ["010 1234 5678", "1234 5678"],
    ["+82 10-1234-5678", "1234-5678"],
    ["(02) 123-4567", "123-4567"],
    ["02-1234-5678", "1234-5678"],
    ["주민번호 900101-1234567 입니다", "1234567"],
    ["900101-1******", "900101"],
    ["9001011234567", "9001011234567"],
    ["메일 someone@example.test 로", "someone@example.test"],
    ["카드 1234-5678-9012-3456", "9012"],
    ["차트번호 12345678 이에요", "12345678"],
    ["주민번호 900101 1234567 입니다", "1234567"],
    ["900101 - 1234567", "1234567"],
  ];
  for (const [input, secret] of cases) {
    const { text, count } = maskPatterns(input);
    assert.ok(!text.includes(secret), `${input} -> ${text}`);
    assert.ok(count >= 1, input);
  }
  const plain = maskPatterns("야간 진료는 오후 9시까지, 2026-10-05 에 예약했어요. 진료비 15,000원");
  assert.equal(plain.count, 0);
  assert.equal(plain.text, "야간 진료는 오후 9시까지, 2026-10-05 에 예약했어요. 진료비 15,000원");
});

test("rows longer than 1000 characters are truncated client side", () => {
  const result = maskRows([["가".repeat(1500)]], ["문의내용"]);
  assert.equal(result.masked[0].length, 1000);
});

// ---------- 최근 2000건 ----------

function dated(n: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    out.push([d, `문의 ${i}`]);
  }
  return out.reverse().sort((a, b) => ((a[1].length + a[1].charCodeAt(3)) % 7) - ((b[1].length + b[1].charCodeAt(3)) % 7));
}

test("keeps newest 2000 rows by date column", () => {
  const rows = dated(2500);
  const result = maskRows(rows, ["접수일", "문의내용"]);
  assert.equal(result.masked.length, 2000);
  assert.equal(result.newestBy, "date");
  assert.equal(result.totalRows, 2500);
  assert.ok(result.masked.includes("문의 2499"));
  assert.ok(!result.masked.includes("문의 0"));
  assert.ok(!result.masked.includes("문의 499"));
  assert.ok(result.masked.includes("문의 500"));
});

test("without a date column the last 2000 rows are used and the result says so", () => {
  const rows = Array.from({ length: 2300 }, (_, i) => [`문의 ${i}`]);
  const result = maskRows(rows, ["문의내용"]);
  assert.equal(result.masked.length, 2000);
  assert.equal(result.masked[0], "문의 2299"); // 최신부터
  assert.equal(result.newestBy, "tail");
  assert.equal(result.dateColumn, null);
  assert.ok(result.masked.includes("문의 2299"));
  assert.ok(!result.masked.includes("문의 299"));
  assert.ok(result.masked.includes("문의 300"));
});

test("maxRows is configurable and empty rows do not count", () => {
  const rows = [["a 문의"], [""], ["b 문의"], ["c 문의"]];
  const result = maskRows(rows, ["문의"], { maxRows: 2 });
  assert.deepEqual(result.masked, ["c 문의", "b 문의"]); // 항상 최신부터
});

// ---------- 파일 읽기 ----------

function xlsxBytes(rows: string[][]): Uint8Array {
  const cell = (v: string, r: number, c: number) => {
    const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
    return v === "" ? "" : `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
  };
  const sheetRows = rows
    .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join("")}</row>`)
    .join("");
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
    ),
  };
  return zipSync(files);
}
const xlsxFile = (rows: string[][], name = "inquiries.xlsx") =>
  new File([xlsxBytes(rows) as BlobPart], name);

test("xlsx is read in the same module the browser uses (browser entry runs in Node)", async () => {
  const parsed = await parseInquiryFile(
    xlsxFile([
      ["이름", "문의내용"],
      ["가상일", "주차 가능한가요"],
    ]),
  );
  assert.ok(!("error" in parsed));
  if ("error" in parsed) return;
  assert.deepEqual(parsed.headers, ["이름", "문의내용"]);
  assert.deepEqual(parsed.rows, [["가상일", "주차 가능한가요"]]);
});

test("merged header, encrypted xlsx, empty file report reason", async () => {
  // 합쳐진 머리글: 첫 줄은 제목 한 칸뿐이고 아래 줄에는 더 많은 열이 있다.
  const merged = await parseInquiryFile(
    csvFile("병원 문의 현황,,\n이름,전화,문의내용\n가상일,010-0000-1111,주차\n가상이,010-0000-2222,예약\n"),
  );
  assert.deepEqual(merged, { error: "merged_header" });
  const mergedXlsx = await parseInquiryFile(
    xlsxFile([
      ["문의 현황", "", ""],
      ["이름", "전화", "문의내용"],
      ["가상일", "010-0000-1111", "주차"],
    ]),
  );
  assert.deepEqual(mergedXlsx, { error: "merged_header" });

  // 암호가 걸린 xlsx 는 OLE 컨테이너 안에 EncryptedPackage 스트림이 있다.
  const ole = new Uint8Array(2048);
  ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const name = "EncryptedPackage";
  for (let i = 0; i < name.length; i++) ole[1024 + i * 2] = name.charCodeAt(i);
  assert.deepEqual(await parseInquiryFile(new File([ole as BlobPart], "locked.xlsx")), { error: "encrypted" });

  // 암호 없는 옛 .xls 는 읽지 못한다.
  const legacy = new Uint8Array(2048);
  legacy.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  assert.deepEqual(await parseInquiryFile(new File([legacy as BlobPart], "old.xls")), { error: "unreadable" });

  assert.deepEqual(await parseInquiryFile(new File([], "empty.csv")), { error: "empty" });
  assert.deepEqual(await parseInquiryFile(csvFile("이름,문의내용\n")), { error: "empty" });
  assert.deepEqual(await parseInquiryFile(csvFile("\n\n  \n")), { error: "empty" });
  assert.deepEqual(await parseInquiryFile(new File([strToU8("PK\u0003\u0004 broken") as BlobPart], "bad.xlsx")), {
    error: "unreadable",
  });
});

test("every parse failure has a Korean message that says the clinic can go on without the file", () => {
  for (const key of ["encrypted", "empty", "unreadable", "merged_header"] as const) {
    const message = INQUIRY_PARSE_MESSAGES[key];
    assert.match(message, /[가-힣]/);
    assert.match(message, /파일 없이/, key);
  }
});

test("EUC-KR CSV is decoded", async () => {
  // "이름,전화,문의내용\r\n홍길동,010-1234-5678,주차 가능한가요\r\n" 를 EUC-KR 로 인코딩한 바이트.
  const hex =
    "c0ccb8a72cc0fcc8ad2cb9aec0c7b3bbbfeb0d0ac8abb1e6b5bf2c3031302d313233342d353637382cc1d6c2f720b0a1b4c9c7d1b0a1bfe40d0a";
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
  const parsed = await parseInquiryFile(new File([bytes as BlobPart], "euckr.csv"));
  assert.ok(!("error" in parsed));
  if ("error" in parsed) return;
  assert.deepEqual(parsed.headers, ["이름", "전화", "문의내용"]);
  assert.equal(parsed.rows[0][2], "주차 가능한가요");
});

test("UTF-8 CSV with a BOM is read and quoted newlines stay inside the cell", async () => {
  const parsed = await parseInquiryFile(csvFile('﻿이름,문의내용\n가상일,"첫 줄\n둘째 줄"\n'));
  assert.ok(!("error" in parsed));
  if ("error" in parsed) return;
  assert.deepEqual(parsed.headers, ["이름", "문의내용"]);
  assert.equal(parsed.rows[0][1], "첫 줄\n둘째 줄");
});

// ---------- 전송 본문 ----------

test("upload body contains no removed column values", async () => {
  const parsed = await parseInquiryFile(
    csvFile(
      "이름,연락처,주민번호,문의내용\n가상일,010-0000-1111,900101-1234567,주차 되나요 010-0000-9999\n가상이,010-0000-2222,910202-2345678,야간 진료\n",
    ),
  );
  assert.ok(!("error" in parsed));
  if ("error" in parsed) return;
  const result = maskRows(parsed.rows, parsed.headers);
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ ok: true, uploadId: "u1", rowCount: result.masked.length }), {
      status: 202,
    });
  }) as unknown as typeof fetch;
  const sent = await sendInquiryUpload(
    "c_11111111",
    { masked: result.masked },
    fakeFetch,
  );
  assert.deepEqual(sent, { ok: true, uploadId: "u1", rowCount: 2 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/api/brands/c_11111111/inquiries");
  const body = seen[0].init.body;
  assert.equal(typeof body, "string");
  assert.ok(!(body instanceof FormData));
  const text = body as string;
  for (const secret of ["가상일", "가상이", "0000", "900101", "910202", "1234567"]) {
    assert.ok(!text.includes(secret), `${secret} must not be in the upload body`);
  }
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["consent", "consentVersion", "masked"]);
  assert.equal(JSON.parse(text).consentVersion, INQUIRY_CONSENT_VERSION);
  assert.ok(!text.includes("이름") && !text.includes("연락처"), "removed column names are not sent");
  assert.equal(JSON.parse(text).consent, true);
});

test("the upload component never posts the File object", () => {
  const component = readFileSync("components/onboarding/InquiryUpload.tsx", "utf8");
  const client = readFileSync("lib/clinic/inquiry-client.ts", "utf8");
  for (const [name, src] of [["component", component], ["client", client]] as const) {
    assert.doesNotMatch(src, /FormData/, `${name}: FormData`);
    assert.doesNotMatch(src, /body:\s*file\b/, `${name}: file as body`);
    assert.doesNotMatch(src, /\.append\(/, `${name}: append`);
  }
  assert.match(component, /parseInquiryFile\(/);
  assert.match(component, /sendInquiryUpload\(/);
  assert.match(component, /INQUIRY_CONSENT_TEXT/);
  assert.ok(INQUIRY_CONSENT_TEXT.length > 40);
  assert.match(INQUIRY_CONSENT_TEXT, /완벽|일부|남아/); // 위험을 없앤 것처럼 쓰지 않는다
  // 병원 설정을 먼저 확인하고, 꺼져 있으면 아무것도 그리지 않는다.
  assert.match(component, /enabled/);
  assert.match(component, /return null/);
  // 폼 제출을 막지 않는다 — 이 컴포넌트는 폼의 제출 버튼 상태를 건드리지 않는다.
  const form = readFileSync("components/onboarding/OnboardingForm.tsx", "utf8");
  assert.match(form, /<InquiryUpload brand=\{brand\}/);
});

// ---------- 라우트 ----------

const customer: Session = { sub: "acct-1", email: "c@x.example", brand: "c_11111111", admin: false, brands: [] };

function rows(n: number, text = "주차 문의"): string[] {
  return Array.from({ length: n }, (_, i) => `${text} ${i}`);
}
function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/brands/c_11111111/inquiries", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
function world(enabled: boolean, extra: Record<string, Array<Record<string, unknown>>> = {}) {
  return createFakeSupabase({
    brand_ops: [{ brand_slug: "c_11111111", inquiry_enabled: enabled }],
    inquiry_uploads: [],
    ops_requests: [],
    ...extra,
  });
}
const good = { masked: rows(3), consent: true, consentVersion: INQUIRY_CONSENT_VERSION };

test("api rejects clinics without inquiry_enabled", async () => {
  const fake = world(false);
  const res = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "inquiry_disabled" });
  assert.equal(fake.tables.inquiry_uploads.length, 0);
  assert.equal(fake.tables.ops_requests.length, 0);
  // 행이 아예 없는 병원도 꺼진 것으로 본다.
  const none = createFakeSupabase({ brand_ops: [], inquiry_uploads: [], ops_requests: [] });
  assert.equal(await inquiryEnabled(none.client, "c_11111111"), false);
  assert.equal(await inquiryEnabled(fake.client, "c_11111111"), false);
  assert.equal(await inquiryEnabled(world(true).client, "c_11111111"), true);
});

test("api rejects missing consent", async () => {
  for (const consent of [undefined, false, "true", 1, null]) {
    const fake = world(true);
    const body: Record<string, unknown> = { masked: rows(2), consentVersion: INQUIRY_CONSENT_VERSION };
    if (consent !== undefined) body.consent = consent;
    const res = await handleInquiryUpload(post(body), "c_11111111", { db: fake.client, session: customer });
    assert.equal(res.status, 400, String(consent));
    assert.deepEqual(await res.json(), { error: "consent_required" });
    assert.equal(fake.tables.inquiry_uploads.length, 0);
  }
});

test("api stores only masked rows, records consent, and queues a request that holds only the upload id", async () => {
  const fake = world(true);
  const res = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 202);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.equal(out.rowCount, 3);
  const [upload] = fake.tables.inquiry_uploads;
  assert.equal(upload.brand_slug, "c_11111111");
  assert.equal(upload.consented_by, "acct-1");
  assert.ok(upload.consented_at);
  assert.equal(upload.status, "pending");
  assert.equal(upload.row_count, 3);
  assert.deepEqual(upload.masked_rows, good.masked);
  const [request] = fake.tables.ops_requests;
  assert.equal(request.kind, "process_inquiries");
  assert.equal(request.brand_slug, "c_11111111");
  assert.deepEqual(request.payload, { upload_id: upload.id });
  assert.ok(!JSON.stringify(request).includes("주차"));
});

test("api re-applies pattern masking on the server", async () => {
  const fake = world(true);
  const dirty = {
    masked: ["연락은 010-1234-5678 로", "주민번호 900101-1234567", "주민 900101 1234567", "mail a@example.test"],
    consent: true,
    consentVersion: INQUIRY_CONSENT_VERSION,
  };
  const res = await handleInquiryUpload(post(dirty), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 202);
  const stored = JSON.stringify(fake.tables.inquiry_uploads[0].masked_rows);
  for (const secret of ["1234-5678", "1234567", "example.test"]) assert.ok(!stored.includes(secret));
  assert.equal(fake.tables.inquiry_uploads[0].consent_text_version, INQUIRY_CONSENT_VERSION);
});

test("api limits: 2000 rows, 1000 characters per row, 3MB body", async () => {
  const tooMany = world(true);
  let res = await handleInquiryUpload(
    post({ ...good, masked: rows(2001) }),
    "c_11111111",
    { db: tooMany.client, session: customer },
  );
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "too_many_rows" });

  const longRow = world(true);
  res = await handleInquiryUpload(
    post({ ...good, masked: ["가".repeat(1001)] }),
    "c_11111111",
    { db: longRow.client, session: customer },
  );
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "row_too_long" });

  const exactly = world(true);
  res = await handleInquiryUpload(
    post({ ...good, masked: [...rows(1999), "가".repeat(1000)] }),
    "c_11111111",
    { db: exactly.client, session: customer },
  );
  assert.equal(res.status, 202);

  const big = world(true);
  const huge = JSON.stringify({ ...good, masked: ["가".repeat(900), ...rows(2)], pad: "x".repeat(3 * 1024 * 1024) });
  res = await handleInquiryUpload(post(huge), "c_11111111", { db: big.client, session: customer });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "body_too_large" });
  // content-length 가 이미 크면 본문을 읽지 않는다.
  res = await handleInquiryUpload(
    post(good, { "content-length": String(4 * 1024 * 1024) }),
    "c_11111111",
    { db: big.client, session: customer },
  );
  assert.equal(res.status, 413);
  assert.equal(big.tables.inquiry_uploads.length, 0);
});

test("api rejects malformed bodies and empty row sets without echoing row text", async () => {
  const fake = world(true);
  for (const body of ["{", "[]", JSON.stringify({ ...good, masked: "x" }), JSON.stringify({ ...good, masked: [1] }),
    JSON.stringify({ ...good, extra: 1 }), JSON.stringify({ ...good, masked: [] }),
    JSON.stringify({ ...good, masked: ["   ", ""] })]) {
    const res = await handleInquiryUpload(post(body), "c_11111111", { db: fake.client, session: customer });
    assert.equal(res.status, 400, body);
    assert.ok(!(await res.text()).includes("주차"));
  }
  assert.equal(fake.tables.inquiry_uploads.length, 0);
});

test("a second upload is refused while one is pending or processing (409)", async () => {
  const fake = world(true);
  await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  for (const status of ["pending", "processing"]) {
    fake.tables.inquiry_uploads[0].status = status;
    const busy = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
    assert.equal(busy.status, 409, status);
    assert.deepEqual(await busy.json(), { error: "upload_in_progress" });
  }
  assert.equal(fake.tables.inquiry_uploads.length, 1);
  fake.tables.inquiry_uploads[0].status = "done";
  const again = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  assert.equal(again.status, 202);
});

test("every POST purges that clinic's expired rows, so retention does not depend on the worker", async () => {
  const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  const fresh = new Date().toISOString();
  const fake = world(true, {
    inquiry_uploads: [
      { id: "a", brand_slug: "c_11111111", status: "processing", masked_rows: ["x"], created_at: old },
      { id: "b", brand_slug: "c_11111111", status: "done", masked_rows: ["x"], created_at: old },
      { id: "c", brand_slug: "c_22222222", status: "pending", masked_rows: ["x"], created_at: old },
      { id: "d", brand_slug: "c_11111111", status: "done", masked_rows: ["keep"], created_at: fresh },
    ],
  });
  const res = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 202); // 낡은 processing 건이 정리돼 막지 않는다
  const by = Object.fromEntries(fake.tables.inquiry_uploads.map((r) => [r.id as string, r]));
  assert.equal(by.a.masked_rows, null);
  assert.deepEqual([by.a.status, by.a.error], ["failed", "expired"]);
  assert.equal(by.b.masked_rows, null);
  assert.equal(by.b.status, "done");
  assert.deepEqual(by.c.masked_rows, ["x"]); // 다른 병원은 건드리지 않는다
  assert.deepEqual(by.d.masked_rows, ["keep"]);
});

test("a consent version other than the shipped one is refused", async () => {
  const fake = world(true);
  const res = await handleInquiryUpload(
    post({ ...good, consentVersion: "old" }), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "consent_version_mismatch" });
  assert.equal(fake.tables.inquiry_uploads.length, 0);
});

test("the migration keeps one active upload per clinic and records the consent text version", () => {
  const sql = readFileSync("supabase/migrations/0024_clinic_auto.sql", "utf8");
  assert.match(sql, /consent_text_version\s+text/);
  assert.match(sql, /create unique index if not exists inquiry_uploads_one_active_idx[\s\S]*?where status in \('pending', 'processing'\)/);
});

test("size errors in the UI tell the clinic it may continue without the file", () => {
  const src = readFileSync("components/onboarding/InquiryUpload.tsx", "utf8");
  for (const key of ["too_many_rows", "body_too_large"]) {
    assert.match(src, new RegExp(`${key}:[^\n]*파일 없이`));
  }
  assert.match(readFileSync("lib/ops/contracts.ts", "utf8"), /wait_inquiries:/);
});

test("when queuing fails the stored rows are removed again", async () => {
  const fake = createFakeSupabase(
    { brand_ops: [{ brand_slug: "c_11111111", inquiry_enabled: true }], inquiry_uploads: [], ops_requests: [] },
    { failOn: [{ table: "ops_requests", op: "insert" }] },
  );
  const res = await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  assert.equal(res.status, 500);
  assert.equal(fake.tables.inquiry_uploads.length, 0);
  assert.ok(!(await res.text()).includes("주차"));
});

test("the insert shape matches the real migrated schema", async () => {
  const fake = world(true);
  await handleInquiryUpload(post(good), "c_11111111", { db: fake.client, session: customer });
  const { id: _id, created_at: _created, ...row } = fake.tables.inquiry_uploads[0];
  const db = await createMigratedDb();
  try {
    await db.query("insert into public.brands (slug, name) values ('c_11111111', 'x')").catch(() => undefined);
    await db.query(
      "insert into public.accounts (id, email, password_hash, brand_slug, is_admin) values ($1, 'c@x.example', 'h', 'c_11111111', false)",
      ["00000000-0000-0000-0000-000000000001"],
    ).catch(() => undefined);
    const real = { ...row, consented_by: "00000000-0000-0000-0000-000000000001", masked_rows: JSON.stringify(row.masked_rows) };
    const { error } = await supabaseOver(db).from("inquiry_uploads").insert(real).select("id");
    assert.equal(error, null, error?.message);
  } finally {
    await db.close();
  }
});

test("customers may upload for their own clinic only", () => {
  assert.equal(canUseBrandCapability(customer, "c_11111111", "inquiries:upload"), true);
  assert.equal(canUseBrandCapability(customer, "c_22222222", "inquiries:upload"), false);
  const route = readFileSync("app/api/brands/[brand]/inquiries/route.ts", "utf8");
  assert.match(route, /authorizeBrand\(params\.brand, "inquiries:upload"\)/);
  assert.match(route, /handleInquiryUpload/);
  assert.doesNotMatch(route, /console\.(log|error|warn)\([^)]*(body|masked|rows)/);
});

test("server code never logs row text", () => {
  const src = readFileSync("lib/clinic/inquiry-upload.ts", "utf8");
  assert.doesNotMatch(src, /console\.[a-z]+\([^)]*(masked|rows|body|text)/);
});
