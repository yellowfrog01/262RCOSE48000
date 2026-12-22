/**
 * tests/test_clinic_e2e.py 가 띄우는 서버. 대시보드 쪽 절반이다.
 *  - /rest/v1, /storage/v1: 진짜 SQL 뒤의 PostgREST·Storage 흉내(postgrest-bridge)
 *  - /anthropic: 대역 LLM
 *  - /__e2e/route: 진짜 Next 라우트 핸들러를 진짜 세션 쿠키로 부른다
 *  - /__e2e/call: 고객 화면이 읽는 서버 함수
 *  - /__e2e/sql: 시험의 단정·시계 이동 전용
 * 표준 출력 첫 줄에 `READY <url>` 을 쓴다.
 */
import path from "node:path";
import { callRoute } from "./route-call";
import { createFakeAnthropic } from "./fake-anthropic";
import { createMigratedDb } from "./pglite-db";
import { PostgrestBridge } from "./postgrest-bridge";

type Row = Record<string, unknown>;

async function main() {
  const db = await createMigratedDb();
  const bridge = new PostgrestBridge(db);
  const url = await bridge.listen();
  process.env.SUPABASE_URL = url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "e2e-service-role";

  const fake = createFakeAnthropic((text) => /([가-힣]+의원)/.exec(text)?.[1] ?? "예시의원");
  bridge.anthropic = (body) => fake.handler(body);

  const readers: Record<string, (args: Row) => Promise<unknown>> = {
    signSession: async (args) => (await import("../../lib/auth")).signSession(args as never),
    contentViews: async ({ brand }) => {
      const [{ loadClinicContentViews }, { getServiceClient }] = await Promise.all([
        import("../../lib/clinic/content-confirm"),
        import("../../lib/supabase"),
      ]);
      return loadClinicContentViews(String(brand), getServiceClient());
    },
    monthly: async ({ brand, now }) => {
      const { loadMonthlySummaries } = await import("../../lib/clinic/monthly-loader");
      return loadMonthlySummaries(String(brand), 2, new Date(String(now)));
    },
    siteFixes: async ({ brand }) => (await import("../../lib/clinic/site-fixes-store")).loadSiteFixView(String(brand)),
    todoCounts: async ({ brand }) => {
      // home-data.ts 와 같은 로더. react cache 가 서버 컴포넌트 밖에 없어 조립만 여기서 한다.
      const [{ collectTodoCounts }, { loadClinicContentCount }, { loadSiteFixesOpenCount }, { getOnboardingState }] = await Promise.all([
        import("../../lib/clinic/todo-counts"),
        import("../../lib/clinic/content-confirm"),
        import("../../lib/clinic/site-fixes-store"),
        import("../../lib/onboarding"),
      ]);
      return collectTodoCounts(String(brand), {
        contentToPost: (b) => loadClinicContentCount(b),
        siteFixesOpen: (b) => loadSiteFixesOpenCount(b),
        needsConfirm: async (b) => {
          const view = await getOnboardingState(b);
          return view ? view.status === "prompts_review" : null;
        },
      });
    },
    runs: async ({ brand }) => (await import("../../lib/runs")).listPublishedRuns(String(brand)),
    brandData: async ({ brand }) => {
      const { loadBrandData } = await import("../../lib/report/data");
      const data = await loadBrandData(String(brand), null, null, { includeCitationSummary: false, includeParsedEnrichment: false });
      return { rows: data?.byPrompt?.length ?? 0, auditEnd: data?.auditMetadata?.audit_end ?? null };
    },
    clinicBoard: async () => (await import("../../lib/clinic/admin")).loadClinicBoard(),
    llmCalls: async () => fake.calls,
    bridgeRequests: async () => bridge.requests.length,
  };

  bridge.extra = async (req, res, requestUrl, raw) => {
    if (!requestUrl.pathname.startsWith("/__e2e/")) return false;
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const body = JSON.parse(raw.toString("utf8") || "{}") as Row;
    if (requestUrl.pathname === "/__e2e/sql") {
      const { rows } = await db.query(String(body.sql), (body.params as unknown[]) ?? []);
      reply(200, rows);
      return true;
    }
    if (requestUrl.pathname === "/__e2e/route") {
      const result = await callRoute({
        route: String(body.route),
        method: String(body.method ?? "POST"),
        params: (body.params as Record<string, string>) ?? {},
        body: body.body,
        cookie: body.cookie ? String(body.cookie) : "",
        query: body.query ? String(body.query) : "",
        headers: (body.headers as Record<string, string>) ?? {},
      });
      reply(200, result);
      return true;
    }
    if (requestUrl.pathname === "/__e2e/call") {
      const fn = readers[String(body.name)];
      if (!fn) {
        reply(404, { error: `no reader ${String(body.name)}` });
        return true;
      }
      try {
        reply(200, { result: (await fn((body.args as Row) ?? {})) ?? null });
      } catch (error) {
        reply(500, { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
      }
      return true;
    }
    return false;
  };

  process.stdout.write(`READY ${url} ${path.basename(bridge.storageDir)}\n`);
  const stop = async () => {
    await bridge.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.stdin.on("end", () => void stop()); // 부모가 죽으면 같이 끝난다
  process.stdin.resume();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
