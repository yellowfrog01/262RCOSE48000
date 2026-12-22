import { NextRequest, NextResponse } from "next/server";
import { isValidSlug } from "@/lib/paths";
import { getPrompts, addPrompt, updatePrompt, deletePrompt } from "@/lib/prompts";
import {
  PromptCreateRequestSchema,
  PromptDeleteQuerySchema,
  PromptUpdateRequestSchema,
} from "@/lib/prompts/contracts";
import { authorizeBrand } from "@/lib/route-access";
import { OnboardingStorageUnavailableError } from "@/lib/onboarding";
import { guardPromptMutation } from "@/lib/onboarding/prompts-approval";

export const dynamic = "force-dynamic";

const CATEGORY_LABELS = {
  NEUTRAL: "중립",
  BRAND_ONLY: "브랜드 지명",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
} as const;

/** 질문 확인이 끝나면(prompts_locked_at) 누구도 질문을 바꾸지 못한다. 온보딩 행이 없는 기존 브랜드는 통과. */
async function lockedResponse(brand: string): Promise<NextResponse | null> {
  try {
    const blocked = await guardPromptMutation(brand);
    return blocked ? NextResponse.json(blocked.body, { status: blocked.status }) : null;
  } catch (error) {
    if (error instanceof OnboardingStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    throw error;
  }
}

function invalidInput(error: { flatten(): unknown }) {
  return NextResponse.json(
    { error: "invalid request", issues: error.flatten() },
    { status: 400 },
  );
}

export async function GET(_req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;
  try {
    const list = await getPrompts(params.brand);
    return NextResponse.json({ prompts: list });
  } catch (err) {
    return new NextResponse(err instanceof Error ? err.message : "error loading prompts", { status: 500 });
  }
}

export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const parsed = PromptCreateRequestSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;
  const locked = await lockedResponse(params.brand);
  if (locked) return locked;
  const input = parsed.data;
  try {
    const added = await addPrompt(params.brand, {
      prompt_id: input.prompt_id,
      category_code: input.category_code,
      category: input.category || CATEGORY_LABELS[input.category_code],
      subcategory: input.subcategory || "",
      prompt_text: input.prompt_text,
      target_competitor: input.target_competitor || "",
      persona: input.persona || "",
      change_note: input.change_note || "",
    });
    return NextResponse.json({ ok: true, prompt: added });
  } catch (err) {
    return new NextResponse(err instanceof Error ? err.message : "error adding prompt", { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const parsed = PromptUpdateRequestSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;
  const locked = await lockedResponse(params.brand);
  if (locked) return locked;
  const { prompt_id, ...patch } = parsed.data;
  try {
    const updated = await updatePrompt(params.brand, prompt_id, patch);
    return NextResponse.json({ ok: true, prompt: updated });
  } catch (err) {
    return new NextResponse(err instanceof Error ? err.message : "error updating prompt", { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  try {
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());
    const parsed = PromptDeleteQuerySchema.safeParse(query);
    if (!parsed.success) return invalidInput(parsed.error);
    const authorization = await authorizeBrand(params.brand, "review:write");
    if (!authorization.ok) return authorization.response;
    const locked = await lockedResponse(params.brand);
    if (locked) return locked;
    await deletePrompt(params.brand, parsed.data.prompt_id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return new NextResponse(err instanceof Error ? err.message : "error deleting prompt", { status: 500 });
  }
}
