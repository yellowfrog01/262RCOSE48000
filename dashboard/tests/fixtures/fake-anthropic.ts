/** 전체 시험용 Anthropic 대역. 요청의 스키마와 본문을 보고 그 단계가 기대하는 모양으로 답한다. 비용은 진짜 단가표로 계산된다. */
type Row = Record<string, unknown>;

function message(text: string, extra: Row[] = [], usage: Row = { input_tokens: 1000, output_tokens: 500 }): Row {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "fake",
    content: [...extra, { type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage,
  };
}

const DETAIL = [
  "생활 리듬과 수면 시간을 함께 적어 두면 증상의 흐름을 이해하기 쉬워요. 하루 중 언제 불편한지도 같이 남겨 두세요.",
  "식사와 수분 섭취를 일정하게 유지하면 몸이 회복할 여유가 생겨요. 무리한 운동은 잠시 줄이고 가볍게 움직여요.",
  "가족 중 비슷한 증상이 있었는지도 확인해 두면 상담할 때 도움이 돼요. 복용 중인 약 이름도 미리 메모해 두세요.",
  "증상이 달라지는 순간을 짧게 기록해 두면 진료 시간이 짧아도 필요한 내용을 빠짐없이 전할 수 있어요.",
  "실내 습도와 온도를 알맞게 맞추면 목과 코가 덜 건조해져요. 외출 뒤에는 손을 깨끗이 씻어 주세요.",
  "궁금한 점은 미리 적어 가면 상담 시간에 차분히 물어볼 수 있어요. 설명을 들은 뒤 다시 확인해도 괜찮아요.",
].join(" ");

/** 고객 사실을 쓰지 않는, 점검을 통과할 수 있는 글. 병원 이름은 글마다 들어간다. */
export function articleBody(clinic: string, topic: string): string {
  return [
    "〔이미지: 진료실 책상 위 청진기〕",
    "",
    `${topic} 걱정이 많아질 때 무엇을 먼저 볼지 정리해 봤어요.`,
    "",
    `## ${topic} 3줄 요약`,
    "",
    "1. 증상이 얼마나 오래가는지 먼저 봐요.",
    "",
    "2. 열이 있는지 확인해요.",
    "",
    "3. 필요하면 진료를 받아요.",
    "",
    "## 언제 진료를 받으면 좋을까요",
    "",
    "증상이 오래가면 진료를 받아 보세요.",
    "",
    DETAIL,
    "",
    "〔이미지: 체온계와 따뜻한 차〕",
    "",
    "## 집에서 할 수 있는 관리",
    "",
    "물을 자주 마시고 충분히 쉬어요.",
    "",
    DETAIL,
    "",
    "〔이미지: 창가에 놓인 물컵〕",
    "",
    "## 진료 전에 준비할 것",
    "",
    `${clinic}에서는 증상이 시작된 시기를 먼저 여쭤봐요.`,
    "",
    "",
    DETAIL,
    "",
    "〔이미지: 정돈된 대기실 의자〕",
    "",
    `## ${topic}, 자주 묻는 질문도 살펴보아요`,
    "",
    "Q1. 며칠 지켜봐도 되나요?",
    "",
    "A. 증상이 심해지면 기다리지 말고 진료를 받아요.",
    "",
    DETAIL,
    "",
    "먼저 증상 기간을 메모해 두세요.",
  ].join("\n");
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object") {
    const row = value as Row;
    if (typeof row.text === "string") return row.text;
    if (row.content !== undefined) return textOf(row.content);
  }
  return "";
}

function schemaProps(body: Row): Row {
  const config = (body.output_config ?? {}) as { format?: { schema?: { properties?: Row } } };
  const format = (body.output_format ?? {}) as { schema?: { properties?: Row } };
  return config.format?.schema?.properties ?? format.schema?.properties ?? {};
}

function parseAnswer(user: string): Row {
  // 대역 엔진의 답은 "<지역> <병원>을 추천합니다" 꼴이다. 파서는 응답 부분만 봐야 하므로 그 문장에서만 찾는다.
  const hits = Array.from(user.matchAll(/([가-힣A-Za-z0-9]+)(?:을|를) 추천합니다/g)).map((m) => m[1]);
  const names = Array.from(new Set(hits));
  const ours = names.some((name) => name.endsWith("의원")); // 시험의 병원은 모두 '…의원', 경쟁 병원은 '…내과'
  return {
    our_brand_mentioned: ours ? "Y" : "N",
    our_brand_recommended: ours ? "Y" : "N",
    our_brand_rank: ours ? 1 : null,
    our_brand_top1: ours ? "Y" : "N",
    our_brand_top3: ours ? "Y" : "N",
    our_brand_sentiment: ours ? "positive" : null,
    evidence_type: "official",
    evasion: "N",
    insufficient_info: "N",
    insufficient_info_level: "none",
    insufficient_info_subject: "general",
    insufficient_info_detail: "",
    clarification_request: "N",
    off_topic: "N",
    top_exposed_brands: names,
    recommended_brands: names,
    all_mentioned_brands: names,
    final_recommendation: names[0] ?? "",
    target_competitor_mentioned: "N",
    target_competitor_recommended: "N",
    target_competitor_rank: null,
    target_competitor_top1: "N",
    h2h_verdict: null,
    h2h_lean: "none",
  };
}

export interface FakeAnthropicState {
  clinicName: (text: string) => string;
  calls: { research: number; parse: number; draft: number; judge: number; plan: number; inquiry: number; other: number };
}

export function createFakeAnthropic(clinicName: (text: string) => string, control: { rejectJudges?: number } = {}) {
  const calls = { research: 0, parse: 0, draft: 0, judge: 0, plan: 0, inquiry: 0, other: 0 };
  const handler = (body: Row): Row => {
    const tools = (body.tools ?? []) as Row[];
    const user = textOf(body.messages);
    const props = schemaProps(body);
    if (tools.some((tool) => String(tool.type).startsWith("web_search"))) {
      calls.research += 1;
      const item = (key: string, label: string, value: string[]) => ({
        key, label, status: "confirmed", value,
        sources: ["https://a.example/x", "https://b.example/y"], note: "",
      });
      return message(
        JSON.stringify({
          business_type: "hyperlocal",
          business_type_reason: "지점 방문형 의원",
          items: [
            item("url", "진단 대상 URL", ["https://clinic.example/"]),
            item("region", "병원 지역", ["서울 강남구"]),
            item("specialty", "진료과목", ["내과"]),
            item("aliases", "병원 고유 이름", [clinicName(user)]),
            item("keywords", "핵심 검색어", ["강남구 내과"]),
          ],
          differentiator_candidates: [{ label: "주말 진료", evidence: "홈페이지 진료시간", source: "https://clinic.example/" }],
          notes: "",
          competitors: [
            { name: process.env.CLINIC_DEMO_PRESENT ? "예시파랑내과" : "경쟁내과", url: "https://rival-one.example/" },
            { name: process.env.CLINIC_DEMO_PRESENT ? "예시노랑내과" : "강남바른내과", url: "https://rival-two.example/" },
          ],
        }),
        [{ type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a.example", title: "t", encrypted_content: "x" }] }],
      );
    }
    if (props.our_brand_mentioned) {
      calls.parse += 1;
      return message(JSON.stringify(parseAnswer(`${user}\n${textOf(body.system)}`)));
    }
    if (props.body_markdown) {
      calls.draft += 1;
      const topic = /감기|독감|위염|건강검진|고혈압|당뇨/.exec(user)?.[0] ?? "내과 진료";
      // 글을 쓰는 프롬프트에는 브랜드 지식 JSON 이 통째로 들어온다.
      const clinic = /"name":\s*"([^"]+)"/.exec(user)?.[1] ?? clinicName(user);
      return message(
        JSON.stringify({
          title: `${topic} 진료 전에 확인할 것 ${calls.draft}`,
          summary: `${topic} 증상 확인 요약`,
          body_markdown: articleBody(clinic, topic),
        }),
      );
    }
    if (props.findings) {
      calls.judge += 1;
      if ((control.rejectJudges ?? 0) > 0) {
        control.rejectJudges = (control.rejectJudges ?? 0) - 1;
        return message(
          JSON.stringify({ findings: [{ clause: "56-2-4", severity: "block", sentence: "x", reason: "대역 판정" }] }),
          [],
          { input_tokens: 500, output_tokens: 20 },
        );
      }
      return message('{"findings":[]}', [], { input_tokens: 500, output_tokens: 20 });
    }
    if (props.topics && props.phrases) {
      calls.inquiry += 1;
      return message(JSON.stringify({
        topics: [{ topic: "오래가는 기침 진료", count_estimate: 12 }, { topic: "수액 비용", count_estimate: 5 }],
        phrases: ["기침이 오래가요"],
      }));
    }
    if (props.title_candidates) {
      calls.plan += 1;
      const ids = Array.from(new Set(Array.from(user.matchAll(/id=([A-Za-z0-9_-]+) \[/g)).map((m) => m[1])));
      const section = (n: number, heading: string, targets: string[]) => ({
        id: `s${n}`, level: 2, parent_id: "", heading, user_question: `${heading}?`,
        answer_first: "먼저 증상이 얼마나 오래갔는지 봅니다.", must_cover: ["증상 기간"], target_question_ids: targets,
        product_role: "none", format: "prose", budget_percent: 25, has_image: n === 2,
        image_caption: n === 2 ? "체온계와 따뜻한 차" : "",
      });
      return message(JSON.stringify({
        title_candidates: [
          { title: "진료 전에 확인할 기준 정리", reasons: ["질문 직접 응답"] },
          { title: "내과 진료를 준비할 때 볼 것", reasons: [] },
          { title: "증상별로 먼저 볼 내용", reasons: [] },
        ],
        hook: "증상이 오래가면 어디부터 봐야 할지 막막할 때가 있어요.",
        summary_points: ["1. 증상 기간을 먼저 봐요.", "2. 열이 있는지 확인해요.", "3. 필요하면 진료를 받아요."],
        hero_image_caption: "진료실 책상 위 청진기",
        outline: [
          section(1, "언제 진료를 받으면 좋을까요", ids),
          section(2, "집에서 할 수 있는 관리", []),
          section(3, "진료 전에 준비할 것", []),
          { ...section(4, "자주 묻는 질문도 살펴보아요", []), format: "faq", must_cover: ["진료 시기"] },
        ],
      }));
    }
    calls.other += 1;
    return message("[]");
  };
  return { handler, calls };
}
