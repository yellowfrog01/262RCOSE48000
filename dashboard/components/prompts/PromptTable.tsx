"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search, Compass, BadgeCheck, Users, Swords, type LucideIcon } from "lucide-react";
import { CATEGORY_LABELS, CATEGORY_DESCRIPTIONS, CATEGORY_ORDER, CATEGORY_COLORS } from "@/lib/constants";
import { MetricBar } from "@/components/primitives/MetricBar";
import { coreMetric, severityOf, verdictText, type SeverityLevel } from "@/lib/prompts/metrics";
import type { ByPrompt } from "@/types";
import { promptOriginalText } from "@/lib/prompts/display";

// 정렬 순위 — 좋은 것부터(양호 → 주의 → 치명 → 미상)
const GOOD_FIRST_RANK: Record<SeverityLevel, number> = { good: 0, warn: 1, critical: 2, unknown: 3 };

const TYPE_SORT_ORDER: Record<string, number> = {
  NEUTRAL: 0,
  BRAND_ONLY: 1,
  COMP_ONLY: 2,
  H2H: 3,
};

// 탭/섹션 제목 라벨 — 진단 페이지와 동일 워딩.
const TAB_LABELS: Record<string, string> = {
  NEUTRAL: "중립 질문",
  BRAND_ONLY: "브랜드 긍정",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
};

// 유형별 어울리는 아이콘.
const TAB_ICONS: Record<string, LucideIcon> = {
  NEUTRAL: Compass, // 브랜드 모르고 탐색
  BRAND_ONLY: BadgeCheck, // 브랜드 직접 지목
  COMP_ONLY: Users, // 경쟁사 대안
  H2H: Swords, // 정면 비교
};

// 직전 회차 대비 핵심 지표 변화(%p). 모든 유형에서 값↑ = 좋음이므로 상승=초록.
// 주의: 프롬프트(행) 단위 표본은 반복 2~3회 수준이라 검출 한계(MDE)가 수십 pp에
// 달한다 — 여기의 ▲/▼ 는 드릴다운 관찰용이며 개선/악화의 통계적 근거가 아니다
// (카드/배너 레벨은 MDE 독트린 적용됨). 툴팁에 명시.
function DeltaInline({ current, previous }: { current: number; previous: number | null }) {
  if (previous === null || !Number.isFinite(previous)) {
    return <span className="text-[11px] text-ink-300" title="직전 회차 데이터 없음">—</span>;
  }
  const delta = current - previous;
  if (Math.abs(delta) < 0.05) {
    return (
      <span className="text-[11px] tabular-nums text-ink-400" title="직전 회차와 동일">― 0%p</span>
    );
  }
  const up = delta > 0;
  return (
    <span
      className={`text-[12px] font-medium tabular-nums ${up ? "text-teal-600" : "text-rose-600"}`}
      title={`직전 회차 ${previous.toFixed(1)}% → 현재 ${current.toFixed(1)}% · 행 단위 표본은 검출 한계 미만일 수 있음(관찰용 — 개선 근거 아님)`}
    >
      {up ? "▲" : "▼"} {Math.abs(delta).toFixed(1)}%p
    </span>
  );
}

type Segment = {
  code: string;
  label: string;
  description: string;
  color: string;
  rows: ByPrompt[];
  avg: number;
  metricLabel: string;
};

// 가치 축 정의 — 서버(page)에서 보편 5축 + 브랜드 축을 내려준다.
export type AxisOption = {
  id: string;
  label: string;
  kind: "universal" | "brand";
};

export function PromptTable({
  brand,
  rows: initialRows,
  axes = [],
  prevValues = {},
  pausedInit = [],
  engineParam = null,
  readOnly = false,
}: {
  brand: string;
  rows: ByPrompt[];
  axes?: AxisOption[];
  prevValues?: Record<string, number | null>;
  pausedInit?: string[];
  engineParam?: string | null;
  readOnly?: boolean;
}) {
  const router = useRouter();
  const [rows, setRows] = useState<ByPrompt[]>(initialRows);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const qParam = params.get("q");
    if (qParam) {
      setQuery(qParam);
    }
  }, []);

  const [paused, setPausedState] = useState<Set<string>>(() => new Set(pausedInit));
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [revealPausedSignal, setRevealPausedSignal] = useState(0);

  // Modals state
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  // Add Form state
  const [addCategory, setAddCategory] = useState<"NEUTRAL" | "BRAND_ONLY" | "COMP_ONLY" | "H2H">("NEUTRAL");
  const [addSubcategory, setAddSubcategory] = useState("");
  const [addTargetCompetitor, setAddTargetCompetitor] = useState("");
  const [addPersona, setAddPersona] = useState("");
  const [addPromptText, setAddPromptText] = useState("");
  const [addChangeNote, setAddChangeNote] = useState("");

  // Edit Form state
  const [editPromptId, setEditPromptId] = useState("");
  const [editSubcategory, setEditSubcategory] = useState("");
  const [editTargetCompetitor, setEditTargetCompetitor] = useState("");
  const [editPersona, setEditPersona] = useState("");
  const [editPromptText, setEditPromptText] = useState("");
  const [editChangeNote, setEditChangeNote] = useState("");

  const clearSelection = () => setSelected(new Set());

  // Auto-generate prompt ID
  const nextPromptId = useMemo(() => {
    const categoryPrefix = addCategory;
    const existingIds = rows
      .filter((r) => r.category_code === categoryPrefix)
      .map((r) => {
        const parts = r.prompt_id.split("-");
        const num = parseInt(parts[1], 10);
        return isNaN(num) ? 0 : num;
      });
    const maxNum = existingIds.length > 0 ? Math.max(...existingIds) : 0;
    return `${categoryPrefix}-${String(maxNum + 1).padStart(3, "0")}`;
  }, [rows, addCategory]);

  // 측정 중단/재개
  const setPaused = async (ids: string[], pausedVal: boolean) => {
    const previous = new Set(paused);
    setPausedState((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (pausedVal ? next.add(id) : next.delete(id)));
      return next;
    });
    try {
      const response = await fetch(`/api/brands/${brand}/measurement`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt_ids: ids, paused: pausedVal }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = (await response.json()) as { paused?: unknown };
      if (!Array.isArray(payload.paused)) throw new Error("invalid measurement response");
      setPausedState(new Set(payload.paused.map((id) => String(id))));
    } catch (error) {
      setPausedState(previous);
      console.error("측정 상태 변경 실패:", error);
    }
  };

  // 추가 서브밋
  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addPromptText.trim()) return;

    let categoryLabel = "중립";
    if (addCategory === "BRAND_ONLY") categoryLabel = "브랜드 지명";
    else if (addCategory === "COMP_ONLY") categoryLabel = "경쟁사 대안";
    else if (addCategory === "H2H") categoryLabel = "직접 비교";

    const payload = {
      prompt_id: nextPromptId,
      category_code: addCategory,
      category: categoryLabel,
      subcategory: addSubcategory.trim(),
      prompt_text: addPromptText.trim(),
      target_competitor: addTargetCompetitor.trim(),
      persona: addPersona.trim(),
      change_note: addChangeNote.trim(),
    };

    try {
      const resp = await fetch(`/api/brands/${brand}/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const newRow: ByPrompt = {
          prompt_id: payload.prompt_id,
          category_code: payload.category_code,
          category: payload.category,
          subcategory: payload.subcategory,
          prompt_text_original: "",
          value_axis: "",
          target_competitor: payload.target_competitor,
          intent_id: "",
          intent_source: "",
          source_volume: null,
          is_longtail: false,
          lang: "ko",
          runs: 0,
          mention_count: 0,
          mention_rate: 0,
          recommendation_count: 0,
          recommendation_rate: 0,
          top1_count: 0,
          top1_rate: 0,
          top3_count: 0,
          top3_rate: 0,
          clarification_count: 0,
          off_topic_count: 0,
          evasion_count: 0,
          insufficient_info_count: 0,
          insufficient_total_count: 0,
          insufficient_partial_count: 0,
          positive_count: 0,
          neutral_count: 0,
          negative_count: 0,
          wins: 0,
          losses: 0,
          draws: 0,
          surfaced_count: 0,
          co_mentioned_count: 0,
          not_surfaced_count: 0,
          prompt_text: payload.prompt_text,
          sample_response_preview: "",
          all_responses: "",
          all_mentioned_brands: "",
          recommended_brands: "",
      };
      setRows((prev) => [...prev, newRow]);
      setIsAddOpen(false);
      // Reset form
      setAddPromptText("");
      setAddSubcategory("");
      setAddTargetCompetitor("");
      setAddPersona("");
      setAddChangeNote("");
    } catch (err) {
      console.error("프롬프트 추가 실패:", err);
    }
  };

  // 수정 오픈
  const openEditModal = () => {
    const selId = Array.from(selected)[0];
    const target = rows.find((r) => r.prompt_id === selId) as any;
    if (!target) return;
    setEditPromptId(target.prompt_id);
    setEditSubcategory(target.subcategory || "");
    setEditTargetCompetitor(target.target_competitor || "");
    setEditPersona(target.persona || "");
    // [v9] 비-ko 질문은 표시값이 한국어 뜻이므로, 편집은 audit 에 실제로 들어가는 원어를 대상으로 한다.
    setEditPromptText(target.prompt_text_original || target.prompt_text || "");
    setEditChangeNote(target.change_note || "");
    setIsEditOpen(true);
  };

  // 수정 서브밋
  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editPromptText.trim()) return;

    const payload = {
      prompt_id: editPromptId,
      subcategory: editSubcategory.trim(),
      prompt_text: editPromptText.trim(),
      target_competitor: editTargetCompetitor.trim(),
      persona: editPersona.trim(),
      change_note: editChangeNote.trim(),
    };

    try {
      const resp = await fetch(`/api/brands/${brand}/prompts`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setRows((prev) =>
        prev.map((r) => (r.prompt_id === editPromptId ? { ...r, ...payload } : r))
      );
      setIsEditOpen(false);
      clearSelection();
    } catch (err) {
      console.error("프롬프트 수정 실패:", err);
    }
  };

  // 삭제 서브밋
  const handleDeleteSubmit = async () => {
    const sel = Array.from(selected);
    try {
      const responses = await Promise.all(
        sel.map((id) =>
          fetch(`/api/brands/${brand}/prompts?prompt_id=${id}`, {
            method: "DELETE",
          })
        )
      );
      const failed = responses.find((response) => !response.ok);
      if (failed) throw new Error(`HTTP ${failed.status}`);
      setRows((prev) => prev.filter((r) => !sel.includes(r.prompt_id)));
      setIsDeleteOpen(false);
      clearSelection();
    } catch (err) {
      console.error("프롬프트 삭제 실패:", err);
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) =>
      q === ""
        ? true
        : r.prompt_id.toLowerCase().includes(q) ||
          (r.prompt_text || "").toLowerCase().includes(q) ||
          (r.sample_response_preview || "").toLowerCase().includes(q) ||
          (r.all_responses || "").toLowerCase().includes(q) ||
          (r.all_mentioned_brands || "").toLowerCase().includes(q),
    );
  }, [rows, query]);

  const activeSegment = useMemo<Segment | null>(() => {
    const segRows = [...filtered].sort((a, b) => {
      const orderA = TYPE_SORT_ORDER[a.category_code] ?? 99;
      const orderB = TYPE_SORT_ORDER[b.category_code] ?? 99;
      if (orderA !== orderB) return orderA - orderB;
      return coreMetric(b).value - coreMetric(a).value;
    });
    const metrics = segRows.map(coreMetric);
    const avg = metrics.length ? metrics.reduce((s, m) => s + m.value, 0) / metrics.length : 0;
    return {
      code: "ALL",
      label: "전체",
      description: "등록된 전체 프롬프트 시나리오 목록입니다.",
      color: "#71717a",
      rows: segRows,
      avg,
      metricLabel: "핵심 지표",
    };
  }, [filtered]);

  const segRows = activeSegment?.rows ?? [];
  const activeCount = segRows.filter((r) => !paused.has(r.prompt_id)).length;
  const pausedCount = segRows.filter((r) => paused.has(r.prompt_id)).length;
  const runsSet = Array.from(new Set(segRows.map((r) => r.runs))).sort((a, b) => a - b);
  const repeatText =
    runsSet.length === 0
      ? ""
      : runsSet.length === 1
        ? `${runsSet[0]}회`
        : `${runsSet[0]}~${runsSet[runsSet.length - 1]}회`;

  return (
    <div className="flex h-full flex-col">
      {/* 타이틀 + 메타 배지·검색 한 줄 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[16px] font-bold text-ink-900 dark:text-ink-50">전체 프롬프트 시나리오</h2>
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-500">
          {!readOnly ? (
            <button
              type="button"
              onClick={() => setIsAddOpen(true)}
              className="rounded-md bg-accent px-3 py-1 font-semibold text-white transition hover:bg-accent-active"
            >
              프롬프트 추가
            </button>
          ) : null}
          <span className="rounded-md bg-ink-100 dark:bg-ink-800 px-2 py-1 text-ink-700 dark:text-ink-300">
            활성 <span className="font-semibold text-ink-900 dark:text-ink-50">{activeCount}건</span>
          </span>
          {pausedCount > 0 ? (
            <button
              type="button"
              onClick={() => setRevealPausedSignal((n) => n + 1)}
              title="측정 중단 목록 보기"
              className="rounded-md bg-ink-100 dark:bg-ink-800 px-2 py-1 text-ink-700 dark:text-ink-300 transition hover:bg-ink-200 dark:hover:bg-ink-700"
            >
              중단 <span className="font-semibold text-ink-900 dark:text-ink-50">{pausedCount}건</span>
            </button>
          ) : null}
          {repeatText ? (
            <span className="rounded-md bg-ink-100 dark:bg-ink-800 px-2 py-1 text-ink-700 dark:text-ink-300">
              반복 <span className="font-semibold text-ink-900 dark:text-ink-50">{repeatText}</span>
            </span>
          ) : null}
          <div className="relative w-56">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-400"
              strokeWidth={2}
            />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="프롬프트 · 응답 검색"
              className="w-full rounded-lg border-0 bg-surface py-1 pl-8 pr-2.5 text-[12px] text-ink-700 placeholder:text-ink-400 focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* 선택 액션바 — 화면 하단 고정 floating (스크롤 없이 항상 보임) */}
      {!readOnly && selected.size > 0 ? (
        (() => {
          const sel = Array.from(selected);
          const hasActiveSel = sel.some((id) => !paused.has(id));
          const hasPausedSel = sel.some((id) => paused.has(id));
          const singleSelected = selected.size === 1;

          return (
            <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
              <div className="pointer-events-auto flex items-center gap-2 rounded-xl bg-accent px-3 py-2 text-[13px] text-white shadow-2xl">
                <span className="font-semibold">{selected.size}개 선택됨</span>
                <span className="h-4 w-px bg-white/30" />
                {singleSelected ? (
                  <button
                    type="button"
                    onClick={openEditModal}
                    className="rounded-md px-2 py-1 font-medium text-white hover:bg-white/15"
                  >
                    수정
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setIsDeleteOpen(true)}
                  className="rounded-md px-2 py-1 font-medium text-white hover:bg-white/15"
                >
                  삭제
                </button>
                <span className="h-4 w-px bg-white/30" />
                {hasActiveSel ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPaused(sel, true);
                      clearSelection();
                    }}
                    className="rounded-md px-2 py-1 font-medium text-white hover:bg-white/15"
                  >
                    측정 중단
                  </button>
                ) : null}
                {hasPausedSel ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPaused(sel, false);
                      clearSelection();
                    }}
                    className="rounded-md px-2 py-1 font-medium text-white hover:bg-white/15"
                  >
                    측정 재개
                  </button>
                ) : null}
                <span className="h-4 w-px bg-white/30" />
                <button
                  type="button"
                  onClick={clearSelection}
                  className="rounded-md px-2 py-1 text-white/80 hover:bg-white/15"
                >
                  선택 해제
                </button>
              </div>
            </div>
          );
        })()
      ) : null}

      {/* 활성 유형 카드 — 남은 높이를 가득 채움 */}
      <div className="min-h-0 flex-1">
        {activeSegment ? (
          <SegmentCard
            brand={brand}
            seg={activeSegment}
            axes={axes}
            prevValues={prevValues}
            paused={paused}
            selected={selected}
            setSelected={setSelected}
            revealPausedSignal={revealPausedSignal}
            engineParam={engineParam}
            readOnly={readOnly}
          />
        ) : (
          <div className="rounded-2xl border border-hairline bg-surface px-4 py-12 text-center text-[13px] text-ink-500">
            조건에 맞는 프롬프트가 없습니다.
          </div>
        )}
      </div>

      {/* ─────────────────────────────────────────────────────────────────── */}
      {/* 1. 프롬프트 추가 모달 */}
      {/* ─────────────────────────────────────────────────────────────────── */}
      {!readOnly && isAddOpen ? (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-ink-950 p-6 shadow-2xl border border-hairline transition-all">
            <h3 className="mb-4 text-[16px] font-bold text-ink-900 dark:text-ink-50">프롬프트 추가</h3>
            <form onSubmit={handleAddSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">유형</label>
                  <select
                    value={addCategory}
                    onChange={(e) => setAddCategory(e.target.value as any)}
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none"
                  >
                    <option value="NEUTRAL">중립 질문 (NEUTRAL)</option>
                    <option value="BRAND_ONLY">브랜드 긍정 (BRAND_ONLY)</option>
                    <option value="COMP_ONLY">경쟁사 대안 (COMP_ONLY)</option>
                    <option value="H2H">직접 비교 (H2H)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">생성될 ID (자동)</label>
                  <input
                    value={nextPromptId}
                    disabled
                    className="w-full rounded-lg border border-hairline bg-ink-50 px-3 py-2 text-[12px] text-ink-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">서브분류 (Subcategory)</label>
                  <input
                    value={addSubcategory}
                    onChange={(e) => setAddSubcategory(e.target.value)}
                    placeholder="예: CAT, SYM, ALT"
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 placeholder:text-ink-400 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">페르소나 (Persona)</label>
                  <input
                    value={addPersona}
                    onChange={(e) => setAddPersona(e.target.value)}
                    placeholder="예: P1, P2"
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 placeholder:text-ink-400 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-ink-500 mb-1">비교 경쟁사 (H2H/대안 필수)</label>
                <input
                  value={addTargetCompetitor}
                  onChange={(e) => setAddTargetCompetitor(e.target.value)}
                  placeholder="예: 이지케이 (Easy-K) 요실금치료기"
                  className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 placeholder:text-ink-400 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-ink-500 mb-1">질문 텍스트 (Prompt Text) *</label>
                <textarea
                  value={addPromptText}
                  onChange={(e) => setAddPromptText(e.target.value)}
                  required
                  rows={3}
                  placeholder="AI 검색 엔진에 던질 프롬프트 질문을 입력하세요."
                  className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 placeholder:text-ink-400 focus:outline-none resize-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-ink-500 mb-1">변경 비고 (Change Note)</label>
                <input
                  value={addChangeNote}
                  onChange={(e) => setAddChangeNote(e.target.value)}
                  placeholder="예: 페르소나 주입, 카테고리 구체화"
                  className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 placeholder:text-ink-400 focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddOpen(false)}
                  className="rounded-lg bg-ink-100 dark:bg-ink-800 px-4 py-2 text-[12px] font-semibold text-ink-700 dark:text-ink-300 hover:bg-ink-200 dark:hover:bg-ink-700"
                >
                  취소
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:bg-accent-active"
                >
                  프롬프트 등록
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* ─────────────────────────────────────────────────────────────────── */}
      {/* 2. 프롬프트 수정 모달 */}
      {/* ─────────────────────────────────────────────────────────────────── */}
      {!readOnly && isEditOpen ? (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-ink-950 p-6 shadow-2xl border border-hairline transition-all">
            <h3 className="mb-4 text-[16px] font-bold text-ink-900 dark:text-ink-50">프롬프트 수정</h3>
            <form onSubmit={handleEditSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">프롬프트 ID</label>
                  <input
                    value={editPromptId}
                    disabled
                    className="w-full rounded-lg border border-hairline bg-ink-50 px-3 py-2 text-[12px] text-ink-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">서브분류 (Subcategory)</label>
                  <input
                    value={editSubcategory}
                    onChange={(e) => setEditSubcategory(e.target.value)}
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">비교 경쟁사</label>
                  <input
                    value={editTargetCompetitor}
                    onChange={(e) => setEditTargetCompetitor(e.target.value)}
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-ink-500 mb-1">페르소나</label>
                  <input
                    value={editPersona}
                    onChange={(e) => setEditPersona(e.target.value)}
                    className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-ink-500 mb-1">질문 텍스트 (Prompt Text) * <span className="font-normal text-ink-400">— 일본어·영어 질문은 AI에 실제로 입력되는 원어를 편집합니다</span></label>
                <textarea
                  value={editPromptText}
                  onChange={(e) => setEditPromptText(e.target.value)}
                  required
                  rows={3}
                  className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none resize-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-ink-500 mb-1">변경 비고</label>
                <input
                  value={editChangeNote}
                  onChange={(e) => setEditChangeNote(e.target.value)}
                  className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-800 focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsEditOpen(false)}
                  className="rounded-lg bg-ink-100 dark:bg-ink-800 px-4 py-2 text-[12px] font-semibold text-ink-700 dark:text-ink-300 hover:bg-ink-200 dark:hover:bg-ink-700"
                >
                  취소
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:bg-accent-active"
                >
                  수정 사항 저장
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* ─────────────────────────────────────────────────────────────────── */}
      {/* 3. 삭제 확인 대화상자 */}
      {/* ─────────────────────────────────────────────────────────────────── */}
      {!readOnly && isDeleteOpen ? (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-ink-950 p-6 shadow-2xl border border-hairline transition-all">
            <h3 className="text-[15px] font-bold text-ink-900 dark:text-ink-50 mb-2">프롬프트 삭제</h3>
            <p className="text-[12px] text-ink-500 mb-4">
              선택한 {selected.size}개의 프롬프트 시나리오를 영구 삭제하시겠습니까? 이 작업은 취소할 수 없습니다.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsDeleteOpen(false)}
                className="rounded-lg bg-ink-100 dark:bg-ink-800 px-4 py-2 text-[12px] font-semibold text-ink-700 dark:text-ink-300 hover:bg-ink-200 dark:hover:bg-ink-700"
              >
                취소
              </button>
              <button
                type="button"
                onClick={handleDeleteSubmit}
                className="rounded-lg bg-rose-600 px-4 py-2 text-[12px] font-semibold text-white hover:bg-rose-700"
              >
                삭제 완료
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// 컬럼 폭 — 헤더/행이 공유.
const GAP = "ml-8";
const COL = {
  check: "flex w-6 shrink-0 justify-center",
  prompt: "min-w-0 flex-1",
  type: "hidden w-40 shrink-0 sm:block ml-4",
  axis: "hidden w-24 shrink-0 sm:block ml-4",
  metric: `hidden w-40 shrink-0 sm:block ${GAP}`,
  trend: `w-[72px] shrink-0 text-left ${GAP}`,
};

// 정렬 가능한 컬럼 헤더 (프롬프트/핵심지표/추세)
function SortHeader({
  wrap,
  label,
  active,
  dir,
  onClick,
}: {
  wrap: string;
  label: string;
  active: boolean;
  dir?: "asc" | "desc";
  onClick: () => void;
}) {
  return (
    <span className={wrap}>
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-1 uppercase tracking-wider transition hover:text-ink-700"
      >
        {label}
        <span className={`text-[9px] ${active ? "text-accent" : "text-ink-300"}`}>
          {active ? (dir === "asc" ? "▲" : "▼") : "↕"}
        </span>
      </button>
    </span>
  );
}

// 필터 가능한 선택형 헤더 — 축·비고 칼럼이 공유.
function SelectFilterHeader({
  wrap,
  placeholder,
  options,
  value,
  onChange,
}: {
  wrap: string;
  placeholder: string;
  options: { value: string; label: string }[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  const selectedLabel = value !== null
    ? options.find((o) => o.value === value)?.label ?? value
    : null;
  return (
    <span className={`relative ${wrap}`} ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 uppercase tracking-wider transition hover:text-ink-700 ${
          value !== null ? "text-accent" : ""
        }`}
      >
        {selectedLabel ?? placeholder}
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
          <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-30 mt-1 w-44 overflow-hidden rounded-xl border border-hairline bg-surface p-1.5 text-left normal-case tracking-normal shadow-xl">
          <button
            type="button"
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
            className={`flex w-full rounded-lg px-2.5 py-1.5 text-[12px] ${
              value === null ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
            }`}
          >
            전체
          </button>
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
              className={`flex w-full rounded-lg px-2.5 py-1.5 text-[12px] ${
                value === o.value ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function TypeFilterHeader({
  wrap,
  value,
  onChange,
}: {
  wrap: string;
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  return (
    <span className={`relative ${wrap}`} ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 uppercase tracking-wider transition hover:text-ink-700 ${
          value ? "text-accent" : ""
        }`}
      >
        {value ? (CATEGORY_LABELS[value] || value) : "유형"}
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
          <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-30 mt-1 w-36 overflow-hidden rounded-xl border border-hairline bg-surface p-1.5 text-left normal-case tracking-normal shadow-xl">
          <button
            type="button"
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
            className={`flex w-full rounded-lg px-2.5 py-1.5 text-[12px] ${
              !value ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
            }`}
          >
            전체 유형
          </button>
          {CATEGORY_ORDER.map((code) => (
            <button
              key={code}
              type="button"
              onClick={() => {
                onChange(code);
                setOpen(false);
              }}
              className={`flex w-full rounded-lg px-2.5 py-1.5 text-[12px] ${
                value === code ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
              }`}
            >
              {CATEGORY_LABELS[code] || code}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function SegmentCard({
  brand,
  seg,
  axes = [],
  prevValues,
  paused,
  selected,
  setSelected,
  revealPausedSignal = 0,
  engineParam = null,
  readOnly = false,
}: {
  brand: string;
  seg: Segment;
  axes?: AxisOption[];
  prevValues: Record<string, number | null>;
  paused: Set<string>;
  selected: Set<string>;
  setSelected: React.Dispatch<React.SetStateAction<Set<string>>>;
  revealPausedSignal?: number;
  engineParam?: string | null;
  readOnly?: boolean;
}) {
  const router = useRouter();
  const promptHref = (promptId: string) =>
    `/${brand}/prompts/${promptId}${engineParam ? `?engines=${encodeURIComponent(engineParam)}` : ""}`;
  const [showPaused, setShowPaused] = useState(false);
  const pausedRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (revealPausedSignal <= 0) return;
    setShowPaused(true);
    requestAnimationFrame(() => {
      const c = scrollRef.current;
      const t = pausedRef.current;
      if (!c || !t) return;
      const top = t.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop;
      c.scrollTo({ top, behavior: "smooth" });
    });
  }, [revealPausedSignal]);

  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [axisFilter, setAxisFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: "prompt" | "metric" | "trend"; dir: "asc" | "desc" } | null>(null);

  // 축 옵션 — 정의 순서(보편 5 → 브랜드 축) 유지, 정의에 없는 태그(구버전)는 뒤에.
  const axisOf = (r: ByPrompt) => (r.value_axis || "").trim();
  const axisLabelOf = (id: string) => axes.find((a) => a.id === id)?.label ?? id;
  const presentAxisIds = new Set(seg.rows.map(axisOf).filter(Boolean));
  const axisOptions = [
    ...axes.filter((a) => presentAxisIds.has(a.id)).map((a) => ({ value: a.id, label: a.label })),
    ...Array.from(presentAxisIds)
      .filter((id) => !axes.some((a) => a.id === id))
      .sort()
      .map((id) => ({ value: id, label: id })),
    ...(seg.rows.some((r) => !axisOf(r)) ? [{ value: "", label: "미지정" }] : []),
  ];
  const deltaOf = (r: ByPrompt) => {
    const prev = prevValues[r.prompt_id];
    return prev === null || prev === undefined || !Number.isFinite(prev)
      ? -1e9
      : coreMetric(r).value - prev;
  };

  let viewRows = seg.rows;
  if (typeFilter) {
    viewRows = viewRows.filter((r) => r.category_code === typeFilter);
  }
  if (axisFilter !== null) {
    viewRows = viewRows.filter((r) => axisOf(r) === axisFilter);
  }
  if (sort) {
    const mul = sort.dir === "asc" ? 1 : -1;
    viewRows = [...viewRows].sort((a, b) => {
      if (sort.key === "prompt") return mul * (a.prompt_text || "").localeCompare(b.prompt_text || "");
      if (sort.key === "metric") return mul * (coreMetric(a).value - coreMetric(b).value);
      return mul * (deltaOf(a) - deltaOf(b));
    });
  }
  const toggleSort = (key: "prompt" | "metric" | "trend", defaultDir: "asc" | "desc") =>
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, dir: defaultDir };
      const opp = prev.dir === "asc" ? ("desc" as const) : ("asc" as const);
      return prev.dir === defaultDir ? { key, dir: opp } : null;
    });

  const activeRows = viewRows.filter((r) => !paused.has(r.prompt_id));
  const pausedRows = viewRows.filter((r) => paused.has(r.prompt_id));
  const activeIds = activeRows.map((r) => r.prompt_id);

  const allChecked = activeIds.length > 0 && activeIds.every((id) => selected.has(id));
  const someChecked = !allChecked && activeIds.some((id) => selected.has(id));
  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allChecked) activeIds.forEach((id) => next.delete(id));
      else activeIds.forEach((id) => next.add(id));
      return next;
    });
  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderRow = (r: ByPrompt, dimmed: boolean) => {
    const m = coreMetric(r);
    const isPaused = paused.has(r.prompt_id);
    const isSelected = selected.has(r.prompt_id);
    return (
      <div
        key={r.prompt_id}
        role="link"
        tabIndex={0}
        onClick={() => router.push(promptHref(r.prompt_id))}
        onKeyDown={(e) => {
          if (e.key === "Enter") router.push(promptHref(r.prompt_id));
        }}
        title={verdictText(r)}
        className={`group flex cursor-pointer items-center gap-3 border-t border-hairline px-4 py-3 transition ${
          isSelected ? "bg-accent-soft/60" : "hover:bg-ink-100/60"
        } ${dimmed ? "opacity-60" : ""}`}
      >
        <span className={COL.check} onClick={(e) => e.stopPropagation()}>
          {!readOnly ? (
            <input
              type="checkbox"
              aria-label="프롬프트 선택"
              checked={isSelected}
              onChange={() => toggleOne(r.prompt_id)}
              className={`h-3.5 w-3.5 cursor-pointer rounded border-hairline accent-accent transition ${
                isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
              }`}
            />
          ) : null}
        </span>
        <span
          className={`line-clamp-2 text-[13px] font-medium leading-snug text-ink-900 ${COL.prompt}`}
          title={promptOriginalText(r) ? `${r.prompt_text}\n원어: ${promptOriginalText(r)}` : r.prompt_text}
        >
          {r.prompt_text || "—"}
          {promptOriginalText(r) ? (
            <span className="ml-1.5 text-[11px] font-normal text-ink-400" lang={r.lang || undefined}>
              {promptOriginalText(r)}
            </span>
          ) : null}
        </span>
        <span className={COL.type}>
          {(() => {
            // 경쟁사 대안·직접 비교는 타겟 경쟁사를 유형 태그 안에 함께 표기.
            const comp =
              (r.category_code === "H2H" || r.category_code === "COMP_ONLY") && r.target_competitor
                ? r.target_competitor
                : "";
            const label = CATEGORY_LABELS[r.category_code] || r.category_code;
            return (
              <span
                className="inline-block max-w-full truncate rounded-md px-2 py-0.5 align-middle text-[11px] font-semibold"
                style={{
                  color: CATEGORY_COLORS[r.category_code] || "#71717a",
                  backgroundColor: `${CATEGORY_COLORS[r.category_code] || "#71717a"}12`,
                }}
                title={comp ? `${label} · ${comp}` : label}
              >
                {label}
                {comp ? <span className="font-medium opacity-80"> · {comp}</span> : null}
              </span>
            );
          })()}
        </span>
        <span className={COL.axis}>
          {axisOf(r) ? (
            <span
              className="rounded-md bg-ink-100 px-2 py-0.5 text-[11px] font-medium text-ink-600"
              title={`가치 축: ${axisLabelOf(axisOf(r))}`}
            >
              {axisLabelOf(axisOf(r))}
            </span>
          ) : (
            <span className="text-[11px] text-ink-300">—</span>
          )}
        </span>
        <span className={COL.metric}>
          <MetricBar value={m.value} tone={isPaused ? "default" : "win"} showLabel />
        </span>
        <span className={COL.trend}>
          <DeltaInline current={m.value} previous={prevValues[r.prompt_id] ?? null} />
        </span>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface">
        <div className="flex items-center gap-3 px-4 pb-1.5 pt-3 text-[11px] font-medium uppercase tracking-wider text-ink-400">
          <span className={COL.check}>
            {!readOnly ? (
              <input
                type="checkbox"
                aria-label="전체 선택"
                checked={allChecked}
                ref={(el) => {
                  if (el) el.indeterminate = someChecked;
                }}
                onChange={toggleAll}
                className="h-3.5 w-3.5 cursor-pointer rounded border-hairline accent-accent"
              />
            ) : null}
          </span>
          <SortHeader
            wrap={COL.prompt}
            label="프롬프트"
            active={sort?.key === "prompt"}
            dir={sort?.dir}
            onClick={() => toggleSort("prompt", "asc")}
          />
          <TypeFilterHeader
            wrap={COL.type}
            value={typeFilter}
            onChange={setTypeFilter}
          />
          <SelectFilterHeader
            wrap={COL.axis}
            placeholder="축"
            options={axisOptions}
            value={axisFilter}
            onChange={setAxisFilter}
          />
          <SortHeader
            wrap={COL.metric}
            label={seg.metricLabel || "핵심 지표"}
            active={sort?.key === "metric"}
            dir={sort?.dir}
            onClick={() => toggleSort("metric", "desc")}
          />
          <SortHeader
            wrap={COL.trend}
            label="추세"
            active={sort?.key === "trend"}
            dir={sort?.dir}
            onClick={() => toggleSort("trend", "desc")}
          />
        </div>

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {activeRows.length > 0 ? (
            activeRows.map((r) => renderRow(r, false))
          ) : (
            <div className="px-4 py-10 text-center text-[12px] text-ink-400">활성 프롬프트가 없습니다.</div>
          )}

          {pausedRows.length > 0 ? (
            <div ref={pausedRef} className="scroll-mt-4 border-t border-hairline bg-surface-2">
              <button
                type="button"
                onClick={() => setShowPaused((v) => !v)}
                className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[12px] text-ink-500 transition hover:bg-ink-100/60"
              >
                <svg
                  width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden
                  className={`shrink-0 text-ink-400 transition-transform ${showPaused ? "rotate-90" : ""}`}
                >
                  <path d="M3.5 2l3 3-3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                측정 중단 {pausedRows.length}개 · 마지막 값 보관 중
              </button>
              {showPaused ? (
                <div className="border-t border-hairline">
                  {pausedRows.map((r) => renderRow(r, true))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
