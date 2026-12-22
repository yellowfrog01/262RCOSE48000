import { notFound } from "next/navigation";
import Link from "next/link";
import path from "node:path";
import { loadBrandData, loadBrandConfig } from "@/lib/report/data";
import { loadDomainCitations } from "@/lib/citations";
import { isValidSlug } from "@/lib/paths";
import { Card } from "@/components/primitives/Card";
import { num } from "@/lib/format";
import { bucketColor, formColor, AFFILIATION_LABELS, affiliationClass, SUBJ_OURS, SUBJ_COMP, SUBJ_NONE } from "@/components/sources/citation-style";
import type { CitationSubject } from "@/lib/citations";

export const dynamic = "force-dynamic";

// 주체(우리/경쟁사/중립) 뱃지 스타일
const SUBJECT_META: Record<CitationSubject, { label: string; dot: string; className: string }> = {
  ours: { label: "우리", dot: SUBJ_OURS, className: "bg-emerald-50 text-emerald-700" },
  competitor: { label: "경쟁사", dot: SUBJ_COMP, className: "bg-rose-50 text-rose-600" },
  none: { label: "중립", dot: SUBJ_NONE, className: "bg-ink-100 text-ink-500" },
};

export default async function DomainDetailPage({
  params,
  searchParams,
}: {
  params: { brand: string; domain: string };
  searchParams?: { engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const domain = decodeURIComponent(params.domain).toLowerCase();
  const engineScope = searchParams?.engines || searchParams?.engine || "";
  const [data, config] = await Promise.all([
    loadBrandData(params.brand, null, engineScope || null),
    loadBrandConfig(params.brand),
  ]);
  if (!data) notFound();

  // 라이브 경쟁사(Supabase 정본)를 주체 판정에 주입 — brand_config.json 파일이 stale 일 수 있음.
  // 엔진 스코프도 목록과 동일하게 관통시킨다.
  const detail = await loadDomainCitations(
    path.join(data.dir, ".."),
    domain,
    config?.competitors ?? [],
    "",
    engineScope
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!detail) notFound();

  // 도메인 메타(소속·유형)는 인용 요약의 도메인 행에서 가져온다 (상위 50개 내).
  const row = data.citationSummary?.topDomains.find((d) => d.domain === detail.domain);

  return (
    <div className="mx-auto max-w-4xl">
      <Link
        href={`/${params.brand}/sources`}
        className="mb-4 inline-flex items-center gap-1 text-[12px] font-medium text-ink-500 transition hover:text-accent"
      >
        ← 인용 출처로 돌아가기
      </Link>

      {/* 도메인 헤더 */}
      <Card padding="lg">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[18px] font-bold tracking-tight text-ink-900">{detail.domain}</h1>
          {row ? (
            <>
              <span className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${affiliationClass(row.affiliation)}`}>
                {AFFILIATION_LABELS[row.affiliation]}
              </span>
              <span
                className="rounded-md px-1.5 py-0.5 text-[11px] font-medium"
                style={{ color: bucketColor(row.bucketKey, 0), background: `${bucketColor(row.bucketKey, 0)}1f` }}
              >
                {row.bucketLabel}
              </span>
            </>
          ) : null}
        </div>
        <p className="mt-1.5 text-[13px] text-ink-500">
          이 도메인에서 AI가 실제로 인용한 페이지입니다 — 총{" "}
          <strong className="font-semibold tabular-nums text-ink-800">{num(detail.totalCitations)}건</strong> 인용 ·{" "}
          <strong className="font-semibold tabular-nums text-ink-800">{num(detail.uniqueUrls)}개</strong> 페이지.
        </p>
      </Card>

      {/* 인용된 페이지 — 표 (상세 URL · 콘텐츠 유형 · 유발 질문 · 인용 횟수) */}
      <Card padding="lg" className="mt-5">
        <div className="mb-3 text-[13px] font-semibold text-ink-900">인용된 페이지</div>

        {/* 헤더 */}
        <div className="flex items-center gap-3 border-b border-hairline pb-2 text-[11px] font-medium uppercase tracking-wider text-ink-400">
          <span className="w-5 shrink-0 text-right">#</span>
          <span className="flex-1">상세 URL 타이틀</span>
          <span className="hidden w-20 shrink-0 text-right sm:block">주체</span>
          <span className="hidden w-28 shrink-0 text-right sm:block">콘텐츠 유형</span>
          <span className="w-16 shrink-0 text-right">인용 횟수</span>
        </div>

        {/* 행 */}
        <div className="flex flex-col">
          {detail.pages.map((p, i) => {
            const form = p.form; // 스크랩 분류 우선(데이터 계층 해석)
            const subj = SUBJECT_META[p.subject];
            return (
              <div key={p.url} className="flex items-center gap-3 border-b border-hairline py-2.5">
                <span className="w-5 shrink-0 text-right text-[12px] tabular-nums text-ink-400">{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <a
                    href={p.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block truncate text-[13px] font-medium text-ink-900 hover:text-accent"
                    title={p.title || p.url}
                  >
                    {p.title || p.url}
                  </a>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-ink-400">{p.url}</div>
                </div>
                <span className="hidden w-20 shrink-0 text-right sm:block">
                  <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${subj.className}`}>
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: subj.dot }} />
                    {subj.label}
                  </span>
                </span>
                <span className="hidden w-28 shrink-0 text-right sm:block">
                  <span
                    className="rounded-md px-1.5 py-0.5 text-[11px] font-medium"
                    style={{ color: formColor(form.key, i), background: `${formColor(form.key, i)}1f` }}
                  >
                    {form.label}
                  </span>
                </span>
                <span className="w-16 shrink-0 text-right text-[13px] font-semibold tabular-nums text-ink-900">
                  {num(p.count)}
                </span>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
