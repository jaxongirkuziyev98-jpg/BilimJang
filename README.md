# BilimJang

Real vaqtdagi 1v1 ta'limiy bellashuv o'yini (React + Vite + Express + Socket.IO).

O'yin tugagach natijalar sahifasida **Lampo** (AI ustoz) xato qilingan savollarni
doskada chizib, ovoz chiqarib va yozib tushuntiradi.

## Ishga tushirish

1. `npm install`
2. (ixtiyoriy) `.env.example` ni `.env` ga nusxalab, `GEMINI_API_KEY` ni yozing
3. `npm run dev` va brauzerda http://localhost:3000 oching

`GEMINI_API_KEY` bo'lmasa ham o'yin ishlaydi, faqat Lampo o'chiq bo'ladi.

## Productionga

```
npm run build
npm start
```

## Lampo qayerda

- `src/components/LampoMistakeTutor.tsx` — natijalar sahifasidagi Lampo bloki
- `src/lampo/` — Lampo maskoti, doska, qo'lda chizish va audio pleyer
- `src/server/lampoService.ts` — `/api/lampo/lesson` (dars) va `/api/lampo/tts` (ovoz)
# BilimJang
