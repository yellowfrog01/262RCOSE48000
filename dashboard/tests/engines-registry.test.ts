import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  DEFAULT_LANG,
  ENGINE_LABELS,
  ENGINE_ORDER,
  LANGS,
  LANG_LABELS,
  engineLabel,
  langFromPromptId,
} from "../lib/engines";

// 정본은 레포 루트 common/registry.json. Vercel 빌드처럼 dashboard/ 만 있는 환경에선 건너뛴다.
const REGISTRY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../common/registry.json",
);
const hasRegistry = existsSync(REGISTRY_PATH);

type Registry = {
  engines: { id: string; label: string }[];
  langs: { code: string; tag: string; label: string }[];
};

function loadRegistry(): Registry {
  return JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as Registry;
}

test("ENGINE_ORDER·ENGINE_LABELS 가 common/registry.json 과 일치", { skip: !hasRegistry }, () => {
  const registry = loadRegistry();
  assert.deepEqual([...ENGINE_ORDER], registry.engines.map((e) => e.id));
  assert.deepEqual(
    { ...ENGINE_LABELS },
    Object.fromEntries(registry.engines.map((e) => [e.id, e.label])),
  );
});

test("LANGS·LANG_LABELS 가 common/registry.json 과 일치", { skip: !hasRegistry }, () => {
  const registry = loadRegistry();
  assert.deepEqual([...LANGS], registry.langs.map((l) => l.code));
  assert.deepEqual(
    { ...LANG_LABELS },
    Object.fromEntries(registry.langs.map((l) => [l.code, l.label])),
  );
  // langFromPromptId 는 태그 = 코드 대문자 를 가정한다.
  for (const lang of registry.langs) assert.equal(lang.tag, lang.code.toUpperCase());
  assert.equal(DEFAULT_LANG, registry.langs[0].code);
});

test("langFromPromptId 는 모든 등록 언어 접미사(-ES 포함)를 인식", () => {
  for (const lang of LANGS) {
    assert.equal(langFromPromptId(`NEUTRAL-001-${lang.toUpperCase()}`), lang);
  }
  assert.equal(langFromPromptId("NEUTRAL-001-ES"), "es");
  assert.equal(langFromPromptId("neutral-001-es"), "es");
  assert.equal(langFromPromptId("NEUTRAL-001"), "ko");
});

test("engineLabel — 등록 엔진은 라벨, 미등록은 fallback", () => {
  assert.equal(engineLabel("searchapi"), "Google AI Overview");
  assert.equal(engineLabel("perplexity"), "Perplexity");
  assert.equal(engineLabel("RUFUS"), "Rufus (Amazon)");
  assert.equal(engineLabel("unknown-engine"), "unknown-engine");
  assert.equal(engineLabel("", "엔진 미기록"), "엔진 미기록");
});
