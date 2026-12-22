function Bar({ className }: { className: string }) {
  return <div className={`animate-pulse rounded-md bg-ink-200/70 dark:bg-zinc-700 ${className}`} />;
}

/** Shared fallback for every tenant dashboard route; the surrounding shell stays interactive. */
export function DashboardLoading() {
  return (
    <section aria-busy="true" aria-label="대시보드 불러오는 중" className="space-y-7">
      <div className="space-y-3">
        <Bar className="h-7 w-36" />
        <Bar className="h-4 w-72 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {["metric-1", "metric-2", "metric-3", "metric-4"].map((key) => (
          <div key={key} className="rounded-xl border border-hairline bg-surface p-5">
            <Bar className="h-4 w-20" />
            <Bar className="mt-5 h-8 w-24" />
            <Bar className="mt-4 h-3 w-32" />
          </div>
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-[1.3fr_0.7fr]">
        <div className="rounded-xl border border-hairline bg-surface p-5">
          <Bar className="h-5 w-32" />
          <Bar className="mt-6 h-56 w-full" />
        </div>
        <div className="rounded-xl border border-hairline bg-surface p-5">
          <Bar className="h-5 w-28" />
          <div className="mt-6 space-y-4">
            {["row-1", "row-2", "row-3", "row-4"].map((key) => (
              <Bar key={key} className="h-4 w-full" />
            ))}
          </div>
        </div>
      </div>
      <span className="sr-only">대시보드를 불러오는 중입니다.</span>
    </section>
  );
}
