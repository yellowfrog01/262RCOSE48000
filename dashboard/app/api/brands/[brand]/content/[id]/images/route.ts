import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { ContentNotFoundError, ContentStorageUnavailableError, getContentItem } from "@/lib/content";
import {
  ContentImageInvalidError,
  ContentImageUnavailableError,
  ContentImageUploadError,
  uploadContentImage,
} from "@/lib/content/images";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ItemIdSchema = z.string().uuid();
const SlotIndexSchema = z.coerce.number().int().min(0).max(50);

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string; id: string } },
) {
  if (!isValidSlug(params.brand)) {
    return NextResponse.json({ error: "invalid_brand" }, { status: 400 });
  }
  const id = ItemIdSchema.safeParse(params.id);
  if (!id.success) {
    return NextResponse.json({ error: "invalid_content_id" }, { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "invalid_form_data" }, { status: 400 });
  }
  const file = form.get("file");
  const slotIndexRaw = form.get("slot_index");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "missing_file" }, { status: 400 });
  }
  const slotIndex = SlotIndexSchema.safeParse(slotIndexRaw);
  if (!slotIndex.success) {
    return NextResponse.json({ error: "invalid_slot_index" }, { status: 400 });
  }

  try {
    // 브랜드 소속 확인 — 존재하지 않거나 다른 브랜드 아이템이면 404.
    await getContentItem(params.brand, id.data);

    const bytes = new Uint8Array(await file.arrayBuffer());
    const { url } = await uploadContentImage({
      brand: params.brand,
      itemId: id.data,
      slotIndex: slotIndex.data,
      bytes,
      contentType: file.type,
    });
    return NextResponse.json({ ok: true, url });
  } catch (error) {
    if (error instanceof ContentNotFoundError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    if (error instanceof ContentStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    if (error instanceof ContentImageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    if (error instanceof ContentImageInvalidError) {
      return NextResponse.json(
        { error: "content_image_invalid", reason: error.reason },
        { status: 400 },
      );
    }
    if (error instanceof ContentImageUploadError) {
      console.error("[content-images] upload failed", error.cause);
      return NextResponse.json({ error: error.code }, { status: 502 });
    }
    console.error("[content-images] unexpected failure", error);
    return NextResponse.json({ error: "content_image_failed" }, { status: 500 });
  }
}
