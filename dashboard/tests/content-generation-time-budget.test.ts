import assert from "node:assert/strict";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import {
  ContentGenerationTimeBudgetError,
  createStructuredMessage,
} from "../lib/content/generation";
import { generateContentPlan } from "../lib/content/plan-generation";
import { assemblePlanContext } from "../lib/content/plan-context";
import type { ContentItem } from "../lib/content/contracts";
import type { ContentKnowledgePacket } from "../lib/content/knowledge";

// 네트워크 없이 시간 예산 분기만 검사한다 — 예산이 없으면 LLM 을 부르기 전에 멈춰야 한다.

test("createStructuredMessage: 마감이 이미 지났으면 호출하지 않고 시간 예산 오류", async () => {
  const client = {
    messages: {
      stream: () => {
        throw new Error("호출되면 안 된다");
      },
    },
  } as unknown as Anthropic;
  await assert.rejects(
    createStructuredMessage(
      client,
      { model: "m", max_tokens: 10, messages: [{ role: "user", content: "x" }] },
      Date.now() - 1,
    ),
    ContentGenerationTimeBudgetError,
  );
});

test("generateContentPlan: 남은 예산이 한 번의 기획 호출보다 짧으면 시도하지 않는다", async () => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test-key-not-used";
  try {
    const planContext = assemblePlanContext({
      item: { target_axis: "usability" },
      targets: [{ prompt_id: "P-001", intent_id: "", source: "auto" }],
      promptMeta: new Map([
        [
          "P-001",
          {
            prompt_text: "처음 쓰는 사람도 바로 쓸 수 있나요?",
            category_code: "NEUTRAL",
            value_axis: "usability",
            target_competitor: "",
            intent_id: "intent-1",
          },
        ],
      ]),
      axes: [
        { id: "usability", label: "사용 편의", kind: "universal", description: "", evidence: "", weight: 2 },
      ],
      evidence: { factbookConfirmed: true, relevantFactCount: 4 },
    });
    assert.ok(planContext?.plan);
    const result = await generateContentPlan({
      item: { id: "i", title: "t", topic: "t", goal: "g", content_type: "guide", length: "medium" } as ContentItem,
      knowledge: { brandTerms: [], restrictions: [] } as unknown as ContentKnowledgePacket,
      planContext,
      deadline: Date.now() + 5_000,
    });
    assert.equal(result.plan, null);
    assert.equal(result.failure, "plan_time_budget");
    assert.equal(result.usage, null);
  } finally {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
});
