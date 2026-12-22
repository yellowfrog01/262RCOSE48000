// tech_audit/judge.py(tech-verdict-v2)·blog_audit/judge.py(blog-verdict-v2)의
// 결정론적 판정 로직을 동일 임계값으로 포팅한 모듈. 수집 JSON은 관측 사실만 담고
// 판정·점수는 여기서 파생하므로, 임계값을 바꿀 때는 파이썬 judge와 함께 바꿔야 한다.
// 스키마·타입·라벨은 ./contracts.ts (순수 계약).

import { BLOG_CATEGORY_LABELS, BLOG_VERDICT_VERSION, type BlogAuditData, type BlogAuditReport, type CategoryScore, type Priority, type VerdictLevel } from "./contracts";
import { buildExecutionMetadata, countLevels, numberOf, scoreFromCounts, type Obs } from "./judge-common";
import { groupIssues } from "./judge-tech";

// ---------------------------------------------------------------------------
// Blog Audit 판정

export interface BlogVerdict {
  metric: string;
  title: string;
  category: string;
  level: VerdictLevel;
  evidence: string;
  action: string;
}

export function thresholdLevel(
  value: number | null,
  okAt: number,
  warnAt: number,
  lowerIsBetter = false,
): VerdictLevel {
  if (value === null) return "error";
  if (lowerIsBetter) {
    return value <= okAt ? "ok" : value <= warnAt ? "warning" : "problem";
  }
  return value >= okAt ? "ok" : value >= warnAt ? "warning" : "problem";
}

export function evaluateBlogAudit(data: BlogAuditData): BlogAuditReport {
  const blog = data.blog ?? {};
  const posts = Math.trunc(numberOf(blog.posts_crawled) ?? 0);
  const platform = blog.platform ?? "unknown";

  const verdicts: BlogVerdict[] = [];

  if (posts === 0) {
    verdicts.push({
      metric: "posts_crawled",
      title: "수집된 글 수",
      category: "publishing",
      level: "error",
      evidence: "0개",
      action: "크롤 전략과 블로그 URL 확인",
    });
  } else {
    const freq = (data.frequency ?? {}) as Obs;
    const length = (data.length ?? {}) as Obs;
    const attempted = Math.trunc(numberOf(blog.posts_attempted) ?? 0);
    if (attempted > 0) {
      const reportedFailed = Math.min(
        attempted,
        Math.max(
          0,
          Math.trunc(
            numberOf(blog.posts_failed) ?? Math.max(0, attempted - posts),
          ),
        ),
      );
      const succeeded = Math.min(
        attempted,
        Math.max(0, posts),
        attempted - reportedFailed,
      );
      const successRate = Math.max(
        0,
        Math.min(100, (succeeded / attempted) * 100),
      );
      verdicts.push({
        metric: "post_fetch_success_rate",
        title: "글 수집 성공률",
        category: "publishing",
        level:
          successRate >= 95 ? "ok" : successRate >= 80 ? "warning" : "problem",
        evidence: `${succeeded}/${attempted}건 (${(
          Math.round(successRate * 10) / 10
        ).toFixed(1)}%)`,
        action: "접근 실패 글의 HTTP 상태·차단 정책 확인",
      });
    }

    const perWeek = numberOf(freq.posts_per_week);
    verdicts.push({
      metric: "frequency.posts_per_week",
      title: "주당 발행 빈도",
      category: "publishing",
      level: thresholdLevel(perWeek, 1.0, 0.5),
      evidence: perWeek === null ? "값 없음" : `주 ${Math.round(perWeek * 100) / 100}회`,
      action: "정기 발행 캘린더 수립",
    });

    const lastAge = numberOf(freq.last_post_age_days);
    verdicts.push({
      metric: "frequency.last_post_age_days",
      title: "최근 발행 경과일",
      category: "publishing",
      level: thresholdLevel(lastAge, 30, 90, true),
      evidence: lastAge === null ? "값 없음" : `${Math.round(lastAge)}일 전`,
      action: "최근 콘텐츠 발행 재개",
    });

    const avgChars = numberOf(length.avg_chars);
    verdicts.push({
      metric: "length.avg_chars",
      title: "평균 본문 길이",
      category: "quality",
      level: thresholdLevel(avgChars, 1000, 500),
      evidence: avgChars === null ? "값 없음" : `평균 ${Math.round(avgChars).toLocaleString("ko-KR")}자`,
      action: "근거와 사례를 포함한 본문 확장",
    });

    for (const item of data.keyword_coverage ?? []) {
      const term = item.term || "";
      const kind = item.type || "";
      const coverage = numberOf(item.coverage_pct);
      const evidence = coverage === null ? "값 없음" : `커버리지 ${coverage}%`;
      if (kind === "brand") {
        verdicts.push({
          metric: `keyword.brand.${term}`,
          title: `브랜드 키워드 「${term}」 커버리지`,
          category: "quality",
          level: thresholdLevel(coverage, 50, 20),
          evidence,
          action: "핵심 주제를 자연스럽게 다루는 원문 콘텐츠 보강",
        });
      } else if (kind === "category") {
        verdicts.push({
          metric: `keyword.category.${term}`,
          title: `카테고리 키워드 「${term}」 커버리지`,
          category: "quality",
          level: thresholdLevel(coverage, 30, 10),
          evidence,
          action: "핵심 주제를 자연스럽게 다루는 원문 콘텐츠 보강",
        });
      } else {
        // 경쟁사 언급은 품질 목표가 아니라 참고 맥락 (blog-verdict-v2와 동일)
        verdicts.push({
          metric: `keyword.${kind || "other"}.${term}`,
          title: `키워드 「${term}」 언급`,
          category: "quality",
          level: "na",
          evidence,
          action: "",
        });
      }
    }

    const duplicates = data.duplicates ?? {};
    const near = (duplicates.near_dup_pairs ?? []).length;
    const exact = (duplicates.exact_groups ?? []).length;
    verdicts.push({
      metric: "duplicates",
      title: "중복 콘텐츠",
      category: "quality",
      level: near === 0 && exact === 0 ? "ok" : exact === 0 && near <= 2 ? "warning" : "problem",
      evidence: `유사 중복 ${near}쌍, 완전 중복 ${exact}그룹`,
      action: "중복 글 통합 및 고유 관점 보강",
    });

    const h1 = (data.h1_pattern ?? {}) as Obs;
    const zero = Math.trunc(numberOf(h1.zero_h1) ?? 0);
    const single = Math.trunc(numberOf(h1.single_h1) ?? 0);
    const multi = Math.trunc(numberOf(h1.multi_h1) ?? 0);
    const bad = zero + multi;
    verdicts.push({
      metric: "h1_pattern",
      title: "H1 구조",
      category: "structure",
      level: single > bad ? "ok" : bad <= Math.max(1, posts / 2) ? "warning" : "problem",
      evidence: `단일 H1 ${single}건, 없음 ${zero}건, 복수 ${multi}건`,
      action: "글마다 대표 H1 하나 유지",
    });

    const depth = (data.content_depth ?? {}) as Obs;
    const belowMinH2 = Math.trunc(numberOf(depth.below_min_h2) ?? 0);
    const belowMinH2Pct = numberOf(depth.below_min_h2_pct);
    const minH2 = Math.trunc(numberOf(depth.min_h2) ?? 3);
    verdicts.push({
      metric: "content_depth.below_min_h2_pct",
      title: "콘텐츠 깊이(H2 소제목)",
      category: "structure",
      level: thresholdLevel(belowMinH2Pct, 20, 50, true),
      evidence:
        belowMinH2Pct === null
          ? "값 없음"
          : `${belowMinH2}건 H2 ${minH2}개 미만 (${belowMinH2Pct}%)`,
      action: "긴 글은 소제목(H2) 3개 이상으로 나눠 AI가 구간별로 인용하기 쉽게 구조화",
    });

    const meta = data.meta_status ?? [];
    const metaTotal = meta.length;
    const metaPresent = meta.filter((row) => row.meta_desc_present).length;
    const metaRatio = metaTotal ? (metaPresent / metaTotal) * 100 : null;
    verdicts.push({
      metric: "meta_description_coverage",
      title: "meta description 커버리지",
      category: "structure",
      level: thresholdLevel(metaRatio, 80, 50),
      evidence:
        metaRatio === null
          ? "값 없음"
          : `${metaPresent}/${metaTotal}건 (${Math.round(metaRatio)}%)`,
      action: "글별 고유 meta description 작성",
    });

    const graph = data.internal_link_graph ?? {};
    const nodes = (graph.nodes ?? []).length;
    const orphans = (graph.orphans ?? []).length;
    const orphanRatio = nodes ? (orphans / nodes) * 100 : null;
    verdicts.push({
      metric: "internal_link_orphan_rate",
      title: "내부링크 고립 글 비율",
      category: "structure",
      level: thresholdLevel(orphanRatio, 25, 50, true),
      evidence:
        orphanRatio === null ? "값 없음" : `${orphans}/${nodes}건 (${Math.round(orphanRatio)}%)`,
      action: "관련 글 간 문맥형 내부링크 추가",
    });

    if (posts <= 3) {
      verdicts.push({
        metric: "sample_size",
        title: "표본 크기",
        category: "publishing",
        level: "warning",
        evidence: `글 ${posts}개`,
        action: "표본 확대 후 재측정",
      });
    }
  }

  const counts = countLevels(verdicts.map((v) => v.level));

  const categories: CategoryScore[] = ["publishing", "quality", "structure"]
    .map((key) => {
      const levels = verdicts.filter((v) => v.category === key).map((v) => v.level);
      const catCounts = countLevels(levels);
      return {
        key,
        label: BLOG_CATEGORY_LABELS[key] ?? key,
        score: scoreFromCounts(catCounts),
        counts: catCounts,
      };
    })
    .filter((c) => c.counts.ok + c.counts.warning + c.counts.problem + c.counts.error + c.counts.na > 0);

  const issues = groupIssues(
    verdicts.map((v) => ({
      id: v.metric,
      title: v.title,
      level: v.level,
      priority: blogPriority(v.metric, v.level),
      action: v.action,
      evidence: v.evidence,
      target: "",
    })),
  );

  const limitations = [
    "정적 크롤 결과만 사용했으며 검색량과 키워드 난이도는 검증하지 않았습니다.",
  ];
  if (platform.toLowerCase().includes("naver")) {
    limitations.push(
      "네이버 블로그는 iframe/RSS 의존으로 길이와 중복 판정이 과소평가될 수 있습니다.",
    );
  }
  if (posts > 0 && posts <= 3) {
    limitations.push("표본이 3개 이하이므로 판정을 보수적으로 해석해야 합니다.");
  }

  return {
    schemaVersion: data.schema_version ?? "legacy-unversioned",
    verdictVersion: BLOG_VERDICT_VERSION,
    execution: buildExecutionMetadata({
      runId: data.run_id,
      asOf: data.as_of,
      generatedAt: data.generated_at,
      protocolVersion: data.protocol_version,
      provenance: data.provenance,
      fallbackMode: blog.crawl_strategy ?? null,
    }),
    generatedAt: data.generated_at ?? "",
    blogUrl: blog.url ?? "",
    platform,
    crawlStrategy: blog.crawl_strategy ?? "unknown",
    crawlNotes: blog.crawl_notes ?? "",
    postsCrawled: posts,
    score: scoreFromCounts(counts),
    counts,
    categories,
    issues,
    measurementFailures: verdicts
      .filter((v) => v.level === "error")
      .map((v) => ({ id: v.metric, title: v.title, level: v.level, evidence: v.evidence })),
    metrics: verdicts.map((v) => ({
      id: v.metric,
      title: v.title,
      category: BLOG_CATEGORY_LABELS[v.category] ?? v.category,
      level: v.level,
      evidence: v.evidence,
    })),
    limitations,
  };
}

export function blogPriority(metric: string, level: VerdictLevel): Priority {
  if (
    level === "problem" &&
    (metric === "frequency.last_post_age_days" || metric === "posts_crawled")
  ) {
    return "P0";
  }
  if (level === "problem") return "P1";
  return "P2";
}
