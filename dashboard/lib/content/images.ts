import { createHash } from "node:crypto";
import { getServiceClient, supabaseEnabled } from "../supabase";

/**
 * 콘텐츠 이미지 자리(〔이미지: 캡션〕)에 운영자가 직접 첨부하는 이미지 업로드.
 * 생성은 하지 않는다 — 운영자가 클링 등에서 만들어 온 파일을 저장만 한다.
 */

const DEFAULT_BUCKET = "content-images";
const ALLOWED_CONTENT_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const MAX_BYTES = 8 * 1024 * 1024;

export class ContentImageUnavailableError extends Error {
  readonly code = "content_image_storage_unavailable";
  constructor() {
    super("content image storage is not configured");
    this.name = "ContentImageUnavailableError";
  }
}

export class ContentImageInvalidError extends Error {
  readonly code = "content_image_invalid";
  constructor(readonly reason: "type" | "size" | "empty") {
    super(`content image invalid: ${reason}`);
    this.name = "ContentImageInvalidError";
  }
}

export class ContentImageUploadError extends Error {
  readonly code = "content_image_upload_failed";
  constructor(cause?: unknown) {
    super("content image upload failed", { cause });
    this.name = "ContentImageUploadError";
  }
}

export function contentImageBucketName(): string {
  return (process.env.SUPABASE_CONTENT_IMAGE_BUCKET || DEFAULT_BUCKET).trim();
}

export function contentImageStorageEnabled(): boolean {
  return supabaseEnabled();
}

/** uploadContentImage 가 발급하는 공개 URL의 공통 접두사(스토리지 버킷 origin). */
export function contentImageStorageUrlPrefix(): string | null {
  const base = process.env.SUPABASE_URL;
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/storage/v1/object/public/${contentImageBucketName()}/`;
}

function assertValidImage(bytes: Uint8Array, contentType: string): string {
  if (bytes.byteLength === 0) throw new ContentImageInvalidError("empty");
  if (bytes.byteLength > MAX_BYTES) throw new ContentImageInvalidError("size");
  const ext = ALLOWED_CONTENT_TYPES[contentType];
  if (!ext) throw new ContentImageInvalidError("type");
  return ext;
}

/** 브랜드·아이템·슬롯 단위로 겹치지 않는 저장 경로를 만든다. */
function objectKey(args: {
  brand: string;
  itemId: string;
  slotIndex: number;
  ext: string;
}): string {
  const stamp = createHash("sha1")
    .update(`${args.itemId}:${args.slotIndex}:${Date.now()}`)
    .digest("hex")
    .slice(0, 10);
  return `${args.brand}/${args.itemId}/slot-${args.slotIndex}-${stamp}.${args.ext}`;
}

export async function uploadContentImage(args: {
  brand: string;
  itemId: string;
  slotIndex: number;
  bytes: Uint8Array;
  contentType: string;
}): Promise<{ url: string; key: string }> {
  if (!contentImageStorageEnabled()) {
    throw new ContentImageUnavailableError();
  }
  const ext = assertValidImage(args.bytes, args.contentType);
  const bucket = contentImageBucketName();
  const key = objectKey({
    brand: args.brand,
    itemId: args.itemId,
    slotIndex: args.slotIndex,
    ext,
  });

  const client = getServiceClient();
  const { error } = await client.storage.from(bucket).upload(key, args.bytes, {
    upsert: false,
    contentType: args.contentType,
  });
  if (error) throw new ContentImageUploadError(error);

  const { data } = client.storage.from(bucket).getPublicUrl(key);
  if (!data?.publicUrl) throw new ContentImageUploadError();
  return { url: data.publicUrl, key };
}
