import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Section } from "@/components/primitives/Section";
import { CallTraceDrilldown } from "@/components/trace/CallTraceDrilldown";
import { getSession } from "@/lib/auth";
import { loadBrandData } from "@/lib/report/data";
import { loadCallTrace } from "@/lib/runs/call-trace";
import { isValidSlug } from "@/lib/paths";

export const dynamic = "force-dynamic";

/**
 * Analyst-only M0-C view. Middleware still owns login and brand-grant checks;
 * this page adds the role gate before reading raw call-linked artifacts.
 */
export default async function CallTracePage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string; call?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const session = await getSession();
  if (!session?.admin) redirect(`/${params.brand}`);

  const engine = searchParams?.engines || searchParams?.engine || null;
  const data = await loadBrandData(params.brand, null, engine, {
    includeCitationSummary: false,
    includeParsedEnrichment: false,
  });
  if (!data) notFound();

  const promptTexts = new Map(
    data.byPrompt.map((row) => [row.prompt_id, row.prompt_text] as const),
  );
  const trace = await loadCallTrace(data.dir, promptTexts);

  return (
    <Section
      id="call-trace"
      title="호출 추적"
      caption="분석가 전용 · 원 질문 → 관측 팬아웃 → 출처 stage → 최종 citation → 구조화 outcome을 call_key 기준으로 대조합니다"
      action={
        <Link
          href={`/${params.brand}/review`}
          className="text-sm text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
        >
          응답 검토 →
        </Link>
      }
    >
      <CallTraceDrilldown data={trace} initialCallKey={searchParams?.call} />
    </Section>
  );
}
