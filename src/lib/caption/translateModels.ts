/** OpenRouter translation models: the default, the paid fallback and their settings. Safe in the browser. */
// Gemini 2.5 Flash was shut down on OpenRouter on 2026-12-01 (404 "no longer available").
// Google's own replacement for it is Gemini 3.5 Flash-Lite: about 0.5 s to first token, $0.30/$2.50 per 1M.
export const DEFAULT_TRANSLATE_MODEL = "google/gemini-3.5-flash-lite";
// Second paid model, from another vendor, tried when the first one is unavailable
export const FALLBACK_TRANSLATE_MODEL = "openai/gpt-6.1-terra";

// Ids that OpenRouter no longer serves. Saved hall settings, event files and old consoles still send
// them, so they are swapped for the default instead of failing on every line.
const RETIRED_TRANSLATE_MODELS = new Set([
  "google/gemini-2.5-flash",
  "google/gemini-2.5-pro",
  "google/gemini-2.0-flash-001",
  "google/gemini-flash-1.5",
]);

export function resolveTranslateModel(model: unknown): string {
  const id = typeof model === "string" ? model.trim() : "";
  if (!id || RETIRED_TRANSLATE_MODELS.has(id)) return DEFAULT_TRANSLATE_MODEL;
  return id;
}

/** The models to try in order: the chosen one, then the paid fallback (never twice). */
export function translateModelChain(model: unknown): string[] {
  const first = resolveTranslateModel(model);
  return first === FALLBACK_TRANSLATE_MODEL ? [first] : [first, FALLBACK_TRANSLATE_MODEL];
}

/**
 * Live sentence-by-sentence translation gains nothing from "thinking": it adds latency and cost and can
 * use up max_tokens. Newer models can't turn it fully off, so ask for their lowest level instead.
 */
export function reasoningFor(model: string): Record<string, unknown> {
  if (/^google\/gemini-3/.test(model)) return { effort: "minimal", exclude: true };
  if (/^openai\/gpt-6\.1-terra$/.test(model)) return { effort: "none", exclude: true };
  if (/^(google\/gemini-4|google\/gemini-omni|openai\/gpt-6)/.test(model)) return { effort: "low", exclude: true };
  return { enabled: false };
}

/**
 * Whether a failed call should move on to the fallback model. A model that is gone, unknown, or
 * refuses the request settings (404/400/403/422) or has no provider up (502/503) is worth one more
 * try; a timeout is not, because a second wait would leave the screen blank too long.
 */
export function shouldTryFallbackModel(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? "");
  const m = msg.match(/^LLM (\d{3})/);
  if (m) return ["400", "403", "404", "422", "502", "503"].includes(m[1]);
  return /empty translation/i.test(msg);
}

/** The console's model list. All were on OpenRouter on 2026-12-02. */
export const TRANSLATE_MODEL_OPTIONS: { id: string; label: string }[] = [
  { id: DEFAULT_TRANSLATE_MODEL, label: "Gemini 3.5 Flash-Lite (Nhanh nhất, mặc định)" },
  { id: "google/gemini-3.5-flash", label: "Gemini 3.5 Flash (Chậm hơn, đắt hơn)" },
  { id: FALLBACK_TRANSLATE_MODEL, label: "GPT-6.1 Terra (Dự phòng)" },
];
