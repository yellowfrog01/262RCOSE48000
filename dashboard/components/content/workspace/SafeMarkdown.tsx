"use client";

import type { ReactNode } from "react";

export function safePreviewHref(value: string): string | null {
  if (/^\/(?!\/)/.test(value)) return value;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

export function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(!)?\[([^\]]+)]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    if (match[2] && match[3]) {
      const href = safePreviewHref(match[3]);
      if (match[1] && href) {
        // 이미지 자리 업로드로 들어온 실제 이미지(![캡션](URL)) — 발행 시
        // assertSafeGeneratedMarkdown이 콘텐츠 이미지 스토리지 origin 밖의
        // URL은 계속 막으므로, 여기 도달하는 건 운영자가 업로드해 검증된
        // URL뿐이다(LLM이 스스로 만든 이미지 링크는 여전히 거부됨).
        nodes.push(
          <img
            key={`${keyPrefix}-image-${match.index}`}
            src={href}
            alt={match[2]}
            loading="lazy"
            className="my-2 w-full rounded-xl border border-ink-100 object-cover"
          />,
        );
      } else if (match[1] || !href) {
        nodes.push(match[2]);
      } else {
        const external = /^https?:\/\//i.test(href);
        nodes.push(
          <a
            key={`${keyPrefix}-link-${match.index}`}
            href={href}
            {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
            className="font-medium text-accent underline decoration-accent/30 underline-offset-2 hover:decoration-accent"
          >
            {match[2]}
          </a>,
        );
      }
    } else if (match[4]) {
      nodes.push(
        <strong
          key={`${keyPrefix}-strong-${match.index}`}
          className="font-semibold text-ink-900"
        >
          {match[4]}
        </strong>,
      );
    } else if (match[5]) {
      nodes.push(
        <code
          key={`${keyPrefix}-code-${match.index}`}
          className="rounded bg-ink-100 px-1 py-0.5 text-[0.9em] text-ink-800"
        >
          {match[5]}
        </code>,
      );
    }
    cursor = pattern.lastIndex;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

export function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function isTableDivider(line: string): boolean {
  const cells = tableCells(line);
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell))
  );
}

export function SafeMarkdown({ markdown }: { markdown: string }) {
  const lines = markdown.split(/\r?\n/);
  const blocks: ReactNode[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const line = raw.trimEnd();
    const nextLine = lines[index + 1]?.trimEnd() ?? "";
    if (
      line.includes("|") &&
      nextLine.includes("-") &&
      isTableDivider(nextLine)
    ) {
      const headers = tableCells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|")) {
        rows.push(tableCells(lines[index] ?? ""));
        index += 1;
      }
      index -= 1;
      blocks.push(
        <div
          key={`table-${index}`}
          className="my-5 overflow-x-auto rounded-xl border border-ink-100"
        >
          <table className="min-w-full border-collapse text-left text-sm">
            <thead className="bg-ink-50 text-ink-800">
              <tr>
                {headers.map((cell, cellIndex) => (
                  <th
                    key={`table-${index}-head-${cellIndex}`}
                    className="border-b border-ink-100 px-3 py-2.5 font-semibold"
                  >
                    {renderInlineMarkdown(
                      cell,
                      `table-${index}-head-${cellIndex}`,
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr
                  key={`table-${index}-row-${rowIndex}`}
                  className="border-b border-ink-100 last:border-b-0"
                >
                  {headers.map((_, cellIndex) => (
                    <td
                      key={`table-${index}-row-${rowIndex}-${cellIndex}`}
                      className="px-3 py-2.5 align-top"
                    >
                      {renderInlineMarkdown(
                        row[cellIndex] ?? "",
                        `table-${index}-row-${rowIndex}-${cellIndex}`,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (!line.trim()) {
      blocks.push(<div key={`space-${index}`} className="h-3" aria-hidden />);
      continue;
    }
    // 이미지 업로드로 자리가 치환된 줄 — 문단(<p>)으로 감싸지 않고 단독 블록으로 그린다.
    const soloImage = line.trim().match(/^!\[([^\]]*)]\(([^)\s]+)\)$/);
    if (soloImage) {
      const href = safePreviewHref(soloImage[2]);
      blocks.push(
        href ? (
          <img
            key={`image-${index}`}
            src={href}
            alt={soloImage[1]}
            loading="lazy"
            className="my-4 w-full rounded-xl border border-ink-100 object-cover"
          />
        ) : (
          <p key={`image-fallback-${index}`}>{soloImage[1]}</p>
        ),
      );
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const className =
        level === 1
          ? "mb-3 mt-4 text-2xl font-bold tracking-tight text-ink-900"
          : level === 2
            ? "mb-2 mt-7 text-xl font-semibold tracking-tight text-ink-900"
            : "mb-1.5 mt-5 text-base font-semibold text-ink-900";
      const children = renderInlineMarkdown(heading[2], `heading-${index}`);
      if (level === 1) {
        blocks.push(
          <h1 key={`heading-${index}`} className={className}>
            {children}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={`heading-${index}`} className={className}>
            {children}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={`heading-${index}`} className={className}>
            {children}
          </h3>,
        );
      }
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      blocks.push(
        <div key={`bullet-${index}`} className="flex gap-2 pl-1">
          <span className="mt-[11px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <span>{renderInlineMarkdown(bullet[1], `bullet-${index}`)}</span>
        </div>,
      );
      continue;
    }
    const numbered = line.match(/^(\d+)\.\s+(.+)$/);
    if (numbered) {
      blocks.push(
        <div key={`number-${index}`} className="flex gap-2 pl-1">
          <span className="min-w-5 font-semibold tabular-nums text-accent">
            {numbered[1]}.
          </span>
          <span>{renderInlineMarkdown(numbered[2], `number-${index}`)}</span>
        </div>,
      );
      continue;
    }
    const quote = line.match(/^>\s?(.+)$/);
    if (quote) {
      blocks.push(
        <blockquote
          key={`quote-${index}`}
          className="my-3 rounded-r-xl border-l-2 border-accent bg-accent-soft/40 px-4 py-2 text-ink-700"
        >
          {renderInlineMarkdown(quote[1], `quote-${index}`)}
        </blockquote>,
      );
      continue;
    }
    blocks.push(
      <p key={`paragraph-${index}`}>
        {renderInlineMarkdown(line, `paragraph-${index}`)}
      </p>,
    );
  }

  return (
    <article className="mx-auto max-w-[820px] text-[15px] leading-7 text-ink-700">
      {blocks}
    </article>
  );
}

/**
 * 이미지 자리(〔이미지: 캡션〕) 관리 패널 — 프롬프트 복사 + 파일 업로드.
 * 이미지는 여기서 생성하지 않는다. 운영자가 클링 등에서 직접 만들어 온
 * 파일을 첨부하면, 해당 자리를 실제 `![캡션](URL)`로 치환해 draft에 반영한다
 * (저장은 기존 "저장" 버튼을 눌러야 확정된다).
 */
