import Link from "next/link";
import { ChevronRight, ClipboardCheck, FileText, Wrench } from "lucide-react";
import { Pill } from "@/components/primitives/Pill";
import type { ClinicHomeData } from "@/lib/clinic/home-data";
import { contentCardText } from "@/lib/clinic/content-status";
import { pickHeadline } from "@/lib/clinic/monthly-metrics";
import {
  failedNote,
  HELP_TEXT,
  NOT_DIRECT_ASK_NOTICE,
  mentionMeaning,
  monthLabel,
  partialNote,
  RECOMMEND_MEANING,
} from "@/lib/clinic/diagnosis-copy";
import { RateBlock } from "./RateBlock";

export function ClinicHome({ brand, data }: { brand: string; data: ClinicHomeData }) {
  const { current, comparison, showingOlder } = pickHeadline(data.months);
  const { todos, contentStatus } = data;
  // 이번 달 글이 만들어지는 중이거나 늦어지면 "0건"이 아니라 그 상태를 말한다(콘텐츠 화면과 같은 판정·문구).
  const statusCard = contentStatus ? contentCardText(contentStatus) : null;
  const contentCard = statusCard
    ? { icon: FileText, label: "게시할 글", href: `/${brand}/content`, ...statusCard }
    : !todos || todos.contentToPost === null
      ? null
      : { icon: FileText, label: "게시할 글", value: `${todos.contentToPost}건`, active: todos.contentToPost > 0, href: `/${brand}/content`, hint: todos.contentToPost > 0 ? "확인하고 게시해 주세요" : "지금은 없습니다" };
  const todoCards = !todos ? [] : [
    contentCard,
    todos.siteFixesOpen === null ? null : { icon: Wrench, label: "수정할 홈페이지 항목", value: `${todos.siteFixesOpen}건`, active: todos.siteFixesOpen > 0, href: `/${brand}/site-audit`, hint: todos.siteFixesOpen > 0 ? "목록에서 확인하세요" : "지금은 없습니다" },
    todos.needsConfirm === null ? null : { icon: ClipboardCheck, label: "확인 요청", value: todos.needsConfirm ? "있음" : "없음", active: todos.needsConfirm, href: `/${brand}/onboarding`, hint: todos.needsConfirm ? "병원 정보를 확인해 주세요" : "지금은 없습니다" },
  ].filter((card): card is NonNullable<typeof card> => card !== null);
  const notes = current
    ? [
        partialNote(current),
        failedNote(current),
        current.absent > 0 ? `구글 AI 답변 표시 안 됨 ${current.absent}회 (계산에서 제외했습니다)` : null,
      ].filter((note): note is string => note !== null)
    : [];
  return (
    <div className="mx-auto max-w-5xl space-y-9 pb-10">
      <header>
        <h2 className="text-2xl font-bold tracking-tight text-ink-900 dark:text-ink-50">{data.brandName}</h2>
        <p className="mt-1 text-[15px] text-ink-600 dark:text-ink-300">AI 검색 현황과 이번 달 할 일입니다.</p>
      </header>

      {todoCards.length > 0 ? (
        <section aria-label="할 일">
          <h3 className="mb-3 text-lg font-semibold text-ink-900 dark:text-ink-50">할 일</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            {todoCards.map(({ icon: Icon, label, value, active, href, hint }) => (
              <Link key={label} href={href} className="group min-w-0 rounded-2xl border border-hairline bg-surface p-5 transition-colors hover:border-accent">
                <div className="flex items-center gap-2.5">
                  <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${active ? "bg-accent-soft text-teal-700" : "bg-ink-100 text-ink-500 dark:bg-ink-800"}`}>
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 break-keep text-[15px] font-medium text-ink-800 dark:text-ink-100">{label}</span>
                  <ChevronRight className="ml-auto h-4 w-4 shrink-0 text-ink-400 transition-colors group-hover:text-accent" />
                </div>
                <div className={`mt-3 text-3xl font-bold tabular-nums tracking-tight ${active ? "text-ink-900 dark:text-ink-50" : "text-ink-400"}`}>{value}</div>
                <div className="mt-1 break-keep text-[14px] text-ink-600 dark:text-ink-300">{hint}</div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      {current ? (
        <section className="space-y-3" aria-label="이번 달 요약">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-semibold text-ink-900 dark:text-ink-50">{monthLabel(current.month)} 요약</h3>
            {current.partial ? <Pill size="md" tone="warn">일부 측정</Pill> : null}
          </div>
          {showingOlder ? (
            <p className="text-[15px] text-ink-600 dark:text-ink-300">이번 달 측정은 아직 없어 가장 최근 측정 결과를 보여 드립니다.</p>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <RateBlock title="병원 이름이 나온 비율" rate={current.mentionRate} meaning={mentionMeaning(current.questionCount)} help={`${HELP_TEXT.mention} ${HELP_TEXT.compare}`} comparison={comparison} />
            <RateBlock title="추천 대상으로 꼽힌 비율" rate={current.recommendRate} meaning={RECOMMEND_MEANING} help={HELP_TEXT.recommend} />
          </div>
          <div className="space-y-1 pt-1 text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">
            {notes.map((note) => <p key={note}>{note}</p>)}
            <p>{NOT_DIRECT_ASK_NOTICE}. 자세한 내용은 <Link className="underline hover:text-accent" href={`/${brand}/diagnosis`}>AI 진단</Link>에서 볼 수 있습니다.</p>
          </div>
        </section>
      ) : (
        <section className="rounded-2xl border border-hairline bg-surface p-5 text-[15px] text-ink-600">
          아직 측정 결과가 없습니다. 첫 측정이 끝나면 이곳에 이번 달 요약이 나타납니다.
        </section>
      )}
    </div>
  );
}
