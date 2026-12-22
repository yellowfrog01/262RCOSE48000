import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { OnboardingStorageUnavailableError } from "@/lib/onboarding";
import { reviewPrompts, type ReviewInput } from "@/lib/onboarding/prompts-review";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 고객이 질문 확인 단계에서 질문을 고치고(PATCH), 빼고(DELETE), 더한다(POST).
 * prompts:review 는 고객 허용 — prompts_review 상태이고 잠기지 않았을 때만 동작(아니면 409).
 */
async function handle(req: NextRequest, brand: string, build: (body: Record<string, unknown>) => ReviewInput) {
  if (!isValidSlug(brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(brand, "prompts:review");
  if (!authorization.ok) return authorization.response;
  let body: unknown;
  try {
    body = req.method === "DELETE" ? Object.fromEntries(new URL(req.url).searchParams) : await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const record = body as Record<string, unknown>;
  const strings = ["prompt_id", "prompt_text"].every((k) => record[k] === undefined || typeof record[k] === "string");
  if (!strings) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  try {
    const result = await reviewPrompts(brand, build(record));
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    if (error instanceof OnboardingStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[prompts-review] unexpected error", error);
    return NextResponse.json({ error: "prompts_review_failed" }, { status: 500 });
  }
}

type Ctx = { params: { brand: string } };

export async function POST(req: NextRequest, { params }: Ctx) {
  return handle(req, params.brand, (b) => ({ action: "add", prompt_text: String(b.prompt_text ?? "") }));
}
export async function PATCH(req: NextRequest, { params }: Ctx) {
  return handle(req, params.brand, (b) => ({
    action: "edit",
    prompt_id: String(b.prompt_id ?? ""),
    prompt_text: String(b.prompt_text ?? ""),
  }));
}
export async function DELETE(req: NextRequest, { params }: Ctx) {
  return handle(req, params.brand, (b) => ({ action: "deactivate", prompt_id: String(b.prompt_id ?? "") }));
}
