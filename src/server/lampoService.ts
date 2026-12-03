import { Type } from '@google/genai';
import type { Request, Response } from 'express';
import type { MsEdgeTTS } from 'msedge-tts';
import type { Language } from '../shared/types';
import {
  formatCleanAiError,
  generateWithFallback,
  getAiClient,
  getUnavailableServiceMessage,
  handleAiSpeak,
} from './aiService';

/**
 * Lampo — BilimJang AI ustozi.
 * 1) /api/lampo/lesson : xato qilingan savol uchun doskada chizib tushuntiradigan dars
 * 2) /api/lampo/tts    : Lampo ovozi (Edge neural TTS, zaxirada Gemini TTS)
 */

const LANGUAGE_NAMES: Record<Language, string> = {
  uz: "Uzbek (O'zbek tili, Latin script)",
  ru: 'Russian (Русский язык)',
  en: 'English',
};

const LANGUAGE_INSTRUCTIONS: Record<Language, string> = {
  uz: 'Respond 100% in fluent, natural Uzbek Latin script (O\'zbek tili). NEVER switch to Russian or English. Use warm, natural Uzbek teacher phrasing (e.g. "Keling, birga ko\'rib chiqamiz").',
  ru: 'Respond 100% in fluent, natural Russian (Русский язык). NEVER switch to another language.',
  en: 'Respond 100% in fluent, natural English. NEVER switch to another language.',
};

function toLang(value: unknown): Language {
  return value === 'ru' || value === 'en' ? value : 'uz';
}

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

const drawCommandSchema = {
  type: Type.OBJECT,
  properties: {
    kind: {
      type: Type.STRING,
      description:
        "One of: text, line, arrow, rect, circle, ellipse, triangle, curve, axes, parabola, sine, sun, tree, molecule, highlight, underline, sketch, freehand",
    },
    variant: {
      type: Type.STRING,
      description:
        "Required when kind is 'sketch'. Pick exact match: plant, leaf, chloroplast, cloud, rain, water, atom, cell, dna, beaker, flask, prism, magnet, circuit, bulb, planet, pendulum, mountain, heart, righttriangle",
    },
    x: { type: Type.NUMBER, description: "Primary X coordinate (75 to 915)" },
    y: { type: Type.NUMBER, description: "Primary Y coordinate (55 to 415)" },
    x2: { type: Type.NUMBER, description: "End X coordinate for line, arrow, curve, underline, or 2nd vertex of triangle" },
    y2: { type: Type.NUMBER, description: "End Y coordinate for line, arrow, curve, underline, or 2nd vertex of triangle" },
    cx: { type: Type.NUMBER, description: "Control point X for curve, or REQUIRED 3rd vertex X of triangle" },
    cy: { type: Type.NUMBER, description: "Control point Y for curve, or REQUIRED 3rd vertex Y of triangle" },
    width: { type: Type.NUMBER, description: "Width for sketch (180-260), rect, axes, parabola, sine, tree, highlight, underline" },
    height: { type: Type.NUMBER, description: "Height for sketch (160-220), rect, axes, parabola, sine, tree, highlight" },
    radius: { type: Type.NUMBER, description: "Radius for circle, sun, molecule" },
    rx: { type: Type.NUMBER, description: "Horizontal radius for ellipse" },
    ry: { type: Type.NUMBER, description: "Vertical radius for ellipse" },
    label: { type: Type.STRING, description: "Short handwritten text, formula, or clear diagram caption (< 36 chars)" },
    points: {
      type: Type.STRING,
      description:
        "For simple custom curve paths only: semicolon-separated x,y waypoints. Use kind='sketch' with variant instead for objects.",
    },
    at: {
      type: Type.NUMBER,
      description:
        "Normalized timestamp from 0.0 to 0.84 inside this scene's narration when this element should begin being drawn as the teacher mentions it.",
    },
    color: {
      type: Type.STRING,
      description: "Luminous pen ink color on dark notebook: #F8FAFC (white ink), #38BDF8 (sky blue), #F87171 (coral red), #34D399 (emerald), #FBBF24 (amber), #A78BFA (violet)",
    },
    fill: {
      type: Type.STRING,
      description: "Usually 'none' for clean notebook pen outlines, or 'shade' for light pencil hatching inside rect/highlight",
    },
    strokeWidth: { type: Type.NUMBER, description: "Pen thickness from 2 to 3.5" },
    fontSize: { type: Type.NUMBER, description: "Handwriting font size from 17 to 26" },
    dashed: { type: Type.BOOLEAN, description: "Whether pen stroke is dashed" },
    bold: { type: Type.BOOLEAN, description: "Whether handwritten text is bold" },
  },
  required: ["kind", "x", "y", "color", "at"],
};

const lessonSchema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: "Short engaging lesson title (2-5 words)" },
    subject: { type: Type.STRING, description: "Subject category (e.g. Matematika, Biologiya, Fizika)" },
    summary: { type: Type.STRING, description: "Clear 2-3 sentence written summary of the entire answer" },
    formulaOrFact: {
      type: Type.STRING,
      description: "Key formula, rule, or core scientific fact in concise form",
    },
    keyTakeaways: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "3 to 4 crisp bullet-point takeaways in writing",
    },
    steps: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          stepNumber: { type: Type.INTEGER },
          stepTitle: { type: Type.STRING, description: "Short title of this step (2-5 words)" },
          narration: {
            type: Type.STRING,
            description:
              "Spoken tutor script & bottom subtitle (1-3 clear, warm sentences in the user's language).",
          },
          writtenNotes: {
            type: Type.STRING,
            description:
              "Detailed written explanation for this step (2-4 informative sentences with examples or equations).",
          },
          mood: {
            type: Type.STRING,
            description: "One of: happy, curious, explaining, excited",
          },
          clearBefore: {
            type: Type.BOOLEAN,
            description:
              "True on step 1 or when starting a fresh board diagram; false when building onto existing drawings.",
          },
          drawCommands: {
            type: Type.ARRAY,
            items: drawCommandSchema,
            description: "2 to 6 vector draw commands placed neatly on a 1000x600 whiteboard (keep y <= 435).",
          },
        },
        required: ["stepNumber", "stepTitle", "narration", "writtenNotes", "mood", "clearBefore", "drawCommands"],
      },
    },
  },
  required: ["title", "subject", "summary", "formulaOrFact", "keyTakeaways", "steps"],
};

function normalizeTextForSpeech(text: string, language: string): string {
  let out = text
    // Normalize Uzbek / Turkic apostrophes cleanly so TTS doesn't stutter
    .replace(/[ʻʼ’‘`´]/g, "'")
    .replace(/o'/gi, (m) => (m[0] === "O" ? "O'" : "o'"))
    .replace(/g'/gi, (m) => (m[0] === "G" ? "G'" : "g'"))
    .replace(/\s+/g, " ")
    .trim();

  if (language === "uz") {
    out = out
      .replace(/H₂O|H2O/g, "suv")
      .replace(/CO₂|CO2/g, "karbonat angidrid")
      .replace(/O₂|O2/g, "kislorod")
      .replace(/²/g, " kvadrat")
      .replace(/³/g, " kub")
      .replace(/\s*=\s*/g, " teng ")
      .replace(/\s*\+\s*/g, " qo'shilgan ")
      .replace(/%/g, " foiz")
      .replace(/°/g, " gradus");
  } else if (language === "ru") {
    out = out
      .replace(/H₂O|H2O/g, "вода")
      .replace(/CO₂|CO2/g, "углекислый газ")
      .replace(/O₂|O2/g, "кислород")
      .replace(/²/g, " в квадрате")
      .replace(/³/g, " в кубе")
      .replace(/\s*=\s*/g, " равно ")
      .replace(/\s*\+\s*/g, " плюс ")
      .replace(/%/g, " процентов");
  } else if (language === "tr") {
    out = out
      .replace(/H₂O|H2O/g, "su")
      .replace(/CO₂|CO2/g, "karbondioksit")
      .replace(/O₂|O2/g, "oksijen")
      .replace(/²/g, " kare")
      .replace(/³/g, " küp")
      .replace(/\s*=\s*/g, " eşittir ")
      .replace(/\s*\+\s*/g, " artı ")
      .replace(/%/g, " yüzde");
  } else {
    out = out
      .replace(/H₂O|H2O/g, "H 2 O")
      .replace(/CO₂|CO2/g, "C O 2")
      .replace(/O₂|O2/g, "oxygen")
      .replace(/²/g, " squared")
      .replace(/³/g, " cubed")
      .replace(/\s*=\s*/g, " equals ")
      .replace(/\s*\+\s*/g, " plus ");
  }

  return out;
}


function sanitizeLessonSteps(parsedLesson: Record<string, unknown>) {
const rawSteps = Array.isArray(parsedLesson.steps) ? parsedLesson.steps : [];
const sanitizedSteps = rawSteps.map((s: Record<string, unknown>, idx: number) => ({
  stepNumber: typeof s.stepNumber === "number" ? s.stepNumber : idx + 1,
  stepTitle: typeof s.stepTitle === "string" && s.stepTitle.trim() ? s.stepTitle : `${idx + 1}`,
  narration: typeof s.narration === "string" ? s.narration : "",
  writtenNotes: typeof s.writtenNotes === "string" ? s.writtenNotes : (typeof s.narration === "string" ? s.narration : ""),
  mood: typeof s.mood === "string" ? s.mood : "explaining",
  clearBefore: typeof s.clearBefore === "boolean" ? s.clearBefore : idx === 0,
  drawCommands: Array.isArray(s.drawCommands) ? (s.drawCommands as Array<Record<string, unknown>>) : [],
}));

// Deterministic spatial sanitizer: prevents any overlapping diagrams or colliding notes
type BBox = { x1: number; y1: number; x2: number; y2: number };
const boxesOverlap = (a: BBox, b: BBox) =>
  a.x1 < b.x2 - 12 && a.x2 > b.x1 + 12 && a.y1 < b.y2 - 12 && a.y2 > b.y1 + 12;

const getDiagramBox = (c: Record<string, unknown>): BBox | null => {
  const kind = String(c.kind || "");
  const x = Number(c.x) || 120;
  const y = Number(c.y) || 140;
  if (kind === "sketch" || kind === "tree" || kind === "axes") {
    const w = Number(c.width) || 200;
    const h = Number(c.height) || 190;
    return { x1: x, y1: y, x2: x + w, y2: y + h };
  }
  if (kind === "sun" || kind === "circle" || kind === "molecule") {
    const r = Number(c.radius) || 36;
    return { x1: x - r, y1: y - r, x2: x + r, y2: y + r };
  }
  if (kind === "triangle") {
    const x2 = Number(c.x2) || x + 180;
    const y2 = Number(c.y2) || y;
    const cx = Number(c.cx) || x;
    const cy = Number(c.cy) || y - 120;
    return {
      x1: Math.min(x, x2, cx),
      y1: Math.min(y, y2, cy),
      x2: Math.max(x, x2, cx),
      y2: Math.max(y, y2, cy),
    };
  }
  return null;
};

let activeDiagrams: BBox[] = [];
let usedRightYs: number[] = [];
const rightSlots = [145, 195, 245, 295, 345, 395];

for (let i = 0; i < sanitizedSteps.length; i++) {
  const step = sanitizedSteps[i];
  if (i === 0) step.clearBefore = true;

  // Check if this step introduces a large diagram overlapping an existing diagram on the board
  if (!step.clearBefore && activeDiagrams.length > 0) {
    for (const cmd of step.drawCommands) {
      const kind = String(cmd.kind || "");
      const variant = String(cmd.variant || "").toLowerCase();
      if (kind === "sun" || (kind === "sketch" && variant === "sun")) continue;
      const box = getDiagramBox(cmd);
      if (box && activeDiagrams.some((ex) => boxesOverlap(box, ex))) {
        step.clearBefore = true;
        break;
      }
    }
  }

  if (step.clearBefore) {
    activeDiagrams = [];
    usedRightYs = [];
  }

  for (const cmd of step.drawCommands) {
    const kind = String(cmd.kind || "");
    const variant = String(cmd.variant || "").toLowerCase();

    // Strip stray variant="none" on non-sketch items
    if (kind !== "sketch" && cmd.variant) {
      delete cmd.variant;
    }

    // Clamp coordinates safely inside 1000x475 chalkboard bounds
    if (typeof cmd.x === "number") {
      cmd.x = Math.max(70, Math.min(910, cmd.x));
    }
    if (typeof cmd.y === "number") {
      cmd.y = Math.max(46, Math.min(405, cmd.y));
    }

    // Place sun cleanly in upper-left if it overlaps a main diagram
    if (kind === "sun" || (kind === "sketch" && variant === "sun")) {
      if (kind === "sketch") {
        cmd.width = Math.min(Number(cmd.width) || 105, 105);
        cmd.height = Math.min(Number(cmd.height) || 105, 105);
      }
      const sBox = getDiagramBox(cmd);
      if (sBox && activeDiagrams.some((ex) => boxesOverlap(sBox, ex))) {
        cmd.x = kind === "sun" ? 115 : 75;
        cmd.y = kind === "sun" ? 135 : 95;
      }
      const updated = getDiagramBox(cmd);
      if (updated) activeDiagrams.push(updated);
      continue;
    }

    const dBox = getDiagramBox(cmd);
    if (dBox) {
      // Keep main diagrams strictly inside left diagram zone (x: 75..495, y: 90..425)
      if (dBox.x1 > 500) {
        const shift = dBox.x1 - 210;
        cmd.x = Number(cmd.x) - shift;
      }
      if (dBox.x1 < 75) {
        cmd.x = Number(cmd.x) + (75 - dBox.x1);
      }
      if (kind === "sketch" || kind === "tree" || kind === "axes") {
        const w = Number(cmd.width) || 200;
        const h = Number(cmd.height) || 190;
        if (Number(cmd.x) + w > 505) {
          cmd.x = Math.max(75, 505 - w);
        }
        if (Number(cmd.y) + h > 425) {
          cmd.y = Math.max(95, 425 - h);
        }
      }
      const clampedBox = getDiagramBox(cmd);
      if (clampedBox) activeDiagrams.push(clampedBox);
      continue;
    }

    // Ensure body text never overlaps left-side diagrams or other right-side notes
    if (kind === "text") {
      const tx = Number(cmd.x) || 80;
      const ty = Number(cmd.y) || 145;
      const isHeader = ty <= 105;
      const labelLen = String(cmd.label || "").trim().length;
      const isWrapped = labelLen > 28;
      if (!isHeader) {
        const hitsLeftDiagram =
          tx < 525 &&
          activeDiagrams.some(
            (ex) => tx < ex.x2 + 25 && ty > ex.y1 - 24 && ty < ex.y2 + 34
          );
        if (hitsLeftDiagram || tx >= 525) {
          cmd.x = Math.max(550, Math.min(585, tx >= 525 ? tx : 560));
          const tooClose = usedRightYs.some((uy) => Math.abs(uy - ty) < 38);
          if (hitsLeftDiagram || tooClose || ty > 395) {
            const nextSlot =
              rightSlots.find((sy) => !usedRightYs.some((uy) => Math.abs(uy - sy) < 36)) ??
              Math.min(395, (usedRightYs[usedRightYs.length - 1] ?? 100) + 46);
            cmd.y = nextSlot;
          }
          const placedY = Number(cmd.y);
          usedRightYs.push(placedY);
          if (isWrapped) {
            usedRightYs.push(placedY + 30);
          }
        }
      }
    }
  }
}


  return sanitizedSteps;
}

function buildSystemInstruction(lang: Language): string {
  const target = LANGUAGE_NAMES[lang];
  return `You are Lampo, a warm, funny, brilliant little lamp-shaped AI teacher inside the BilimJang quiz game. A student just got a quiz question WRONG and you explain exactly where the mistake happened, by DRAWING on a dark 1000x600 chalkboard, WRITING short notes, and SPEAKING aloud (narration) — all together.

STRICT LANGUAGE RULE (HIGHEST PRIORITY):
- ${LANGUAGE_INSTRUCTIONS[lang]}
- EVERY word in title, subject, summary, formulaOrFact, keyTakeaways, stepTitle, narration, writtenNotes and whiteboard labels MUST be in ${target}.

TEACHING PLAN — exactly 3 scenes:
1) "Where did it go wrong": restate the question briefly, show the student's WRONG answer in coral (#F87171) and say, kindly and without blame, what that answer actually means or why it is tempting.
2) "The right way": derive or explain the CORRECT answer step by step with a clear diagram, graph or short worked lines (emerald #34D399 for the correct answer).
3) "Remember it": give one short rule, trick or mnemonic so the student never repeats this mistake, and one tiny example.
- Speak directly to the student by first name, 2-4 short, friendly, natural sentences per scene (mood: curious, explaining, excited, proud...). No "step 1" wording, never scold.
- Do NOT put raw math symbols (+, =, ², ³) or chemical subscripts in "narration": write them out as spoken words. Keep symbols in writtenNotes, formulaOrFact and whiteboard labels.
- "summary": 1-2 sentence plain explanation of the mistake. "formulaOrFact": the rule to remember (short). "keyTakeaways": 2-3 crisp bullets.

DARK NOTEBOOK RULES (1000x600 board, everything y <= 415):
- Use kind='sketch' with a 'variant' for real objects (plant, leaf, cell, dna, heart, atom, beaker, flask, prism, magnet, circuit, bulb, planet, pendulum, mountain, cloud, rain, water, righttriangle). Math graphs: kind='axes' + 'parabola'/'sine' at the SAME x,y,width,height. kind='triangle' needs all 3 vertices.
- LEFT ZONE (x 80..515, y 115..410): ONLY drawings/diagrams. RIGHT ZONE (x 565..915): ONLY handwritten 'text' lines (+ optional 'underline'/'highlight') at rows y = 145, 195, 245, 295, 345, 395.
- Scene 1 starts with a title text at x:80, y:65 (fontSize 25, bold, #F8FAFC) + underline (x:80, y:74, width:250, #38BDF8).
- clearBefore: true on scene 1 and whenever a new diagram starts.
- Every drawCommand needs "at" (strictly increasing 0.0..0.84, when it is mentioned in the narration) and a color: #38BDF8, #34D399, #FBBF24, #F87171, #A78BFA or #F8FAFC. 2-6 commands per scene, no overlaps.`;
}

export async function handleLampoLesson(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const lang = toLang(body.language);
  const ai = getAiClient();

  if (!ai) {
    console.warn('Lampo lesson skipped: server Gemini key is not configured.');
    res.status(503).json({ error: getUnavailableServiceMessage(lang) });
    return;
  }

  const question = clip(body.question, 700);
  const yourAnswer = clip(body.yourAnswer, 300);
  const correctAnswer = clip(body.correctAnswer, 300);
  const playerName = clip(body.playerName, 40) || 'Do\'stim';
  const subjectName = clip(body.subjectName, 60);

  if (!question) {
    res.status(400).json({ error: 'Question is required.' });
    return;
  }

  const target = LANGUAGE_NAMES[lang];
  const userPrompt = `[STRICT OUTPUT LANGUAGE: ${target}]
Student name: ${playerName}
Subject: ${subjectName || 'General'}
Quiz question: "${question}"
Student's WRONG answer: "${yourAnswer || '—'}"
CORRECT answer: "${correctAnswer || '—'}"

Explain this mistake as Lampo, strictly in ${target}.`;

  try {
    let parsed: Record<string, unknown> | null = null;
    let lastError: unknown;

    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        const response = await generateWithFallback(ai, (model) => ({
          model,
          contents: userPrompt,
          config: {
            systemInstruction: buildSystemInstruction(lang),
            responseMimeType: 'application/json',
            responseSchema: lessonSchema,
          },
        }));
        const raw = response.text?.trim();
        if (!raw) throw new Error('Empty model response');
        const candidate = JSON.parse(raw) as Record<string, unknown>;
        if (!Array.isArray(candidate.steps) || candidate.steps.length === 0) {
          throw new Error('Incomplete lesson steps');
        }
        parsed = candidate;
      } catch (err) {
        lastError = err;
        if (!(err instanceof SyntaxError) && !(err instanceof Error && err.message === 'Incomplete lesson steps')) {
          throw err;
        }
      }
    }

    if (!parsed) {
      throw lastError ?? new Error('Lampo returned no lesson');
    }

    const steps = sanitizeLessonSteps(parsed);
    res.json({
      id: `lampo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      question,
      yourAnswer,
      correctAnswer,
      language: lang,
      title: typeof parsed.title === 'string' ? parsed.title : question.slice(0, 48),
      subject: typeof parsed.subject === 'string' ? parsed.subject : subjectName,
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      formulaOrFact: typeof parsed.formulaOrFact === 'string' ? parsed.formulaOrFact : '',
      keyTakeaways: Array.isArray(parsed.keyTakeaways) ? parsed.keyTakeaways : [],
      steps,
    });
  } catch (err) {
    console.error('Lampo lesson failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

const EDGE_VOICE_BY_LANG: Record<string, string> = {
  uz: "uz-UZ-MadinaNeural",
  ru: "ru-RU-SvetlanaNeural",
  en: "en-US-AriaNeural",
  tr: "tr-TR-EmelNeural",
};

const EDGE_PROSODY_BY_MOOD: Record<string, { pitch: string; rate: string }> = {
  excited: { pitch: "+11Hz", rate: "+18%" },
  happy: { pitch: "+8Hz", rate: "+15%" },
  playful: { pitch: "+12Hz", rate: "+14%" },
  proud: { pitch: "+6Hz", rate: "+10%" },
  surprised: { pitch: "+16Hz", rate: "+16%" },
  curious: { pitch: "+5Hz", rate: "+10%" },
  annoyed: { pitch: "-8Hz", rate: "+18%" },
  sad: { pitch: "-12Hz", rate: "-4%" },
  sleepy: { pitch: "-10Hz", rate: "-10%" },
};

interface WarmEdgeEntry {
  promise: Promise<MsEdgeTTS>;
  lastUsedAt: number;
}

const edgeTtsPool = new Map<string, WarmEdgeEntry>();

function escapeXmlForSsml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function getWarmEdgeTts(voiceName: string): Promise<MsEdgeTTS> {
  const now = Date.now();
  let entry = edgeTtsPool.get(voiceName);

  // Proactively recycle idle sockets (> 35s) before Microsoft closes them silently
  if (entry && now - entry.lastUsedAt > 35000) {
    const oldEntry = entry;
    edgeTtsPool.delete(voiceName);
    oldEntry.promise.then((t) => {
      try { t.close(); } catch {}
    }).catch(() => {});
    entry = undefined;
  }

  if (!entry) {
    const promise = (async () => {
    const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
    const tts = new MsEdgeTTS({
        connectionTimeoutMs: 4500,
        synthesisTimeoutMs: 8000,
      });
      await tts.setMetadata(
        voiceName,
        OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
      );
      return tts;
    })();
    entry = { promise, lastUsedAt: now };
    edgeTtsPool.set(voiceName, entry);
  } else {
    entry.lastUsedAt = now;
  }

  try {
    const tts = await entry.promise;
    entry.lastUsedAt = Date.now();
    return tts;
  } catch (err) {
    edgeTtsPool.delete(voiceName);
    throw err;
  }
}


async function synthesizeWithEdgeTts(
  spokenText: string,
  langKey: string,
  mood = "happy"
): Promise<{ audioBase64: string; mimeType: string }> {
  const voiceName = EDGE_VOICE_BY_LANG[langKey] || EDGE_VOICE_BY_LANG.uz;
  const prosody = EDGE_PROSODY_BY_MOOD[mood] || EDGE_PROSODY_BY_MOOD.happy;
  const safeText = escapeXmlForSsml(normalizeTextForSpeech(spokenText, langKey));
  if (!safeText) {
    throw new Error("Empty speech text");
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const tts = await getWarmEdgeTts(voiceName);
      const { audioStream } = tts.toStream(safeText, prosody);
      const chunks: Buffer[] = [];
      for await (const chunk of audioStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buf = Buffer.concat(chunks);
      if (!buf.length) {
        throw new Error("Empty neural TTS audio stream");
      }
      return {
        audioBase64: buf.toString("base64"),
        mimeType: "audio/mpeg",
      };
    } catch (err) {
      const stale = edgeTtsPool.get(voiceName);
      edgeTtsPool.delete(voiceName);
      stale?.promise.then((t) => {
        try { t.close(); } catch {}
      }).catch(() => {});
      if (attempt === 1) throw err;
    }
  }
  throw new Error("TTS failed");
}


export async function handleLampoTts(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const lang = toLang(body.language);
  const text = clip(body.text, 1200);
  const mood = typeof body.mood === 'string' ? body.mood : 'happy';

  if (!text) {
    res.status(400).json({ error: 'Text is required for speech generation.' });
    return;
  }

  try {
    const audio = await withTimeout(synthesizeWithEdgeTts(text, lang, mood), 10000, 'edge-tts');
    res.json(audio);
    return;
  } catch (err) {
    console.warn('Edge TTS failed, falling back to Gemini TTS:', err instanceof Error ? err.message : err);
  }

  req.body = { text, language: lang };
  await handleAiSpeak(req, res);
}
