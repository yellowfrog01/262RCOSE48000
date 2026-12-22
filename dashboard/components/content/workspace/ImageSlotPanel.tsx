"use client";

import { useEffect, useMemo, useState } from "react";
import { Clipboard, ImagePlus, Loader2, Upload } from "lucide-react";
import { buildImagePrompt, parseImageSlots } from "@/lib/content/image-prompts";

export function ImageSlotPanel({
  brand,
  itemId,
  bodyMarkdown,
  disabled,
  onReplace,
  onNotice,
  onError,
}: {
  brand: string;
  itemId: string;
  bodyMarkdown: string;
  disabled: boolean;
  onReplace: (index: number, url: string) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
}) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [uploadingIndex, setUploadingIndex] = useState<number | null>(null);
  const [accentColor, setAccentColor] = useState("");
  const slots = useMemo(() => parseImageSlots(bodyMarkdown), [bodyMarkdown]);
  const colorStorageKey = `content-image-accent-color:${brand}`;

  useEffect(() => {
    try {
      setAccentColor(window.localStorage.getItem(colorStorageKey) ?? "");
    } catch {
      // localStorage 접근 불가(프라이빗 모드 등) — 빈 값으로 둔다.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colorStorageKey]);

  function changeAccentColor(value: string) {
    setAccentColor(value);
    try {
      if (value.trim()) window.localStorage.setItem(colorStorageKey, value);
      else window.localStorage.removeItem(colorStorageKey);
    } catch {
      // 저장 실패는 무시 — 이번 세션 동안만 값이 유지된다.
    }
  }

  if (slots.length === 0) return null;

  async function copyPrompt(index: number, caption: string, kind: "hero" | "section") {
    const prompt = buildImagePrompt({ kind, caption, accentColor });
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
    } catch {
      onError("클립보드 복사에 실패했습니다. 브라우저 권한을 확인해 주세요.");
    }
  }

  async function uploadFile(index: number, file: File) {
    setUploadingIndex(index);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("slot_index", String(index));
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(itemId)}/images`,
        { method: "POST", body: form },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        url?: string;
        error?: string;
      };
      if (!response.ok || !payload.url) {
        throw new Error(payload.error || "content_image_failed");
      }
      onReplace(index, payload.url);
      onNotice(`이미지 자리 ${index + 1}에 반영했습니다 — 저장을 눌러 확정하세요.`);
    } catch (cause) {
      onError(
        cause instanceof Error && cause.message === "content_image_invalid"
          ? "이미지 형식(PNG/JPEG/WEBP)이나 용량(8MB 이하)을 확인해 주세요."
          : "이미지 업로드에 실패했습니다.",
      );
    } finally {
      setUploadingIndex(null);
    }
  }

  return (
    <div className="space-y-2 rounded-xl border border-ink-100 bg-ink-50/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-ink-600">
          이미지 자리 {slots.filter((slot) => slot.status === "filled").length}/{slots.length}곳 완료 — 프롬프트를 복사해 직접 생성하거나, 만든 이미지를 업로드하세요. 채워진 자리도 다시 업로드하면 바뀝니다.
        </div>
        <label className="flex items-center gap-1.5 text-xs text-ink-600">
          키 컬러
          <input
            type="text"
            value={accentColor}
            onChange={(event) => changeAccentColor(event.target.value)}
            placeholder="#3182F6"
            className="h-7 w-24 rounded-md border border-ink-200 px-2 text-xs outline-none focus:ring-2 focus:ring-accent/20"
          />
          <input
            type="color"
            value={/^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : "#3182f6"}
            onChange={(event) => changeAccentColor(event.target.value)}
            className="h-7 w-7 cursor-pointer rounded border border-ink-200 bg-transparent p-0"
            aria-label="키 컬러 선택"
          />
        </label>
      </div>
      {slots.map((slot) => (
        <div
          key={slot.index}
          className="flex flex-col gap-2 rounded-lg bg-white p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {slot.status === "filled" && slot.url ? (
              <img
                src={slot.url}
                alt={slot.caption}
                className="h-12 w-12 shrink-0 rounded-lg border border-ink-100 object-cover"
              />
            ) : (
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-dashed border-ink-200 text-ink-300">
                <ImagePlus className="h-4 w-4" />
              </span>
            )}
            <div className="min-w-0">
              <div>
                <span className="mr-2 rounded-full bg-accent-soft px-2 py-0.5 font-semibold text-accent">
                  {slot.kind === "hero" ? "표지" : `본문 ${slot.index}`}
                </span>
                <span
                  className={`mr-2 rounded-full px-2 py-0.5 font-semibold ${
                    slot.status === "filled"
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-amber-50 text-amber-700"
                  }`}
                >
                  {slot.status === "filled" ? "완료" : "비어 있음"}
                </span>
              </div>
              <span className="text-ink-600">{slot.caption}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => copyPrompt(slot.index, slot.caption, slot.kind)}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-200 px-2.5 py-1.5 font-medium text-ink-700 transition hover:bg-ink-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Clipboard className="h-3.5 w-3.5" />
              {copiedIndex === slot.index ? "복사됨" : "프롬프트 복사"}
            </button>
            <label
              className={`inline-flex items-center gap-1 rounded-lg border border-ink-200 px-2.5 py-1.5 font-medium text-ink-700 transition hover:bg-ink-50 ${
                disabled || uploadingIndex === slot.index ? "cursor-not-allowed opacity-60" : "cursor-pointer"
              }`}
            >
              {uploadingIndex === slot.index ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {slot.status === "filled" ? "다시 업로드" : "업로드"}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                disabled={disabled || uploadingIndex === slot.index}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void uploadFile(slot.index, file);
                }}
              />
            </label>
          </div>
        </div>
      ))}
    </div>
  );
}
