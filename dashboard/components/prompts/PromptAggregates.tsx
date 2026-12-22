import { Card } from "@/components/primitives/Card";
import type { BrandTag, Site } from "@/lib/prompts/sources";

// 그래프 아래 — 이 프롬프트 응답들에 등장한 브랜드 / 인용된 사이트를 전부 뱃지로.
export function PromptAggregates({
  brands,
  sites,
}: {
  brands: BrandTag[];
  sites: Site[];
}) {
  return (
    <div className="space-y-3">
      <Card padding="md">
        <SectionHeader title="언급된 브랜드" count={brands.length} />
        {brands.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {brands.map((b) => (
              <BrandBadge key={b.name} brand={b} />
            ))}
          </div>
        ) : (
          <EmptyNote>이 프롬프트 응답에서 식별된 브랜드가 없습니다</EmptyNote>
        )}
        {brands.length > 0 ? <BrandLegend /> : null}
      </Card>

      <Card padding="md">
        <SectionHeader title="인용된 사이트" count={sites.length} />
        {sites.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {sites.map((s) => (
              <SiteBadge key={s.label} site={s} />
            ))}
          </div>
        ) : (
          <EmptyNote>이 프롬프트 응답에서 인용된 사이트가 없습니다</EmptyNote>
        )}
      </Card>
    </div>
  );
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</span>
      <span className="text-xs tabular-nums text-ink-400 dark:text-ink-500">{count}개</span>
    </div>
  );
}

function EmptyNote({ children }: { children: React.ReactNode }) {
  return <p className="mt-2 text-xs text-ink-400 dark:text-ink-500">{children}</p>;
}

function BrandBadge({ brand }: { brand: BrandTag }) {
  const tone =
    brand.kind === "ours"
      ? "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200"
      : brand.kind === "competitor"
      ? "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
      : "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200";
  return (
    <span className={`rounded-md px-2 py-1 text-xs font-medium ${tone}`}>
      {brand.kind === "ours" ? "★ " : ""}
      {brand.name}
    </span>
  );
}

function BrandLegend() {
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-ink-400 dark:text-ink-500">
      <LegendDot className="bg-rose-400" label="우리 브랜드" />
      <LegendDot className="bg-amber-400" label="등록 경쟁사" />
      <LegendDot className="bg-ink-300 dark:bg-ink-600" label="기타 브랜드" />
    </div>
  );
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`h-2 w-2 rounded-full ${className}`} aria-hidden />
      {label}
    </span>
  );
}

function SiteBadge({ site }: { site: Site }) {
  return (
    <a
      href={site.url}
      target="_blank"
      rel="noreferrer"
      title={site.title}
      className="rounded-md border border-hairline bg-surface px-2 py-1 text-xs font-medium text-accent hover:border-accent hover:underline dark:bg-ink-900"
    >
      {site.label}
    </a>
  );
}
