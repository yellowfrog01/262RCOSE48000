import path from "node:path";
import fs from "node:fs/promises";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card } from "@/components/primitives/Card";
import { Section } from "@/components/primitives/Section";
import { Pill } from "@/components/primitives/Pill";
import { readArtifactText } from "@/lib/runs/artifacts";
import { brandsRoots, isValidSlug } from "@/lib/paths";
import { mde80Pct } from "@/lib/stats";
import { SummarySchema, type CategoryCard, type Summary } from "@/types";

export const dynamic = "force-dynamic";

interface ClassifierSpec {
  classifier_model: string | null;
  classifier_mode: string;
  sentiment_classes: Record<string, string>;
  known_biases: string[];
  output_schema: unknown;
  system_prompt: string;
}

async function loadSpec(slug: string): Promise<ClassifierSpec | null> {
  for (const root of brandsRoots()) {
    const p = path.join(root, slug, "results", "classifier_spec.json");
    try {
      const raw = await fs.readFile(p, "utf8");
      return JSON.parse(raw) as ClassifierSpec;
    } catch {
      // try next
    }
  }
  return null;
}

// W3/W9: MDE 섹션·프로토콜 푸터용 — 현재 집계 summary.json (스탬프 포함).
async function loadSummary(slug: string): Promise<Summary | null> {
  for (const root of brandsRoots()) {
    const p = path.join(root, slug, "results", "dashboard", "summary.json");
    try {
      const raw = await readArtifactText(p);
      if (!raw) continue;
      const parsed = SummarySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // try next
    }
  }
  return null;
}

const MDE_CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립 언급률",
  BRAND_ONLY: "브랜드 긍정률",
  COMP_ONLY: "대안 노출률",
  H2H: "직접 비교 승률",
};

interface MdeRow {
  code: string;
  label: string;
  k: number;          // 질문(군집) 수
  rBar: number;       // 질문당 평균 반복
  deff: number | null;
  nEff: number;
  p0Pct: number;
  mdePp: number;
  smallSample: boolean;
  // 희귀 결과(성공<5 또는 p̂<5%) — ANOVA ICC 추정이 0 으로 붕괴(DEFF→1.0)해
  // 이 MDE 는 하한("≥ ±X.Xpp")으로 읽어야 함. sensitivity 는 가정 ICC 민감도.
  lowerBound: boolean;
  sensitivity: { icc: number; mdePp: number }[] | null;
}

// 현재 회차 category_cards 의 실측 k/r/DEFF/p0 → 카테고리별 MDE.
// 수식은 lib/stats.ts:mde80Pct (= pipeline/power.py:mde_proportion) 참고.
function buildMdeRows(cards: CategoryCard[]): MdeRow[] {
  const rows: MdeRow[] = [];
  for (const code of ["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"]) {
    const card = cards.find((c) => c.category_code === code);
    if (!card) continue;
    const denom = card.primary_metric_denom || card.total_rows;
    if (!denom || denom <= 0) continue;
    const nEff = card.primary_metric_n_eff ?? denom;
    const k = card.primary_metric_clusters ?? denom;
    const res = mde80Pct(
      card.primary_metric_count,
      denom,
      card.primary_metric_n_eff,
      card.primary_metric_clusters,
    );
    if (!res.hasData) continue;
    rows.push({
      code,
      label: MDE_CATEGORY_LABELS[code] ?? code,
      k,
      rBar: k > 0 ? denom / k : 1,
      deff: card.primary_metric_deff,
      nEff,
      p0Pct: card.primary_metric_value,
      mdePp: res.mdePp,
      smallSample: res.smallSample,
      lowerBound: res.lowerBound,
      sensitivity: res.sensitivity,
    });
  }
  return rows;
}

export default async function MethodPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const [spec, summary] = await Promise.all([
    loadSpec(params.brand),
    loadSummary(params.brand),
  ]);
  const mdeRows = summary ? buildMdeRows(summary.category_cards) : [];
  const protocol = summary?.measurement_protocol ?? null;

  return (
    <Section
      id="method"
      title="분석 방법 공개"
      caption="외부 감사·재현을 위해 실제로 쓰이는 분류기의 스펙을 공개합니다."
      action={
        <Link
          href={`/${params.brand}`}
          className="text-sm text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
        >
          ← 대시보드로
        </Link>
      }
    >
      {!spec ? (
        <Card padding="md">
          <p className="text-sm text-ink-600 dark:text-ink-300">
            아직 분류기 스펙이 생성되지 않았습니다.{" "}
            <code className="rounded bg-ink-100 px-1 py-0.5 text-xs dark:bg-ink-800">
              python 04_parse_responses.py --brand ...
            </code>{" "}
            를 한 번 더 실행하면{" "}
            <code className="rounded bg-ink-100 px-1 py-0.5 text-xs dark:bg-ink-800">
              results/classifier_spec.json
            </code>{" "}
            이 생성됩니다.
          </p>
        </Card>
      ) : (
        <div className="space-y-6">
          <Card padding="md">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-ink-500 dark:text-ink-400">모델</span>
              <Pill tone="accent" size="sm">
                {spec.classifier_model ?? "텍스트 매칭 전용"}
              </Pill>
              <span className="text-ink-500 dark:text-ink-400">모드</span>
              <code className="rounded bg-ink-100 px-1.5 py-0.5 text-xs dark:bg-ink-800">
                {spec.classifier_mode}
              </code>
            </div>
          </Card>

          <Card padding="md">
            <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              감성 분류 클래스
            </h3>
            <dl className="mt-3 space-y-2 text-sm">
              {Object.entries(spec.sentiment_classes).map(([k, v]) => (
                <div key={k} className="grid grid-cols-[100px_1fr] gap-3">
                  <dt>
                    <Pill
                      tone={
                        k === "positive"
                          ? "accent"
                          : k === "negative"
                          ? "danger"
                          : "muted"
                      }
                      size="xs"
                    >
                      {k}
                    </Pill>
                  </dt>
                  <dd className="text-ink-700 dark:text-ink-200">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>

          <Card padding="md">
            <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              알려진 편향 (분류기 한계)
            </h3>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-ink-700 dark:text-ink-200">
              {spec.known_biases.map((bias, i) => (
                <li key={i}>{bias}</li>
              ))}
            </ul>
          </Card>

          <Card padding="md">
            <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              시스템 프롬프트 (전문)
            </h3>
            <p className="mt-1 text-xs text-ink-500 dark:text-ink-400">
              매 호출에서 동일하게 전달되는 instruction. prompt caching 대상.
            </p>
            <pre className="mt-3 max-h-[480px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-ink-200 bg-ink-50 p-3 text-[11px] leading-relaxed text-ink-800 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200">
              {spec.system_prompt}
            </pre>
          </Card>

          <Card padding="md">
            <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              출력 스키마 (JSON Schema)
            </h3>
            <pre className="mt-3 max-h-[360px] overflow-auto rounded-md border border-ink-200 bg-ink-50 p-3 text-[11px] leading-relaxed text-ink-800 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200">
              {JSON.stringify(spec.output_schema, null, 2)}
            </pre>
          </Card>
        </div>
      )}

      {/* W3: 이 측정의 검출 한계 (MDE) — 현재 회차의 실제 k·r·ICC(DEFF) 기준 */}
      {mdeRows.length > 0 ? (
        <Card padding="md" className="mt-6">
          <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
            이 측정의 검출 한계 (MDE)
          </h3>
          <p className="mt-1 text-xs text-ink-500 dark:text-ink-400">
            현재 설계(질문 수 × 반복, 질문-군집 상관 DEFF 보정)로 전후 비교에서 80%
            검정력(α=0.05 양측)으로 잡아낼 수 있는 최소 변화입니다. 이보다 작은 변화는
            우연과 구분할 수 없어 개선 근거로 쓰지 않습니다.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-xs">
              <thead>
                <tr className="border-b border-ink-200 text-[11px] uppercase tracking-wider text-ink-500 dark:border-ink-700 dark:text-ink-400">
                  <th className="py-1.5 pr-3 font-medium">지표</th>
                  <th className="py-1.5 pr-3 font-medium">질문 k</th>
                  <th className="py-1.5 pr-3 font-medium">평균 반복 r̄</th>
                  <th className="py-1.5 pr-3 font-medium">DEFF</th>
                  <th className="py-1.5 pr-3 font-medium">유효표본 n_eff</th>
                  <th className="py-1.5 pr-3 font-medium">기저율 p₀</th>
                  <th className="py-1.5 font-medium">검출 가능 최소 변화</th>
                </tr>
              </thead>
              <tbody className="tabular-nums text-ink-800 dark:text-ink-200">
                {mdeRows.map((row) => (
                  <tr key={row.code} className="border-b border-ink-100 dark:border-ink-800">
                    <td className="py-1.5 pr-3">{row.label}</td>
                    <td className="py-1.5 pr-3">{row.k}</td>
                    <td className="py-1.5 pr-3">{row.rBar.toFixed(1)}</td>
                    <td className="py-1.5 pr-3">{row.deff === null ? "—" : row.deff.toFixed(2)}</td>
                    <td className="py-1.5 pr-3">{row.nEff.toFixed(1)}</td>
                    <td className="py-1.5 pr-3">{row.p0Pct.toFixed(1)}%</td>
                    <td className="py-1.5 font-semibold">
                      {row.lowerBound ? (
                        <span title="희귀 결과(성공 5건 미만 또는 5% 미만) — ICC 추정이 0으로 붕괴해 군집 상관을 잡지 못하므로 실제 검출 한계는 이보다 클 수 있음">
                          ≥ ±{row.mdePp.toFixed(1)}%p (ICC 검출 한계로 하한)
                        </span>
                      ) : (
                        <>±{row.mdePp.toFixed(1)}%p</>
                      )}
                      {row.smallSample ? " ⚠" : ""}
                      {row.lowerBound && row.sensitivity ? (
                        <div className="mt-0.5 text-[10px] font-normal text-ink-400 dark:text-ink-500">
                          가정 ICC 민감도:{" "}
                          {row.sensitivity
                            .map((s) => `ICC ${s.icc.toFixed(1)} → ±${s.mdePp.toFixed(1)}%p`)
                            .join(" · ")}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {mdeRows.some((r) => r.smallSample) ? (
            <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">
              ⚠ 유효표본 15 미만 — 정규근사가 낙관적일 수 있어 실제 검출 한계는 더 큽니다.
            </p>
          ) : null}
          {mdeRows.some((r) => r.lowerBound) ? (
            <p className="mt-2 text-[11px] text-ink-500 dark:text-ink-400">
              {'"'}≥ ±X.X%p (ICC 검출 한계로 하한){'"'} 표기: 희귀 결과(성공 5건 미만 또는
              5% 미만)에서는 질문-군집 상관(ICC)의 ANOVA 추정치가 0으로 붕괴해
              DEFF=1.0이 됩니다. 상관이 실제로 있어도 잡지 못하므로 표시된 MDE는
              하한이며, 아래 {'"'}가정 ICC 민감도{'"'}가 상관이 존재할 때(ICC 0.1/0.3)의
              검출 한계를 보여줍니다.
            </p>
          ) : null}
          <p className="mt-2 text-[11px] text-ink-400 dark:text-ink-500">
            수식: MDE = (z₀.₉₇₅ + z₀.₈₀) · √(2·p₀(1−p₀)/n_eff), n_eff = n/DEFF —
            pipeline/power.py 와 동일.
          </p>
        </Card>
      ) : null}

      {/* W9: 측정 프로토콜 푸터 — 버전 + 질문세트 해시 (재현성 계약) */}
      <footer className="mt-6 border-t border-ink-200 pt-3 text-[11px] text-ink-500 dark:border-ink-800 dark:text-ink-400">
        {protocol && protocol.protocol_version ? (
          <p className="tabular-nums">
            측정 프로토콜 v{protocol.protocol_version} · 질문세트 해시{" "}
            <code className="rounded bg-ink-100 px-1 py-0.5 text-[10px] dark:bg-ink-800">
              {protocol.question_set_sha256
                ? `${protocol.question_set_sha256.slice(0, 12)}…`
                : "미기록"}
            </code>
            {protocol.protocol_version.endsWith("-retro")
              ? " · 스탬핑 도입 이전 오딧의 사후 백필 라벨"
              : ""}
            {protocol.question_set_modified_after_audit
              ? " · ⚠ 오딧 이후 질문세트 파일 변경 감지"
              : ""}
          </p>
        ) : (
          <p>측정 프로토콜 스탬프 없음 — v2.1.0 이전 집계본입니다.</p>
        )}
      </footer>
    </Section>
  );
}
