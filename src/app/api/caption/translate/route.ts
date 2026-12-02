import { NextRequest, NextResponse } from "next/server";
import {
  buildInterpreterMessages,
  cleanLlmOutput,
  glossaryForTarget,
  hashString,
  langCode,
  postApplyGlossary,
  preApplyGlossary,
  type TargetLang,
} from "@/lib/caption/textProcessing";
import type { GlossaryEntry } from "@/lib/caption/types";
import { getConfiguredPin, hasWriteAccess, PIN_REQUIRED_MESSAGE } from "@/lib/caption/security";
import { resolveEngine, resolveKeys } from "@/lib/caption/translationEngines";
import { reasoningFor, shouldTryFallbackModel, translateModelChain } from "@/lib/caption/translateModels";
import { readApiUsage } from "@/lib/caption/usage";
import { recordUsage } from "@/lib/caption/usageServer";

// In-memory LRU cache for repeated phrases (keyed by engine + glossary + text)
const translationCache = new Map<string, string>();
const MAX_CACHE_SIZE = 2000;
const UPSTREAM_TIMEOUT_MS = 6000;

function cacheGet(key: string): string | undefined {
  const v = translationCache.get(key);
  if (v !== undefined) {
    // refresh LRU position
    translationCache.delete(key);
    translationCache.set(key, v);
  }
  return v;
}

function cacheSet(key: string, value: string) {
  if (translationCache.size >= MAX_CACHE_SIZE) {
    const firstKey = translationCache.keys().next().value;
    if (firstKey) translationCache.delete(firstKey);
  }
  translationCache.set(key, value);
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sl(sourceLang: string): string {
  return langCode(sourceLang);
}

/* ---------------- Free Google (multi-mirror) ---------------- */
async function translateWithMultiFree(text: string, sourceLang: string, targetLang = "vi"): Promise<string> {
  const s = sl(sourceLang);
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

  // Tier 1: GTX endpoint (returns full sentence segmentation)
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${s}&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetchWithTimeout(url, { headers: { "User-Agent": ua } }, 3000);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && Array.isArray(data[0])) {
        const out = data[0].map((item: any) => item?.[0]).filter(Boolean).join("");
        if (out) return out;
      }
    }
  } catch {}

  // Tier 2: Chrome dict client
  try {
    const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${s}&tl=${targetLang}&q=${encodeURIComponent(text)}`;
    const res = await fetchWithTimeout(url, { headers: { "User-Agent": ua } }, 3000);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && typeof data[0] === "string") return data[0];
      if (Array.isArray(data) && Array.isArray(data[0])) {
        const out = data[0].map((item: any) => (Array.isArray(item) ? item[0] : item)).filter(Boolean).join("");
        if (out) return out;
      }
    }
  } catch {}

  // Tier 3: MyMemory
  try {
    const pair = `${s === "auto" ? (targetLang === "en" ? "vi" : "ko") : s}|${targetLang}`;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${pair}`;
    const res = await fetchWithTimeout(url, {}, 3000);
    if (res.ok) {
      const data = await res.json();
      if (data?.responseData?.translatedText) return data.responseData.translatedText;
    }
  } catch {}

  throw new Error("All free translation mirrors failed");
}

/* ---------------- LLM engines (OpenRouter / OpenAI) ---------------- */
interface LlmArgs {
  text: string;
  sourceLang: string;
  targetLang: TargetLang;
  glossary: GlossaryEntry[];
  context: string[];
  previousTranslations?: string[];
  eventContext?: string;
  speakerName?: string;
}

async function translateWithChatApi(
  endpoint: string,
  apiKey: string,
  model: string,
  args: LlmArgs,
  extraHeaders: Record<string, string> = {},
  extraBody: Record<string, unknown> = {}
): Promise<{ text: string; tokensIn: number; tokensOut: number; cost: number }> {
  const messages = buildInterpreterMessages(args);
  const res = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.1,
      // Leaves room for the short "minimal" thinking that newer models can't switch off
      max_tokens: 800,
      ...extraBody,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`LLM ${res.status}: ${err.slice(0, 300)}`);
  }
  const data = await res.json();
  const out = cleanLlmOutput(data.choices?.[0]?.message?.content || "");
  if (!out) throw new Error("LLM returned empty translation");
  return { text: out, ...readApiUsage(data.usage) };
}

/* ---------------- DeepL ---------------- */
async function translateWithDeepL(
  text: string,
  sourceLang: string,
  apiKey: string,
  context: string[],
  targetLang: TargetLang
): Promise<string> {
  const host = apiKey.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
  const s = sl(sourceLang);
  const body: Record<string, unknown> = { text: [text], target_lang: targetLang === "en" ? "EN-US" : "VI" };
  if (s !== "auto") body.source_lang = s.toUpperCase();
  if (context.length) body.context = context.slice(-3).join(" ");
  const res = await fetchWithTimeout(`${host}/v2/translate`, {
    method: "POST",
    headers: { Authorization: `DeepL-Auth-Key ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`DeepL ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.translations?.[0]?.text || text;
}

// Lets the console show which server-side keys exist and whether a room PIN is enforced
export async function GET() {
  const keys = resolveKeys({});
  return NextResponse.json(
    {
      serverKeys: { openrouter: !!keys.openrouter, openai: !!keys.openai, deepl: !!keys.deepl },
      pinRequired: !!getConfiguredPin(),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  if (!hasWriteAccess(req.headers)) {
    return NextResponse.json(
      { translatedText: "", error: PIN_REQUIRED_MESSAGE, pinRequired: true, failed: true },
      { status: 401 }
    );
  }
  try {
    const body = await req.json();
    const {
      text,
      sourceLang = "auto",
      targetLang: requestedTarget = "vi",
      glossary = [] as GlossaryEntry[],
      context = [] as string[],
      previousTranslations = [] as string[],
      eventContext = "",
      speakerName = "",
      engine: requestedEngine = "auto",
      openrouterApiKey,
      openrouterTranslateModel,
      openaiApiKey,
      openaiModel = "gpt-4o-mini",
      deeplApiKey,
    } = body;

    if (!text || typeof text !== "string" || !text.trim()) {
      return NextResponse.json({ translatedText: "", sourceLang });
    }

    const cleanText = text.trim();
    // Korean/English speech → Vietnamese; Vietnamese speech → English (older consoles always send "vi")
    const targetLang: TargetLang = langCode(sourceLang) === "vi" ? "en" : requestedTarget === "en" ? "en" : "vi";
    const safeGlossary = glossaryForTarget(Array.isArray(glossary) ? glossary : [], targetLang);
    const safeContext: string[] = Array.isArray(context) ? context.filter((c) => typeof c === "string") : [];

    // Server-side env keys allow keeping secrets off operator laptops' localStorage
    const { openrouter: orKey, openai: oaKey, deepl: dlKey } = resolveKeys({
      openrouterApiKey,
      openaiApiKey,
      deeplApiKey,
    });
    // "auto" picks the best engine that has a key; a named engine without a key drops to free Google
    const engine = resolveEngine(requestedEngine, { openrouter: orKey, openai: oaKey, deepl: dlKey });

    const glossaryHash = hashString(JSON.stringify(safeGlossary));
    const cacheKey = `${engine}|${sourceLang}|${targetLang}|${glossaryHash}|${eventContext}|${cleanText.toLowerCase()}`;
    const cached = cacheGet(cacheKey);
    if (cached !== undefined) {
      if (requestedEngine !== "google-free") {
        recordUsage(req, { kind: "translate", ok: true, cached: true, engine, free: engine === "google-free" });
      }
      return NextResponse.json({ translatedText: cached, sourceLang, cached: true, engine, latencyMs: 0 });
    }

    let translated = "";
    let usedEngine: string = engine;
    let warning: string | undefined;
    let usage = { tokensIn: 0, tokensOut: 0, cost: 0 };
    let usedModel = "";
    const llmArgs: LlmArgs = {
      text: cleanText,
      sourceLang,
      targetLang,
      glossary: safeGlossary,
      context: safeContext,
      previousTranslations: Array.isArray(previousTranslations)
        ? previousTranslations.filter((c: unknown) => typeof c === "string").slice(-3)
        : [],
      eventContext,
      speakerName,
    };

    try {
      if (engine === "openrouter" && orKey) {
        // The chosen model first, then a second paid model if the first is gone or refuses the request,
        // and only then free Google (below)
        const chain = translateModelChain(openrouterTranslateModel);
        for (let i = 0; i < chain.length; i++) {
          usedModel = chain[i];
          try {
            ({ text: translated, ...usage } = await translateWithChatApi(
              "https://openrouter.ai/api/v1/chat/completions",
              orKey,
              usedModel,
              llmArgs,
              { "HTTP-Referer": "https://livecap.vbe.vn", "X-Title": "VBE LiveCap Studio" },
              // usage.include asks OpenRouter for the cost of each call, shown on the monitoring page
              { reasoning: reasoningFor(usedModel), usage: { include: true } }
            ));
            if (i > 0) {
              warning = `${chain[0]} unavailable; translated with ${usedModel}.`;
            }
            break;
          } catch (err) {
            if (i === chain.length - 1 || !shouldTryFallbackModel(err)) throw err;
            console.warn(`[translate] ${usedModel} failed → trying ${chain[i + 1]}:`, (err as Error)?.message);
          }
        }
      } else if (engine === "openai" && oaKey) {
        usedModel = openaiModel || "gpt-4o-mini";
        ({ text: translated, ...usage } = await translateWithChatApi(
          "https://api.openai.com/v1/chat/completions",
          oaKey,
          usedModel,
          llmArgs
        ));
      } else if (engine === "deepl" && dlKey) {
        translated = postApplyGlossary(
          await translateWithDeepL(preApplyGlossary(cleanText, safeGlossary), sourceLang, dlKey, safeContext, targetLang),
          safeGlossary
        );
      } else {
        usedEngine = "google-free";
        translated = await translateWithMultiFree(preApplyGlossary(cleanText, safeGlossary), sourceLang, targetLang);
      }
    } catch (err: any) {
      console.warn(`[translate] ${engine} failed → falling back to google-free:`, err?.message);
      usedEngine = "google-free (fallback)";
      warning = `${engine} translation failed (${String(err?.message || err).slice(0, 120)}); using free Google fallback.`;
      translated = await translateWithMultiFree(preApplyGlossary(cleanText, safeGlossary), sourceLang, targetLang);
    }

    const finalTranslation = postApplyGlossary(translated, safeGlossary);
    // Only cache answers from the engine that was asked for, so a key fix takes effect at once
    if (!warning) cacheSet(cacheKey, finalTranslation);

    // Live previews ask for free Google many times a second: count only what the screen keeps
    if (!(requestedEngine === "google-free" && finalTranslation && !warning)) {
      recordUsage(req, {
        kind: "translate",
        ok: !!finalTranslation,
        ms: Date.now() - startTime,
        ...usage,
        engine: usedEngine,
        model: usedModel,
        fallback: !!warning,
        free: usedEngine === "google-free",
        error: warning || (finalTranslation ? undefined : "empty translation"),
      });
    }

    return NextResponse.json({
      translatedText: finalTranslation,
      sourceLang,
      cached: false,
      engine: usedEngine,
      model: usedModel || undefined,
      fallback: !!warning,
      warning,
      latencyMs: Date.now() - startTime,
    });
  } catch (error: any) {
    console.error("Translation API Error:", error?.message || error);
    recordUsage(req, { kind: "translate", ok: false, ms: Date.now() - startTime, error: error?.message || "Translation failed" });
    // Never return 5xx for a live show: client keeps the source text
    return NextResponse.json(
      {
        translatedText: "",
        failed: true,
        error: error?.message || "Translation failed",
        latencyMs: Date.now() - startTime,
      },
      { status: 200 }
    );
  }
}
