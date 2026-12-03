import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { Request, Response } from 'express';
import { Language } from '../shared/types';

const TEXT_MODEL_CHAIN = [
  ...(process.env.GEMINI_MODEL?.trim() ? [process.env.GEMINI_MODEL.trim()] : []),
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
] as const;

const TTS_MODEL_CHAIN = [
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

function resolveGeminiApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim().replace(/^["']|["']$/g, '').trim();
    if (trimmed && trimmed !== 'MY_GEMINI_API_KEY') {
      return trimmed;
    }
  }
  return null;
}

export function getAiClient(): GoogleGenAI | null {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function getUnavailableServiceMessage(lang: Language): string {
  if (lang === 'ru') {
    return 'Сервис AI-наставника временно недоступен на сервере. Пожалуйста, попробуйте чуть позже.';
  }
  if (lang === 'en') {
    return 'AI tutor service is temporarily unavailable on the server. Please try again shortly.';
  }
  return "AI ustoz xizmati hozircha serverda vaqtincha mavjud emas. Iltimos, birozdan so'ng qayta urinib ko'ring.";
}

function getLangInstruction(lang: Language): string {
  if (lang === 'ru') return 'Russian (Русский)';
  if (lang === 'en') return 'English';
  return "Uzbek (O'zbek tili, Latin script)";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeStr(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function safeParseJsonObject(raw: string | undefined): Record<string, unknown> {
  const text = (raw || '').trim();
  if (!text) return {};
  const stripped = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(stripped);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractRawErrorDetails(err: unknown): { code?: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown AI error');
  try {
    const parsed = JSON.parse(raw) as {
      error?: { code?: number; message?: string; status?: string };
    };
    if (parsed?.error) {
      return {
        code: typeof parsed.error.code === 'number' ? parsed.error.code : undefined,
        message: parsed.error.message || raw,
      };
    }
  } catch {
    // Not raw JSON
  }
  const statusObj = err as { status?: number; code?: number };
  return {
    code:
      typeof statusObj?.status === 'number'
        ? statusObj.status
        : typeof statusObj?.code === 'number'
          ? statusObj.code
          : undefined,
    message: raw,
  };
}

function isTransientOverload(err: unknown): boolean {
  const { code, message } = extractRawErrorDetails(err);
  if (code === 503 || code === 429 || code === 500) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('resource_exhausted') ||
    lower.includes('429')
  );
}

function isModelNotFoundError(err: unknown): boolean {
  const { code, message } = extractRawErrorDetails(err);
  if (code === 404) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes('404') ||
    lower.includes('not_found') ||
    lower.includes('not found') ||
    lower.includes('is not supported for generatecontent')
  );
}

export function formatCleanAiError(err: unknown, lang: Language): { statusCode: number; message: string } {
  const { code, message } = extractRawErrorDetails(err);
  const lower = message.toLowerCase();
  if (
    code === 400 ||
    code === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    console.warn('Gemini API key rejected on server:', code, message);
    const statusCode = code === 403 ? 403 : 400;
    return {
      statusCode,
      message: getUnavailableServiceMessage(lang),
    };
  }
  if (isTransientOverload(err)) {
    const statusCode = code === 429 ? 429 : 503;
    if (lang === 'ru') {
      return {
        statusCode,
        message: 'AI-сервер сейчас перегружен. Пожалуйста, нажмите «Повторить» через пару секунд.',
      };
    }
    if (lang === 'en') {
      return {
        statusCode,
        message: 'AI tutor is temporarily busy due to high demand. Please retry in a few seconds.',
      };
    }
    return {
      statusCode,
      message: "AI ustoz serveri hozirda band. Iltimos, bir necha soniyadan so'ng «Qayta urinish» ni bosing.",
    };
  }
  return {
    statusCode: code && code >= 400 && code < 600 ? code : 500,
    message,
  };
}

export async function generateWithFallback(
  ai: GoogleGenAI,
  buildRequest: (model: string) => Parameters<GoogleGenAI['models']['generateContent']>[0]
) {
  let lastError: unknown;
  for (let mIdx = 0; mIdx < TEXT_MODEL_CHAIN.length; mIdx++) {
    const model = TEXT_MODEL_CHAIN[mIdx];
    try {
      const reqParams = buildRequest(model);
      if (
        (model.startsWith('gemini-4') || model.startsWith('gemini-3')) &&
        reqParams.config &&
        !reqParams.config.thinkingConfig
      ) {
        reqParams.config = {
          ...reqParams.config,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        };
      }
      return await ai.models.generateContent(reqParams);
    } catch (err) {
      lastError = err;
      if (isModelNotFoundError(err)) {
        continue;
      }
      if (!isTransientOverload(err)) {
        throw err;
      }
      if (mIdx < TEXT_MODEL_CHAIN.length - 1) {
        await sleep(350);
      }
    }
  }
  throw lastError;
}

interface IncomingAttempt {
  question: string;
  yourAnswer: string;
  correctAnswer: string;
  correct: boolean;
}

export async function handleAiSpeak(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as { text?: string; language?: Language };
  const lang = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI speak skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const text = String(body.text ?? '').trim().slice(0, 1200);
    if (!text) {
      res.status(400).json({ error: 'Text is required for speech generation.' });
      return;
    }

    const ttsPrompt =
      lang === 'ru'
        ? `Прочитай тёплым и понятным голосом учителя: ${text}`
        : lang === 'en'
          ? `Read aloud in a warm, clear tutor voice: ${text}`
          : `Samimiy va tushunarli ustoz ovozi bilan o'qib ber: ${text}`;

    const runTts = async (model: string, withVoiceConfig: boolean) => {
      return ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [{ text: ttsPrompt }],
          },
        ],
        config: withVoiceConfig
          ? {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            }
          : {
              responseModalities: ['AUDIO'],
            },
      });
    };

    let response;
    let lastTtsErr: unknown;
    for (const ttsModel of TTS_MODEL_CHAIN) {
      try {
        response = await runTts(ttsModel, true);
        break;
      } catch (firstErr) {
        lastTtsErr = firstErr;
        const msg = firstErr instanceof Error ? firstErr.message : '';
        if (msg.includes('speechConfig') || msg.includes('generation_config')) {
          response = await runTts(ttsModel, false);
          break;
        }
        if (isModelNotFoundError(firstErr)) {
          continue;
        }
        if (isTransientOverload(firstErr)) {
          await sleep(600);
          response = await runTts(ttsModel, true);
          break;
        }
        throw firstErr;
      }
    }
    if (!response) {
      throw lastTtsErr || new Error('TTS service unavailable');
    }

    const inlineAudio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    const audioBase64 = inlineAudio?.data;

    if (!audioBase64) {
      res.status(502).json({ error: 'TTS model returned empty audio data.' });
      return;
    }

    res.json({
      mimeType: inlineAudio?.mimeType || 'audio/wav',
      audioBase64,
    });
  } catch (err) {
    console.error('AI speak failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

export async function handleAiChat(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as {
    message?: string;
    subjectName?: string;
    language?: Language;
    contextMistakes?: Array<{ question: string; yourAnswer: string; correctAnswer: string }>;
    history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  };
  const lang: Language = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI chat skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const userMsg = String(body.message ?? '').trim().slice(0, 500);
    if (!userMsg) {
      res.status(400).json({ error: 'Message is required.' });
      return;
    }

    const langName = getLangInstruction(lang);
    const subjectName = String(body.subjectName || 'General').slice(0, 40);
    const mistakesText = (body.contextMistakes ?? [])
      .slice(0, 5)
      .map((m, i) => `${i + 1}. Q: ${m.question} | Student: ${m.yourAnswer} | Right: ${m.correctAnswer}`)
      .join('\n');
    const historyText = (body.history ?? [])
      .slice(-6)
      .map((h) => `${h.role === 'user' ? 'Student' : 'Tutor'}: ${h.text}`)
      .join('\n');

    const prompt = `You are Lampo, a warm, playful lamp-shaped AI tutor for ${subjectName} in the BilimJang quiz game. Reply ONLY in ${langName}.
Match mistakes context:
${mistakesText || 'No mistakes recorded.'}

Conversation so far:
${historyText || 'None'}

Student asks: "${userMsg}"

Return JSON with:
- "reply": Clear, friendly written explanation (2-5 sentences).
- "spokenReply": Shorter conversational version suitable to read aloud (1-3 plain text sentences, no markdown).
- "diagram": Optional visual drawing blueprint (title, formula, type: "equation_steps"|"comparison_bars"|"concept_diagram", 3 nodes, conclusion) ONLY if a visual sketch helps answer the follow-up.`;

    const response = await generateWithFallback(ai, (model) => ({
      model,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            reply: { type: Type.STRING },
            spokenReply: { type: Type.STRING },
            diagram: {
              type: Type.OBJECT,
              properties: {
                type: { type: Type.STRING },
                title: { type: Type.STRING },
                formula: { type: Type.STRING },
                conclusion: { type: Type.STRING },
                nodes: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      label: { type: Type.STRING },
                      sublabel: { type: Type.STRING },
                      status: { type: Type.STRING },
                    },
                    required: ['label', 'status'],
                  },
                },
              },
              required: ['type', 'title', 'nodes', 'conclusion'],
            },
          },
          required: ['reply', 'spokenReply'],
        },
      },
    }));

    const parsed = JSON.parse(response.text || '{}');
    res.json({
      reply: parsed.reply || '',
      spokenReply: parsed.spokenReply || parsed.reply || '',
      diagram: parsed.diagram || undefined,
    });
  } catch (err) {
    console.error('AI chat failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}
