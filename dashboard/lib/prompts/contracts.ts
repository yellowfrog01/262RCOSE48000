import { z } from "zod";
import { CategoryCode } from "@/types";

const promptId = z
  .string()
  .trim()
  .min(1, "prompt_id is required")
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "prompt_id has an invalid format");

const optionalText = (max: number) => z.string().trim().max(max).optional();

const mutablePromptShape = {
  category_code: CategoryCode.optional(),
  category: optionalText(100),
  subcategory: optionalText(200),
  prompt_text: z.string().trim().min(1).max(20_000).optional(),
  prompt_text_ko: optionalText(20_000),
  target_competitor: optionalText(500),
  persona: optionalText(2_000),
  change_note: optionalText(5_000),
};

export const PromptCreateRequestSchema = z
  .object({
    prompt_id: promptId,
    category_code: CategoryCode.optional().default("NEUTRAL"),
    category: optionalText(100),
    subcategory: optionalText(200),
    prompt_text: z.string().trim().min(1, "prompt_text is required").max(20_000),
    prompt_text_ko: optionalText(20_000),
    target_competitor: optionalText(500),
    persona: optionalText(2_000),
    change_note: optionalText(5_000),
  })
  .strict();

export const PromptUpdateRequestSchema = z
  .object({
    prompt_id: promptId,
    ...mutablePromptShape,
  })
  .strict()
  .refine((value) => Object.keys(value).some((key) => key !== "prompt_id"), {
    message: "at least one mutable field is required",
  });

export const PromptPatchSchema = z
  .object(mutablePromptShape)
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "at least one mutable field is required",
  });

export const PromptDeleteQuerySchema = z
  .object({ prompt_id: promptId })
  .strict();

export const PromptCreateFieldsSchema = z
  .object({
    prompt_id: promptId,
    category_code: CategoryCode,
    category: z.string().trim().max(100),
    subcategory: z.string().trim().max(200),
    prompt_text: z.string().trim().min(1).max(20_000),
    prompt_text_ko: z.string().trim().max(20_000).optional(),
    target_competitor: z.string().trim().max(500),
    persona: z.string().trim().max(2_000),
    change_note: z.string().trim().max(5_000),
  })
  .strict();

export type PromptCreateFields = z.infer<typeof PromptCreateFieldsSchema>;
export type PromptPatch = z.infer<typeof PromptPatchSchema>;

export interface PromptMutationQuery {
  eq(column: string, value: unknown): this;
}

/** Every prompt mutation is tenant-scoped before its row key is applied. */
export function scopePromptMutationQuery<T extends PromptMutationQuery>(
  query: T,
  brand: string,
  idOrPromptId: string | number,
): T {
  const scoped = query.eq("brand_slug", brand);
  return typeof idOrPromptId === "number"
    ? scoped.eq("id", idOrPromptId)
    : scoped.eq("prompt_id", idOrPromptId);
}

/** CSV-backed prompts have no stable numeric database id. */
export function filePromptId(idOrPromptId: string | number): string {
  if (typeof idOrPromptId === "number") {
    throw new Error("numeric prompt id is unavailable in file mode; use prompt_id");
  }
  return promptId.parse(idOrPromptId);
}
