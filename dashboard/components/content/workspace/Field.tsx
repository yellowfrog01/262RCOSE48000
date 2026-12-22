"use client";



export const inputClass =
  "h-10 w-full rounded-xl bg-ink-50 px-3 text-sm text-ink-800 outline-none ring-accent/20 transition placeholder:text-ink-300 focus:bg-white focus:ring-2 disabled:cursor-not-allowed disabled:text-ink-400 disabled:opacity-70";

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center justify-between gap-2 text-xs font-semibold text-ink-700">
        {label}
        {hint ? <span className="font-normal text-ink-400">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}
