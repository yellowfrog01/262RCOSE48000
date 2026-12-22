"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { Pill } from "@/components/primitives/Pill";
import { contentStatusText, type ClinicContentStatus } from "@/lib/clinic/content-status";
import { ContentDestinationPreview } from "./ContentDestinationPreview";
import type { ClinicImagePrompt } from "@/lib/content/contracts";
import {
  CONFIRM_CHECK_LABEL,
  CONFIRM_STATEMENT,
  COPY_LOCKED_HINT,
  DESTINATION_GROUPS,
  IMAGE_SLOT_SAVE_CHECK,
  KIND_LABEL,
  REVIEW_CONFIRM_CHECK_LABEL,
  REVIEW_NOTES_INTRO,
  REVIEW_NOTES_TITLE,
  STALE_CONTENT_TEXT,
  URL_SAVED_TEXT,
  imagePromptCopyText,
  imageSlotCount,
  isContentDestination,
  isShortDestination,
  markdownToHtml,
  markdownToNaverHtml,
  markdownToNaverText,
  markdownToPlainText,
  shortPostText,
  reviewNotePlainReason,
  stripLeadingTitle,
  type ClinicReviewNote,
  type ContentDestination,
} from "@/lib/clinic/content-copy";
import { IMPACT_TITLE, impactText, type ContentImpact } from "@/lib/clinic/content-impact";

/** 병원 화면용 글. 메타 제목·설명·slug·운영 메모는 담지 않는다. */
export interface ClinicContentView {
  id: string;
  title: string;
  summary: string;
  body_markdown: string;
  image_prompts: ClinicImagePrompt[] | null;
  content_kind: "gap" | "strength" | null;
  rationale: string | null;
  published_url: string | null;
  batch_month: string | null;
  /** 서버가 계산한 본문 해시 — 확인 요청에 실어 보내 낡은 화면을 가린다 */
  hash: string;
  confirmed: boolean;
  confirmedAt: string | null;
  /** 원장님 확인이 필요한 문장(의료광고 판정 review). 없으면 빈 배열 */
  reviewNotes?: ClinicReviewNote[];
  /** 게시 후 변화(겨냥 질문의 게시 전·후 언급 횟수). 계산할 수 없으면 null */
  impact?: ContentImpact | null;
}

/** 게시 후 변화. 횟수만, 원인 없이 관측으로. 겨냥 질문이 없는 글은 보이지 않는다. */
export function ContentImpactBlock({ impact }: { impact: ContentImpact }) {
  const text = impactText(impact);
  if (!text) return null;
  return (
    <section aria-label={IMPACT_TITLE} data-content-impact="" className="min-w-0 rounded-lg bg-surface p-3">
      <h3 className="text-[14px] font-semibold text-ink-900 dark:text-ink-50">{IMPACT_TITLE}</h3>
      <p className="mt-1 break-keep text-[14px] leading-relaxed text-ink-800 tabular-nums dark:text-ink-100">{text.summary}</p>
      {text.details.map((line) => (
        <p key={line} className="mt-0.5 break-keep text-[13px] text-ink-600 dark:text-ink-300">{line}</p>
      ))}
      <p className="mt-1 break-keep text-[12px] text-ink-500 dark:text-ink-400">{text.note}</p>
    </section>
  );
}

/** 원장님 확인 필요 표시. 문장과 쉬운 말 사유 한 줄. 확인 체크 전에는 복사·게시 주소 입력이 잠겨 있다. */
export function ReviewNotesBox({ notes }: { notes: readonly ClinicReviewNote[] }) {
  if (notes.length === 0) return null;
  return (
    <section
      aria-label={REVIEW_NOTES_TITLE}
      data-review-notes=""
      className="mb-5 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-700/60 dark:bg-amber-950/30"
    >
      <h3 className="text-[15px] font-semibold text-amber-900 dark:text-amber-200">
        {REVIEW_NOTES_TITLE} <span className="tabular-nums">{notes.length}</span>곳
      </h3>
      <p className="mt-1 break-keep text-[13px] leading-relaxed text-amber-900/80 dark:text-amber-200/80">{REVIEW_NOTES_INTRO}</p>
      <ol className="mt-3 space-y-2.5">
        {notes.map((note, index) => (
          <li key={index} className="min-w-0 rounded-lg bg-surface p-3">
            <p className="break-words text-[14px] leading-relaxed text-ink-900 dark:text-ink-50">“{note.sentence}”</p>
            <p className="mt-1 break-keep text-[13px] text-amber-800 dark:text-amber-300">{reviewNotePlainReason(note.clause)}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

const api = (brand: string, id: string, leaf: "confirm" | "published-url") =>
  `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(id)}/${leaf}`;

async function writeClipboard(text: string, html?: string): Promise<boolean> {
  try {
    if (html && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([text], { type: "text/plain" }),
        }),
      ]);
      return true;
    }
    await navigator.clipboard.writeText(html ?? text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = html ?? text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function CopyButton({
  label,
  locked,
  getText,
  getHtml,
  onCopied,
}: {
  label: string;
  locked: boolean;
  getText: () => string;
  getHtml?: () => string;
  onCopied?: () => void;
}) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      type="button"
      data-copy=""
      disabled={locked}
      title={locked ? COPY_LOCKED_HINT : undefined}
      onClick={async () => {
        const ok = await writeClipboard(getText(), getHtml?.());
        setState(ok ? "done" : "failed");
        if (ok) onCopied?.();
        window.setTimeout(() => setState("idle"), 2000);
      }}
      className="min-h-[40px] whitespace-nowrap rounded-lg bg-ink-100 px-3 text-[13px] font-medium text-ink-800 transition-colors hover:bg-ink-200 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-ink-800 dark:text-ink-100"
    >
      {state === "done" ? "복사했습니다" : state === "failed" ? "복사하지 못했습니다" : label}
    </button>
  );
}

type ContentStatus = "unconfirmed" | "unpublished" | "published";
type StatusFilter = "all" | ContentStatus;

const STATUS_LABEL: Record<ContentStatus, string> = {
  unconfirmed: "확인 전",
  unpublished: "게시 전",
  published: "게시됨",
};
const STATUS_DOT: Record<ContentStatus, string> = {
  unconfirmed: "bg-amber-500",
  unpublished: "bg-violet-500",
  published: "bg-teal-500",
};
const STATUS_TONE = { unconfirmed: "warn", unpublished: "neutral", published: "win" } as const;
const FILTERS: StatusFilter[] = ["all", "unconfirmed", "unpublished", "published"];

/** 화면에서 바뀐 확인·게시 상태. 서버에서 받은 값 위에 덮어 쓴다. */
interface LocalState {
  confirmed: boolean;
  url: string | null;
}

function statusOf({ confirmed, url }: LocalState): ContentStatus {
  if (url) return "published";
  return confirmed ? "unpublished" : "unconfirmed";
}

function ConfirmBox({
  brand,
  item,
  readOnly,
  confirmed,
  onConfirmed,
}: {
  brand: string;
  item: ClinicContentView;
  readOnly: boolean;
  confirmed: boolean;
  onConfirmed: () => void;
}) {
  const flagged = (item.reviewNotes?.length ?? 0) > 0;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = `confirm-${item.id}`;
  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(api(brand, item.id, "confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: item.hash }),
      });
      if (res.ok) onConfirmed();
      else if (res.status === 409) setError(STALE_CONTENT_TEXT);
      else setError("확인을 기록하지 못했습니다. 잠시 뒤 다시 눌러 주세요.");
    } catch {
      setError("확인을 기록하지 못했습니다. 연결을 확인해 주세요.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="flex min-h-[44px] cursor-pointer items-start gap-3 text-[15px]">
        <input
          id={id}
          type="checkbox"
          className="mt-0.5 h-5 w-5 shrink-0"
          checked={confirmed}
          disabled={confirmed || busy || readOnly}
          onChange={() => void confirm()}
        />
        <span className="min-w-0">
          <span className="font-semibold text-ink-900 dark:text-ink-50">{flagged ? REVIEW_CONFIRM_CHECK_LABEL : CONFIRM_CHECK_LABEL}</span>
          <span className="mt-0.5 block break-keep text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">{CONFIRM_STATEMENT}</span>
        </span>
      </label>
      {readOnly ? <p className="mt-1 text-[13px] text-ink-600 dark:text-ink-300">운영자 미리보기에서는 확인할 수 없습니다.</p> : null}
      {error ? <p role="alert" className="mt-1 text-[13px] text-rose-700 dark:text-rose-300">{error}</p> : null}
    </div>
  );
}

function PublishedUrlBox({
  brand,
  item,
  readOnly,
  value,
  onSaved,
}: {
  brand: string;
  item: ClinicContentView;
  readOnly: boolean;
  value: string | null;
  onSaved: (url: string | null) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  async function send(url: string | null) {
    if (url && imageSlotCount(item.body_markdown) > 0 && !window.confirm(IMAGE_SLOT_SAVE_CHECK)) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch(api(brand, item.id, "published-url"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string | null; warning?: string; message?: string };
      if (res.ok) {
        onSaved(body.url ?? null);
        setDraft(body.url ?? "");
        setNote(body.warning ? { tone: "warn", text: `${URL_SAVED_TEXT} ${body.warning}` } : { tone: "ok", text: body.url == null ? "게시 주소를 지웠습니다." : URL_SAVED_TEXT });
      } else {
        setNote({ tone: "error", text: body.message ?? "저장하지 못했습니다. 잠시 뒤 다시 눌러 주세요." });
      }
    } catch {
      setNote({ tone: "error", text: "저장하지 못했습니다. 연결을 확인해 주세요." });
    } finally {
      setBusy(false);
    }
  }
  const inputId = `url-${item.id}`;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={inputId} className="whitespace-nowrap text-[15px] font-semibold text-ink-900 dark:text-ink-50">게시한 글 주소</label>
        <input
          id={inputId}
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://"
          value={draft}
          disabled={readOnly || busy}
          onChange={(event) => setDraft(event.target.value)}
          className="min-h-[44px] min-w-0 flex-1 basis-48 rounded-lg border border-hairline bg-surface px-3 text-sm"
        />
        <button
          type="button"
          disabled={readOnly || busy || draft.trim() === ""}
          onClick={() => void send(draft.trim())}
          className="min-h-[44px] rounded-lg bg-accent px-4 text-sm font-medium text-white disabled:opacity-50"
        >
          저장
        </button>
        {value ? (
          <button
            type="button"
            disabled={readOnly || busy}
            onClick={() => void send(null)}
            className="min-h-[44px] rounded-lg bg-ink-100 px-3 text-sm dark:bg-ink-800 disabled:opacity-50"
          >
            지우기
          </button>
        ) : null}
      </div>
      {note ? (
        <p role={note.tone === "error" ? "alert" : "status"} className={`mt-1 break-keep text-[13px] ${note.tone === "error" ? "text-rose-700 dark:text-rose-300" : note.tone === "warn" ? "text-amber-800 dark:text-amber-400" : "text-teal-700 dark:text-teal-400"}`}>
          {note.text}
        </p>
      ) : null}
    </div>
  );
}

function ContentDetail({
  brand,
  item,
  readOnly,
  state,
  clinicName,
  destination,
  onDestination,
  onChange,
  onBack,
  className,
}: {
  brand: string;
  clinicName: string;
  item: ClinicContentView;
  readOnly: boolean;
  state: LocalState;
  destination: ContentDestination;
  onDestination: (value: ContentDestination) => void;
  onChange: (next: Partial<LocalState>) => void;
  onBack: () => void;
  className: string;
}) {
  const short = isShortDestination(destination);
  const [tab, setTab] = useState<"body" | "images">("body");
  const [copiedBody, setCopiedBody] = useState(false);
  const locked = !state.confirmed;
  const images = item.image_prompts ?? [];
  const notes = item.reviewNotes ?? [];
  const status = statusOf(state);
  const slots = imageSlotCount(item.body_markdown);
  const shortText = shortPostText(item, state.url, destination);
  const body = stripLeadingTitle(item.body_markdown);
  const onBodyCopied = () => setCopiedBody(true);
  const tabs = [
    ["body", "미리보기"],
    ...(images.length > 0 ? [["images", `이미지 ${images.length}`]] : []),
  ] as Array<["body" | "images", string]>;
  return (
    <section aria-label={item.title} className={`min-w-0 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface ${className}`}>
      <header className="shrink-0 border-b border-hairline px-5 pb-4 pt-5 sm:px-7">
        <button type="button" onClick={onBack} className="mb-3 flex min-h-[40px] items-center gap-1 text-sm font-medium text-ink-700 lg:hidden dark:text-ink-200">
          <ChevronLeft className="h-4 w-4" />목록
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-[1_1_320px]">
            <div className="flex flex-wrap items-center gap-2">
              <Pill size="md" tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Pill>
              {item.content_kind ? <Pill size="md" tone="muted">{KIND_LABEL[item.content_kind]}</Pill> : null}
              {notes.length > 0 && !state.confirmed ? <Pill size="md" tone="warn">{REVIEW_NOTES_TITLE} {notes.length}</Pill> : null}
            </div>
            <h2 className="mt-3 break-keep text-xl font-bold leading-snug tracking-tight text-ink-900 sm:text-2xl dark:text-ink-50">{item.title}</h2>
            {item.rationale ? <p className="mt-1.5 break-keep text-[14px] text-ink-600 dark:text-ink-300">{item.rationale}</p> : null}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <label htmlFor={`destination-${item.id}`} className="whitespace-nowrap text-[14px] font-semibold text-ink-900 dark:text-ink-50">어디에 올리시나요?</label>
          <select
            id={`destination-${item.id}`}
            value={destination}
            onChange={(event) => { if (isContentDestination(event.target.value)) onDestination(event.target.value); }}
            className="min-h-[40px] min-w-0 rounded-lg border border-hairline bg-surface px-2.5 text-[14px] font-medium text-ink-900 dark:text-ink-50"
          >
            {DESTINATION_GROUPS.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </optgroup>
            ))}
          </select>
          {short ? (
            <CopyButton label="소식 복사" locked={locked} getText={() => shortText} />
          ) : (
            <>
              <CopyButton label="제목 복사" locked={locked} getText={() => item.title} />
              {destination === "naver_blog" ? (
                <CopyButton label="본문 복사" locked={locked} getText={() => markdownToNaverText(item.body_markdown)} getHtml={() => markdownToNaverHtml(item.body_markdown)} onCopied={onBodyCopied} />
              ) : destination === "website" ? (
                <>
                  <CopyButton label="본문 복사" locked={locked} getText={() => markdownToPlainText(body)} getHtml={() => markdownToHtml(body)} onCopied={onBodyCopied} />
                  <CopyButton label="HTML 코드 복사" locked={locked} getText={() => markdownToHtml(body)} onCopied={onBodyCopied} />
                  {item.summary ? <CopyButton label="요약 복사" locked={locked} getText={() => item.summary} /> : null}
                </>
              ) : (
                <CopyButton label="본문 복사" locked={locked} getText={() => markdownToPlainText(body)} onCopied={onBodyCopied} />
              )}
            </>
          )}
        </div>
        {copiedBody && !short && slots > 0 ? (
          <p role="status" className="mt-2 break-keep text-[14px] font-medium text-amber-800 dark:text-amber-400">이미지 자리 {slots}곳을 이미지로 바꿔 주세요.</p>
        ) : null}
      </header>

      {tabs.length > 1 ? (
        <div role="tablist" className="flex shrink-0 gap-1 border-b border-hairline px-3 sm:px-5">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`-mb-px min-h-[44px] border-b-2 px-3 text-[14px] font-medium transition-colors ${tab === key ? "border-accent text-ink-900 dark:text-ink-50" : "border-transparent text-ink-600 hover:text-ink-900 dark:text-ink-300"}`}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-7">
        <div hidden={tab !== "body"}>
          <ReviewNotesBox notes={notes} />
          <ContentDestinationPreview item={item} url={state.url} destination={destination} clinicName={clinicName} />
        </div>
        {images.length > 0 ? (
          <ol hidden={tab !== "images"} className="space-y-3">
            {images.map((image, index) => (
              <li key={index} className="min-w-0 rounded-xl border border-hairline p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-keep text-[15px] font-semibold text-ink-900 dark:text-ink-50">[이미지 자리: {index + 1}] {image.caption}</span>
                  <CopyButton label="이미지 설명 복사" locked={locked} getText={() => imagePromptCopyText(image)} />
                </div>
                <p className="mt-2 whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink-600 dark:text-ink-300">{imagePromptCopyText(image)}</p>
              </li>
            ))}
          </ol>
        ) : null}
      </div>

      <footer className="shrink-0 space-y-3 border-t border-hairline bg-surface-2 px-5 py-3 sm:px-7">
        {state.confirmed && !readOnly ? null : (
          <ConfirmBox brand={brand} item={item} readOnly={readOnly} confirmed={state.confirmed} onConfirmed={() => onChange({ confirmed: true })} />
        )}
        {/* 서버가 계산한 주소와 화면의 주소가 같을 때만 — 이 화면에서 주소를 바꿨으면 기준 시각도 바뀐다. */}
        {item.impact && state.url && state.url === item.published_url ? <ContentImpactBlock impact={item.impact} /> : null}
        {state.confirmed || state.url ? (
          <PublishedUrlBox brand={brand} item={item} readOnly={readOnly} value={state.url} onSaved={(url) => onChange({ url })} />
        ) : null}
      </footer>
    </section>
  );
}

const monthTitle = (month: string) => {
  const [y, m] = month.split("-");
  return `${y}년 ${Number(m)}월`;
};

/** 이번 달 글이 아직 없을 때의 안내. 상태를 모르면 가장 중립적인 문구. */
function StatusMessage({ status }: { status: ClinicContentStatus | null }) {
  if (!status || status.phase === "ready") return <p>이번 달 글은 아직 없습니다. 준비되면 이곳에 나타납니다.</p>;
  const { headline, detail } = contentStatusText(status);
  return (
    <div role="status">
      <p className="font-medium text-ink-900 dark:text-ink-50">{headline}</p>
      <p className="mt-1">{detail}</p>
    </div>
  );
}

const KIND_ORDER = (item: ClinicContentView) => (item.content_kind === "gap" ? 0 : item.content_kind === "strength" ? 1 : 2);

export function ClinicContentList({
  brand,
  clinicName = "우리 병원",
  items,
  readOnly,
  unavailable = false,
  status = null,
}: {
  brand: string;
  /** 소식 미리보기에 보일 병원 이름 */
  clinicName?: string;
  /** 저장된 순서 그대로(우선순위 순). 달 구분은 batch_month 로 한다 */
  items: ClinicContentView[];
  readOnly: boolean;
  unavailable?: boolean;
  /** 이번 달 글 상태. 홈과 같은 판정(content-status.ts). 못 읽었으면 null */
  status?: ClinicContentStatus | null;
}) {
  // 최신 달부터, 달 안에서는 부족한 주제 -> 강점 강화. 같은 묶음은 저장된 순서를 유지한다.
  const months = useMemo(() => Array.from(new Set(items.map((item) => item.batch_month ?? ""))).sort().reverse(), [items]);
  const ordered = useMemo(
    () => months.flatMap((month) => items.filter((item) => (item.batch_month ?? "") === month).sort((a, b) => KIND_ORDER(a) - KIND_ORDER(b))),
    [items, months],
  );
  const [local, setLocal] = useState<Record<string, Partial<LocalState>>>({});
  const stateOf = (item: ClinicContentView): LocalState => ({
    confirmed: local[item.id]?.confirmed ?? item.confirmed,
    url: local[item.id]?.url !== undefined ? (local[item.id].url as string | null) : item.published_url,
  });
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(ordered.find((item) => !item.confirmed)?.id ?? ordered[0]?.id ?? null);
  // 휴대폰 폭에서는 목록과 본문을 한 번에 하나만 보여 준다.
  const [showDetail, setShowDetail] = useState(false);
  // 올리는 곳은 이 브라우저에 기억한다. 저장소를 못 쓰면 기본값으로 동작한다.
  const destinationKey = `clinic-content-destination:${brand}`;
  const [destination, setDestination] = useState<ContentDestination>("naver_blog");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(destinationKey);
      if (isContentDestination(saved)) setDestination(saved);
    } catch {}
  }, [destinationKey]);
  const pickDestination = (value: ContentDestination) => {
    setDestination(value);
    try {
      window.localStorage.setItem(destinationKey, value);
    } catch {}
  };

  if (unavailable || ordered.length === 0) {
    return (
      <section className="rounded-2xl border border-hairline bg-surface p-5 text-[15px] text-ink-600 dark:text-ink-300">
        {unavailable ? "글 목록을 불러오지 못했습니다. 잠시 뒤 다시 열어 주세요." : <StatusMessage status={status} />}
      </section>
    );
  }

  const selected = ordered.find((item) => item.id === selectedId) ?? ordered[0];
  const countOf = (value: StatusFilter) => (value === "all" ? ordered.length : ordered.filter((item) => statusOf(stateOf(item)) === value).length);
  const visible = filter === "all" ? ordered : ordered.filter((item) => statusOf(stateOf(item)) === filter);
  const visibleMonths = months.filter((month) => visible.some((item) => (item.batch_month ?? "") === month));

  return (
    <div className="grid gap-4 pb-6 lg:-mb-12 lg:h-[calc(100vh-108px)] lg:min-h-[600px] lg:grid-cols-[340px_minmax(0,1fr)] lg:pb-0">
      <section aria-label="글 목록" className={`min-w-0 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface lg:flex ${showDetail ? "hidden" : "flex"}`}>
        <div className="shrink-0 border-b border-hairline p-4">
          <h2 className="text-[17px] font-semibold text-ink-900 dark:text-ink-50">게시할 글</h2>
          <div className="mt-3 flex gap-1.5 overflow-x-auto">
            {FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
                className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition-colors ${filter === value ? "bg-ink-900 text-white dark:bg-ink-50 dark:text-ink-900" : "bg-ink-100 text-ink-700 hover:bg-ink-200 dark:bg-ink-800 dark:text-ink-200"}`}
              >
                {value === "all" ? "전체" : STATUS_LABEL[value]} <span className="tabular-nums">{countOf(value)}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2">
          {visibleMonths.map((month) => (
            <div key={month}>
              <h3 className="px-2.5 pb-1.5 pt-1 text-[13px] font-semibold text-ink-600 dark:text-ink-300">{month ? monthTitle(month) : "이전"}</h3>
              <ul className="space-y-1">
                {visible.filter((item) => (item.batch_month ?? "") === month).map((item) => {
                  const status = statusOf(stateOf(item));
                  const active = item.id === selected.id;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        aria-current={active}
                        onClick={() => { setSelectedId(item.id); setShowDetail(true); }}
                        className={`w-full rounded-xl p-3 text-left transition-colors ${active ? "bg-accent-soft/60 dark:bg-accent/15" : "hover:bg-ink-50 dark:hover:bg-ink-800"}`}
                      >
                        <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink-700 dark:text-ink-200">
                          <span className={`h-2 w-2 rounded-full ${STATUS_DOT[status]}`} />
                          {STATUS_LABEL[status]}
                          {status === "unconfirmed" && (item.reviewNotes?.length ?? 0) > 0 ? (
                            <span className="ml-1 text-amber-800 dark:text-amber-400">· {REVIEW_NOTES_TITLE}</span>
                          ) : null}
                        </span>
                        <span className="mt-1 block break-keep text-[15px] font-semibold leading-snug text-ink-900 dark:text-ink-50">{item.title}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {visible.length === 0 ? <p className="p-4 text-center text-[14px] text-ink-600 dark:text-ink-300">해당하는 글이 없습니다.</p> : null}
        </div>
      </section>

      <ContentDetail
        key={selected.id}
        brand={brand}
        clinicName={clinicName}
        item={selected}
        readOnly={readOnly}
        state={stateOf(selected)}
        destination={destination}
        onDestination={pickDestination}
        onChange={(next) => setLocal((cur) => ({ ...cur, [selected.id]: { ...cur[selected.id], ...next } }))}
        onBack={() => setShowDetail(false)}
        className={`lg:flex ${showDetail ? "flex" : "hidden"}`}
      />
    </div>
  );
}
