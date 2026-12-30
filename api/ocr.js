'use strict';

/**
 * 나만믿어(영어) R1.4 · Vercel Serverless Function — POST /api/ocr
 * ============================================================================
 * 교재 사진 1장(base64 JPEG/PNG/WEBP)을 Gemini AI Vision 으로 읽어
 *   { ok:true, words:[{en,ko,pos,conf}], sentences:[{en,ko,conf}], skippedCount, notes }
 * 로 돌려준다. (CommonJS · Node.js 20/22 · package.json 없이 동작)
 *
 * [보안 · 아키텍처 원칙]
 *  1. API 키는 process.env.GEMINI_API_KEY 에서만 읽는다.
 *     - 프론트엔드 · Git · 로그 · 응답 어디에도 키를 넣지 않는다.
 *     - Gemini 호출은 URL 쿼리 문자열이 아니라 `x-goog-api-key` 헤더로 보낸다.
 *  2. Zero-Retention(무저장): 요청 base64 이미지는 이 함수의 메모리에서 Gemini API로
 *     곧바로 전달될 뿐, 파일 · DB · 캐시 · 로그 어디에도 저장하지 않는다.
 *     - 로그에는 상태코드/오류 코드 같은 최소 정보만 남긴다(이미지·본문·키 0건).
 *  3. 방어: POST 전용(외 405) · 같은 출처(Origin)만 허용 · 이미지 크기(2.5MB) ·
 *     매직바이트(JPEG/PNG/WEBP) 검증 · 업스트림 타임아웃(25초) ·
 *     응답 JSON 스키마 · 품사 · 중복 · 길이(13단어 이상 문장 등) 서버측 필터링.
 *  4. 요금 방어(일일 호출 상한): DAILY_OCR_LIMIT(기본 200장) 초과 시 HTTP 429 DAILY_LIMIT,
 *     Gemini 자체가 429(RESOURCE_EXHAUSTED)를 주면 HTTP 429 RATE_LIMIT 로 변환한다.
 *     ⚠️ 정직한 한계: 이 일일 카운터는 **서버리스 인스턴스의 인메모리 변수**다.
 *        Vercel 은 요청을 여러 인스턴스(콜드 스타트 포함)로 분산하므로 인스턴스끼리
 *        합산되지 않는다. 즉 "같은 웜 인스턴스에서의 연속 호출"은 확실히 막지만,
 *        서비스 전체의 완전한 전역 일일 상한을 보장하지는 않는다.
 *        (KST 자정이 지나면 자동 리셋. 완전한 전역 상한이 필요하면 Vercel KV /
 *         Upstash Redis 같은 외부 원자적 카운터로 교체해야 한다.)
 *
 * 환경변수
 *   GEMINI_API_KEY   (필수) Gemini API 키
 *   GEMINI_MODEL     (선택) 기본 'gemini-2.5-flash'
 *                    ※ 2026-12-23 · 2026-12-30 이 계정 키 실측: gemini-2.5-flash 는
 *                      HTTP 404 "신규 사용자 제공 종료" → GEMINI_MODEL=gemini-3.5-flash-lite
 *                      (또는 gemini-3.1-flash-lite) 권장. 환경변수가 없고 기본 모델이
 *                      404를 주면 FALLBACK_MODEL(gemini-3.5-flash-lite)로 1회만 자동 대체한다.
 *   DAILY_OCR_LIMIT  (선택) 인메모리 일일 호출 상한, 기본 200
 *   ALLOWED_ORIGINS  (선택) 같은 출처 외 추가 허용 Origin 목록(쉼표 구분)
 */

/* ------------------------------------------------------------------ 설정 */

const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;      /* 디코드 후 이미지 1장 상한 (2.5MB) */
const MAX_BODY_BYTES = 4 * 1024 * 1024;         /* JSON 요청 본문 상한 (Vercel 4.5MB 한도 대비) */
const GEMINI_TIMEOUT_MS = 25000;                /* 업스트림 타임아웃 25초 */
const MAX_WORDS_OUT = 60;                       /* 응답 단어 상한 */
const MAX_SENTENCES_OUT = 15;                   /* 응답 문장 상한 */
const MAX_SENTENCE_WORDS = 12;                  /* 13단어 이상 문장은 서버측에서 제외 */

/* 일일 호출 상한 (스티어링 지시 그대로: 기본 200, 환경변수로 교체 가능) */
const DAILY_LIMIT = (function () {
  const n = Number(process.env.DAILY_OCR_LIMIT || 200);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200;
})();

const DEFAULT_MODEL = 'gemini-2.5-flash';
/* 기본 모델이 이 키에서 404(NOT_FOUND)로 막힐 때 1회만 자동 대체하는 검증 모델.
 * 2026-12-30 실측(이 계정 GEMINI_API_KEY): gemini-2.5-flash → HTTP 404,
 * gemini-3.5-flash-lite → HTTP 200(약 1.4~1.9초), gemini-3.1-flash-lite → HTTP 200.
 * GEMINI_MODEL 이 설정되어 있으면 그 값만 사용한다(자동 대체 없음). */
const FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/* 웜 인스턴스 기억: 기본 모델 404 확인 후 대체 모델로 고정 (콜드 스타트마다 1회 재확인) */
let defaultModelFallback = '';

/* ------------------------------------------------------------------ 일일 카운터 (인메모리 · KST 날짜 리셋) */

let counterDay = '';   /* 'YYYY-MM-DD' (Asia/Seoul, UTC+9 고정) */
let counterCount = 0;
let nowFn = function () { return Date.now(); };

function dateKeyKST(ms) {
  /* KST 는 DST 없음 → UTC+9 고정 오프셋으로 계산 */
  const kst = new Date(ms + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

/** 호출 1건을 일일 상한에 반영. { allowed, remaining } */
function takeDailySlot() {
  const key = dateKeyKST(nowFn());
  if (key !== counterDay) { counterDay = key; counterCount = 0; }
  if (counterCount >= DAILY_LIMIT) return { allowed: false, remaining: 0 };
  counterCount += 1;
  return { allowed: true, remaining: Math.max(0, DAILY_LIMIT - counterCount) };
}

/* ------------------------------------------------------------------ 유틸 */

const HANGUL_RE = /[\uAC00-\uD7A3\u3130-\u318F]/;
const WORD_RE = /^[a-z][a-z'\-]{1,29}$/;         /* 소문자 영문 2~30자 */
const POS_KEYS = { N: 1, V: 1, A: 1, M: 1 };
const POS_MAP = {
  n: 'N', noun: 'N', nouns: 'N', '명사': 'N',
  v: 'V', verb: 'V', verbs: 'V', '동사': 'V',
  a: 'A', adj: 'A', adjective: 'A', adjectives: 'A', '형용사': 'A',
  m: 'M', adv: 'M', adverb: 'M', adverbs: 'M', '부사': 'M'
};
const EXAM_HANGUL_RE = /(보기|물음|빈칸|다음\s*글|다음\s*중|알맞은|고르시오|답하시오|밑줄)/;
const CIRCLED_RE = /[\u2460-\u2469\u3251-\u325f\u32b1-\u32bf]/;

function cleanText(v, max) {
  if (v == null) return '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return max ? s.slice(0, max) : s;
}

function normPos(v) {
  if (typeof v !== 'string') return null;
  const k = v.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(POS_KEYS, v.trim())) return v.trim();
  return Object.prototype.hasOwnProperty.call(POS_MAP, k) ? POS_MAP[k] : null;
}

function normConf(v) {
  if (typeof v !== 'string') return 'medium';
  const k = v.trim().toLowerCase();
  if (k === 'high' || k === '높음' || k === '상') return 'high';
  if (k === 'low' || k === '낮음' || k === '하') return 'low';
  if (k === 'medium' || k === 'mid' || k === '보통' || k === '중') return 'medium';
  return 'medium';
}

function toNonNegInt(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function countWords(s) {
  const t = String(s || '').trim();
  return t ? t.split(/\s+/).filter(Boolean).length : 0;
}

function dedupeKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isExamLikeSentence(s) {
  if (CIRCLED_RE.test(s)) return true;
  if (EXAM_HANGUL_RE.test(s)) return true;
  if (/^\s*(?:\d+\s*[.)]|[Qq]\s*\d*\s*[.)?]?|문\s*\d+)\s*/.test(s)) return true;
  return false;
}

function sniffImageMime(buf) {
  if (!buf || !buf.length) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'image/webp';
  return null;
}

/* ------------------------------------------------------------------ 응답 헬퍼 */

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (k) { res.setHeader(k, extraHeaders[k]); });
  }
  res.end(body);
}

function fail(res, status, code, message, extraHeaders) {
  sendJson(res, status, { ok: false, code: code, message: message }, extraHeaders);
}

/* ------------------------------------------------------------------ 요청 방어 */

function isAllowedOrigin(req) {
  const h = req.headers || {};
  const origin = h.origin;
  if (!origin) return true;   /* curl · 서버 간 호출 등 브라우저 출처 없음 */
  try {
    const o = new URL(origin);
    const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
    if (host && o.host === host) return true;
    const allowed = String(process.env.ALLOWED_ORIGINS || '')
      .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return allowed.indexOf(origin) >= 0;
  } catch (_) {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise(function (resolve, reject) {
    /* Vercel Node 런타임은 application/json 본문을 미리 파싱해 req.body 에 넣어 준다. */
    if (req.body !== undefined && req.body !== null) {
      if (Buffer.isBuffer(req.body)) {
        try { return resolve(JSON.parse(req.body.toString('utf8') || 'null')); }
        catch (_) { return reject(Object.assign(new Error('BAD_JSON'), { code: 'BAD_REQUEST' })); }
      }
      if (typeof req.body === 'string') {
        if (!req.body.trim()) return resolve(null);
        try { return resolve(JSON.parse(req.body)); }
        catch (_) { return reject(Object.assign(new Error('BAD_JSON'), { code: 'BAD_REQUEST' })); }
      }
      return resolve(req.body);
    }
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = function (v) { if (!done) { done = true; resolve(v); } };
    const failRead = function (e) { if (!done) { done = true; reject(e); } };
    req.on('data', function (chunk) {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        failRead(Object.assign(new Error('TOO_LARGE_BODY'), { code: 'TOO_LARGE' }));
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(buf);
    });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return finish(null);
      try { finish(JSON.parse(raw)); }
      catch (_) { failRead(Object.assign(new Error('BAD_JSON'), { code: 'BAD_REQUEST' })); }
    });
    req.on('error', function (e) { failRead(e); });
  });
}

/**
 * 요청 본문에서 base64 이미지를 꺼내 검증한다.
 * 허용: { image: 'data:image/jpeg;base64,...' } 또는 { imageBase64: '...', mimeType: 'image/jpeg' }
 */
function extractImage(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'BAD_REQUEST' };
  let raw = body.image;
  if (raw == null) raw = body.imageBase64;
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'EMPTY' };
  raw = raw.trim();

  let mime = typeof body.mimeType === 'string' ? body.mimeType.toLowerCase() : '';
  let b64 = raw;
  const m = /^data:([a-z0-9.+/-]+);base64,([\s\S]*)$/i.exec(raw);
  if (m) { if (!mime) mime = m[1].toLowerCase(); b64 = m[2]; }
  b64 = b64.replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { error: 'INVALID' };

  /* base64 길이로 원본 바이트 상한을 먼저 확인 (디코드 비용 방어) */
  const est = Math.floor((b64.length * 3) / 4);
  if (est > MAX_IMAGE_BYTES) return { error: 'TOO_LARGE' };

  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (_) { return { error: 'INVALID' }; }
  if (!buf || buf.length === 0) return { error: 'EMPTY' };
  if (buf.length > MAX_IMAGE_BYTES) return { error: 'TOO_LARGE' };

  const sniffed = sniffImageMime(buf);
  if (!sniffed) return { error: 'UNSUPPORTED' };
  /* 신고 MIME 은 믿지 않고 바이트로 판별한 MIME 을 사용 */
  return { b64: b64, mime: sniffed, bytes: buf.length };
}

/* ------------------------------------------------------------------ Gemini 프롬프트 */

const SYSTEM_PROMPT = [
  '너는 초등학생 영어 교재 사진에서 학습용 단어와 짧은 핵심 문장을 뽑아 주는 도우미다.',
  '사진 속 글자(영어/한글)를 정확히 읽고, 아래 형식의 JSON 객체 하나만 출력하라. 설명·마크다운·코드펜스는 금지.',
  '',
  '규칙:',
  '1) words: 사진에 나온 학습 대상 영어 단어(명사·동사·형용사·부사)를 최대 40개까지 뽑는다.',
  '   - en: 사진에 인쇄된 영어 단어 그대로(소문자, 2~30글자). 고유명사·약어·숫자·문장은 제외.',
  '   - ko: 사진에 한글 뜻이 있으면 그것을 우선 그대로 쓰고, 없으면 초등학생 눈높이의 자연스러운 한글 뜻 1~2개(예: "사과", "달리다, 뛰다").',
  '   - pos: "N"(명사) / "V"(동사) / "A"(형용사) / "M"(부사) 중 하나만.',
  '   - conf: 사진에서 또렷하게 확인되면 "high", 조금 흐리거나 추측이면 "medium", 거의 못 읽었으면 "low".',
  '   - 같은 단어는 한 번만 넣는다.',
  '2) sentences: 사진에 있는 "짧은 핵심 학습 문장"만 뽑는다. 최대 10단어 이하만 넣고, 12단어를 넘는 문장은 절대 넣지 않는다.',
  '   - 긴 지문/본문 단락, 문제(Q1, 1., ①, ②, ③, 보기, 빈칸 채우기 등), 선택지, 번호 매긴 목록은 sentences에 넣지 말고 건너뛴 개수만 skippedCount에 센다.',
  '   - en: 문장 그대로(끝에 마침표·물음표·느낌표 포함). ko: 자연스러운 초등 눈높이의 한글 뜻(한글 포함). conf: "high"/"medium"/"low".',
  '   - 확실한 짧은 문장이 없으면 sentences는 빈 배열 [] 로 둔다.',
  '3) skippedCount: 문제·보기·긴 지문 때문에 건너뛴 항목 수(정수).',
  '4) notes: 짧은 메모(예: "사진이 흐림", "한글 뜻 일부 없음"). 없으면 "".',
  '',
  '출력 JSON 형식(이 키만 사용):',
  '{"words":[{"en":"apple","ko":"사과","pos":"N","conf":"high"}],"sentences":[{"en":"I like apples.","ko":"나는 사과를 좋아해.","conf":"high"}],"skippedCount":0,"notes":""}',
  '반드시 유효한 JSON 객체 하나만 출력하라.'
].join('\n');

/* ------------------------------------------------------------------ 응답 파싱 · 필터 */

function stripCodeFence(text) {
  let s = String(text || '').trim();
  const fence = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)```$/;
  const m = fence.exec(s);
  if (m) s = m[1].trim();
  if (s.charAt(0) !== '{') {
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i >= 0 && j > i) s = s.slice(i, j + 1);
  }
  return s;
}

/** Gemini 응답 본문에서 텍스트 파트만 추출 (thought 파트 제외) */
function extractGeminiText(data) {
  const cand = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
  if (!cand) return '';
  const parts = (cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  let text = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p && typeof p.text === 'string' && !p.thought) text += p.text;
  }
  return text;
}

/**
 * AI 원본 JSON → 응답 스키마로 정규화.
 *  - 중복 단어/문장 제거
 *  - 13단어 이상 문장 · 문제/보기 마커 · 빈 값 · 잘못된 품사 · 한글 뜻 없는 항목은 필터링
 */
function shapeResult(parsed) {
  const dropped = { words: 0, sentences: 0, longSentences: 0, examSentences: 0 };
  const words = [];
  const sentences = [];
  const seenW = {};
  const seenS = {};

  const rawWords = Array.isArray(parsed && parsed.words) ? parsed.words : [];
  for (let i = 0; i < rawWords.length; i++) {
    const item = rawWords[i];
    if (!item || typeof item !== 'object') { dropped.words++; continue; }
    if (words.length >= MAX_WORDS_OUT) { dropped.words++; continue; }
    const en = cleanText(item.en, 40).toLowerCase();
    if (!WORD_RE.test(en)) { dropped.words++; continue; }
    const ko = cleanText(item.ko, 40);
    if (!ko || !HANGUL_RE.test(ko)) { dropped.words++; continue; }
    const pos = normPos(item.pos);
    if (!pos) { dropped.words++; continue; }                  /* 잘못된 품사 → 제외 */
    if (seenW[en]) { dropped.words++; continue; }             /* 중복 제거 */
    seenW[en] = 1;
    words.push({ en: en, ko: ko, pos: pos, conf: normConf(item.conf) });
  }

  const rawSents = Array.isArray(parsed && parsed.sentences) ? parsed.sentences : [];
  for (let i = 0; i < rawSents.length; i++) {
    const item = rawSents[i];
    if (!item || typeof item !== 'object') { dropped.sentences++; continue; }
    if (sentences.length >= MAX_SENTENCES_OUT) { dropped.sentences++; continue; }
    let en = cleanText(item.en, 200);
    en = en.replace(/^[\s"'“”‘’]+/, '').replace(/[\s"'“”‘’]+$/, '').trim();
    if (!en || HANGUL_RE.test(en)) { dropped.sentences++; continue; }
    if (!/[A-Za-z]{2,}/.test(en)) { dropped.sentences++; continue; }
    if (en.length > 160) { dropped.sentences++; continue; }
    /* 문제·보기 마커(Q1, ①, 보기 등)는 먼저 걸러 skippedCount(exam)에 센다 */
    if (isExamLikeSentence(en)) { dropped.examSentences++; dropped.sentences++; continue; }
    /* 한 항목 = 한 문장만 허용 (여러 문장이 섞이면 제외) */
    const ends = en.match(/[.!?](?=\s|$)/g) || [];
    if (ends.length > 1 || !/[.!?]["')\]]?$/.test(en)) { dropped.sentences++; continue; }
    const wc = countWords(en);
    if (wc < 2) { dropped.sentences++; continue; }
    if (wc > MAX_SENTENCE_WORDS) { dropped.longSentences++; dropped.sentences++; continue; }  /* 13단어 이상 제외 */
    const ko = cleanText(item.ko, 120);
    if (!ko || !HANGUL_RE.test(ko)) { dropped.sentences++; continue; }
    const key = dedupeKey(en);
    if (!key || seenS[key]) { dropped.sentences++; continue; }
    seenS[key] = 1;
    sentences.push({ en: en, ko: ko, conf: normConf(item.conf) });
  }

  const modelSkipped = toNonNegInt(parsed && parsed.skippedCount);
  const notes = cleanText(parsed && parsed.notes, 200);

  return {
    ok: true,
    words: words,
    sentences: sentences,
    skippedCount: modelSkipped + dropped.longSentences + dropped.examSentences,
    notes: notes
  };
}

/* ------------------------------------------------------------------ Gemini 호출 */

async function callGemini(apiKey, model, mime, b64) {
  const generationConfig = {
    responseMimeType: 'application/json',
    temperature: 0.1,
    maxOutputTokens: 8192
  };
  /* 2.5 Flash 계열은 thinking 예산을 0으로 꺼서 지연·토큰 비용을 줄인다 (lite 제외) */
  if (/^gemini-2\.5-flash(?:-[a-z0-9]+)*$/.test(model) && model.indexOf('lite') < 0) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  const payload = {
    contents: [{
      role: 'user',
      parts: [
        { text: SYSTEM_PROMPT },
        { inline_data: { mime_type: mime, data: b64 } }
      ]
    }],
    generationConfig: generationConfig
  };

  const url = GEMINI_BASE + '/' + encodeURIComponent(model) + ':generateContent';
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, GEMINI_TIMEOUT_MS) : null;

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload),
      signal: ctrl ? ctrl.signal : undefined
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.name === 'TimeoutError');
    return { kind: aborted ? 'timeout' : 'network' };
  }
  if (timer) clearTimeout(timer);

  let text = '';
  try { text = await resp.text(); } catch (_) { text = ''; }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }

  if (!resp.ok) {
    const eStatus = (data && data.error && typeof data.error.status === 'string') ? data.error.status : '';
    return {
      kind: 'upstream_error',
      status: resp.status,
      errorStatus: eStatus
    };
  }

  const outText = extractGeminiText(data);
  if (!outText || !outText.trim()) return { kind: 'empty' };
  return { kind: 'ok', text: outText };
}

/* ------------------------------------------------------------------ 핸들러 */

async function handler(req, res) {
  try {
    /* 1) 메서드: POST 만 허용 */
    const method = String((req && req.method) || '').toUpperCase();
    if (method !== 'POST') {
      return fail(res, 405, 'METHOD_NOT_ALLOWED', 'POST 요청만 사용할 수 있어요.', { Allow: 'POST' });
    }

    /* 2) 출처(Origin) 방어: 같은 사이트에서 온 요청만 */
    if (!isAllowedOrigin(req)) {
      return fail(res, 403, 'FORBIDDEN_ORIGIN', '허용되지 않은 출처예요.');
    }

    /* 3) API 키: 서버 환경변수에서만 읽는다 */
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return fail(res, 503, 'API_KEY_MISSING', '서버에 Gemini API 키가 아직 설정되지 않았어요.');
    }

    /* 4) 본문 크기 1차 방어 */
    const h = req.headers || {};
    const cl = Number(h['content-length'] || 0);
    if (cl && cl > MAX_BODY_BYTES) {
      return fail(res, 413, 'BAD_IMAGE', '사진이 너무 커요(2.5MB 이하). 다시 촬영해 주세요.');
    }

    /* 5) 본문 파싱 */
    let body;
    try { body = await readJsonBody(req); }
    catch (e) {
      if (e && e.code === 'TOO_LARGE') {
        return fail(res, 413, 'BAD_IMAGE', '사진이 너무 커요(2.5MB 이하). 다시 촬영해 주세요.');
      }
      return fail(res, 400, 'BAD_REQUEST', '요청 형식이 올바르지 않아요.');
    }

    /* 6) 이미지 검증 */
    const img = extractImage(body);
    if (img.error) {
      if (img.error === 'BAD_REQUEST') return fail(res, 400, 'BAD_REQUEST', '요청 형식이 올바르지 않아요.');
      if (img.error === 'EMPTY') return fail(res, 400, 'BAD_IMAGE', '사진이 비어 있어요. 다시 촬영해 주세요.');
      if (img.error === 'TOO_LARGE') return fail(res, 413, 'BAD_IMAGE', '사진이 너무 커요(2.5MB 이하). 다시 촬영해 주세요.');
      if (img.error === 'UNSUPPORTED') return fail(res, 400, 'BAD_IMAGE', 'JPG · PNG · WEBP 사진만 인식할 수 있어요.');
      return fail(res, 400, 'BAD_IMAGE', '사진 데이터를 읽지 못했어요. 다시 촬영해 주세요.');
    }

    /* 7) 일일 호출 상한 (인메모리 · KST 날짜 리셋 · 서버리스 인스턴스별 한계는 상단 주석 참고) */
    const slot = takeDailySlot();
    if (!slot.allowed) {
      return fail(
        res, 429, 'DAILY_LIMIT',
        '오늘 무료 사진 인식 한도(' + DAILY_LIMIT + '장)가 다 찼어요. 내일 다시 이용해 주세요!'
      );
    }

    /* 8) Gemini Vision 호출 — 이미지는 메모리에서만 전달하고 저장하지 않는다 */
    const envModel = String(process.env.GEMINI_MODEL || '').trim();
    const model = envModel || defaultModelFallback || DEFAULT_MODEL;
    let usedModel = model;
    let g = await callGemini(apiKey, usedModel, img.mime, img.b64);
    /* 환경변수 모델이 없고 기본 모델이 404(NOT_FOUND)면 실측 검증된 대체 모델로 1회만 재시도 */
    if (g.kind === 'upstream_error' && g.status === 404 && !envModel && usedModel !== FALLBACK_MODEL) {
      try { console.warn('[api/ocr] default model 404, fallback →', FALLBACK_MODEL); } catch (_) {}
      usedModel = FALLBACK_MODEL;
      g = await callGemini(apiKey, usedModel, img.mime, img.b64);
      if (g.kind === 'ok') defaultModelFallback = FALLBACK_MODEL;
    }

    if (g.kind === 'timeout' || g.kind === 'network') {
      return fail(res, g.kind === 'timeout' ? 504 : 502, 'NETWORK_ERROR',
        '사진 인식 서버와 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
    }
    if (g.kind === 'upstream_error') {
      /* 비용 0 로그: 상태코드/오류코드만 (본문·이미지·키 절대 로그 금지) */
      try { console.warn('[api/ocr] gemini status', g.status, g.errorStatus || ''); } catch (_) {}
      if (g.status === 429 || g.errorStatus === 'RESOURCE_EXHAUSTED') {
        return fail(res, 429, 'RATE_LIMIT',
          '오늘 무료 사진 인식 한도가 다 찼어요. 잠시 뒤 또는 내일 다시 이용해 주세요!');
      }
      if (g.status === 404) {
        return fail(res, 502, 'MODEL_NOT_FOUND',
          'AI 모델(' + usedModel + ')을 사용할 수 없어요. 서버 GEMINI_MODEL 설정을 확인해 주세요.');
      }
      return fail(res, 502, 'UPSTREAM_ERROR', '사진 인식 서비스에 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.');
    }
    if (g.kind === 'empty') {
      return fail(res, 502, 'BAD_AI_RESPONSE', 'AI가 사진을 읽지 못했어요. 사진을 더 밝고 반듯하게 다시 찍어 주세요.');
    }

    /* 9) AI JSON 파싱 → 실패 시 재시도 없이 안전한 502 */
    const jsonStr = stripCodeFence(g.text);
    let parsed;
    try { parsed = JSON.parse(jsonStr); }
    catch (_) {
      return fail(res, 502, 'BAD_AI_RESPONSE', 'AI 응답을 읽지 못했어요. 잠시 뒤 다시 시도해 주세요.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fail(res, 502, 'BAD_AI_RESPONSE', 'AI 응답을 읽지 못했어요. 잠시 뒤 다시 시도해 주세요.');
    }

    /* 10) 스키마 검증 · 중복/길이/품사 필터 → 응답 */
    const shaped = shapeResult(parsed);
    return sendJson(res, 200, shaped);
  } catch (err) {
    try { console.error('[api/ocr] internal error:', (err && err.message) || 'unknown'); } catch (_) {}
    if (res.headersSent) { try { res.end(); } catch (_) {} return; }
    return fail(res, 500, 'INTERNAL', '서버에서 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.');
  }
}

module.exports = handler;

/* 테스트 전용 훅 (Vercel 런타임에는 영향 없음) */
module.exports.__test = {
  dateKeyKST: dateKeyKST,
  resetDaily: function () { counterDay = ''; counterCount = 0; nowFn = function () { return Date.now(); }; },
  resetModelFallback: function () { defaultModelFallback = ''; },
  FALLBACK_MODEL: FALLBACK_MODEL,
  setNow: function (fn) { nowFn = fn; },
  setCount: function (dayKey, count) { counterDay = dayKey; counterCount = count; },
  getState: function () { return { dayKey: counterDay, count: counterCount, limit: DAILY_LIMIT }; },
  shapeResult: shapeResult,
  stripCodeFence: stripCodeFence,
  MAX_IMAGE_BYTES: MAX_IMAGE_BYTES,
  MAX_SENTENCE_WORDS: MAX_SENTENCE_WORDS
};
