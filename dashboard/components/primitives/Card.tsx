import { HTMLAttributes, ReactNode } from "react";

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  padding?: "sm" | "md" | "lg" | "none";
}

export function Card({
  children,
  padding = "md",
  className = "",
  ...rest
}: CardProps) {
  const pad =
    padding === "none"
      ? ""
      : padding === "sm"
      ? "p-4"
      : padding === "lg"
      ? "p-7"
      : "p-5";
  return (
    <div
      className={`rounded-2xl bg-white dark:bg-zinc-800 ${pad} ${className}`}
      {...rest}
    >
      {children}
    </div>
  );
}
