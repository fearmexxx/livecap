import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRANSLATE_MODEL,
  FALLBACK_TRANSLATE_MODEL,
  TRANSLATE_MODEL_OPTIONS,
  reasoningFor,
  resolveTranslateModel,
  shouldTryFallbackModel,
  translateModelChain,
} from "../translateModels.ts";
import { DEFAULT_CAPTION_CONFIG as DEFAULT_CONFIG } from "../types.ts";

test("retired or missing models become the default", () => {
  assert.equal(resolveTranslateModel("google/gemini-2.5-flash"), DEFAULT_TRANSLATE_MODEL);
  assert.equal(resolveTranslateModel(" google/gemini-2.5-flash "), DEFAULT_TRANSLATE_MODEL);
  assert.equal(resolveTranslateModel(undefined), DEFAULT_TRANSLATE_MODEL);
  assert.equal(resolveTranslateModel(""), DEFAULT_TRANSLATE_MODEL);
  assert.equal(resolveTranslateModel("google/gemini-3.5-flash"), "google/gemini-3.5-flash");
});

test("the console default is the server default and is in the list", () => {
  assert.equal(DEFAULT_CONFIG.openrouterTranslateModel, DEFAULT_TRANSLATE_MODEL);
  assert.equal(TRANSLATE_MODEL_OPTIONS[0].id, DEFAULT_TRANSLATE_MODEL);
});

test("chain tries the chosen model, then the paid fallback once", () => {
  assert.deepEqual(translateModelChain("google/gemini-2.5-flash"), [DEFAULT_TRANSLATE_MODEL, FALLBACK_TRANSLATE_MODEL]);
  assert.deepEqual(translateModelChain(FALLBACK_TRANSLATE_MODEL), [FALLBACK_TRANSLATE_MODEL]);
});

test("thinking is kept as low as each model allows", () => {
  assert.deepEqual(reasoningFor("google/gemini-3.5-flash-lite"), { effort: "minimal", exclude: true });
  assert.deepEqual(reasoningFor("openai/gpt-6.1-terra"), { effort: "none", exclude: true });
  assert.deepEqual(reasoningFor("google/gemini-4-hydrogen"), { effort: "low", exclude: true });
  assert.deepEqual(reasoningFor("deepseek/deepseek-chat"), { enabled: false });
});

test("only a gone or refused model moves on to the fallback", () => {
  assert.equal(shouldTryFallbackModel(new Error('LLM 404: {"error":{"message":"google/gemini-2.5-flash is no longer available"}}')), true);
  assert.equal(shouldTryFallbackModel(new Error("LLM 400: reasoning effort not supported")), true);
  assert.equal(shouldTryFallbackModel(new Error("LLM 503: no provider")), true);
  assert.equal(shouldTryFallbackModel(new Error("LLM returned empty translation")), true);
  assert.equal(shouldTryFallbackModel(new Error("LLM 401: invalid key")), false);
  assert.equal(shouldTryFallbackModel(new Error("LLM 402: insufficient credits")), false);
  assert.equal(shouldTryFallbackModel(new Error("This operation was aborted")), false);
});
