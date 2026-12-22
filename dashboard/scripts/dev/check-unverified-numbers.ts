import fs from "node:fs";
import path from "node:path";

async function main() {
  const { runContentQa } = await import("../../lib/content/qa");
  const raw = fs.readFileSync(
    path.resolve("..", "brands", "sample_insurer", "content_samples_20260729", "B_brandonly_시뮬확정_38.md"),
    "utf8",
  );
  const body = raw.split("---").slice(2).join("---"); // frontmatter 제거
  const simReference = [
    "자동차보험·운전자보험·실손의료비보험 등 개인 손해보험 상품을 판매",
    "긴급출동 서비스 '가상카' 운영 — 견인, 배터리 충전, 타이어 교체, 잠금장치 해제, 비상 급유 등 지원",
    "다이렉트 채널은 설계사 대면 없이 온라인으로 견적 확인과 가입이 가능",
    "전국 단위 사고 출동·보상 조직을 운영",
  ].join("\n");
  const result = runContentQa({
    markdown: body,
    brandTerms: ["가상화재", "다이렉트 모아", "가상카"],
    restrictions: [],
    policy: null,
    questionTexts: [],
    allowedExternalUrls: ["https://sample-insurer.com"],
    factReferenceText: simReference,
  });
  console.log("확인 필요 수치:", result.unverified_numbers.length, "건");
  for (const entry of result.unverified_numbers) {
    console.log(` · ${entry.claim}  ←  ${entry.excerpt.slice(0, 60)}`);
  }
}
main();
