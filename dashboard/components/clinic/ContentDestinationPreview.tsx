"use client";

import { ImageIcon } from "lucide-react";
import type { ClinicContentView } from "./ClinicContentList";
import {
  destinationLabel,
  isShortDestination,
  markdownToHtml,
  markdownToNaverHtml,
  markdownToPlainText,
  shortPostParts,
  stripLeadingTitle,
  withPreviewImageSlots,
  type ContentDestination,
} from "@/lib/clinic/content-copy";

const ARTICLE_STYLE =
  "min-w-0 max-w-full overflow-x-auto break-words text-[16px] leading-8 text-ink-800 dark:text-ink-100 [&_h1]:mb-3 [&_h1]:mt-8 [&_h1]:text-xl [&_h1]:font-bold [&_h2]:mb-3 [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-bold [&_h3]:mb-2 [&_h3]:mt-6 [&_h3]:text-[17px] [&_h3]:font-semibold [&_li]:ml-5 [&_ol]:list-decimal [&_p]:my-3 [&_table]:my-4 [&_table]:w-full [&_table]:text-[14px] [&_td]:border-t [&_td]:border-hairline [&_td]:px-4 [&_td]:py-3 [&_th]:whitespace-nowrap [&_th]:bg-surface-2 [&_th]:px-4 [&_th]:py-3 [&_th]:text-left [&_ul]:list-disc [&_[data-image-slot]]:my-5 [&_[data-image-slot]]:flex [&_[data-image-slot]]:min-h-[140px] [&_[data-image-slot]]:items-center [&_[data-image-slot]]:justify-center [&_[data-image-slot]]:rounded-xl [&_[data-image-slot]]:bg-ink-100 [&_[data-image-slot]]:px-4 [&_[data-image-slot]]:text-center [&_[data-image-slot]]:text-[14px] [&_[data-image-slot]]:text-ink-600 dark:[&_[data-image-slot]]:bg-ink-800 dark:[&_[data-image-slot]]:text-ink-300";

function ImageSlot({ caption, square = false }: { caption: string | undefined; square?: boolean }) {
  return (
    <div className={`flex flex-col items-center justify-center gap-1.5 bg-ink-100 px-4 text-center text-[14px] text-ink-600 dark:bg-ink-800 dark:text-ink-300 ${square ? "aspect-square" : "min-h-[180px]"}`}>
      <ImageIcon className="h-5 w-5" aria-hidden />
      <span className="break-keep">이미지는 직접 넣어 주세요{caption ? ` · ${caption}` : ""}</span>
    </div>
  );
}

function ClinicHeader({ name }: { name: string }) {
  return (
    <div className="flex items-center gap-2.5 px-4 py-3">
      <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[14px] font-bold text-teal-800 dark:bg-accent/15 dark:text-teal-300">{name.slice(0, 1)}</span>
      <span className="min-w-0 truncate text-[14px] font-semibold text-ink-900 dark:text-ink-50">{name}</span>
    </div>
  );
}

function PostText({ title, summary, link }: { title: string; summary: string; link: string }) {
  return (
    <div className="space-y-2 break-words px-4 pb-4 pt-3 text-[15px] leading-relaxed text-ink-800 dark:text-ink-100">
      <p className="font-semibold text-ink-900 dark:text-ink-50">{title}</p>
      {summary ? <p>{summary}</p> : null}
      {link ? <p className="text-teal-700 dark:text-teal-400">{link}</p> : null}
    </div>
  );
}

/** 짧은 소식 카드. 곳마다 이미지와 글의 놓이는 순서가 다르다. */
function ShortCard({ item, url, destination, clinicName }: { item: ClinicContentView; url: string | null; destination: ContentDestination; clinicName: string }) {
  const parts = shortPostParts(item, url, destination);
  const caption = item.image_prompts?.[0]?.caption;
  return (
    <div className="mx-auto max-w-[420px] overflow-hidden rounded-2xl border border-hairline bg-surface">
      {destination === "naver_place" ? (
        <>
          <ImageSlot caption={caption} />
          <PostText {...parts} />
        </>
      ) : destination === "instagram" ? (
        <>
          <ClinicHeader name={clinicName} />
          <ImageSlot caption={caption} square />
          <PostText {...parts} />
        </>
      ) : destination === "facebook_threads" ? (
        <>
          <ClinicHeader name={clinicName} />
          <PostText {...parts} />
          <ImageSlot caption={caption} />
        </>
      ) : (
        <>
          <ClinicHeader name={clinicName} />
          <ImageSlot caption={caption} />
          <PostText {...parts} />
        </>
      )}
    </div>
  );
}

/** 고른 곳에 맞춘 미리보기. 글자는 복사 버튼이 넣는 내용과 같은 변환을 쓴다. 이미지 칸은 화면 표시용이다. */
export function ContentDestinationPreview({
  item,
  url,
  destination,
  clinicName,
}: {
  item: ClinicContentView;
  url: string | null;
  destination: ContentDestination;
  clinicName: string;
}) {
  const captions = (item.image_prompts ?? []).map((image) => image.caption);
  const body = stripLeadingTitle(item.body_markdown);
  const standardHtml = withPreviewImageSlots(markdownToHtml(body), captions);
  const short = isShortDestination(destination);
  return (
    <div>
      <p className="mb-4 text-center text-[13px] font-medium text-ink-600 dark:text-ink-300">{destinationLabel(destination)} 미리보기 · 실제 화면과 다를 수 있습니다</p>

      {short ? (
        <>
          <ShortCard item={item} url={url} destination={destination} clinicName={clinicName} />
          {!url && destination !== "instagram" ? (
            <p className="mx-auto mt-3 max-w-[420px] break-keep text-center text-[14px] text-ink-600 dark:text-ink-300">게시 주소를 저장하면 글 링크가 함께 들어갑니다.</p>
          ) : null}
          {/* 확인은 글 전체에 대한 것이라, 소식만 올려도 전문을 읽을 수 있게 둔다. */}
          <h3 className="mb-1 mt-10 border-t border-hairline pt-6 text-[17px] font-bold text-ink-900 dark:text-ink-50">글 전체 내용</h3>
          <article aria-label={`${item.title} 본문`} className={ARTICLE_STYLE} dangerouslySetInnerHTML={{ __html: standardHtml }} />
        </>
      ) : destination === "naver_blog" ? (
        <div className="mx-auto max-w-[720px]">
          <h2 className="break-keep border-b border-hairline pb-5 text-[26px] font-bold leading-snug tracking-tight text-ink-900 dark:text-ink-50">{item.title}</h2>
          <article
            aria-label={`${item.title} 본문`}
            className={`mt-5 ${ARTICLE_STYLE}`}
            dangerouslySetInnerHTML={{ __html: withPreviewImageSlots(markdownToNaverHtml(item.body_markdown), captions) }}
          />
        </div>
      ) : destination === "website" ? (
        <div className="mx-auto max-w-[820px]">
          {item.summary ? (
            <div className="mb-8 rounded-xl border border-hairline p-4">
              <p className="text-[13px] font-semibold text-ink-600 dark:text-ink-300">검색 결과에 보일 수 있는 모습</p>
              <p className="mt-2 break-keep text-[17px] font-medium text-blue-700 dark:text-blue-400">{item.title}</p>
              <p className="mt-1 break-keep text-[14px] leading-relaxed text-ink-700 dark:text-ink-200">{item.summary}</p>
            </div>
          ) : null}
          <h2 className="break-keep text-[30px] font-bold leading-snug tracking-tight text-ink-900 dark:text-ink-50">{item.title}</h2>
          <article aria-label={`${item.title} 본문`} className={`mt-4 ${ARTICLE_STYLE}`} dangerouslySetInnerHTML={{ __html: standardHtml }} />
        </div>
      ) : (
        <div className="mx-auto max-w-[720px] rounded-xl border border-hairline p-5">
          <p className="font-semibold text-ink-900 dark:text-ink-50">{item.title}</p>
          <p className="mt-4 whitespace-pre-wrap break-words text-[15px] leading-7 text-ink-800 dark:text-ink-100">{markdownToPlainText(body)}</p>
        </div>
      )}
    </div>
  );
}
