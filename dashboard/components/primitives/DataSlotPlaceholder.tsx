import { Card } from "./Card";

/**
 * Keeps a dashboard slot visible when its dataset is not available yet.
 * The caller owns the height so populated and empty states share one layout.
 */
export function DataSlotPlaceholder({
  title,
  message,
  className = "",
}: {
  title: string;
  message: string;
  className?: string;
}) {
  return (
    <Card padding="md" className={`flex h-full min-h-[150px] flex-col ${className}`}>
      <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h4>
      <div className="mt-3 flex min-h-0 flex-1 items-center justify-center rounded-xl border border-dashed border-hairline bg-ink-50/60 px-5 py-6 text-center dark:bg-ink-900/30">
        <p className="max-w-md text-xs leading-relaxed text-ink-500 dark:text-ink-400">
          {message}
        </p>
      </div>
    </Card>
  );
}
