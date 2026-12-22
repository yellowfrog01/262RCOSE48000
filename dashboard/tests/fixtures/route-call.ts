/** 진짜 Next 라우트 핸들러를 서버 없이 부른다. cookies()·headers() 가 읽는 요청 저장소만 채워 준다. */
import "./next-als-global";
import path from "node:path";
import { NextRequest } from "next/server";
import { requestAsyncStorage } from "next/dist/client/components/request-async-storage.external";
import { RequestCookies, ResponseCookies } from "next/dist/server/web/spec-extension/cookies";

export interface RouteCall {
  route: string; // 예: "brands/[brand]/onboarding/submit"
  method: string;
  params?: Record<string, string>;
  body?: unknown;
  cookie?: string;
  query?: string;
  headers?: Record<string, string>;
}

export interface RouteResult {
  status: number;
  body: unknown;
  setCookie: string | null;
}

export async function callRoute(call: RouteCall): Promise<RouteResult> {
  const file = path.join(__dirname, "..", "..", "app", "api", call.route, "route.ts");
  const mod = (await import(file)) as Record<string, (req: NextRequest, ctx: { params: Record<string, string> }) => Promise<Response>>;
  const handler = mod[call.method];
  if (!handler) throw new Error(`no ${call.method} on ${call.route}`);
  const headers = new Headers({ "content-type": "application/json", "x-forwarded-for": "203.0.113.9" });
  if (call.cookie) headers.set("cookie", call.cookie);
  for (const [key, value] of Object.entries(call.headers ?? {})) headers.set(key, value);
  const req = new NextRequest(`http://localhost/api/${call.route}${call.query ?? ""}`, {
    method: call.method,
    headers,
    body: call.method === "GET" || call.body === undefined ? undefined : JSON.stringify(call.body),
  });
  const store = {
    headers,
    cookies: new RequestCookies(headers),
    mutableCookies: new ResponseCookies(new Headers()),
    draftMode: { isEnabled: false },
    reactLoadableManifest: {},
    assetPrefix: "",
  };
  const res = await requestAsyncStorage.run(store as never, () => handler(req, { params: call.params ?? {} }));
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // 일반 문자열 응답
  }
  return { status: res.status, body, setCookie: res.headers.get("set-cookie") };
}
