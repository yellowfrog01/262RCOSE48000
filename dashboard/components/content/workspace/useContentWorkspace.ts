"use client";

import { useEffect, useMemo, useState } from "react";
import type { ContentStatus, ContentTargetView, ContentViewItem } from "@/lib/content/contracts";
import type { ContentExecutionCapabilities, ContentExecutionUsage } from "@/lib/content/execution-contracts";
import type { TopicRecommendation as ContentRecommendation } from "@/lib/content/topic-opportunities";
import { CUSTOMER_FILTERS, FILTERS, STATUS_META } from "./constants";
import { changedFields, editable, emptyCreateForm, errorMessage, inferType, matchesFilter, sameEditable } from "./helpers";
import type { ContentWorkspaceProps, CreateForm, DetailMode, EditableContent, Filter, PublicationAttemptCapability } from "./types";

/** ContentWorkspace 의 상태·API 핸들러 묶음 — 화면(JSX)과 분리한 훅. */
export function useContentWorkspace({
  brand,
  valueAxes,
  initialItems,
  canManage,
  execution,
  initialTargets,
}: Pick<ContentWorkspaceProps, "brand" | "valueAxes" | "initialItems" | "canManage" | "execution" | "initialTargets">) {
  const [items, setItems] = useState(initialItems);
  const [targetsByItem, setTargetsByItem] = useState(initialTargets);
  const [selectedId, setSelectedId] = useState(initialItems[0]?.id ?? "");
  const [filter, setFilter] = useState<Filter>("all");
  const [mode, setMode] = useState<DetailMode>("preview");
  const [draft, setDraft] = useState<EditableContent | null>(
    initialItems[0] ? editable(initialItems[0]) : null,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreateForm>(emptyCreateForm);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aiFeedback, setAiFeedback] = useState("");
  const [publicationLink, setPublicationLink] = useState<string | null>(null);
  const [executionState, setExecutionState] = useState(execution);

  const axisById = useMemo(
    () => new Map(valueAxes.map((axis) => [axis.id, axis])),
    [valueAxes],
  );
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const selectedPublicationAttempt =
    executionState.publication_attempts.find(
      (attempt) =>
        attempt.content_item_id === selected?.id &&
        attempt.content_version === selected.version,
    ) ?? null;
  const filtered = useMemo(
    () => items.filter((item) => matchesFilter(item.status, filter)),
    [filter, items],
  );
  const isDirty = Boolean(selected && draft && !sameEditable(selected, draft));
  const canEditSelected = Boolean(
    canManage &&
      selected &&
      !selected.batch_month &&
      ["requested", "drafting", "approved"].includes(selected.status),
  );
  const visibleFilters = canManage ? FILTERS : CUSTOMER_FILTERS;

  useEffect(() => {
    if (selectedId && filtered.some((item) => item.id === selectedId)) return;
    const next = filtered[0] ?? null;
    setSelectedId(next?.id ?? "");
    setDraft(next ? editable(next) : null);
    setMode("preview");
    setAiFeedback("");
    setPublicationLink(null);
  }, [filtered, selectedId]);

  function selectItem(item: ContentViewItem) {
    if (busy !== null) return;
    if (isDirty && !window.confirm("저장하지 않은 수정 내용을 버리고 다른 콘텐츠를 볼까요?")) {
      return;
    }
    setSelectedId(item.id);
    setDraft(editable(item));
    setMode("preview");
    setError(null);
    setNotice(null);
    setAiFeedback("");
    setPublicationLink(null);
  }

  function replaceItem(item: ContentViewItem) {
    setItems((current) => current.map((row) => (row.id === item.id ? item : row)));
    setDraft(editable(item));
    setSelectedId(item.id);
  }

  function changeFilter(nextFilter: Filter) {
    if (busy !== null) return;
    const keepsSelection = !selected || matchesFilter(selected.status, nextFilter);
    if (
      isDirty &&
      !keepsSelection &&
      !window.confirm("저장하지 않은 수정 내용을 버리고 필터를 바꿀까요?")
    ) {
      return;
    }
    setFilter(nextFilter);
    setError(null);
    setNotice(null);
  }

  async function apiRequest(method: "POST" | "PATCH", body: unknown) {
    const response = await fetch(`/api/brands/${encodeURIComponent(brand)}/content`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      item?: ContentViewItem;
      targets?: ContentTargetView[];
      error?: string;
    };
    if (!response.ok || !payload.item) {
      throw new Error(payload.error || "content_request_failed");
    }
    return payload;
  }

  async function saveTargets(
    itemId: string,
    nextTargets: Array<{ prompt_id: string; intent_id: string }>,
  ) {
    setBusy("targets");
    setError(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(itemId)}/targets`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target_prompts: nextTargets }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        targets?: ContentTargetView[];
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "content_targets_failed");
      }
      setTargetsByItem((current) => ({
        ...current,
        [itemId]: payload.targets ?? [],
      }));
      setNotice("타겟 프롬프트를 저장했습니다.");
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function createItem() {
    if (!createForm.title.trim() || !createForm.topic.trim() || !createForm.goal.trim()) {
      setError("제목, 주제, 작업 목표를 모두 입력해 주세요.");
      return;
    }
    setBusy("create");
    setError(null);
    try {
      const { target_prompts, ...fields } = createForm;
      const payload = await apiRequest("POST", {
        ...fields,
        ...(target_prompts.length > 0 ? { target_prompts } : {}),
      });
      const item = payload.item as ContentViewItem;
      if (payload.targets && payload.targets.length > 0) {
        setTargetsByItem((current) => ({ ...current, [item.id]: payload.targets ?? [] }));
      }
      setItems((current) => [item, ...current]);
      setSelectedId(item.id);
      setDraft(editable(item));
      setMode("edit");
      setCreateOpen(false);
      setCreateForm(emptyCreateForm());
      setNotice("새 콘텐츠 작업을 요청했습니다.");
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function saveItem() {
    if (!selected || !draft) return;
    if (!draft.title.trim() || !draft.topic.trim() || !draft.goal.trim()) {
      setError("제목, 주제, 작업 목표는 비워둘 수 없습니다.");
      return;
    }
    const slug = draft.slug.trim();
    if (slug && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
      setError("URL 슬러그는 소문자 영문·숫자·하이픈만 사용할 수 있습니다.");
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const patch = changedFields(selected, draft);
      const { item } = await apiRequest("PATCH", {
        id: selected.id,
        version: selected.version,
        ...patch,
      });
      replaceItem(item as ContentViewItem);
      setNotice("수정 내용을 저장했습니다.");
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  // 고객 검수 승인 — 고객에게 열린 유일한 상태 전이(review→approved).
  async function approveAsCustomer() {
    if (!selected) return;
    setBusy("approve");
    setError(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(selected.id)}/approve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: selected.version }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        item?: ContentViewItem;
        error?: string;
      };
      if (!response.ok || !payload.item) {
        throw new Error(payload.error || "content_request_failed");
      }
      replaceItem(payload.item);
      setNotice("발행을 승인했습니다. 담당 매니저가 발행을 진행합니다.");
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function changeStatus(status: ContentStatus) {
    if (!selected || isDirty) return;
    setBusy(`status:${status}`);
    setError(null);
    try {
      const { item } = await apiRequest("PATCH", {
        id: selected.id,
        version: selected.version,
        status,
      });
      replaceItem(item as ContentViewItem);
      setNotice(`${STATUS_META[status].label} 상태로 변경했습니다.`);
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function generateWithAi() {
    if (!selected || !executionState.ai_generation.available || isDirty) return;
    setBusy("ai");
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(
          selected.id,
        )}/generate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: selected.version,
            ...(aiFeedback.trim() ? { feedback: aiFeedback.trim() } : {}),
          }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        item?: ContentViewItem;
        usage?: ContentExecutionUsage;
        operation?: "generate" | "revise";
        error?: string;
      };
      if (!response.ok || !payload.item) {
        throw new Error(payload.error || "content_generation_failed");
      }
      replaceItem(payload.item);
      setMode("preview");
      setAiFeedback("");
      const cost =
        payload.usage?.cost_usd !== null &&
        payload.usage?.cost_usd !== undefined
        ? ` · 약 $${payload.usage.cost_usd.toFixed(4)}`
        : "";
      setNotice(
        `${payload.operation === "revise" ? "AI 수정" : "AI 초안 작성"}을 완료했습니다${cost}.`,
      );
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function rejudgeSelected() {
    if (!selected) return;
    setBusy("rejudge");
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(selected.id)}/rejudge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: selected.version }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        passed?: boolean;
        failures?: { message: string }[];
        item?: ContentViewItem;
        error?: string;
        message?: string;
      };
      if (!response.ok || !payload.item) {
        throw new Error(payload.message || errorMessage(payload.error));
      }
      replaceItem(payload.item);
      if (payload.passed) setNotice("판정을 통과했습니다. 공개된 글이면 고객에게 다시 보입니다.");
      else setError(`판정에서 탈락해 계속 숨깁니다. ${(payload.failures ?? []).map((issue) => issue.message).join(" ")}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : errorMessage(undefined));
    } finally {
      setBusy(null);
    }
  }

  async function publishContent(targetId: string) {
    if (!selected) return;
    setBusy(`publish:${targetId}`);
    setError(null);
    setNotice(null);
    setPublicationLink(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/content/${encodeURIComponent(
          selected.id,
        )}/publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: selected.version,
            target_id: targetId,
          }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        attempt?: PublicationAttemptCapability;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "content_publication_failed");
      }
      setPublicationLink(payload.attempt?.remote_url ?? null);
      if (payload.attempt) {
        setExecutionState((current) => ({
          ...current,
          publication_attempts: [
            payload.attempt as PublicationAttemptCapability,
            ...current.publication_attempts.filter(
              (attempt) => attempt.id !== payload.attempt?.id,
            ),
          ],
        }));
      }
      setNotice(
        payload.attempt?.status === "awaiting_merge"
          ? "발행 변경 PR을 만들었습니다. 병합·배포 확인 후 발행 완료로 전환됩니다."
          : "기존 발행 요청을 확인했습니다.",
      );
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function verifyPublicationTarget(targetId: string) {
    setBusy(`verify:${targetId}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(
          brand,
        )}/content/publication-targets/${encodeURIComponent(targetId)}/verify`,
        { method: "POST" },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        execution?: ContentExecutionCapabilities | null;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(
          payload.error || "content_publication_verification_failed",
        );
      }
      if (payload.execution) {
        setExecutionState(payload.execution);
      } else {
        setExecutionState((current) => ({
          ...current,
          publication_targets: current.publication_targets.map((target) =>
            target.id === targetId
              ? {
                  ...target,
                  ready: true,
                  credential_configured: true,
                  connection_status: "verified",
                }
              : target,
          ),
        }));
      }
      setNotice("GitHub 저장소의 발행 권한을 확인하고 연결했습니다.");
    } catch (cause) {
      setError(errorMessage(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function copyMarkdown() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(
        mode === "edit" ? draft?.body_markdown ?? "" : selected.body_markdown,
      );
      setNotice("마크다운 원문을 복사했습니다.");
    } catch {
      setError("클립보드 권한을 확인해 주세요.");
    }
  }

  function openRecommendation(recommendation: ContentRecommendation) {
    setCreateForm({
      title: recommendation.title,
      topic: recommendation.primaryQuestion || recommendation.targetTopic,
      content_type: inferType(recommendation.format),
      length: "medium",
      goal: recommendation.goal || recommendation.intent,
      // 추천의 공략 축이 콘텐츠에 그대로 저장돼 근거→제작→귀속이 이어진다.
      target_axis: recommendation.targetAxis || "",
      // 추천이 공략하는 프롬프트가 그대로 귀속 링크로 저장된다 — 자동 경로.
      target_prompts: recommendation.targetPrompts.map((target) => ({
        prompt_id: target.prompt_id,
        intent_id: target.intent_id,
      })),
    });
    setCreateOpen(true);
    setError(null);
  }

  return {
    aiFeedback,
    approveAsCustomer,
    axisById,
    busy,
    canEditSelected,
    changeFilter,
    changeStatus,
    copyMarkdown,
    createForm,
    createItem,
    createOpen,
    draft,
    error,
    executionState,
    filter,
    filtered,
    generateWithAi,
    isDirty,
    items,
    mode,
    notice,
    openRecommendation,
    publicationLink,
    publishContent,
    rejudgeSelected,
    saveItem,
    saveTargets,
    selectItem,
    selected,
    selectedPublicationAttempt,
    setAiFeedback,
    setCreateForm,
    setCreateOpen,
    setDraft,
    setError,
    setMode,
    setNotice,
    targetsByItem,
    verifyPublicationTarget,
    visibleFilters,
  };
}
