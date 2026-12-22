import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Section } from "@/components/primitives/Section";
import { AuditControlPanel } from "@/components/audit/AuditControlPanel";
import { isValidSlug } from "@/lib/paths";
import { getSession } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function RunPage({ params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) notFound();
  const session = await getSession();
  if (!session?.admin) redirect(`/${params.brand}`);

  return (
    <Section
      id="audit-runner"
      title="감사 실행"
      caption="N건만 호출해서 상태 확인 — 비용 cap이 자동 적용됩니다 (운영 도구)"
      action={
        <Link
          href={`/${params.brand}`}
          className="text-sm text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
        >
          ← 대시보드로
        </Link>
      }
    >
      <AuditControlPanel brand={params.brand} />
    </Section>
  );
}
