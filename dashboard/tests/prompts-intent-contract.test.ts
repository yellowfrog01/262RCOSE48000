import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readPromptsFromFile, updatePrompt } from "../lib/prompts";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("prompt intent metadata survives CSV read and file-backed write", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aao-prompt-intent-"));
  const previousBrandsDir = process.env.GEO_BRANDS_DIR;
  const previousSupabaseUrl = process.env.SUPABASE_URL;
  const previousSupabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.GEO_BRANDS_DIR = root;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const richBrand = path.join(root, "intent_brand");
    await mkdir(richBrand, { recursive: true });
    await writeFile(
      path.join(richBrand, "prompts.csv"),
      [
        "prompt_id,category_code,category,subcategory,prompt_text,target_competitor,intent_id,intent_source,source_volume,is_longtail,lang",
        "NEUTRAL-001,NEUTRAL,중립,TRUST,인증 근거는 무엇인가요?,,trust-001,KEYWORD,1250,T,ko",
        "NEUTRAL-002-EN,NEUTRAL,중립,TRUST,What evidence exists?,,trust-002,TEMPLATE,,F,en",
      ].join("\n") + "\n",
      "utf8",
    );

    const imported = await readPromptsFromFile("intent_brand");
    assert.equal(imported[0].intent_id, "trust-001");
    assert.equal(imported[0].intent_source, "KEYWORD");
    assert.equal(imported[0].source_volume, 1250);
    assert.equal(imported[0].is_longtail, true);
    assert.equal(imported[0].lang, "ko");
    assert.equal(imported[1].source_volume, null);
    assert.equal(imported[1].is_longtail, false);
    assert.equal(imported[1].lang, "en");

    await updatePrompt("intent_brand", "NEUTRAL-001", { prompt_text: "인증 근거를 알려주세요." });
    const roundTripped = await readPromptsFromFile("intent_brand");
    assert.equal(roundTripped[0].intent_id, "trust-001");
    assert.equal(roundTripped[0].intent_source, "KEYWORD");
    assert.equal(roundTripped[0].source_volume, 1250);
    assert.equal(roundTripped[0].is_longtail, true);
    assert.equal(roundTripped[0].lang, "ko");

    const legacyBrand = path.join(root, "legacy_brand");
    await mkdir(legacyBrand, { recursive: true });
    await writeFile(
      path.join(legacyBrand, "prompts.csv"),
      [
        "prompt_id,category_code,category,subcategory,prompt_text,target_competitor",
        "NEUTRAL-003-EN,NEUTRAL,중립,PRICE,How much is it?,",
      ].join("\n") + "\n",
      "utf8",
    );

    const legacy = await readPromptsFromFile("legacy_brand");
    assert.equal(legacy[0].intent_id, "");
    assert.equal(legacy[0].source_volume, null);
    assert.equal(legacy[0].is_longtail, false);
    assert.equal(legacy[0].lang, "en");

    await updatePrompt("legacy_brand", "NEUTRAL-003-EN", { prompt_text: "What does it cost?" });
    const header = (await readFile(path.join(legacyBrand, "prompts.csv"), "utf8")).split("\n")[0];
    for (const column of ["intent_id", "intent_source", "source_volume", "is_longtail", "lang"]) {
      assert.match(header, new RegExp(`"${column}"`));
    }
    const migratedLegacy = await readPromptsFromFile("legacy_brand");
    assert.equal(migratedLegacy[0].prompt_text, "What does it cost?");
    assert.equal(
      migratedLegacy[0].lang,
      "en",
      await readFile(path.join(legacyBrand, "prompts.csv"), "utf8"),
    );
  } finally {
    restoreEnv("GEO_BRANDS_DIR", previousBrandsDir);
    restoreEnv("SUPABASE_URL", previousSupabaseUrl);
    restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousSupabaseKey);
    await rm(root, { recursive: true, force: true });
  }
});
