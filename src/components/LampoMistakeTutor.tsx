import {
  AlertCircle,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Volume2,
  XCircle,
} from 'lucide-react';
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TRANSLATIONS } from '../i18n/translations';
import { LampoMascot } from '../lampo/LampoMascot';
import { WhiteboardCanvas } from '../lampo/WhiteboardCanvas';
import {
  playBase64Audio,
  stopActiveAudio,
  unlockAudioContext,
} from '../lampo/audioPlayer';
import type { LampoMood, LessonStep } from '../lampo/types';
import { AnswerAttempt, Language, SubjectId } from '../shared/types';
import { soundEngine } from '../sounds/soundEngine';
import { ErrorBoundary } from './ErrorBoundary';

interface LampoMistakeTutorProps {
  playerName: string;
  subject: SubjectId;
  language: Language;
  correctCount: number;
  wrongCount: number;
  attempts: AnswerAttempt[];
}

interface LampoMistakeLesson {
  id: string;
  question: string;
  yourAnswer: string;
  correctAnswer: string;
  title: string;
  summary: string;
  formulaOrFact: string;
  keyTakeaways: string[];
  steps: LessonStep[];
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  spokenText?: string;
}

interface TtsPayload {
  audioBase64: string;
  mimeType: string;
}

const COPY: Record<
  Language,
  {
    prev: string;
    next: string;
    play: string;
    pause: string;
    replay: string;
    tapToListen: string;
    notes: string;
    done: string;
    voiceFailed: string;
    scene: string;
  }
> = {
  uz: {
    prev: 'Oldingi',
    next: 'Keyingi',
    play: 'Boshlash',
    pause: "To'xtatish",
    replay: 'Qayta boshlash',
    tapToListen: 'Lampo ovozini eshitish uchun bosing',
    notes: 'Yozma izoh',
    done: 'Dars tugadi. Yana eshitish uchun «Qayta boshlash» ni bosing.',
    voiceFailed: "Ovoz hozir mavjud emas — Lampo jimgina chizib tushuntiradi.",
    scene: 'Sahna',
  },
  ru: {
    prev: 'Назад',
    next: 'Далее',
    play: 'Начать',
    pause: 'Пауза',
    replay: 'Заново',
    tapToListen: 'Нажмите, чтобы услышать Лампо',
    notes: 'Письменное пояснение',
    done: 'Урок завершён. Нажмите «Заново», чтобы послушать ещё раз.',
    voiceFailed: 'Озвучка сейчас недоступна — Лампо объяснит молча, рисуя на доске.',
    scene: 'Сцена',
  },
  en: {
    prev: 'Previous',
    next: 'Next',
    play: 'Play',
    pause: 'Pause',
    replay: 'Replay',
    tapToListen: 'Tap to hear Lampo',
    notes: 'Written notes',
    done: 'Lesson finished. Press “Replay” to hear it again.',
    voiceFailed: 'Voice is unavailable right now — Lampo will explain silently on the board.',
    scene: 'Scene',
  },
};

const VALID_MOODS: LampoMood[] = [
  'happy',
  'curious',
  'explaining',
  'excited',
  'annoyed',
  'sad',
  'surprised',
  'playful',
  'proud',
  'sleepy',
];

function safeText(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function resolveAttemptText(attempt: AnswerAttempt, lang: Language) {
  const loc = attempt?.localized?.[lang];
  const question = safeText(loc?.text ?? attempt?.text, '—');
  const yourAnswer =
    attempt?.chosenIndex >= 0 && loc?.options?.[attempt.chosenIndex]
      ? safeText(loc.options[attempt.chosenIndex], '—')
      : safeText(attempt?.chosenText, '—');
  const correctAnswer = safeText(
    loc?.options?.[attempt?.correctIndex] ?? attempt?.correctText,
    '—'
  );
  return {
    questionId: safeText(attempt?.questionId, 'q'),
    question,
    yourAnswer,
    correctAnswer,
    correct: Boolean(attempt?.correct),
  };
}

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  const raw = await res.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeLesson(
  data: Record<string, unknown>,
  fallback: { question: string; yourAnswer: string; correctAnswer: string }
): LampoMistakeLesson | null {
  const rawSteps = Array.isArray(data.steps) ? (data.steps as Record<string, unknown>[]) : [];
  if (rawSteps.length === 0) return null;

  const steps: LessonStep[] = rawSteps.map((s, idx) => {
    const mood = VALID_MOODS.includes(s.mood as LampoMood) ? (s.mood as LampoMood) : 'explaining';
    return {
      stepNumber: typeof s.stepNumber === 'number' ? s.stepNumber : idx + 1,
      stepTitle: safeText(s.stepTitle, String(idx + 1)),
      narration: safeText(s.narration),
      writtenNotes: safeText(s.writtenNotes, safeText(s.narration)),
      mood,
      clearBefore: typeof s.clearBefore === 'boolean' ? s.clearBefore : idx === 0,
      drawCommands: Array.isArray(s.drawCommands) ? (s.drawCommands as LessonStep['drawCommands']) : [],
    };
  });

  return {
    id: safeText(data.id, `lampo_${Date.now()}`),
    question: safeText(data.question, fallback.question),
    yourAnswer: safeText(data.yourAnswer, fallback.yourAnswer),
    correctAnswer: safeText(data.correctAnswer, fallback.correctAnswer),
    title: safeText(data.title),
    summary: safeText(data.summary),
    formulaOrFact: safeText(data.formulaOrFact),
    keyTakeaways: Array.isArray(data.keyTakeaways)
      ? (data.keyTakeaways as unknown[]).map((k) => safeText(k)).filter(Boolean)
      : [],
    steps,
  };
}

export function LampoMistakeTutor({
  playerName,
  subject,
  language,
  correctCount,
  wrongCount,
  attempts,
}: LampoMistakeTutorProps) {
  const t = TRANSLATIONS[language];
  const copy = COPY[language];
  const subjectName = t.subjects[subject]?.name ?? subject;

  const wrongAttempts = useMemo(
    () =>
      (Array.isArray(attempts) ? attempts : [])
        .filter((a) => a && !a.correct)
        .map((a) => resolveAttemptText(a, language)),
    [attempts, language]
  );

  // Lesson state
  const [selectedWrongIdx, setSelectedWrongIdx] = useState<number | null>(null);
  const [lessonLoading, setLessonLoading] = useState(false);
  const [lessonError, setLessonError] = useState<string | null>(null);
  const [lesson, setLesson] = useState<LampoMistakeLesson | null>(null);
  const lessonCacheRef = useRef<Map<string, LampoMistakeLesson>>(new Map());

  // Playback state
  const [stepIdx, setStepIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speechProgress, setSpeechProgress] = useState(0);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [voiceFailed, setVoiceFailed] = useState(false);
  const [finished, setFinished] = useState(false);
  const [playNonce, setPlayNonce] = useState(0);
  const runIdRef = useRef(0);
  const ttsCacheRef = useRef<Map<string, TtsPayload>>(new Map());

  // Follow-up chat state
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatSpeakingId, setChatSpeakingId] = useState<string | null>(null);

  const fetchTts = useCallback(
    async (key: string, text: string, mood: string): Promise<TtsPayload | null> => {
      const cached = ttsCacheRef.current.get(key);
      if (cached) return cached;
      try {
        const res = await fetch('/api/lampo/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, language, mood }),
        });
        const data = await readJsonSafe<{ audioBase64?: string; mimeType?: string }>(res);
        if (!res.ok || !data?.audioBase64) return null;
        const payload: TtsPayload = {
          audioBase64: data.audioBase64,
          mimeType: data.mimeType || 'audio/mpeg',
        };
        ttsCacheRef.current.set(key, payload);
        return payload;
      } catch {
        return null;
      }
    },
    [language]
  );

  const haltPlayback = useCallback(() => {
    runIdRef.current += 1;
    stopActiveAudio();
    setIsPlaying(false);
    setIsSpeaking(false);
    setChatSpeakingId(null);
  }, []);

  // Stop everything on unmount
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      stopActiveAudio();
    };
  }, []);

  // Reset when the match result or language changes
  useEffect(() => {
    haltPlayback();
    setSelectedWrongIdx(null);
    setLesson(null);
    setLessonError(null);
    setStepIdx(0);
    setSpeechProgress(0);
    setFinished(false);
    ttsCacheRef.current.clear();
    lessonCacheRef.current.clear();
  }, [language, correctCount, wrongCount, subject, haltPlayback]);

  // Narration driver: speaks the current scene, animates the board, then moves on
  useEffect(() => {
    if (!lesson || !isPlaying) return;
    const step = lesson.steps[stepIdx];
    if (!step) return;

    const runId = ++runIdRef.current;
    const timers: number[] = [];
    setSpeechProgress(0);
    setIsSpeaking(false);
    setFinished(false);

    const advance = () => {
      if (runIdRef.current !== runId) return;
      setSpeechProgress(1);
      setIsSpeaking(false);
      timers.push(
        window.setTimeout(() => {
          if (runIdRef.current !== runId) return;
          if (stepIdx < lesson.steps.length - 1) {
            setStepIdx(stepIdx + 1);
          } else {
            setIsPlaying(false);
            setFinished(true);
          }
        }, 700)
      );
    };

    const runSilent = (text: string) => {
      const duration = Math.min(16000, Math.max(3800, text.length * 68));
      const startedAt = performance.now();
      setIsSpeaking(true);
      const tick = window.setInterval(() => {
        if (runIdRef.current !== runId) {
          window.clearInterval(tick);
          return;
        }
        const p = Math.min(1, (performance.now() - startedAt) / duration);
        setSpeechProgress(p);
        if (p >= 1) {
          window.clearInterval(tick);
          advance();
        }
      }, 80);
      timers.push(tick);
    };

    void (async () => {
      const text = step.narration.trim();
      if (!text) {
        runSilent(step.writtenNotes || ' ');
        return;
      }
      const payload = await fetchTts(`${lesson.id}:${stepIdx}:${language}`, text, step.mood);
      if (runIdRef.current !== runId) return;

      if (!payload) {
        setVoiceFailed(true);
        runSilent(text);
        return;
      }
      setVoiceFailed(false);

      await playBase64Audio(payload.audioBase64, payload.mimeType, {
        onStart: () => {
          if (runIdRef.current !== runId) return;
          setAudioBlocked(false);
          setIsSpeaking(true);
        },
        onProgress: (progress) => {
          if (runIdRef.current !== runId) return;
          setSpeechProgress(progress);
        },
        onEnd: advance,
        onBlocked: () => {
          if (runIdRef.current !== runId) return;
          setAudioBlocked(true);
          setIsSpeaking(false);
          setSpeechProgress(0);
          setIsPlaying(false);
        },
        onError: () => {
          if (runIdRef.current !== runId) return;
          setVoiceFailed(true);
          runSilent(text);
        },
      });
    })();

    return () => {
      runIdRef.current += 1;
      timers.forEach((id) => {
        window.clearTimeout(id);
        window.clearInterval(id);
      });
      stopActiveAudio();
    };
  }, [lesson, stepIdx, isPlaying, playNonce, language, fetchTts]);

  const startLesson = useCallback((next: LampoMistakeLesson) => {
    setLesson(next);
    setStepIdx(0);
    setSpeechProgress(0);
    setFinished(false);
    setAudioBlocked(false);
    setVoiceFailed(false);
    setIsPlaying(true);
    setPlayNonce((n) => n + 1);
  }, []);

  const handleSelectMistake = async (idx: number, forceRefresh = false) => {
    const item = wrongAttempts[idx];
    if (!item) return;

    try {
      soundEngine.click();
    } catch {
      // Ignore WebAudio failure
    }
    void unlockAudioContext();
    haltPlayback();
    setSelectedWrongIdx(idx);
    setLessonError(null);

    const cacheKey = `${language}:${idx}:${item.question}`;
    if (!forceRefresh) {
      const cached = lessonCacheRef.current.get(cacheKey);
      if (cached) {
        setLessonLoading(false);
        startLesson(cached);
        return;
      }
    }

    setLesson(null);
    setLessonLoading(true);

    try {
      const res = await fetch('/api/lampo/lesson', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerName,
          subjectName,
          language,
          question: item.question,
          yourAnswer: item.yourAnswer,
          correctAnswer: item.correctAnswer,
        }),
      });
      const data = await readJsonSafe<Record<string, unknown>>(res);
      if (!res.ok || !data) {
        throw new Error(safeText(data?.error, 'Lampo is unavailable'));
      }
      const normalized = normalizeLesson(data, item);
      if (!normalized) {
        throw new Error(safeText(data.error, 'Lampo is unavailable'));
      }
      lessonCacheRef.current.set(cacheKey, normalized);
      startLesson(normalized);
    } catch (err) {
      setLessonError(err instanceof Error ? err.message : 'Lampo is unavailable');
    } finally {
      setLessonLoading(false);
    }
  };

  const togglePlay = () => {
    if (!lesson) return;
    void unlockAudioContext();
    if (isPlaying) {
      haltPlayback();
      return;
    }
    setAudioBlocked(false);
    if (finished) {
      setStepIdx(0);
      setFinished(false);
    }
    setIsPlaying(true);
    setPlayNonce((n) => n + 1);
  };

  const goToStep = (next: number) => {
    if (!lesson) return;
    void unlockAudioContext();
    const clamped = Math.max(0, Math.min(lesson.steps.length - 1, next));
    setAudioBlocked(false);
    setFinished(false);
    setStepIdx(clamped);
    setSpeechProgress(0);
    setIsPlaying(true);
    setPlayNonce((n) => n + 1);
  };

  const handleChatSpeak = async (msg: ChatMessage) => {
    const text = msg.spokenText || msg.text;
    if (!text.trim()) return;
    void unlockAudioContext();
    if (chatSpeakingId === msg.id) {
      stopActiveAudio();
      setChatSpeakingId(null);
      return;
    }
    haltPlayback();
    setChatSpeakingId(msg.id);
    const payload = await fetchTts(`chat:${msg.id}:${language}`, text, 'happy');
    if (!payload) {
      setChatSpeakingId(null);
      setVoiceFailed(true);
      return;
    }
    await playBase64Audio(payload.audioBase64, payload.mimeType, {
      onStart: () => undefined,
      onEnd: () => setChatSpeakingId((cur) => (cur === msg.id ? null : cur)),
      onBlocked: () => setChatSpeakingId(null),
      onError: () => setChatSpeakingId(null),
    });
  };

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatInput.trim();
    if (!trimmed || chatLoading) return;

    soundEngine.click();
    const userMsg: ChatMessage = { id: `u_${Date.now()}`, role: 'user', text: trimmed };
    setChatMessages((prev) => [...prev, userMsg]);
    setChatInput('');
    setChatLoading(true);

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmed,
          subjectName,
          language,
          contextMistakes: wrongAttempts.slice(0, 5).map((m) => ({
            question: m.question,
            yourAnswer: m.yourAnswer,
            correctAnswer: m.correctAnswer,
          })),
          history: chatMessages.map((m) => ({ role: m.role, text: m.text })),
        }),
      });
      const data = await readJsonSafe<{
        reply?: string;
        spokenReply?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data?.reply) {
        throw new Error(data?.error || 'Lampo chat failed');
      }
      const reply = safeText(data.reply);
      setChatMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: reply,
          spokenText: safeText(data.spokenReply, reply),
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          text: err instanceof Error ? err.message : 'Lampo error',
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const currentStep = lesson?.steps[stepIdx];
  const headerMood: LampoMood = wrongAttempts.length === 0 ? 'proud' : 'happy';

  return (
    <section className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg overflow-hidden">
      {/* Header with Lampo */}
      <div className="border-b border-slate-200/80 dark:border-slate-800 bg-gradient-to-b from-sky-50/90 to-white dark:from-slate-950 dark:to-slate-900 px-5 py-6 text-center">
        <div className="mx-auto mb-2 flex items-center justify-center">
          <LampoMascot size={92} mood={headerMood} trackMouse />
        </div>

        <h2 className="font-display text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white">
          {t.aiTutorTitle}
        </h2>
        <p className="mt-1 text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-xl mx-auto">
          {t.aiTutorSubtitle}
        </p>

        <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-3 sm:gap-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-5 py-2.5">
          <span className="text-xs font-bold text-slate-700 dark:text-slate-200">{subjectName}</span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-extrabold tabular-nums text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4" />
            <span>
              {correctCount} {t.aiRightCount}
            </span>
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-extrabold tabular-nums text-red-600 dark:text-red-400">
            <XCircle className="h-4 w-4" />
            <span>
              {wrongCount} {t.aiWrongCount}
            </span>
          </span>
        </div>
      </div>

      <div className="p-4 sm:p-6 space-y-5">
        {wrongAttempts.length === 0 ? (
          <div className="rounded-2xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-5 text-center">
            <p className="font-display text-lg font-extrabold text-emerald-800 dark:text-emerald-200">
              {t.aiPerfectTitle}
            </p>
            <p className="mt-1 text-xs sm:text-sm text-emerald-700 dark:text-emerald-300">
              {t.aiPerfectDesc}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 mb-3">
                <h3 className="font-display text-sm sm:text-base font-extrabold text-slate-900 dark:text-white">
                  {t.aiWrongListTitle} ({wrongAttempts.length})
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">{t.aiWrongListHint}</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {wrongAttempts.map((item, idx) => {
                  const isActive = selectedWrongIdx === idx;
                  return (
                    <button
                      key={`${item.questionId}_${idx}`}
                      type="button"
                      onClick={() => void handleSelectMistake(idx)}
                      className={`group flex items-start gap-3 rounded-2xl border-2 p-3 sm:p-3.5 text-left transition-all cursor-pointer ${
                        isActive
                          ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/40 shadow-sm'
                          : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 hover:border-blue-400 dark:hover:border-blue-600'
                      }`}
                    >
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-mono text-xs font-extrabold tabular-nums ${
                          isActive
                            ? 'bg-blue-600 text-white'
                            : 'bg-red-500/15 text-red-600 dark:text-red-400'
                        }`}
                      >
                        #{idx + 1}
                      </span>

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <p className="font-display text-xs sm:text-sm font-bold text-slate-900 dark:text-white line-clamp-2 leading-snug">
                          {item.question}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold">
                          <span className="text-red-600 dark:text-red-400">✕ {item.yourAnswer}</span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            ✓ {item.correctAnswer}
                          </span>
                        </div>
                      </div>

                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold shrink-0 transition-colors ${
                          isActive
                            ? 'bg-blue-600 text-white'
                            : 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 border border-slate-200 dark:border-slate-700 group-hover:border-blue-400'
                        }`}
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>{t.aiExplainThisBtn}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Lampo lesson pane */}
            {selectedWrongIdx !== null && (
              <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                {lessonLoading && (
                  <div className="rounded-2xl border border-slate-800 bg-[#080E1C] p-8 flex flex-col items-center justify-center text-center gap-3">
                    <div className="animate-lampo-float">
                      <LampoMascot size={84} mood="curious" isThinking />
                    </div>
                    <p className="text-xs sm:text-sm font-semibold text-slate-300">
                      {t.aiLoadingBoard}
                    </p>
                    <Loader2 className="h-5 w-5 animate-spin text-sky-400" />
                  </div>
                )}

                {!lessonLoading && lessonError && (
                  <div className="rounded-2xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5 text-sm text-red-800 dark:text-red-200">
                      <AlertCircle className="h-5 w-5 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                      <span>{lessonError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSelectMistake(selectedWrongIdx, true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700 cursor-pointer shrink-0"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>{t.aiRetryBtn}</span>
                    </button>
                  </div>
                )}

                {!lessonLoading && lesson && currentStep && (
                  <ErrorBoundary
                    resetKey={`${selectedWrongIdx}_${lesson.id}`}
                    retryLabel={t.aiRetryBtn}
                    onReset={() => void handleSelectMistake(selectedWrongIdx, true)}
                  >
                    <div className="rounded-2xl overflow-hidden border border-slate-800 bg-[#0B0F17] text-slate-100">
                      {/* Wrong vs correct chips */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-3 border-b border-slate-800/80 bg-[#0D131F]">
                        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2">
                          <p className="text-[10px] font-bold uppercase tracking-wide text-red-300">
                            {t.aiYourAnswerLabel}
                          </p>
                          <p className="text-sm font-semibold text-red-100 break-words">
                            {lesson.yourAnswer}
                          </p>
                        </div>
                        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
                          <p className="text-[10px] font-bold uppercase tracking-wide text-emerald-300">
                            {t.aiCorrectAnswerLabel}
                          </p>
                          <p className="text-sm font-semibold text-emerald-100 break-words">
                            {lesson.correctAnswer}
                          </p>
                        </div>
                      </div>

                      {/* Chalkboard */}
                      <div className="relative h-[250px] sm:h-[380px] lg:h-[440px] whiteboard-grid">
                        <WhiteboardCanvas
                          steps={lesson.steps}
                          currentStepIndex={stepIdx}
                          speechProgress={speechProgress}
                          isPlaying={isPlaying}
                          isSpeaking={isSpeaking}
                        />
                      </div>

                      {/* Subtitle + controls */}
                      <div className="px-3 sm:px-5 py-3 space-y-3 border-t border-slate-800/80 bg-gradient-to-t from-[#0B0F17] to-[#0D131F]">
                        <div className="flex items-center gap-2 text-[11px] font-bold text-sky-300">
                          <span>
                            {copy.scene} {stepIdx + 1}/{lesson.steps.length}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span className="truncate text-slate-300">{currentStep.stepTitle}</span>
                        </div>

                        <p className="text-sm sm:text-base leading-relaxed font-medium text-slate-50">
                          {currentStep.narration || currentStep.writtenNotes}
                        </p>

                        {(audioBlocked || voiceFailed || finished) && (
                          <div className="flex flex-wrap items-center gap-2">
                            {audioBlocked && (
                              <button
                                type="button"
                                onClick={togglePlay}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/15 border border-amber-500/40 px-3 py-1.5 text-xs font-bold text-amber-200 cursor-pointer"
                              >
                                <Volume2 className="h-3.5 w-3.5" />
                                <span>{copy.tapToListen}</span>
                              </button>
                            )}
                            {voiceFailed && !audioBlocked && (
                              <span className="text-xs text-amber-200/90">{copy.voiceFailed}</span>
                            )}
                            {finished && !audioBlocked && (
                              <span className="text-xs text-emerald-300">{copy.done}</span>
                            )}
                          </div>
                        )}

                        {/* progress dots */}
                        <div className="flex items-center gap-1.5">
                          {lesson.steps.map((_, i) => (
                            <span
                              key={i}
                              className={`h-1.5 flex-1 rounded-full transition-colors ${
                                i < stepIdx
                                  ? 'bg-sky-400'
                                  : i === stepIdx
                                    ? 'bg-sky-400/60'
                                    : 'bg-slate-700'
                              }`}
                            />
                          ))}
                        </div>

                        <div className="flex items-center justify-center gap-2">
                          <button
                            type="button"
                            onClick={() => goToStep(stepIdx - 1)}
                            disabled={stepIdx === 0}
                            aria-label={copy.prev}
                            className="h-10 w-10 inline-flex items-center justify-center rounded-xl border border-slate-700 bg-[#182133] text-slate-200 hover:text-white disabled:opacity-40 cursor-pointer"
                          >
                            <ChevronLeft className="h-5 w-5" />
                          </button>
                          <button
                            type="button"
                            onClick={togglePlay}
                            className="h-10 px-5 inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 text-sm font-bold text-white hover:brightness-110 cursor-pointer"
                          >
                            {isPlaying ? (
                              <Pause className="h-4 w-4" />
                            ) : finished ? (
                              <RotateCcw className="h-4 w-4" />
                            ) : (
                              <Play className="h-4 w-4" />
                            )}
                            <span>
                              {isPlaying ? copy.pause : finished ? copy.replay : copy.play}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => goToStep(stepIdx + 1)}
                            disabled={stepIdx >= lesson.steps.length - 1}
                            aria-label={copy.next}
                            className="h-10 w-10 inline-flex items-center justify-center rounded-xl border border-slate-700 bg-[#182133] text-slate-200 hover:text-white disabled:opacity-40 cursor-pointer"
                          >
                            <ChevronRight className="h-5 w-5" />
                          </button>
                        </div>
                      </div>

                      {/* Written notes */}
                      <div className="border-t border-slate-800/80 bg-[#0D131F] px-3 sm:px-5 py-4 space-y-3">
                        <div>
                          <p className="text-[10px] font-bold uppercase tracking-wide text-sky-300">
                            {copy.notes}
                          </p>
                          <p className="mt-1 text-sm leading-relaxed text-slate-200">
                            {currentStep.writtenNotes}
                          </p>
                        </div>

                        {lesson.summary && (
                          <p className="text-sm leading-relaxed text-slate-300">{lesson.summary}</p>
                        )}

                        {lesson.formulaOrFact && (
                          <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2">
                            <p className="text-[10px] font-bold uppercase tracking-wide text-amber-300">
                              {t.aiRuleTipLabel}
                            </p>
                            <p className="text-sm font-semibold text-amber-100">
                              {lesson.formulaOrFact}
                            </p>
                          </div>
                        )}

                        {lesson.keyTakeaways.length > 0 && (
                          <ul className="space-y-1 text-sm text-slate-300 list-disc pl-5">
                            {lesson.keyTakeaways.map((k, i) => (
                              <li key={i}>{k}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </ErrorBoundary>
                )}
              </div>
            )}
          </div>
        )}

        {/* Follow-up chat */}
        {chatMessages.length > 0 && (
          <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            {chatMessages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[90%] rounded-2xl px-4 py-3 text-sm ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white font-medium'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 space-y-2.5'
                  }`}
                >
                  <p className="leading-relaxed">{msg.text}</p>
                  {msg.role === 'assistant' && !msg.id.startsWith('err_') && (
                    <button
                      type="button"
                      onClick={() => void handleChatSpeak(msg)}
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <Volume2 className="h-3.5 w-3.5" />
                      <span>{chatSpeakingId === msg.id ? t.aiPauseVoice : t.aiPlayVoice}</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <form
          onSubmit={handleChatSubmit}
          className="flex items-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-1.5 pl-4 shadow-xs focus-within:border-blue-500 transition-colors"
        >
          <input
            type="text"
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            placeholder={t.aiAskPlaceholder}
            className="flex-1 min-w-0 bg-transparent text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!chatInput.trim() || chatLoading}
            aria-label={t.aiSendBtn}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-900 dark:bg-blue-600 text-white hover:brightness-110 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {chatLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUp className="h-4 w-4" />
            )}
          </button>
        </form>
      </div>
    </section>
  );
}
