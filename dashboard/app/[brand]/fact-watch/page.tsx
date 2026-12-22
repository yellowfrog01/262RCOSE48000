import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { isValidSlug } from "@/lib/paths";
import { loadFactWatch } from "@/lib/clinic/fact-watch";
import { FactWatchView } from "@/components/clinic/FactWatchView";

export const dynamic = "force-dynamic";

/** AI 오답 감시 — 운영자 전용(고객은 미들웨어가 홈으로 보내고, 여기서도 한 번 더 막는다). */
export default async function FactWatchPage({ params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) notFound();
  const session = await getSession();
  if (!session?.admin) redirect(`/${params.brand}`);
  const data = await loadFactWatch(params.brand);
  return <FactWatchView brand={params.brand} data={data} />;
}
