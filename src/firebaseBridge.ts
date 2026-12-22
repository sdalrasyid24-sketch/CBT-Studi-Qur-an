import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  isTransientOfflineError,
  OperationType,
  recoverFirestoreNetwork,
} from './firebase';
import * as XLSX from 'xlsx';

async function withOfflineRetry<T>(task: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await task();
    } catch (err) {
      if (isTransientOfflineError(err) && attempt < maxRetries) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 750 : 1500));
        await recoverFirestoreNetwork();
        continue;
      }
      throw err;
    }
  }
}

export interface StudentRosterRecord {
  nim: string;
  name: string;
  className: string;
  locked?: boolean;
  lockedAt?: number;
  lockReason?: string;
  violationCount?: number;
  lockedPin?: string;
  updatedAt?: number;
}

export type QuestionType = 'mcq' | 'tf' | 'arrange' | 'isian';

export interface AppQuestion {
  id?: string;
  type?: QuestionType;
  topic?: string;
  q: string;
  arabic?: string;
  options?: string[];
  correct?: number;
  words?: string[];
  explanation?: string;
  orderIndex?: number;
}

export interface AppPack {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  themeColor?: string;
  questions: AppQuestion[];
}

export interface FirebaseAuthSnapshot {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
}

export interface FirebaseSyncStatus {
  connected: boolean;
  syncing: boolean;
  seeded: boolean;
  user: FirebaseAuthSnapshot | null;
  error: string | null;
  lastSyncedAt: number | null;
}

export interface LiveRoomAvatar {
  id: string;
  emoji: string;
  label: string;
  bg: string;
}

export interface IsianResponseItem {
  qIndex: number;
  q: string;
  keys: string;
  answer: string;
  autoCorrect: boolean;
}

export interface LiveRoomPlayerPayload {
  id: string;
  name: string;
  nim?: string;
  className?: string;
  avatar: LiveRoomAvatar;
  score: number;
  lastDelta: number;
  lastBasePoints?: number;
  lastStreakBonus?: number;
  streak: number;
  correctCount: number;
  objCorrectCount?: number;
  isBot: boolean;
  currentAnswer: number | string[] | null;
  answeredQIndex?: number;
  answerTimeLeft: number;
  answeredCount?: number;
  submitted?: boolean;
  submittedAt?: number;
  locked?: boolean;
  lockedAt?: number;
  lockReason?: string;
  violationCount?: number;
  isianResponses?: Record<string, IsianResponseItem>;
  isianOverrides?: Record<string, boolean>;
  draftAnswers?: Record<string, number | string | string[]>;
  draftArrange?: Record<string, string[]>;
  draftActiveQ?: number;
}

export interface LiveRoomQuestionPayload {
  canonicalIndex?: number;
  type?: QuestionType;
  q: string;
  arabic?: string;
  options?: string[];
  correct?: number;
  words?: string[];
  correctOrder?: string[];
  shuffledWords?: string[];
  explanation?: string;
}

export interface LiveRoomStatePayload {
  pin: string;
  packId: string;
  packTitle?: string;
  timePerQuestion: number;
  objPoints?: number;
  isianPoints?: number;
  phase: 'LOBBY' | 'QUESTION' | 'LEADERBOARD' | 'FINAL' | 'CLOSED';
  closeReason?: string;
  currentQIndex: number;
  totalQuestions?: number;
  questions?: LiveRoomQuestionPayload[];
  players?: LiveRoomPlayerPayload[];
  questionStartTime: number;
  timeLeft: number;
}

const ID_CLEAN_REGEX = /[^a-zA-Z0-9_-]/g;
const NIM_VALID_REGEX = /^[a-zA-Z0-9_-]{3,32}$/;

function normalizeNim(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toUpperCase()
    .slice(0, 32);
}

function sanitizeId(raw: string, maxLen = 64, prefix = 'id'): string {
  const cleaned = String(raw || '').replace(ID_CLEAN_REGEX, '_').slice(0, maxLen);
  if (cleaned.length >= 1) return cleaned;
  return `${prefix}_${Date.now()}`.slice(0, maxLen);
}

function clampString(raw: unknown, maxLen: number, fallback = ''): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return fallback.slice(0, maxLen);
  return trimmed.slice(0, maxLen);
}

function normalizeQuestionType(q: AppQuestion): QuestionType {
  if (q.type === 'tf' || q.type === 'arrange' || q.type === 'mcq' || q.type === 'isian') return q.type;
  if (Array.isArray(q.words) && q.words.length >= 2) return 'arrange';
  if (Array.isArray(q.options) && q.options.length === 2) return 'tf';
  return 'mcq';
}

function buildNormalizedFields(q: AppQuestion, orderIndex: number, packBadge: string) {
  const type = normalizeQuestionType(q);
  const topic = clampString(q.topic || packBadge || 'Studi Qur\'an', 120, 'Studi Qur\'an');
  const question = clampString(q.q, 500, 'Pertanyaan CBT Studi Qur\'an');
  const arabic = clampString(q.arabic ?? '', 500, '');
  const explanation = clampString(
    q.explanation,
    1000,
    'Pembahasan materi belum ditambahkan.'
  );
  const safeOrder = Math.max(0, Math.min(500, Math.floor(Number(orderIndex) || 0)));

  let options: string[] = [];
  let words: string[] = [];
  let correct = 0;

  if (type === 'isian') {
    const rawKeys = Array.isArray(q.words) ? q.words : [];
    words = rawKeys
      .map((w) => clampString(w, 80, ''))
      .filter(Boolean)
      .slice(0, 12);
    if (words.length < 1) {
      words = ['Jawaban'];
    }
    options = [];
    correct = 0;
  } else if (type === 'arrange') {
    const rawWords = Array.isArray(q.words) ? q.words : [];
    words = rawWords
      .map((w) => clampString(w, 80, ''))
      .filter(Boolean)
      .slice(0, 12);
    if (words.length < 2) {
      words = ['الكَلِمَةُ', 'الأُولَى'];
    }
    options = [];
    correct = 0;
  } else if (type === 'tf') {
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    options = [
      clampString(rawOpts[0], 200, 'Benar (صَحِيحٌ)'),
      clampString(rawOpts[1], 200, 'Salah (خَطَأٌ)'),
    ];
    correct = Number(q.correct) === 1 ? 1 : 0;
    words = [];
  } else {
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    options = [0, 1, 2, 3].map((idx) =>
      clampString(rawOpts[idx], 200, `Pilihan ${String.fromCharCode(65 + idx)}`)
    );
    const parsedCorrect = Math.floor(Number(q.correct) || 0);
    correct = parsedCorrect >= 0 && parsedCorrect <= 3 ? parsedCorrect : 0;
    words = [];
  }

  return {
    orderIndex: safeOrder,
    type,
    topic,
    question,
    arabic,
    options,
    correct,
    words,
    explanation,
  };
}

function buildPackCreatePayload(pack: AppPack, ownerId: string, questionCount: number) {
  const safePackId = sanitizeId(pack.id, 64, 'pack');
  return {
    id: safePackId,
    title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
    subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
    badge: clampString(pack.badge, 60, 'CBT'),
    themeColor: clampString(pack.themeColor, 40, 'teal'),
    questionCount: Math.max(0, Math.min(200, Math.floor(questionCount))),
    ownerId: sanitizeId(ownerId, 128, 'admin'),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildPackUpdatePayload(pack: AppPack, questionCount: number) {
  return {
    title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
    subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
    badge: clampString(pack.badge, 60, 'CBT'),
    themeColor: clampString(pack.themeColor, 40, 'teal'),
    questionCount: Math.max(0, Math.min(200, Math.floor(questionCount))),
    updatedAt: serverTimestamp(),
  };
}

function buildQuestionCreatePayload(
  packId: string,
  questionId: string,
  q: AppQuestion,
  orderIndex: number,
  packBadge: string,
  ownerId: string
) {
  const safePackId = sanitizeId(packId, 64, 'pack');
  const safeQuestionId = sanitizeId(questionId, 64, 'q');
  const fields = buildNormalizedFields(q, orderIndex, packBadge);
  return {
    id: safeQuestionId,
    packId: safePackId,
    ...fields,
    ownerId: sanitizeId(ownerId, 128, 'admin'),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildQuestionUpdatePayload(q: AppQuestion, orderIndex: number, packBadge: string) {
  const fields = buildNormalizedFields(q, orderIndex, packBadge);
  return {
    ...fields,
    updatedAt: serverTimestamp(),
  };
}

function firestoreDocToAppQuestion(docId: string, data: Record<string, unknown>): AppQuestion {
  const type = (
    data.type === 'tf' || data.type === 'arrange' || data.type === 'isian' ? data.type : 'mcq'
  ) as QuestionType;
  const base: AppQuestion = {
    id: String(data.id || docId),
    type,
    topic: typeof data.topic === 'string' ? data.topic : undefined,
    q: typeof data.question === 'string' ? data.question : '',
    arabic: typeof data.arabic === 'string' ? data.arabic : '',
    explanation: typeof data.explanation === 'string' ? data.explanation : '',
    orderIndex: typeof data.orderIndex === 'number' ? data.orderIndex : 0,
  };
  if (type === 'arrange' || type === 'isian') {
    base.words = Array.isArray(data.words) ? data.words.map(String) : [];
  } else {
    base.options = Array.isArray(data.options) ? data.options.map(String) : [];
    base.correct = typeof data.correct === 'number' ? data.correct : 0;
  }
  return base;
}

function formatUser(user: User | null): FirebaseAuthSnapshot | null {
  if (!user) return null;
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    emailVerified: user.emailVerified,
  };
}

function extractReadableError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('Quota exceeded')) {
    return 'Kuota harian Firestore tercapai. Kuota akan direset besok.';
  }
  if (raw.includes('permission-denied') || raw.includes('Missing or insufficient permissions')) {
    return 'Akses Firestore ditolak. Pastikan login menggunakan akun Google admin yang terdaftar.';
  }
  if (raw.includes('auth/popup-closed-by-user')) {
    return 'Popup login Google ditutup sebelum selesai.';
  }
  if (raw.includes('auth/network-request-failed') || raw.includes('Fetching auth token failed')) {
    return 'Koneksi jaringan ke layanan autentikasi Google gagal. Periksa internet Anda lalu coba lagi.';
  }
  if (
    raw.includes('the client is offline') ||
    raw.includes('client is offline') ||
    raw.includes('Could not reach Cloud Firestore backend') ||
    raw.includes('unavailable')
  ) {
    return 'Koneksi ke Cloud Firestore sedang terputus (offline). Periksa koneksi internet Anda.';
  }
  if (raw.includes('auth/unauthorized-domain')) {
    const host = typeof window !== 'undefined' && window.location?.hostname ? window.location.hostname : 'domain ini';
    return `Domain "${host}" belum terdaftar di Firebase Console → Authentication → Settings → Authorized domains.`;
  }
  return raw.slice(0, 180);
}

const PIN_CLEAN_REGEX = /^\d{6}$/;

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function generateRandomToken(length = 48): string {
  const bytes = new Uint8Array(length);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  }
  return out;
}

function sha256FallbackHexUpper(ascii: string): string {
  const bytes = new TextEncoder().encode(ascii);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H).map((v) => v.toString(16).padStart(8, '0')).join('').toUpperCase();
}

async function sha256HexUpper(input: string): Promise<string> {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle?.digest) {
    const data = new TextEncoder().encode(input);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  }
  return sha256FallbackHexUpper(input);
}

function buildLiveRoomMutableFields(room: LiveRoomStatePayload) {
  const safePhase =
    room.phase === 'QUESTION' ||
    room.phase === 'LEADERBOARD' ||
    room.phase === 'FINAL' ||
    room.phase === 'CLOSED'
      ? room.phase
      : 'LOBBY';

  const totalQ = Math.max(
    0,
    Math.min(
      200,
      Math.floor(
        typeof room.totalQuestions === 'number'
          ? room.totalQuestions
          : Array.isArray(room.questions)
            ? room.questions.length
            : 0
      )
    )
  );

  const qIdx = Math.max(-1, Math.min(200, Math.floor(Number(room.currentQIndex ?? 0))));
  const activeQ =
    Array.isArray(room.questions) && qIdx >= 0 && room.questions[qIdx]
      ? room.questions[qIdx]
      : null;

  const rawWords = Array.isArray(activeQ?.correctOrder)
    ? activeQ.correctOrder
    : Array.isArray(activeQ?.words)
      ? activeQ.words
      : [];

  const qType: QuestionType =
    activeQ?.type === 'tf' || activeQ?.type === 'arrange' || activeQ?.type === 'mcq' || activeQ?.type === 'isian'
      ? activeQ.type
      : rawWords.length >= 2
        ? 'arrange'
        : Array.isArray(activeQ?.options) && activeQ.options.length === 2
          ? 'tf'
          : 'mcq';

  const qOptions = Array.isArray(activeQ?.options)
    ? activeQ.options
        .map((o) => clampString(o, 200, ''))
        .filter(Boolean)
        .slice(0, 4)
    : [];

  const qWords = rawWords
    .map((w) => clampString(w, 80, ''))
    .filter(Boolean)
    .slice(0, 12);

  const qShuffledWords = Array.isArray(activeQ?.shuffledWords)
    ? activeQ.shuffledWords
        .map((w) => clampString(w, 80, ''))
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const parsedCorrect = Math.floor(Number(activeQ?.correct ?? 0));
  const qCorrect = parsedCorrect >= 0 && parsedCorrect <= 3 ? parsedCorrect : 0;

  const rawObjPoints = Number(room.objPoints);
  const safeObjPoints =
    Number.isFinite(rawObjPoints) && rawObjPoints >= 0
      ? Math.round(Math.min(1000, rawObjPoints) * 100) / 100
      : 1;
  const rawIsianPoints = Number(room.isianPoints);
  const safeIsianPoints =
    Number.isFinite(rawIsianPoints) && rawIsianPoints >= 0
      ? Math.round(Math.min(1000, rawIsianPoints) * 100) / 100
      : 2.5;

  return {
    packId: sanitizeId(room.packId || 'sq_pack1', 64, 'pack'),
    packTitle: clampString(room.packTitle || 'CBT Studi Qur\'an', 160, 'CBT Studi Qur\'an'),
    timePerQuestion: Math.max(60, Math.min(10800, Math.floor(Number(room.timePerQuestion) || 1800))),
    objPoints: safeObjPoints,
    isianPoints: safeIsianPoints,
    phase: safePhase,
    closeReason: clampString(room.closeReason ?? '', 200, ''),
    currentQIndex: qIdx,
    totalQuestions: totalQ,
    timeLeft: Math.max(0, Math.min(10800, Math.floor(Number(room.timeLeft) || 0))),
    questionStartTime: Math.max(0, Math.floor(Number(room.questionStartTime) || 0)),
    hasQuestion: Boolean(activeQ),
    qType,
    qPrompt: clampString(activeQ?.q ?? '', 500, ''),
    qArabic: clampString(activeQ?.arabic ?? '', 500, ''),
    qOptions,
    qWords,
    qShuffledWords,
    qCorrect,
    qExplanation: clampString(activeQ?.explanation ?? '', 1000, ''),
    updatedAt: serverTimestamp(),
  };
}

function roundScore2(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.min(1000000, Math.round(num * 100) / 100));
}

const ISIAN_MAP_KEY_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

function sanitizeIsianResponses(raw: unknown): Record<string, IsianResponseItem> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, IsianResponseItem> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  let count = 0;
  for (const [rawKey, val] of entries) {
    if (count >= 60) break;
    const key = String(rawKey || '').trim();
    if (!ISIAN_MAP_KEY_REGEX.test(key)) continue;
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const obj = val as Record<string, unknown>;
    out[key] = {
      qIndex: Math.max(0, Math.min(200, Math.floor(Number(obj.qIndex) || 0))),
      q: clampString(obj.q, 240, ''),
      keys: clampString(obj.keys, 240, ''),
      answer: clampString(obj.answer, 200, ''),
      autoCorrect: Boolean(obj.autoCorrect),
    };
    count += 1;
  }
  return out;
}

function sanitizeIsianOverrides(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  let count = 0;
  for (const [rawKey, val] of entries) {
    if (count >= 60) break;
    const key = String(rawKey || '').trim();
    if (!ISIAN_MAP_KEY_REGEX.test(key)) continue;
    if (typeof val !== 'boolean') continue;
    out[key] = val;
    count += 1;
  }
  return out;
}

const DRAFT_KEY_REGEX = /^\d{1,3}$/;

function sanitizeDraftAnswers(raw: unknown): Record<string, number | string | string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number | string | string[]> = {};
  let count = 0;
  for (const [rawKey, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 200) break;
    const key = String(rawKey || '').trim();
    if (!DRAFT_KEY_REGEX.test(key)) continue;
    const idxNum = Number(key);
    if (!Number.isInteger(idxNum) || idxNum < 0 || idxNum >= 200) continue;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 3) {
      out[key] = val;
      count += 1;
    } else if (typeof val === 'string') {
      const trimmed = val.slice(0, 200);
      if (trimmed.trim().length > 0) {
        out[key] = trimmed;
        count += 1;
      }
    } else if (Array.isArray(val)) {
      const words = val
        .map((w) => clampString(w, 80, ''))
        .filter(Boolean)
        .slice(0, 12);
      if (words.length > 0) {
        out[key] = words;
        count += 1;
      }
    }
  }
  return out;
}

function sanitizeDraftArrange(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [rawKey, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 200) break;
    const key = String(rawKey || '').trim();
    if (!DRAFT_KEY_REGEX.test(key)) continue;
    const idxNum = Number(key);
    if (!Number.isInteger(idxNum) || idxNum < 0 || idxNum >= 200) continue;
    if (!Array.isArray(val)) continue;
    const words = val
      .map((w) => clampString(w, 80, ''))
      .filter(Boolean)
      .slice(0, 12);
    if (words.length > 0) {
      out[key] = words;
      count += 1;
    }
  }
  return out;
}

export interface HostExamResultEntryRecord {
  id: string;
  pin: string;
  nim: string;
  name: string;
  className: string;
  score: number;
  correctCount: number;
  objCorrectCount?: number;
  answeredCount: number;
  totalQuestions: number;
  maxScore: number;
  submitted: boolean;
  submittedAt: number;
  answerTimeLeft: number;
  locked: boolean;
  violationCount: number;
  isBot: boolean;
  isianResponses?: Record<string, IsianResponseItem>;
  isianOverrides?: Record<string, boolean>;
}

export interface HostExamResultRecord {
  id: string;
  sessionId: string;
  sessionLabel: string;
  pin: string;
  packId: string;
  packTitle: string;
  totalQuestions: number;
  durationSec: number;
  objPoints: number;
  isianPoints: number;
  maxScore: number;
  participantCount: number;
  submittedCount: number;
  averageScore: number;
  highestScore: number;
  examStartedAt: number;
  finishedAt: number;
}

function buildLivePlayerCreatePayload(pin: string, player: LiveRoomPlayerPayload) {
  const safeId = sanitizeId(player.id, 64, 'p');
  const isBot = Boolean(player.isBot);
  return {
    id: safeId,
    pin,
    name: clampString(player.name, 80, 'Peserta'),
    nim: normalizeNim(player.nim ?? ''),
    className: clampString(player.className ?? '', 60, ''),
    avatarId: sanitizeId(player.avatar?.id || 'av1', 64, 'av'),
    avatarEmoji: clampString(player.avatar?.emoji || '🎓', 16, '🎓'),
    avatarLabel: clampString(player.avatar?.label || 'Mahasiswa', 40, 'Mahasiswa'),
    avatarBg: clampString(player.avatar?.bg || 'from-emerald-400 to-teal-600', 80, 'from-emerald-400 to-teal-600'),
    score: isBot ? roundScore2(player.score) : 0,
    lastDelta: 0,
    lastBasePoints: 0,
    lastStreakBonus: 0,
    streak: 0,
    correctCount: 0,
    isBot,
    answeredQIndex: -1,
    answerOption: -1,
    answerWords: [] as string[],
    answerTimeLeft: 0,
    answeredCount: 0,
    submitted: false,
    submittedAt: 0,
    locked: false,
    lockedAt: 0,
    lockReason: '',
    violationCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function firestoreDocToLiveRoom(data: Record<string, unknown>): LiveRoomStatePayload {
  const totalQ = typeof data.totalQuestions === 'number' ? data.totalQuestions : 0;
  const currentQIndex = typeof data.currentQIndex === 'number' ? data.currentQIndex : 0;
  const questions: LiveRoomQuestionPayload[] = Array.from(
    { length: Math.max(totalQ, currentQIndex + 1, 0) },
    () => ({ q: '', arabic: '', type: 'mcq', options: [], correct: 0, explanation: '' })
  );

  if (data.hasQuestion && currentQIndex >= 0) {
    const qType = (
      data.qType === 'tf' || data.qType === 'arrange' || data.qType === 'isian' ? data.qType : 'mcq'
    ) as QuestionType;
    const wordsList = Array.isArray(data.qWords) ? data.qWords.map(String) : [];
    questions[currentQIndex] = {
      type: qType,
      q: typeof data.qPrompt === 'string' ? data.qPrompt : '',
      arabic: typeof data.qArabic === 'string' ? data.qArabic : '',
      options: Array.isArray(data.qOptions) ? data.qOptions.map(String) : [],
      words: wordsList,
      correctOrder: wordsList,
      shuffledWords: Array.isArray(data.qShuffledWords) ? data.qShuffledWords.map(String) : [],
      correct: typeof data.qCorrect === 'number' ? data.qCorrect : 0,
      explanation: typeof data.qExplanation === 'string' ? data.qExplanation : '',
    };
  }

  const phaseRaw = String(data.phase || 'LOBBY');
  const phase = (
    phaseRaw === 'QUESTION' ||
    phaseRaw === 'LEADERBOARD' ||
    phaseRaw === 'FINAL' ||
    phaseRaw === 'CLOSED'
      ? phaseRaw
      : 'LOBBY'
  ) as LiveRoomStatePayload['phase'];

  return {
    pin: String(data.pin || ''),
    packId: String(data.packId || 'sq_pack1'),
    packTitle: typeof data.packTitle === 'string' ? data.packTitle : undefined,
    timePerQuestion: typeof data.timePerQuestion === 'number' ? data.timePerQuestion : 1800,
    objPoints: typeof data.objPoints === 'number' && Number.isFinite(data.objPoints) ? data.objPoints : undefined,
    isianPoints: typeof data.isianPoints === 'number' && Number.isFinite(data.isianPoints) ? data.isianPoints : undefined,
    phase,
    closeReason: typeof data.closeReason === 'string' ? data.closeReason : '',
    currentQIndex,
    totalQuestions: totalQ,
    questions,
    players: [],
    questionStartTime: typeof data.questionStartTime === 'number' ? data.questionStartTime : 0,
    timeLeft: typeof data.timeLeft === 'number' ? data.timeLeft : 1800,
  };
}

function firestoreDocToLivePlayer(
  docId: string,
  data: Record<string, unknown>,
  activeQIndex: number
): LiveRoomPlayerPayload {
  const answeredQIndex = typeof data.answeredQIndex === 'number' ? data.answeredQIndex : -1;
  const answerWords = Array.isArray(data.answerWords) ? data.answerWords.map(String) : [];
  const answerOption = typeof data.answerOption === 'number' ? data.answerOption : -1;

  let currentAnswer: number | string[] | null = null;
  if (answeredQIndex >= 0 && (activeQIndex < 0 || answeredQIndex === activeQIndex)) {
    if (answerWords.length > 0) {
      currentAnswer = answerWords;
    } else if (answerOption >= 0) {
      currentAnswer = answerOption;
    }
  }

  return {
    id: String(data.id || docId),
    name: typeof data.name === 'string' ? data.name : 'Peserta',
    nim: typeof data.nim === 'string' ? data.nim : '',
    className: typeof data.className === 'string' ? data.className : '',
    avatar: {
      id: typeof data.avatarId === 'string' ? data.avatarId : 'av1',
      emoji: typeof data.avatarEmoji === 'string' ? data.avatarEmoji : '🎓',
      label: typeof data.avatarLabel === 'string' ? data.avatarLabel : 'Mahasiswa',
      bg: typeof data.avatarBg === 'string' ? data.avatarBg : 'from-emerald-400 to-teal-600',
    },
    score: typeof data.score === 'number' ? data.score : 0,
    lastDelta: typeof data.lastDelta === 'number' ? data.lastDelta : 0,
    lastBasePoints: typeof data.lastBasePoints === 'number' ? data.lastBasePoints : 0,
    lastStreakBonus: typeof data.lastStreakBonus === 'number' ? data.lastStreakBonus : 0,
    streak: typeof data.streak === 'number' ? data.streak : 0,
    correctCount: typeof data.correctCount === 'number' ? data.correctCount : 0,
    objCorrectCount: typeof data.objCorrectCount === 'number' ? data.objCorrectCount : undefined,
    isBot: Boolean(data.isBot),
    currentAnswer,
    answeredQIndex,
    answerTimeLeft: typeof data.answerTimeLeft === 'number' ? data.answerTimeLeft : 0,
    answeredCount: typeof data.answeredCount === 'number' ? data.answeredCount : 0,
    submitted: Boolean(data.submitted),
    submittedAt: typeof data.submittedAt === 'number' ? data.submittedAt : 0,
    locked: Boolean(data.locked),
    lockedAt: typeof data.lockedAt === 'number' ? data.lockedAt : 0,
    lockReason: typeof data.lockReason === 'string' ? data.lockReason : '',
    violationCount: typeof data.violationCount === 'number' ? data.violationCount : 0,
    isianResponses: sanitizeIsianResponses(data.isianResponses),
    isianOverrides: sanitizeIsianOverrides(data.isianOverrides),
    draftAnswers: sanitizeDraftAnswers(data.draftAnswers),
    draftArrange: sanitizeDraftArrange(data.draftArrange),
    draftActiveQ: typeof data.draftActiveQ === 'number'
      ? Math.max(0, Math.min(200, Math.floor(data.draftActiveQ)))
      : 0,
  };
}

const LEGACY_REMOVED_PACK_IDS = ['pack1', 'pack2', 'pack3', 'pack4', 'sq_pack2', 'sq_pack3', 'sq_pack4', 'sq_pack5'];

class QuranCbtFirebaseBridge {
  private unsubscribers: Unsubscribe[] = [];
  private subscribedPackIds = new Set<string>();
  private studentLiveUnsubs: Unsubscribe[] = [];
  private hostPlayerUnsubs = new Map<string, Unsubscribe>();
  private activeLiveRoomCreatedPins = new Set<string>();
  private liveRoomHostSecrets = new Map<string, { hostUid: string; hostKey: string }>();
  private liveWriteQueue: Promise<unknown> = Promise.resolve();
  private packWriteQueue: Promise<unknown> = Promise.resolve();
  private workspaceWriteQueue: Promise<unknown> = Promise.resolve();
  private hostWorkspaceId = '';
  private hostWorkspaceKey = '';
  private hostWorkspaceOwnerLabel = 'admin';
  private hostWorkspaceInitialized = false;
  private hostWorkspaceRevision = 0;
  private hostWorkspaceUnsubs: Unsubscribe[] = [];
  private statusListeners: Array<(status: FirebaseSyncStatus) => void> = [];
  private packsCallback:
    | ((packId: string, questions: AppQuestion[], packMeta?: Partial<AppPack>) => void)
    | null = null;
  private defaultPacksRef: Record<string, AppPack> | null = null;
  private status: FirebaseSyncStatus = {
    connected: false,
    syncing: false,
    seeded: false,
    user: null,
    error: null,
    lastSyncedAt: null,
  };

  private static readonly HOST_SECRETS_STORAGE_KEY = 'qurancbt_host_secrets_v1';
  private static readonly WORKSPACE_ID_REGEX = /^ws_[a-f0-9]{24}$/;

  private loadPersistedHostSecrets(): void {
    const readFrom = (store: Storage | undefined) => {
      try {
        if (!store) return;
        const raw = store.getItem(QuranCbtFirebaseBridge.HOST_SECRETS_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as Record<string, { hostUid?: string; hostKey?: string }>;
        if (!parsed || typeof parsed !== 'object') return;
        for (const [pin, entry] of Object.entries(parsed)) {
          if (
            PIN_CLEAN_REGEX.test(pin) &&
            entry &&
            typeof entry.hostUid === 'string' &&
            typeof entry.hostKey === 'string' &&
            entry.hostKey.length >= 32
          ) {
            this.liveRoomHostSecrets.set(pin, { hostUid: entry.hostUid, hostKey: entry.hostKey });
          }
        }
      } catch {
        // Ignore storage errors
      }
    };
    if (typeof localStorage !== 'undefined') readFrom(localStorage);
    if (typeof sessionStorage !== 'undefined') readFrom(sessionStorage);
  }

  private persistHostSecrets(): void {
    // Pertahankan hingga 12 secret PIN terbaru agar Dosen tetap dapat membuka blokir mahasiswa meski ruang baru ditutup
    const entries = Array.from(this.liveRoomHostSecrets.entries());
    const trimmed = entries.slice(-12);
    if (trimmed.length !== entries.length) {
      this.liveRoomHostSecrets.clear();
      for (const [k, v] of trimmed) {
        this.liveRoomHostSecrets.set(k, v);
      }
    }
    const out: Record<string, { hostUid: string; hostKey: string }> = {};
    this.liveRoomHostSecrets.forEach((val, key) => {
      out[key] = val;
    });
    const serialized = JSON.stringify(out);
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(QuranCbtFirebaseBridge.HOST_SECRETS_STORAGE_KEY, serialized);
      }
    } catch {
      // Ignore storage errors
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(QuranCbtFirebaseBridge.HOST_SECRETS_STORAGE_KEY, serialized);
      }
    } catch {
      // Ignore storage errors
    }
  }

  constructor() {
    this.loadPersistedHostSecrets();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        void recoverFirestoreNetwork().then(() => {
          if (auth.currentUser && this.defaultPacksRef && this.packsCallback) {
            void this.startSync(this.defaultPacksRef, this.packsCallback).catch(() => {});
          }
        });
      });
    }
    onAuthStateChanged(auth, (user) => {
      this.updateStatus({
        user: formatUser(user),
        connected: Boolean(user),
        error: null,
      });
      if (user && this.defaultPacksRef && this.packsCallback) {
        void this.startSync(this.defaultPacksRef, this.packsCallback).catch(() => {});
      } else if (!user) {
        this.stopListeners();
        this.updateStatus({ connected: false, syncing: false, seeded: false });
      }
    });
  }

  private updateStatus(patch: Partial<FirebaseSyncStatus>) {
    this.status = { ...this.status, ...patch };
    for (const listener of this.statusListeners) {
      try {
        listener(this.status);
      } catch {
        // Ignore listener UI errors
      }
    }
  }

  getStatus(): FirebaseSyncStatus {
    return this.status;
  }

  onStatusChange(listener: (status: FirebaseSyncStatus) => void): () => void {
    this.statusListeners.push(listener);
    listener(this.status);
    return () => {
      this.statusListeners = this.statusListeners.filter((l) => l !== listener);
    };
  }

  private stopListeners() {
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    this.unsubscribers = [];
    this.subscribedPackIds.clear();
  }

  async signInWithGoogle(): Promise<FirebaseAuthSnapshot> {
    try {
      this.updateStatus({ syncing: true, error: null });
      const cred = await signInWithPopup(auth, googleProvider);
      const userSnap = formatUser(cred.user);
      if (!userSnap) {
        throw new Error('Gagal mendapatkan data akun Google.');
      }
      this.updateStatus({ user: userSnap, connected: true, error: null });
      return userSnap;
    } catch (err) {
      const msg = extractReadableError(err);
      this.updateStatus({ syncing: false, error: msg });
      throw new Error(msg);
    }
  }

  async signOutFirebase(): Promise<void> {
    this.stopListeners();
    await signOut(auth);
    this.updateStatus({
      connected: false,
      syncing: false,
      seeded: false,
      user: null,
      error: null,
    });
  }

  registerDefaultPacks(
    defaultPacks: Record<string, AppPack>,
    onPackQuestionsUpdated: (
      packId: string,
      questions: AppQuestion[],
      packMeta?: Partial<AppPack>
    ) => void
  ) {
    this.defaultPacksRef = defaultPacks;
    this.packsCallback = onPackQuestionsUpdated;
    if (auth.currentUser) {
      void this.startSync(defaultPacks, onPackQuestionsUpdated).catch(() => {});
    }
  }

  private subscribeSinglePack(
    packId: string,
    onPackQuestionsUpdated: (
      packId: string,
      questions: AppQuestion[],
      packMeta?: Partial<AppPack>
    ) => void,
    packMeta?: Partial<AppPack>
  ): void {
    const safePackId = sanitizeId(packId, 64, 'pack');
    if (this.subscribedPackIds.has(safePackId)) return;
    this.subscribedPackIds.add(safePackId);

    const questionsPath = `quizPacks/${safePackId}/questions`;
    const colRef = collection(db, 'quizPacks', safePackId, 'questions');
    const unsub = onSnapshot(
      colRef,
      (snapshot) => {
        const list: AppQuestion[] = snapshot.docs
          .map((d) => firestoreDocToAppQuestion(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
        onPackQuestionsUpdated(safePackId, list, packMeta);
        this.updateStatus({
          connected: true,
          syncing: false,
          seeded: true,
          error: null,
          lastSyncedAt: Date.now(),
        });
      },
      (error) => {
        this.updateStatus({
          syncing: false,
          error: extractReadableError(error),
        });
        if (isTransientOfflineError(error)) {
          console.warn(`Firestore listener ${questionsPath} offline:`, extractReadableError(error));
          return;
        }
        handleFirestoreError(error, OperationType.LIST, questionsPath);
      }
    );
    this.unsubscribers.push(unsub);
  }

  async startSync(
    defaultPacks: Record<string, AppPack>,
    onPackQuestionsUpdated: (
      packId: string,
      questions: AppQuestion[],
      packMeta?: Partial<AppPack>
    ) => void
  ): Promise<void> {
    const user = auth.currentUser;
    if (!user) return;

    this.defaultPacksRef = defaultPacks;
    this.packsCallback = onPackQuestionsUpdated;
    this.stopListeners();
    this.updateStatus({ syncing: true, error: null });

    try {
      // Seed missing packs & backfill missing default questions atomically
      await this.enqueuePackWrite(() => this.seedMissingPacks(defaultPacks, user.uid));

      // Attach real-time listeners for default packs
      for (const [packId, pack] of Object.entries(defaultPacks)) {
        this.subscribeSinglePack(packId, onPackQuestionsUpdated, {
          id: packId,
          title: pack.title,
          subtitle: pack.subtitle,
          badge: pack.badge,
          themeColor: pack.themeColor,
        });
      }

      // Discover and subscribe to any custom / AI packs already stored in Firestore
      try {
        let packDocs: Array<{ id: string; data: Record<string, unknown> }> = [];
        try {
          const allSnap = await getDocs(collection(db, 'quizPacks'));
          packDocs = allSnap.docs.map((d) => ({
            id: d.id,
            data: d.data() as Record<string, unknown>,
          }));
        } catch {
          const ownedSnap = await getDocs(
            query(
              collection(db, 'quizPacks'),
              where('ownerId', '==', sanitizeId(user.uid, 128, 'admin'))
            )
          );
          packDocs = ownedSnap.docs.map((d) => ({
            id: d.id,
            data: d.data() as Record<string, unknown>,
          }));
        }

        for (const pDoc of packDocs) {
          if (LEGACY_REMOVED_PACK_IDS.includes(pDoc.id)) continue;
          if (defaultPacks[pDoc.id]) continue;
          const packMeta: Partial<AppPack> = {
            id: pDoc.id,
            title: typeof pDoc.data.title === 'string' ? pDoc.data.title : pDoc.id,
            subtitle: typeof pDoc.data.subtitle === 'string' ? pDoc.data.subtitle : 'Paket Soal CBT',
            badge: typeof pDoc.data.badge === 'string' ? pDoc.data.badge : 'CBT',
            themeColor: typeof pDoc.data.themeColor === 'string' ? pDoc.data.themeColor : 'teal',
          };
          this.subscribeSinglePack(pDoc.id, onPackQuestionsUpdated, packMeta);
        }
      } catch (listErr) {
        console.warn('Firestore custom packs discovery warning:', listErr);
      }
    } catch (err) {
      const msg = extractReadableError(err);
      this.updateStatus({ syncing: false, error: msg });
      throw new Error(msg);
    }
  }

  private async seedMissingPacks(
    defaultPacks: Record<string, AppPack>,
    ownerUid: string
  ): Promise<void> {
    const packsPath = 'quizPacks';
    let existingPackIds = new Set<string>();
    try {
      const snap = await withOfflineRetry(() => getDocs(collection(db, packsPath)));
      existingPackIds = new Set(snap.docs.map((d) => d.id));
    } catch (error) {
      if (isTransientOfflineError(error)) {
        throw error;
      }
      handleFirestoreError(error, OperationType.LIST, packsPath);
    }

    // Bersihkan paket lama (pack1..pack4) jika masih tersisa di Firestore agar tidak bercampur dengan CBT Studi Qur'an
    for (const legacyId of LEGACY_REMOVED_PACK_IDS) {
      if (existingPackIds.has(legacyId) && !defaultPacks[legacyId]) {
        try {
          const legacyQSnap = await getDocs(collection(db, 'quizPacks', legacyId, 'questions'));
          const batch = writeBatch(db);
          legacyQSnap.docs.forEach((d) => batch.delete(d.ref));
          batch.delete(doc(db, 'quizPacks', legacyId));
          await batch.commit();
        } catch (cleanupErr) {
          console.warn(`Gagal membersihkan paket lama ${legacyId}:`, cleanupErr);
        }
      }
    }

    for (const [packId, pack] of Object.entries(defaultPacks)) {
      if (!existingPackIds.has(packId)) {
        await this.seedSinglePackAtomic(pack, ownerUid);
      } else {
        await this.upgradePackWithMissingDefaults(pack, ownerUid);
      }
    }
  }

  private async upgradePackWithMissingDefaults(pack: AppPack, ownerUid: string): Promise<void> {
    const packId = sanitizeId(pack.id, 64, 'pack');
    const questionsPath = `quizPacks/${packId}/questions`;
    const defaultQuestions = Array.isArray(pack.questions) ? pack.questions.slice(0, 200) : [];
    if (defaultQuestions.length === 0) return;

    let existingDocs: Array<{ id: string; orderIndex: number; raw: Record<string, unknown> }> = [];
    try {
      const snap = await getDocs(collection(db, 'quizPacks', packId, 'questions'));
      existingDocs = snap.docs.map((d) => ({
        id: d.id,
        orderIndex: typeof d.data().orderIndex === 'number' ? d.data().orderIndex : 0,
        raw: d.data() as Record<string, unknown>,
      }));
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, questionsPath);
      return;
    }

    const existingIds = new Set(existingDocs.map((d) => d.id));
    const firstDefaultId = defaultQuestions[0]
      ? sanitizeId(defaultQuestions[0].id || `${packId}_q1`, 64, 'q')
      : '';

    // Deteksi migrasi dari bank soal bawaan versi lama (sq_obj_* / sq_isi_*) ke bank soal HOTS baru (sq_hots_*)
    const hasLegacyDefaultIds = existingDocs.some(
      (d) => /^sq_(obj|isi)_\d+$/.test(d.id) || /^sq[1-4]_q\d+$/.test(d.id)
    );
    if (
      existingDocs.length > 0 &&
      firstDefaultId &&
      !existingIds.has(firstDefaultId) &&
      (hasLegacyDefaultIds || existingDocs.length < defaultQuestions.length)
    ) {
      // Pertahankan soal kustom yang pernah ditambahkan manual oleh Dosen di luar ID bawaan lama
      const preservedCustomQuestions: AppQuestion[] = existingDocs
        .filter((d) => !/^sq_(obj|isi)_\d+$/.test(d.id) && !/^sq[1-4]_q\d+$/.test(d.id))
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((d) => firestoreDocToAppQuestion(d.id, d.raw));

      const mergedQuestions = [...defaultQuestions, ...preservedCustomQuestions].slice(0, 200);
      await this.resetPackToDefault(pack, mergedQuestions);
      return;
    }

    // Jika paket di database sudah memiliki versi terbaru dengan jumlah soal >= default, lewati
    if (existingDocs.length >= defaultQuestions.length) {
      return;
    }

    const missingEntries: Array<{ qId: string; q: AppQuestion; orderIndex: number }> = [];

    defaultQuestions.forEach((q, idx) => {
      const qId = sanitizeId(q.id || `${packId}_q${idx + 1}`, 64, 'q');
      if (!existingIds.has(qId)) {
        missingEntries.push({ qId, q, orderIndex: idx });
      }
    });

    if (missingEntries.length === 0) return;

    const batch = writeBatch(db);
    const packRef = doc(db, 'quizPacks', packId);
    const newTotal = existingDocs.length + missingEntries.length;

    batch.update(packRef, buildPackUpdatePayload(pack, newTotal));
    missingEntries.forEach(({ qId, q, orderIndex }) => {
      const qRef = doc(db, 'quizPacks', packId, 'questions', qId);
      batch.set(
        qRef,
        buildQuestionCreatePayload(packId, qId, q, orderIndex, pack.badge, ownerUid)
      );
    });

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `quizPacks/${packId}`);
    }
  }

  private enqueuePackWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.packWriteQueue.then(task, task);
    this.packWriteQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async syncAllPacksToDatabase(
    packs: Record<string, AppPack>
  ): Promise<{ packCount: number; questionCount: number }> {
    return this.enqueuePackWrite(async () => {
      const user = auth.currentUser;
      if (!user) {
        throw new Error('Silakan hubungkan akun Google Admin Firebase terlebih dahulu.');
      }

      this.updateStatus({ syncing: true, error: null });
      let packCount = 0;
      let questionCount = 0;

      try {
        for (const pack of Object.values(packs)) {
          const list = Array.isArray(pack.questions) ? pack.questions.slice(0, 200) : [];
          await this.resetPackToDefault(pack, list);
          packCount++;
          questionCount += list.length;
        }
        this.updateStatus({
          connected: true,
          syncing: false,
          seeded: true,
          error: null,
          lastSyncedAt: Date.now(),
        });
        return { packCount, questionCount };
      } catch (err) {
        const msg = extractReadableError(err);
        this.updateStatus({ syncing: false, error: msg });
        throw new Error(msg);
      }
    });
  }

  private async seedSinglePackAtomic(pack: AppPack, ownerUid: string): Promise<void> {
    const packId = sanitizeId(pack.id, 64, 'pack');
    const packPath = `quizPacks/${packId}`;
    const batch = writeBatch(db);
    const packRef = doc(db, 'quizPacks', packId);
    const questions = Array.isArray(pack.questions) ? pack.questions.slice(0, 200) : [];

    batch.set(packRef, buildPackCreatePayload(pack, ownerUid, questions.length));

    questions.forEach((q, idx) => {
      const qId = sanitizeId(q.id || `${packId}_q${idx + 1}`, 64, 'q');
      const qRef = doc(db, 'quizPacks', packId, 'questions', qId);
      batch.set(
        qRef,
        buildQuestionCreatePayload(packId, qId, q, idx, pack.badge, ownerUid)
      );
    });

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, packPath);
    }
  }

  async saveQuestion(
    pack: AppPack,
    question: AppQuestion,
    orderIndex: number,
    totalCountAfterSave: number
  ): Promise<string> {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Silakan hubungkan akun Google Firebase terlebih dahulu.');
    }

    const packId = sanitizeId(pack.id, 64, 'pack');
    const packRef = doc(db, 'quizPacks', packId);
    const packPath = `quizPacks/${packId}`;

    let packExists = false;
    try {
      const packSnap = await getDoc(packRef);
      packExists = packSnap.exists();
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, packPath);
    }

    if (!packExists) {
      try {
        await setDoc(packRef, buildPackCreatePayload(pack, user.uid, totalCountAfterSave));
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, packPath);
      }
    }

    const isUpdate = Boolean(question.id);
    const qId = isUpdate
      ? sanitizeId(question.id as string, 64, 'q')
      : sanitizeId(`${packId}_q_${Date.now()}_${Math.floor(Math.random() * 1000)}`, 64, 'q');
    const qPath = `quizPacks/${packId}/questions/${qId}`;
    const qRef = doc(db, 'quizPacks', packId, 'questions', qId);

    if (isUpdate) {
      let qExists = false;
      try {
        const qSnap = await getDoc(qRef);
        qExists = qSnap.exists();
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, qPath);
      }

      if (qExists) {
        try {
          await updateDoc(qRef, buildQuestionUpdatePayload(question, orderIndex, pack.badge));
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, qPath);
        }
      } else {
        try {
          await setDoc(
            qRef,
            buildQuestionCreatePayload(packId, qId, question, orderIndex, pack.badge, user.uid)
          );
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, qPath);
        }
      }
    } else {
      try {
        await setDoc(
          qRef,
          buildQuestionCreatePayload(packId, qId, question, orderIndex, pack.badge, user.uid)
        );
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, qPath);
      }
    }

    if (packExists) {
      try {
        await updateDoc(packRef, buildPackUpdatePayload(pack, totalCountAfterSave));
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, packPath);
      }
    }

    this.updateStatus({ lastSyncedAt: Date.now(), error: null });
    return qId;
  }

  async deleteQuestion(
    pack: AppPack,
    questionId: string,
    totalCountAfterDelete: number
  ): Promise<void> {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Silakan hubungkan akun Google Firebase terlebih dahulu.');
    }

    const packId = sanitizeId(pack.id, 64, 'pack');
    const qId = sanitizeId(questionId, 64, 'q');
    const qPath = `quizPacks/${packId}/questions/${qId}`;
    const packPath = `quizPacks/${packId}`;

    try {
      await deleteDoc(doc(db, 'quizPacks', packId, 'questions', qId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, qPath);
    }

    try {
      await updateDoc(doc(db, 'quizPacks', packId), buildPackUpdatePayload(pack, totalCountAfterDelete));
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, packPath);
    }

    this.updateStatus({ lastSyncedAt: Date.now(), error: null });
  }

  async resetPackToDefault(pack: AppPack, defaultQuestions: AppQuestion[]): Promise<void> {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Silakan hubungkan akun Google Firebase terlebih dahulu.');
    }

    const packId = sanitizeId(pack.id, 64, 'pack');
    const packRef = doc(db, 'quizPacks', packId);
    const packPath = `quizPacks/${packId}`;
    const questionsPath = `quizPacks/${packId}/questions`;

    let packExists = false;
    try {
      const packSnap = await getDoc(packRef);
      packExists = packSnap.exists();
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, packPath);
    }

    const existingDocs = [];
    if (packExists) {
      try {
        const snap = await getDocs(collection(db, 'quizPacks', packId, 'questions'));
        existingDocs.push(...snap.docs);
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, questionsPath);
      }
    }

    if (packExists && existingDocs.length > 0) {
      const deleteBatch = writeBatch(db);
      for (const existingDoc of existingDocs) {
        deleteBatch.delete(existingDoc.ref);
      }
      try {
        await deleteBatch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, questionsPath);
      }
    }

    const createBatch = writeBatch(db);
    const safeDefaults = defaultQuestions.slice(0, 200);

    if (packExists) {
      createBatch.update(packRef, buildPackUpdatePayload(pack, safeDefaults.length));
    } else {
      createBatch.set(packRef, buildPackCreatePayload(pack, user.uid, safeDefaults.length));
    }

    safeDefaults.forEach((q, idx) => {
      const qId = sanitizeId(`${packId}_q${idx + 1}`, 64, 'q');
      const qRef = doc(db, 'quizPacks', packId, 'questions', qId);
      createBatch.set(
        qRef,
        buildQuestionCreatePayload(packId, qId, q, idx, pack.badge, user.uid)
      );
    });

    try {
      await createBatch.commit();
      this.updateStatus({ lastSyncedAt: Date.now(), error: null });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, packPath);
    }
  }

  async saveCustomPackBatch(pack: AppPack, questions: AppQuestion[]): Promise<void> {
    return this.enqueuePackWrite(async () => {
      await this.resetPackToDefault(pack, questions);
      if (auth.currentUser && this.packsCallback) {
        this.subscribeSinglePack(pack.id, this.packsCallback, {
          id: pack.id,
          title: pack.title,
          subtitle: pack.subtitle,
          badge: pack.badge,
          themeColor: pack.themeColor,
        });
      }
    });
  }

  async deleteCustomPack(packId: string): Promise<void> {
    const user = auth.currentUser;
    if (!user) return;
    const safePackId = sanitizeId(packId, 64, 'pack');
    if (safePackId === 'sq_pack1' || safePackId === 'sq_pack_50') return;
    return this.enqueuePackWrite(async () => {
      try {
        const snap = await getDocs(collection(db, 'quizPacks', safePackId, 'questions'));
        const CHUNK = 400;
        for (let i = 0; i < snap.docs.length; i += CHUNK) {
          const batch = writeBatch(db);
          snap.docs.slice(i, i + CHUNK).forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
        await deleteDoc(doc(db, 'quizPacks', safePackId));
        this.updateStatus({ lastSyncedAt: Date.now(), error: null });
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `quizPacks/${safePackId}`);
      }
    });
  }

  // =========================================================================
  // REAL-TIME LIVE ROOMS (CLOUD FIRESTORE — 100% KOMPATIBEL VERCEL TANPA POPUP GOOGLE)
  // =========================================================================

  isLiveHostReady(): boolean {
    return true;
  }

  private enqueueLiveWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.liveWriteQueue.then(task, task);
    this.liveWriteQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async deriveSharedRoomHostKey(pin: string): Promise<string> {
    if (this.hostWorkspaceKey && this.hostWorkspaceKey.length >= 32) {
      const digest = await sha256HexUpper(`room_host_key:v1:${this.hostWorkspaceKey}:${pin}`);
      return digest.slice(0, 48);
    }
    return generateRandomToken(48);
  }

  private async attachHostAuthUpdate(
    batch: ReturnType<typeof writeBatch>,
    pin: string
  ): Promise<boolean> {
    let secret = this.liveRoomHostSecrets.get(pin);
    if (!secret && this.hostWorkspaceKey && this.hostWorkspaceKey.length >= 32) {
      const derivedKey = await this.deriveSharedRoomHostKey(pin);
      const user = auth.currentUser;
      const hostUid =
        user && user.uid
          ? sanitizeId(user.uid, 128, 'admin')
          : sanitizeId(`ws_${this.hostWorkspaceId}`, 128, 'host');
      secret = { hostUid, hostKey: derivedKey };
      this.liveRoomHostSecrets.set(pin, secret);
    }
    if (secret) {
      const nonce = generateRandomToken(20);
      const proof = await sha256HexUpper(`${nonce}:${secret.hostKey}`);
      const hostAuthRef = doc(db, 'liveRooms', pin, 'hostAuth', 'secret');
      batch.update(hostAuthRef, {
        nonce,
        proof,
        updatedAt: serverTimestamp(),
      });
      return true;
    }
    return Boolean(auth.currentUser && auth.currentUser.emailVerified);
  }

  stopStudentLiveRoomListeners(): void {
    for (const unsub of this.studentLiveUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    this.studentLiveUnsubs = [];
  }

  stopHostSessionListener(pin: string): void {
    const unsub = this.hostPlayerUnsubs.get(pin);
    if (unsub) {
      try {
        unsub();
      } catch {
        // Ignore
      }
      this.hostPlayerUnsubs.delete(pin);
    }
  }

  stopLiveRoomListeners(): void {
    this.stopStudentLiveRoomListeners();
    for (const unsub of this.hostPlayerUnsubs.values()) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    this.hostPlayerUnsubs.clear();
  }

  async isRoomPinTaken(pin: string): Promise<boolean> {
    if (!PIN_CLEAN_REGEX.test(String(pin || ''))) return true;
    try {
      const snap = await getDoc(doc(db, 'liveRooms', String(pin)));
      return snap.exists();
    } catch {
      return false;
    }
  }

  async hostPublishRoom(room: LiveRoomStatePayload): Promise<boolean> {
    if (!PIN_CLEAN_REGEX.test(String(room.pin || ''))) return false;
    const pin = String(room.pin);

    return this.enqueueLiveWrite(async () => {
      const roomRef = doc(db, 'liveRooms', pin);
      const hostAuthRef = doc(db, 'liveRooms', pin, 'hostAuth', 'secret');
      const roomPath = `liveRooms/${pin}`;
      const mutableFields = buildLiveRoomMutableFields(room);

      try {
        return await withOfflineRetry(async () => {
          let existsInCloud = this.activeLiveRoomCreatedPins.has(pin);
          if (!existsInCloud) {
            const snap = await getDoc(roomRef);
            existsInCloud = snap.exists();
          }

          if (existsInCloud) {
            const batch = writeBatch(db);
            const authorized = await this.attachHostAuthUpdate(batch, pin);
            if (!authorized) return false;
            batch.update(roomRef, mutableFields);
            await batch.commit();
          } else {
            const user = auth.currentUser;
            const hostUid =
              user && user.uid
                ? sanitizeId(user.uid, 128, 'admin')
                : this.hostWorkspaceId
                  ? sanitizeId(`ws_${this.hostWorkspaceId}`, 128, 'host')
                  : `host_${generateRandomToken(16)}`;
            const hostKey = await this.deriveSharedRoomHostKey(pin);
            const nonce = generateRandomToken(20);
            const proof = await sha256HexUpper(`${nonce}:${hostKey}`);

            const batch = writeBatch(db);
            batch.set(roomRef, {
              pin,
              hostUid,
              ...mutableFields,
              phase: 'LOBBY',
              createdAt: serverTimestamp(),
            });
            batch.set(hostAuthRef, {
              pin,
              hostUid,
              hostKey,
              nonce,
              proof,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            await batch.commit();
            this.liveRoomHostSecrets.set(pin, { hostUid, hostKey });
            this.persistHostSecrets();
          }

          this.activeLiveRoomCreatedPins.add(pin);
          return true;
        });
      } catch (error) {
        if (isTransientOfflineError(error)) {
          const readable = extractReadableError(error);
          this.updateStatus({ syncing: false, error: readable });
          console.warn(`LiveRoom ${roomPath} tertunda karena offline:`, readable);
          return false;
        }
        handleFirestoreError(error, OperationType.WRITE, roomPath);
      }
    });
  }

  async hostCloseRoom(pin: string, reason = 'Dosen/Pengawas telah menutup sesi ujian CBT.'): Promise<void> {
    this.stopHostSessionListener(pin);
    if (!PIN_CLEAN_REGEX.test(pin)) return;

    await this.enqueueLiveWrite(async () => {
      const roomRef = doc(db, 'liveRooms', pin);
      const roomPath = `liveRooms/${pin}`;
      try {
        await withOfflineRetry(async () => {
          const snap = await getDoc(roomRef);
          if (snap.exists()) {
            const batch = writeBatch(db);
            const authorized = await this.attachHostAuthUpdate(batch, pin);
            if (authorized) {
              batch.update(roomRef, {
                phase: 'CLOSED',
                closeReason: clampString(reason, 200, 'Sesi ujian CBT telah ditutup oleh Dosen/Pengawas.'),
                updatedAt: serverTimestamp(),
              });
              await batch.commit();
            }
          }
        });
        this.activeLiveRoomCreatedPins.delete(pin);
        // Pertahankan secret di liveRoomHostSecrets agar Dosen tetap bisa membuka blokir students/{nim} pada PIN ini
        this.persistHostSecrets();
      } catch (error) {
        if (isTransientOfflineError(error)) {
          console.warn(`Gagal menutup ${roomPath} sementara (offline):`, extractReadableError(error));
          return;
        }
        handleFirestoreError(error, OperationType.UPDATE, roomPath);
      }
    });
  }

  hostSubscribePlayers(
    pin: string,
    getActiveQIndex: () => number,
    onPlayersChanged: (players: LiveRoomPlayerPayload[]) => void
  ): void {
    this.stopHostSessionListener(pin);
    if (!PIN_CLEAN_REGEX.test(pin)) return;

    const playersPath = `liveRooms/${pin}/players`;
    const playersQuery = query(
      collection(db, 'liveRooms', pin, 'players'),
      where('pin', '==', pin)
    );
    const unsub = onSnapshot(
      playersQuery,
      (snap) => {
        const activeQ = getActiveQIndex();
        const list = snap.docs.map((d) =>
          firestoreDocToLivePlayer(d.id, d.data() as Record<string, unknown>, activeQ)
        );
        onPlayersChanged(list);
      },
      (error) => {
        if (isTransientOfflineError(error)) {
          console.warn(`LiveRoom host players listener offline (${playersPath}):`, extractReadableError(error));
          return;
        }
        console.error('LiveRoom host players listener error:', error);
        handleFirestoreError(error, OperationType.LIST, playersPath);
      }
    );
    this.hostPlayerUnsubs.set(pin, unsub);
  }

  async hostFetchRoomPlayers(pin: string, activeQIndex = 0): Promise<LiveRoomPlayerPayload[]> {
    if (!PIN_CLEAN_REGEX.test(pin)) return [];
    try {
      const playersQuery = query(
        collection(db, 'liveRooms', pin, 'players'),
        where('pin', '==', pin)
      );
      const snap = await getDocs(playersQuery);
      return snap.docs.map((d) =>
        firestoreDocToLivePlayer(d.id, d.data() as Record<string, unknown>, activeQIndex)
      );
    } catch (error) {
      console.warn('LiveRoom host players poll warning:', error);
      return [];
    }
  }

  async hostListActiveRooms(): Promise<Array<LiveRoomStatePayload & { createdAtMs: number }>> {
    const user = auth.currentUser;
    if (!user || !user.emailVerified) return [];
    try {
      const isBootstrap = user.email === 'sdalrasyid24@gmail.com';
      const roomsQuery = isBootstrap
        ? query(collection(db, 'liveRooms'), limit(25))
        : query(collection(db, 'liveRooms'), where('hostUid', '==', user.uid), limit(25));
      const snap = await getDocs(roomsQuery);
      const results: Array<LiveRoomStatePayload & { createdAtMs: number }> = [];
      snap.docs.forEach((d) => {
        const raw = d.data() as Record<string, unknown>;
        const room = firestoreDocToLiveRoom(raw);
        if (!PIN_CLEAN_REGEX.test(room.pin)) return;
        if (room.pin === '999998' || room.phase === 'CLOSED') return;
        const createdTs = raw.createdAt as { toMillis?: () => number } | undefined;
        const createdAtMs =
          createdTs && typeof createdTs.toMillis === 'function' ? createdTs.toMillis() : Date.now();
        results.push({ ...room, createdAtMs });
      });
      results.sort((a, b) => a.createdAtMs - b.createdAtMs);
      return results;
    } catch (error) {
      console.warn('Gagal membaca daftar sesi liveRooms di Cloud Firestore:', error);
      return [];
    }
  }

  async hostUpsertPlayers(pin: string, players: LiveRoomPlayerPayload[]): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin) || players.length === 0) return;

    await this.enqueueLiveWrite(async () => {
      // Pastikan dokumen room sudah ada dan berada pada fase LOBBY (sesuai aturan allow create)
      let roomSnap;
      try {
        roomSnap = await getDoc(doc(db, 'liveRooms', pin));
      } catch {
        return;
      }
      if (!roomSnap.exists() || roomSnap.data()?.phase !== 'LOBBY') {
        return;
      }

      // Cek daftar pemain yang sudah ada agar tidak menimpa createdAt atau status/skor peserta yang sudah masuk
      const existingIds = new Set<string>();
      try {
        const existingSnap = await getDocs(
          query(collection(db, 'liveRooms', pin, 'players'), where('pin', '==', pin), limit(200))
        );
        existingSnap.forEach((d) => existingIds.add(d.id));
      } catch {
        // Jika gagal membaca daftar eksisting, batalkan upsert agar tidak memicu PERMISSION_DENIED
        return;
      }

      const toCreate = players
        .slice(0, 100)
        .map((p) => ({ player: p, safeId: sanitizeId(p.id, 64, 'p') }))
        .filter((item) => !existingIds.has(item.safeId));

      if (toCreate.length === 0) return;

      const batch = writeBatch(db);
      const authorized = await this.attachHostAuthUpdate(batch, pin);
      if (!authorized) return;

      for (const { player, safeId } of toCreate) {
        const pRef = doc(db, 'liveRooms', pin, 'players', safeId);
        batch.set(pRef, buildLivePlayerCreatePayload(pin, player));
      }
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, `liveRooms/${pin}/players`);
      }
    });
  }

  async hostScorePlayer(
    pin: string,
    player: LiveRoomPlayerPayload,
    answeredQIndex: number
  ): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(player.id, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;

    await this.enqueueLiveWrite(async () => {
      const batch = writeBatch(db);
      const authorized = await this.attachHostAuthUpdate(batch, pin);
      if (!authorized) return;

      const pRef = doc(db, 'liveRooms', pin, 'players', safeId);
      const answerOption =
        typeof player.currentAnswer === 'number' && player.currentAnswer >= 0 && player.currentAnswer <= 3
          ? player.currentAnswer
          : -1;
      const answerWords = Array.isArray(player.currentAnswer)
        ? player.currentAnswer.map((w) => clampString(w, 80, '')).filter(Boolean).slice(0, 12)
        : [];

      const updatePayload: Record<string, unknown> = {
        score: roundScore2(player.score),
        lastDelta: Math.max(0, Math.min(5000, Math.floor(Number(player.lastDelta) || 0))),
        lastBasePoints: Math.max(0, Math.min(2000, Math.floor(Number(player.lastBasePoints) || 0))),
        lastStreakBonus: Math.max(0, Math.min(1000, Math.floor(Number(player.lastStreakBonus) || 0))),
        streak: Math.max(0, Math.min(200, Math.floor(Number(player.streak) || 0))),
        correctCount: Math.max(0, Math.min(200, Math.floor(Number(player.correctCount) || 0))),
        answeredQIndex: Math.max(-1, Math.min(200, Math.floor(Number(answeredQIndex)))),
        answerOption,
        answerWords,
        answerTimeLeft: Math.max(0, Math.min(10800, Math.floor(Number(player.answerTimeLeft) || 0))),
        answeredCount: Math.max(0, Math.min(200, Math.floor(Number(player.answeredCount) || 0))),
        submitted: Boolean(player.submitted),
        submittedAt: Math.max(0, Math.floor(Number(player.submittedAt) || 0)),
        locked: Boolean(player.locked),
        lockedAt: Math.max(0, Math.floor(Number(player.lockedAt) || 0)),
        lockReason: clampString(player.lockReason ?? '', 200, ''),
        violationCount: Math.max(0, Math.min(50, Math.floor(Number(player.violationCount) || 0))),
        updatedAt: serverTimestamp(),
      };
      if (typeof player.objCorrectCount === 'number') {
        updatePayload.objCorrectCount = Math.max(0, Math.min(200, Math.floor(player.objCorrectCount)));
      }
      if (player.isianResponses && typeof player.isianResponses === 'object') {
        updatePayload.isianResponses = sanitizeIsianResponses(player.isianResponses);
      }
      if (player.isianOverrides && typeof player.isianOverrides === 'object') {
        updatePayload.isianOverrides = sanitizeIsianOverrides(player.isianOverrides);
      }

      batch.update(pRef, updatePayload);
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, pPath);
      }
    });
  }

  async hostSyncAllPlayerScores(
    pin: string,
    players: LiveRoomPlayerPayload[],
    answeredQIndexOverride?: number
  ): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin) || players.length === 0) return;

    await this.enqueueLiveWrite(async () => {
      const batch = writeBatch(db);
      const authorized = await this.attachHostAuthUpdate(batch, pin);
      if (!authorized) return;

      for (const player of players.slice(0, 100)) {
        const safeId = sanitizeId(player.id, 64, 'p');
        const pRef = doc(db, 'liveRooms', pin, 'players', safeId);
        const ansQ =
          typeof answeredQIndexOverride === 'number'
            ? answeredQIndexOverride
            : typeof player.answeredQIndex === 'number'
              ? player.answeredQIndex
              : -1;
        const answerOption =
          typeof player.currentAnswer === 'number' && player.currentAnswer >= 0 && player.currentAnswer <= 3
            ? player.currentAnswer
            : -1;
        const answerWords = Array.isArray(player.currentAnswer)
          ? player.currentAnswer.map((w) => clampString(w, 80, '')).filter(Boolean).slice(0, 12)
          : [];

        const updatePayload: Record<string, unknown> = {
          score: roundScore2(player.score),
          lastDelta: Math.max(0, Math.min(5000, Math.floor(Number(player.lastDelta) || 0))),
          lastBasePoints: Math.max(0, Math.min(2000, Math.floor(Number(player.lastBasePoints) || 0))),
          lastStreakBonus: Math.max(0, Math.min(1000, Math.floor(Number(player.lastStreakBonus) || 0))),
          streak: Math.max(0, Math.min(200, Math.floor(Number(player.streak) || 0))),
          correctCount: Math.max(0, Math.min(200, Math.floor(Number(player.correctCount) || 0))),
          answeredQIndex: Math.max(-1, Math.min(200, Math.floor(ansQ))),
          answerOption,
          answerWords,
          answerTimeLeft: Math.max(0, Math.min(10800, Math.floor(Number(player.answerTimeLeft) || 0))),
          answeredCount: Math.max(0, Math.min(200, Math.floor(Number(player.answeredCount) || 0))),
          submitted: Boolean(player.submitted),
          submittedAt: Math.max(0, Math.floor(Number(player.submittedAt) || 0)),
          locked: Boolean(player.locked),
          lockedAt: Math.max(0, Math.floor(Number(player.lockedAt) || 0)),
          lockReason: clampString(player.lockReason ?? '', 200, ''),
          violationCount: Math.max(0, Math.min(50, Math.floor(Number(player.violationCount) || 0))),
          updatedAt: serverTimestamp(),
        };
        if (typeof player.objCorrectCount === 'number') {
          updatePayload.objCorrectCount = Math.max(0, Math.min(200, Math.floor(player.objCorrectCount)));
        }
        if (player.isianResponses && typeof player.isianResponses === 'object') {
          updatePayload.isianResponses = sanitizeIsianResponses(player.isianResponses);
        }
        if (player.isianOverrides && typeof player.isianOverrides === 'object') {
          updatePayload.isianOverrides = sanitizeIsianOverrides(player.isianOverrides);
        }

        batch.update(pRef, updatePayload);
      }
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `liveRooms/${pin}/players`);
      }
    });
  }

  async hostUpdateLivePlayerIsianGrading(
    pin: string,
    playerId: string,
    payload: {
      score: number;
      correctCount: number;
      objCorrectCount: number;
      isianOverrides: Record<string, boolean>;
      isianResponses?: Record<string, IsianResponseItem>;
      submitted?: boolean;
      submittedAt?: number;
      answeredCount?: number;
    }
  ): Promise<boolean> {
    if (!PIN_CLEAN_REGEX.test(pin)) return false;
    const safeId = sanitizeId(playerId, 64, 'p');
    return this.enqueueLiveWrite(async () => {
      const pRef = doc(db, 'liveRooms', pin, 'players', safeId);
      try {
        const pSnap = await getDoc(pRef);
        if (!pSnap.exists()) {
          // Peserta simulasi / lokal tidak selalu memiliki dokumen liveRooms; biarkan arsip workspace yang menyimpan
          return true;
        }
      } catch (readErr) {
        console.warn(`Gagal memeriksa dokumen peserta liveRooms/${pin}/players/${safeId}:`, readErr);
      }

      const batch = writeBatch(db);
      const authorized = await this.attachHostAuthUpdate(batch, pin);
      if (!authorized) return false;
      const updateData: Record<string, unknown> = {
        score: roundScore2(payload.score),
        correctCount: Math.max(0, Math.min(200, Math.floor(Number(payload.correctCount) || 0))),
        objCorrectCount: Math.max(0, Math.min(200, Math.floor(Number(payload.objCorrectCount) || 0))),
        isianOverrides: sanitizeIsianOverrides(payload.isianOverrides),
        updatedAt: serverTimestamp(),
      };
      if (payload.isianResponses && typeof payload.isianResponses === 'object') {
        updateData.isianResponses = sanitizeIsianResponses(payload.isianResponses);
      }
      if (typeof payload.submitted === 'boolean') {
        updateData.submitted = payload.submitted;
      }
      if (typeof payload.submittedAt === 'number' && payload.submittedAt > 0) {
        updateData.submittedAt = Math.max(0, Math.floor(payload.submittedAt));
      }
      if (typeof payload.answeredCount === 'number' && payload.answeredCount >= 0) {
        updateData.answeredCount = Math.max(0, Math.min(200, Math.floor(payload.answeredCount)));
      }
      batch.update(pRef, updateData);
      try {
        await batch.commit();
        return true;
      } catch (error) {
        console.warn(`Gagal memperbarui koreksi isian liveRooms/${pin}/players/${safeId}:`, error);
        return false;
      }
    });
  }

  async hostKickPlayerDoc(pin: string, playerId: string): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(playerId, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;

    await this.enqueueLiveWrite(async () => {
      const batch = writeBatch(db);
      const authorized = await this.attachHostAuthUpdate(batch, pin);
      if (!authorized) return;
      batch.delete(doc(db, 'liveRooms', pin, 'players', safeId));
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, pPath);
      }
    });
  }

  async playerLookupRoom(pin: string, playerId?: string): Promise<LiveRoomStatePayload | null> {
    if (!PIN_CLEAN_REGEX.test(pin)) return null;
    const roomPath = `liveRooms/${pin}`;
    try {
      const snap = await withOfflineRetry(() => getDoc(doc(db, 'liveRooms', pin)));
      if (!snap.exists()) return null;
      const room = firestoreDocToLiveRoom(snap.data() as Record<string, unknown>);
      if (room.phase === 'CLOSED') return null;

      // Hemat kuota Firestore: hanya baca dokumen milik mahasiswa yang bersangkutan (1 read, bukan seluruh peserta)
      if (playerId && String(playerId).trim()) {
        try {
          const safePlayerId = sanitizeId(String(playerId), 64, 'p');
          const pSnap = await getDoc(doc(db, 'liveRooms', pin, 'players', safePlayerId));
          room.players = pSnap.exists()
            ? [firestoreDocToLivePlayer(pSnap.id, pSnap.data() as Record<string, unknown>, room.currentQIndex)]
            : [];
        } catch (playerErr) {
          console.warn('LiveRoom single player lookup fallback:', playerErr);
          room.players = [];
        }
      } else {
        room.players = [];
      }
      return room;
    } catch (error) {
      if (isTransientOfflineError(error)) {
        console.warn(`Lookup ${roomPath} gagal sementara (offline):`, extractReadableError(error));
        return null;
      }
      handleFirestoreError(error, OperationType.GET, roomPath);
    }
  }

  async playerJoinRoom(pin: string, player: LiveRoomPlayerPayload): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(player.id, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;
    const pRef = doc(db, 'liveRooms', pin, 'players', safeId);
    try {
      await withOfflineRetry(async () => {
        try {
          const existing = await getDoc(pRef);
          if (existing.exists()) {
            return;
          }
        } catch (readErr) {
          // Jika pembacaan awal terkendala cache/jaringan sementara, lanjutkan mencoba pendaftaran langsung
          if (!isTransientOfflineError(readErr)) {
            console.warn(`Pengecekan awal peserta ${pPath} dilewati:`, readErr);
          }
        }
        try {
          await setDoc(
            pRef,
            buildLivePlayerCreatePayload(pin, { ...player, isBot: false })
          );
        } catch (writeErr) {
          // Jika dokumen peserta sebenarnya sudah terdaftar di server (race/cache lama), anggap berhasil
          try {
            const serverSnap = await getDocFromServer(pRef);
            if (serverSnap.exists()) {
              return;
            }
          } catch {
            // Biarkan error asli dilempar ke penanganan di bawah
          }
          throw writeErr;
        }
      });
    } catch (error) {
      if (isTransientOfflineError(error)) {
        throw new Error(extractReadableError(error));
      }
      handleFirestoreError(error, OperationType.CREATE, pPath);
    }
  }

  async hostPublishRoomQuestions(
    pin: string,
    questions: LiveRoomQuestionPayload[]
  ): Promise<boolean> {
    if (!PIN_CLEAN_REGEX.test(pin)) return false;
    const safeList = Array.isArray(questions) ? questions.slice(0, 200) : [];

    return this.enqueueLiveWrite(async () => {
      const colPath = `liveRooms/${pin}/questions`;
      const CHUNK_SIZE = 25;
      try {
        return await withOfflineRetry(async () => {
          // Bersihkan dokumen soal lama pada PIN yang sama jika sesi diulang (dalam batch kecil)
          const existingSnap = await getDocs(
            query(collection(db, 'liveRooms', pin, 'questions'), where('pin', '==', pin))
          );
          if (!existingSnap.empty) {
            const existingDocs = existingSnap.docs;
            for (let i = 0; i < existingDocs.length; i += CHUNK_SIZE) {
              const delBatch = writeBatch(db);
              const delAuth = await this.attachHostAuthUpdate(delBatch, pin);
              if (!delAuth) return false;
              existingDocs.slice(i, i + CHUNK_SIZE).forEach((d) => delBatch.delete(d.ref));
              await delBatch.commit();
            }
          }

          if (safeList.length === 0) return true;

          for (let start = 0; start < safeList.length; start += CHUNK_SIZE) {
            const slice = safeList.slice(start, start + CHUNK_SIZE);
            const batch = writeBatch(db);
            const authorized = await this.attachHostAuthUpdate(batch, pin);
            if (!authorized) return false;

            slice.forEach((item, offset) => {
              const idx = start + offset;
              const qId = `q_${idx}`;
              const rawWords = Array.isArray(item.correctOrder)
                ? item.correctOrder
                : Array.isArray(item.words)
                  ? item.words
                  : [];
              const qType: QuestionType =
                item.type === 'tf' || item.type === 'arrange' || item.type === 'isian' || item.type === 'mcq'
                  ? item.type
                  : rawWords.length >= 2
                    ? 'arrange'
                    : Array.isArray(item.options) && item.options.length === 2
                      ? 'tf'
                      : 'mcq';

              const options = Array.isArray(item.options)
                ? item.options.map((o) => clampString(o, 200, '')).filter(Boolean).slice(0, 4)
                : [];
              const words = rawWords.map((w) => clampString(w, 80, '')).filter(Boolean).slice(0, 12);
              const shuffledWords = Array.isArray(item.shuffledWords)
                ? item.shuffledWords.map((w) => clampString(w, 80, '')).filter(Boolean).slice(0, 12)
                : [];
              const parsedCorrect = Math.floor(Number(item.correct ?? 0));
              const correct = parsedCorrect >= 0 && parsedCorrect <= 3 ? parsedCorrect : 0;

              const qRef = doc(db, 'liveRooms', pin, 'questions', qId);
              batch.set(qRef, {
                id: qId,
                pin,
                orderIndex: idx,
                type: qType,
                question: clampString(item.q, 500, `Soal #${idx + 1}`),
                arabic: clampString(item.arabic ?? '', 500, ''),
                options,
                correct,
                words,
                shuffledWords,
                explanation: clampString(item.explanation ?? '', 1000, ''),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            });

            await batch.commit();
          }
          return true;
        });
      } catch (error) {
        if (isTransientOfflineError(error)) {
          console.warn(`Publish soal ${colPath} tertunda (offline):`, extractReadableError(error));
          return false;
        }
        handleFirestoreError(error, OperationType.WRITE, colPath);
      }
    });
  }

  async playerFetchRoomQuestions(pin: string): Promise<LiveRoomQuestionPayload[]> {
    if (!PIN_CLEAN_REGEX.test(pin)) return [];
    const colPath = `liveRooms/${pin}/questions`;
    try {
      const snap = await withOfflineRetry(() =>
        getDocs(query(collection(db, 'liveRooms', pin, 'questions'), where('pin', '==', pin)))
      );
      const rows = snap.docs
        .map((d) => {
          const data = d.data() as Record<string, unknown>;
          const qType = (
            data.type === 'tf' || data.type === 'arrange' || data.type === 'isian' ? data.type : 'mcq'
          ) as QuestionType;
          const wordsList = Array.isArray(data.words) ? data.words.map(String) : [];
          const orderIndex = typeof data.orderIndex === 'number' ? data.orderIndex : 0;
          return {
            orderIndex,
            payload: {
              canonicalIndex: orderIndex,
              type: qType,
              q: typeof data.question === 'string' ? data.question : '',
              arabic: typeof data.arabic === 'string' ? data.arabic : '',
              options: Array.isArray(data.options) ? data.options.map(String) : [],
              correct: typeof data.correct === 'number' ? data.correct : 0,
              words: wordsList,
              correctOrder: wordsList,
              shuffledWords: Array.isArray(data.shuffledWords) ? data.shuffledWords.map(String) : [],
              explanation: typeof data.explanation === 'string' ? data.explanation : '',
            } as LiveRoomQuestionPayload,
          };
        })
        .sort((a, b) => a.orderIndex - b.orderIndex);
      return rows.map((r) => r.payload);
    } catch (error) {
      if (isTransientOfflineError(error)) {
        console.warn(`Ambil soal ${colPath} tertunda (offline):`, extractReadableError(error));
        return [];
      }
      handleFirestoreError(error, OperationType.LIST, colPath);
    }
  }

  async playerUpdateProgress(
    pin: string,
    playerId: string,
    answeredCount: number,
    draftState?: {
      draftAnswers?: Record<string, unknown>;
      draftArrange?: Record<string, unknown>;
      draftActiveQ?: number;
    }
  ): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(playerId, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;
    const updatePayload: Record<string, unknown> = {
      answeredCount: Math.max(0, Math.min(200, Math.floor(Number(answeredCount) || 0))),
      locked: false,
      lockedAt: 0,
      lockReason: '',
      updatedAt: serverTimestamp(),
    };
    if (draftState && typeof draftState === 'object') {
      if (draftState.draftAnswers && typeof draftState.draftAnswers === 'object') {
        updatePayload.draftAnswers = sanitizeDraftAnswers(draftState.draftAnswers);
      }
      if (draftState.draftArrange && typeof draftState.draftArrange === 'object') {
        updatePayload.draftArrange = sanitizeDraftArrange(draftState.draftArrange);
      }
      if (typeof draftState.draftActiveQ === 'number' && Number.isFinite(draftState.draftActiveQ)) {
        updatePayload.draftActiveQ = Math.max(0, Math.min(200, Math.floor(draftState.draftActiveQ)));
      }
    }
    try {
      await updateDoc(doc(db, 'liveRooms', pin, 'players', safeId), updatePayload);
    } catch (error) {
      console.warn('LiveRoom progress update warning:', pPath, error);
    }
  }

  async playerSubmitExam(
    pin: string,
    playerId: string,
    summary: {
      answeredCount: number;
      correctCount: number;
      objCorrectCount?: number;
      score: number;
      answerTimeLeft: number;
      submittedAt: number;
      isianResponses?: Record<string, IsianResponseItem>;
    }
  ): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(playerId, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;
    const submitDoc: Record<string, unknown> = {
      answeredCount: Math.max(0, Math.min(200, Math.floor(Number(summary.answeredCount) || 0))),
      submitted: true,
      submittedAt: Math.max(0, Math.floor(Number(summary.submittedAt) || Date.now())),
      correctCount: Math.max(0, Math.min(200, Math.floor(Number(summary.correctCount) || 0))),
      score: roundScore2(summary.score),
      answerTimeLeft: Math.max(0, Math.min(10800, Math.floor(Number(summary.answerTimeLeft) || 0))),
      locked: false,
      lockedAt: 0,
      lockReason: '',
      updatedAt: serverTimestamp(),
    };
    if (typeof summary.objCorrectCount === 'number') {
      submitDoc.objCorrectCount = Math.max(0, Math.min(200, Math.floor(summary.objCorrectCount)));
    }
    if (summary.isianResponses && typeof summary.isianResponses === 'object') {
      submitDoc.isianResponses = sanitizeIsianResponses(summary.isianResponses);
    }
    try {
      await withOfflineRetry(() =>
        updateDoc(doc(db, 'liveRooms', pin, 'players', safeId), submitDoc)
      );
    } catch (error) {
      if (isTransientOfflineError(error)) {
        console.warn(`Submit ujian ${pPath} tertunda (offline):`, extractReadableError(error));
        return;
      }
      handleFirestoreError(error, OperationType.UPDATE, pPath);
    }
  }

  async playerCheckRoomLock(
    pin: string,
    playerId: string
  ): Promise<{ locked: boolean; lockReason: string; lockedAt: number; exists: boolean } | null> {
    if (!PIN_CLEAN_REGEX.test(pin)) return null;
    const safeId = sanitizeId(playerId, 64, 'p');
    try {
      const pSnap = await getDoc(doc(db, 'liveRooms', pin, 'players', safeId));
      if (!pSnap.exists()) {
        return { locked: false, lockReason: '', lockedAt: 0, exists: false };
      }
      const pData = pSnap.data() as Record<string, unknown>;
      return {
        locked: pData.locked === true,
        lockReason: typeof pData.lockReason === 'string' ? pData.lockReason : '',
        lockedAt: typeof pData.lockedAt === 'number' ? pData.lockedAt : 0,
        exists: true,
      };
    } catch {
      return null;
    }
  }

  async playerReportMinimizeViolation(
    _pin: string,
    _playerId: string,
    _rawNim: string,
    _reason = 'Terlogout sementara dari layar ujian CBT.',
    _lockedAtMs?: number
  ): Promise<{
    ok: boolean;
    playerLocked: boolean;
    studentLocked: boolean;
    roomClosedOrEnded?: boolean;
    alreadyUnlocked?: boolean;
    error?: string;
  }> {
    // Peraturan terbaru: jangan mengunci akun atau mereset jawaban saat terlogout/minimize
    return {
      ok: true,
      playerLocked: false,
      studentLocked: false,
    };
  }

  async hostUnlockPlayerAccount(
    pin: string,
    playerId: string,
    rawNim: string
  ): Promise<{
    ok: boolean;
    playerUnlocked: boolean;
    studentUnlocked: boolean;
    studentStillLocked: boolean;
    needsGoogleAuth: boolean;
    error?: string;
  }> {
    let cleanNim = normalizeNim(rawNim);
    let playerUnlocked = false;
    let studentUnlocked = false;
    let lastError = '';

    const normalizedPin = PIN_CLEAN_REGEX.test(pin) ? pin : '';
    const derivedPid =
      playerId || (NIM_VALID_REGEX.test(cleanNim) ? `nim_${cleanNim.toLowerCase()}` : '');

    // 1. Cek dokumen students/{nim} terlebih dahulu agar kita juga tahu lockedPin aslinya
    let sRef = NIM_VALID_REGEX.test(cleanNim) ? doc(db, 'students', cleanNim) : null;
    let sExists = false;
    let sLocked = false;
    let sLockedPin = '';
    if (sRef) {
      try {
        const sSnap = await getDoc(sRef);
        if (sSnap.exists()) {
          sExists = true;
          const sData = sSnap.data() as Record<string, unknown>;
          sLocked = sData.locked === true;
          sLockedPin = typeof sData.lockedPin === 'string' && PIN_CLEAN_REGEX.test(sData.lockedPin)
            ? sData.lockedPin
            : '';
        }
      } catch (err) {
        console.warn('Gagal memeriksa dokumen mahasiswa saat unlock:', err);
      }
    }

    const effectivePin = normalizedPin || sLockedPin;
    const hasValidPin = PIN_CLEAN_REGEX.test(effectivePin) && Boolean(derivedPid);
    const safeId = hasValidPin ? sanitizeId(derivedPid, 64, 'p') : '';
    const pRef = hasValidPin ? doc(db, 'liveRooms', effectivePin, 'players', safeId) : null;

    let pExists = false;
    if (pRef) {
      try {
        const pSnap = await getDoc(pRef);
        if (pSnap.exists()) {
          pExists = true;
          const pData = pSnap.data() as Record<string, unknown>;
          if (!cleanNim && typeof pData.nim === 'string') {
            cleanNim = normalizeNim(pData.nim);
            if (!sRef && NIM_VALID_REGEX.test(cleanNim)) {
              sRef = doc(db, 'students', cleanNim);
              try {
                const sSnap2 = await getDoc(sRef);
                if (sSnap2.exists()) {
                  sExists = true;
                  const sData2 = sSnap2.data() as Record<string, unknown>;
                  sLocked = sData2.locked === true;
                  sLockedPin =
                    typeof sData2.lockedPin === 'string' && PIN_CLEAN_REGEX.test(sData2.lockedPin)
                      ? sData2.lockedPin
                      : '';
                }
              } catch {}
            }
          }
        }
      } catch (err) {
        console.warn('Gagal memeriksa dokumen peserta liveRooms saat unlock:', err);
      }
    }

    const playerResetPayload = {
      locked: false,
      lockedAt: 0,
      lockReason: '',
      updatedAt: serverTimestamp(),
    };

    const studentUnlockPayload = {
      locked: false,
      lockedAt: 0,
      lockReason: '',
      lockedPin: '',
      updatedAt: serverTimestamp(),
    };

    if (pRef && pExists && effectivePin) {
      await this.enqueueLiveWrite(async () => {
        const canUnlockStudentInSameBatch =
          Boolean(sRef && sExists && sLocked) &&
          (sLockedPin === effectivePin || Boolean(auth.currentUser && auth.currentUser.emailVerified));

        const tryCommit = async (includeStudent: boolean): Promise<boolean> => {
          const batch = writeBatch(db);
          const authorized = await this.attachHostAuthUpdate(batch, effectivePin);
          if (!authorized) return false;
          batch.update(pRef, playerResetPayload);
          if (includeStudent && sRef) {
            batch.update(sRef, studentUnlockPayload);
          }
          await batch.commit();
          return true;
        };

        try {
          const ok = await tryCommit(canUnlockStudentInSameBatch);
          if (ok) {
            playerUnlocked = true;
            if (canUnlockStudentInSameBatch) {
              studentUnlocked = true;
            }
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          console.warn('Gagal batch unlock liveRooms + students:', error);
          if (canUnlockStudentInSameBatch) {
            try {
              const fallbackOk = await tryCommit(false);
              if (fallbackOk) playerUnlocked = true;
            } catch (fallbackErr) {
              lastError = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
              console.warn('Fallback unlock peserta liveRooms gagal:', fallbackErr);
            }
          }
        }
      });
    }

    if (sRef && sExists && sLocked && !studentUnlocked) {
      // 1. Jika memiliki secret host untuk lockedPin tersebut, buka kunci secara kriptografis tanpa perlu Google Admin
      if (PIN_CLEAN_REGEX.test(sLockedPin) && this.liveRoomHostSecrets.has(sLockedPin)) {
        await this.enqueueLiveWrite(async () => {
          try {
            const batch = writeBatch(db);
            const authorized = await this.attachHostAuthUpdate(batch, sLockedPin);
            if (!authorized) return;
            batch.update(sRef!, studentUnlockPayload);
            await batch.commit();
            studentUnlocked = true;
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            console.warn('Gagal membuka kunci dokumen students via host secret:', error);
          }
        });
      }

      // 2. Fallback Google Admin (jika dosen terhubung ke akun Google Firebase)
      if (!studentUnlocked && auth.currentUser) {
        try {
          await updateDoc(sRef, studentUnlockPayload);
          studentUnlocked = true;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          console.warn('Gagal membuka kunci akun mahasiswa di Firestore:', error);
        }
      }
    }

    const studentStillLocked = Boolean(sExists && sLocked && !studentUnlocked);
    const needsGoogleAuth = Boolean(studentStillLocked && !auth.currentUser);
    const ok = !studentStillLocked && (playerUnlocked || studentUnlocked || (!pExists && !sLocked));

    return {
      ok,
      playerUnlocked,
      studentUnlocked,
      studentStillLocked,
      needsGoogleAuth,
      error: lastError || undefined,
    };
  }

  async hostLockStudentInCloud(
    rawNim: string,
    pin: string,
    reason = 'Terdeteksi minimize atau keluar dari layar ujian CBT.'
  ): Promise<boolean> {
    if (!auth.currentUser) return false;
    const cleanNim = normalizeNim(rawNim);
    if (!NIM_VALID_REGEX.test(cleanNim)) return false;
    const sRef = doc(db, 'students', cleanNim);
    try {
      const sSnap = await getDoc(sRef);
      if (!sSnap.exists()) return false;
      const sData = sSnap.data() as Record<string, unknown>;
      const prevViol = typeof sData.violationCount === 'number' ? sData.violationCount : 0;
      await updateDoc(sRef, {
        locked: true,
        lockedAt: Date.now(),
        lockReason: clampString(reason, 200, 'Terdeteksi minimize atau keluar dari layar ujian CBT.'),
        violationCount: Math.min(100, sData.locked === true ? prevViol : prevViol + 1),
        lockedPin: PIN_CLEAN_REGEX.test(pin) ? pin : '',
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (error) {
      console.warn('Gagal menyinkronkan kunci mahasiswa oleh Dosen ke Firestore:', error);
      return false;
    }
  }

  async hostClearViolationHistoryInCloud(
    rawNims: string[] = [],
    activePins: string[] = []
  ): Promise<{ studentsCleared: number; playersCleared: number }> {
    let studentsCleared = 0;
    let playersCleared = 0;
    const targetNimSet = new Set(
      rawNims
        .map((n) => normalizeNim(n))
        .filter((n) => NIM_VALID_REGEX.test(n))
    );

    // 1. Bersihkan violationCount pada koleksi students/{nim} (khusus Admin Google terautentikasi)
    if (auth.currentUser) {
      try {
        const nimsToReset: string[] = [];
        if (targetNimSet.size > 0) {
          for (const nim of targetNimSet) {
            const snap = await getDoc(doc(db, 'students', nim));
            if (snap.exists()) {
              const d = snap.data() as Record<string, unknown>;
              if (typeof d.violationCount === 'number' && d.violationCount > 0) {
                nimsToReset.push(nim);
              }
            }
          }
        } else {
          const snap = await getDocs(collection(db, 'students'));
          snap.docs.forEach((docSnap) => {
            const d = docSnap.data() as Record<string, unknown>;
            if (typeof d.violationCount === 'number' && d.violationCount > 0) {
              nimsToReset.push(docSnap.id);
            }
          });
        }

        const CHUNK = 400;
        for (let i = 0; i < nimsToReset.length; i += CHUNK) {
          const slice = nimsToReset.slice(i, i + CHUNK);
          const batch = writeBatch(db);
          for (const nim of slice) {
            batch.update(doc(db, 'students', nim), {
              violationCount: 0,
              updatedAt: serverTimestamp(),
            });
          }
          await batch.commit();
          studentsCleared += slice.length;
        }
      } catch (error) {
        console.warn('Gagal menghapus riwayat pelanggaran students di Firestore:', error);
      }
    }

    // 2. Bersihkan violationCount pada liveRooms/{pin}/players/{playerId} untuk ruang ujian aktif milik Host
    const validPins = Array.from(new Set(activePins.filter((p) => PIN_CLEAN_REGEX.test(p))));
    for (const pin of validPins) {
      await this.enqueueLiveWrite(async () => {
        try {
          const playersSnap = await getDocs(
            query(collection(db, 'liveRooms', pin, 'players'), where('pin', '==', pin))
          );
          const toReset = playersSnap.docs.filter((docSnap) => {
            const d = docSnap.data() as Record<string, unknown>;
            if (!(typeof d.violationCount === 'number' && d.violationCount > 0)) return false;
            if (targetNimSet.size === 0) return true;
            const pNim = normalizeNim(typeof d.nim === 'string' ? d.nim : '');
            const idNim = docSnap.id.startsWith('nim_') ? normalizeNim(docSnap.id.slice(4)) : '';
            return (pNim && targetNimSet.has(pNim)) || (idNim && targetNimSet.has(idNim));
          });
          if (toReset.length === 0) return;

          const CHUNK = 350;
          for (let i = 0; i < toReset.length; i += CHUNK) {
            const slice = toReset.slice(i, i + CHUNK);
            const batch = writeBatch(db);
            const authorized = await this.attachHostAuthUpdate(batch, pin);
            if (!authorized) break;
            for (const docSnap of slice) {
              batch.update(docSnap.ref, {
                violationCount: 0,
                updatedAt: serverTimestamp(),
              });
            }
            await batch.commit();
            playersCleared += slice.length;
          }
        } catch (error) {
          console.warn(`Gagal menghapus riwayat pelanggaran peserta ruang ${pin} di Firestore:`, error);
        }
      });
    }

    return { studentsCleared, playersCleared };
  }

  async playerSubmitAnswer(
    pin: string,
    playerId: string,
    qIndex: number,
    answerPayload: number | string[]
  ): Promise<void> {
    if (!PIN_CLEAN_REGEX.test(pin)) return;
    const safeId = sanitizeId(playerId, 64, 'p');
    const pPath = `liveRooms/${pin}/players/${safeId}`;

    const answerOption =
      typeof answerPayload === 'number' && answerPayload >= 0 && answerPayload <= 3
        ? answerPayload
        : -1;
    const answerWords = Array.isArray(answerPayload)
      ? answerPayload.map((w) => clampString(w, 80, '')).filter(Boolean).slice(0, 12)
      : [];

    try {
      await updateDoc(doc(db, 'liveRooms', pin, 'players', safeId), {
        answeredQIndex: Math.max(0, Math.min(200, Math.floor(Number(qIndex) || 0))),
        answerOption,
        answerWords,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, pPath);
    }
  }

  playerSubscribeRoom(
    pin: string,
    onRoomChanged: (room: LiveRoomStatePayload) => void,
    onPlayersChanged: (players: LiveRoomPlayerPayload[]) => void,
    onClosed: (reason: string) => void,
    playerId?: string
  ): void {
    this.stopStudentLiveRoomListeners();
    if (!PIN_CLEAN_REGEX.test(pin)) return;

    let latestQIndex = 0;

    const roomUnsub = onSnapshot(
      doc(db, 'liveRooms', pin),
      (snap) => {
        if (!snap.exists()) {
          onClosed('Sesi ujian CBT telah ditutup oleh Dosen/Pengawas.');
          return;
        }
        const room = firestoreDocToLiveRoom(snap.data() as Record<string, unknown>);
        latestQIndex = room.currentQIndex;
        if (room.phase === 'CLOSED') {
          onClosed(room.closeReason || 'Dosen/Pengawas telah menutup sesi ujian CBT.');
          return;
        }
        onRoomChanged(room);
      },
      (error) => {
        console.error('LiveRoom student room listener error:', error);
      }
    );

    // Hemat kuota real-time ~99%: mahasiswa hanya menyimak dokumen dirinya sendiri (1 doc, bukan seluruh peserta kelas)
    if (playerId && String(playerId).trim()) {
      const safePlayerId = sanitizeId(String(playerId), 64, 'p');
      const selfUnsub = onSnapshot(
        doc(db, 'liveRooms', pin, 'players', safePlayerId),
        (snap) => {
          if (!snap.exists()) {
            onPlayersChanged([]);
            return;
          }
          onPlayersChanged([
            firestoreDocToLivePlayer(snap.id, snap.data() as Record<string, unknown>, latestQIndex),
          ]);
        },
        (error) => {
          console.error('LiveRoom student self listener error:', error);
        }
      );
      this.studentLiveUnsubs.push(roomUnsub, selfUnsub);
      return;
    }

    const playersQuery = query(
      collection(db, 'liveRooms', pin, 'players'),
      where('pin', '==', pin),
      limit(200)
    );
    const playersUnsub = onSnapshot(
      playersQuery,
      (snap) => {
        const list = snap.docs.map((d) =>
          firestoreDocToLivePlayer(d.id, d.data() as Record<string, unknown>, latestQIndex)
        );
        onPlayersChanged(list);
      },
      (error) => {
        console.error('LiveRoom student players listener error:', error);
      }
    );

    this.studentLiveUnsubs.push(roomUnsub, playersUnsub);
  }

  // =========================================================================
  // DATA MAHASISWA (NIM ROSTER) + EXCEL (.XLSX / .XLS / .CSV) PARSER & TEMPLATE
  // =========================================================================

  private studentUnsub: Unsubscribe | null = null;

  stopStudentListener(): void {
    if (this.studentUnsub) {
      try {
        this.studentUnsub();
      } catch {
        // Ignore
      }
      this.studentUnsub = null;
    }
  }

  async lookupStudentByNim(rawNim: string): Promise<StudentRosterRecord | null> {
    const nim = normalizeNim(rawNim);
    if (!NIM_VALID_REGEX.test(nim)) return null;
    const pathStr = `students/${nim}`;
    try {
      const snap = await getDoc(doc(db, 'students', nim));
      if (!snap.exists()) return null;
      const data = snap.data() as Record<string, unknown>;
      return {
        nim: typeof data.nim === 'string' ? data.nim : nim,
        name: typeof data.name === 'string' ? data.name : '',
        className: typeof data.className === 'string' ? data.className : '',
        locked: Boolean(data.locked),
        lockedAt: typeof data.lockedAt === 'number' ? data.lockedAt : 0,
        lockReason: typeof data.lockReason === 'string' ? data.lockReason : '',
        violationCount: typeof data.violationCount === 'number' ? data.violationCount : 0,
        lockedPin: typeof data.lockedPin === 'string' ? data.lockedPin : '',
      };
    } catch (error) {
      console.warn('Firestore NIM lookup warning:', pathStr, error);
      return null;
    }
  }

  getReadableError(err: unknown): string {
    return extractReadableError(err);
  }

  async listStudentsFromCloud(): Promise<StudentRosterRecord[] | null> {
    const user = auth.currentUser;
    if (!user) return null;
    const pathStr = 'students';
    try {
      const snap = await getDocs(collection(db, 'students'));
      return snap.docs
        .map((d) => {
          const data = d.data() as Record<string, unknown>;
          return {
            nim: typeof data.nim === 'string' ? data.nim : d.id,
            name: typeof data.name === 'string' ? data.name : '',
            className: typeof data.className === 'string' ? data.className : '',
            locked: Boolean(data.locked),
            lockedAt: typeof data.lockedAt === 'number' ? data.lockedAt : 0,
            lockReason: typeof data.lockReason === 'string' ? data.lockReason : '',
            violationCount: typeof data.violationCount === 'number' ? data.violationCount : 0,
            lockedPin: typeof data.lockedPin === 'string' ? data.lockedPin : '',
          };
        })
        .sort((a, b) => a.nim.localeCompare(b.nim));
    } catch (error) {
      try {
        const ownedQ = query(collection(db, 'students'), where('ownerId', '==', sanitizeId(user.uid, 128, 'admin')));
        const snap = await getDocs(ownedQ);
        return snap.docs
          .map((d) => {
            const data = d.data() as Record<string, unknown>;
            return {
              nim: typeof data.nim === 'string' ? data.nim : d.id,
              name: typeof data.name === 'string' ? data.name : '',
              className: typeof data.className === 'string' ? data.className : '',
              locked: Boolean(data.locked),
              lockedAt: typeof data.lockedAt === 'number' ? data.lockedAt : 0,
              lockReason: typeof data.lockReason === 'string' ? data.lockReason : '',
              violationCount: typeof data.violationCount === 'number' ? data.violationCount : 0,
              lockedPin: typeof data.lockedPin === 'string' ? data.lockedPin : '',
            };
          })
          .sort((a, b) => a.nim.localeCompare(b.nim));
      } catch (fallbackErr) {
        console.warn('Firestore list students warning:', pathStr, error, fallbackErr);
        return null;
      }
    }
  }

  subscribeStudentsFromCloud(
    onChanged: (students: StudentRosterRecord[]) => void,
    onError?: (message: string) => void
  ): void {
    this.stopStudentListener();
    const user = auth.currentUser;
    if (!user) return;
    const colRef = collection(db, 'students');
    this.studentUnsub = onSnapshot(
      colRef,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data() as Record<string, unknown>;
            return {
              nim: typeof data.nim === 'string' ? data.nim : d.id,
              name: typeof data.name === 'string' ? data.name : '',
              className: typeof data.className === 'string' ? data.className : '',
              locked: Boolean(data.locked),
              lockedAt: typeof data.lockedAt === 'number' ? data.lockedAt : 0,
              lockReason: typeof data.lockReason === 'string' ? data.lockReason : '',
              violationCount: typeof data.violationCount === 'number' ? data.violationCount : 0,
              lockedPin: typeof data.lockedPin === 'string' ? data.lockedPin : '',
            };
          })
          .sort((a, b) => a.nim.localeCompare(b.nim));
        onChanged(list);
      },
      (error) => {
        console.warn('Firestore students listener warning:', error);
        if (onError) onError(extractReadableError(error));
      }
    );
  }

  async upsertStudentInCloud(record: StudentRosterRecord): Promise<boolean> {
    const user = auth.currentUser;
    if (!user) return false;
    const nim = normalizeNim(record.nim);
    const name = clampString(record.name, 80, '');
    const className = clampString(record.className ?? '', 60, '');
    if (!NIM_VALID_REGEX.test(nim) || !name) return false;

    const docRef = doc(db, 'students', nim);
    const pathStr = `students/${nim}`;
    try {
      const existingSnap = await getDoc(docRef);
      if (existingSnap.exists()) {
        await updateDoc(docRef, {
          name,
          className,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(docRef, {
          nim,
          name,
          className,
          locked: false,
          lockedAt: 0,
          lockReason: '',
          violationCount: 0,
          lockedPin: '',
          ownerId: sanitizeId(user.uid, 128, 'admin'),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, pathStr);
    }
  }

  async bulkUpsertStudentsInCloud(
    records: StudentRosterRecord[]
  ): Promise<{ saved: number; created: number; updated: number }> {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Akun Google Firebase belum terhubung.');
    }

    const dedupMap = new Map<string, { nim: string; name: string; className: string }>();
    for (const r of records) {
      const nim = normalizeNim(r.nim);
      const name = clampString(r.name, 80, '');
      const className = clampString(r.className ?? '', 60, '');
      if (NIM_VALID_REGEX.test(nim) && name.length > 0) {
        dedupMap.set(nim, { nim, name, className });
      }
    }
    const valid = Array.from(dedupMap.values());
    if (valid.length === 0) {
      return { saved: 0, created: 0, updated: 0 };
    }

    const ownerId = sanitizeId(user.uid, 128, 'admin');
    const existingSet = new Set<string>();
    try {
      const snap = await getDocs(collection(db, 'students'));
      snap.docs.forEach((d) => existingSet.add(d.id));
    } catch (error) {
      try {
        const ownedSnap = await getDocs(
          query(collection(db, 'students'), where('ownerId', '==', ownerId))
        );
        ownedSnap.docs.forEach((d) => existingSet.add(d.id));
      } catch {
        handleFirestoreError(error, OperationType.LIST, 'students');
      }
    }

    let created = 0;
    let updated = 0;
    const CHUNK = 400;
    for (let i = 0; i < valid.length; i += CHUNK) {
      const slice = valid.slice(i, i + CHUNK);
      const batch = writeBatch(db);
      for (const item of slice) {
        const ref = doc(db, 'students', item.nim);
        if (existingSet.has(item.nim)) {
          batch.update(ref, {
            name: item.name,
            className: item.className,
            updatedAt: serverTimestamp(),
          });
          updated++;
        } else {
          batch.set(ref, {
            nim: item.nim,
            name: item.name,
            className: item.className,
            locked: false,
            lockedAt: 0,
            lockReason: '',
            violationCount: 0,
            lockedPin: '',
            ownerId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          existingSet.add(item.nim);
          created++;
        }
      }
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, 'students');
      }
    }
    return { saved: created + updated, created, updated };
  }

  async deleteStudentInCloud(rawNim: string): Promise<boolean> {
    const user = auth.currentUser;
    if (!user) return false;
    const nim = normalizeNim(rawNim);
    if (!NIM_VALID_REGEX.test(nim)) return false;
    try {
      await deleteDoc(doc(db, 'students', nim));
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `students/${nim}`);
    }
  }

  async clearAllStudentsInCloud(): Promise<boolean> {
    const user = auth.currentUser;
    if (!user) return false;
    try {
      const snap = await getDocs(collection(db, 'students'));
      const docs = snap.docs;
      const CHUNK = 400;
      for (let i = 0; i < docs.length; i += CHUNK) {
        const batch = writeBatch(db);
        docs.slice(i, i + CHUNK).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'students');
    }
  }

  async parseStudentExcelFile(file: File): Promise<{
    students: StudentRosterRecord[];
    skipped: number;
    sheetName: string;
  }> {
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array' });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      throw new Error('File Excel kosong atau tidak memiliki lembar kerja (sheet).');
    }
    const sheet = workbook.Sheets[firstSheetName];
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('Tidak ada baris data yang ditemukan pada file Excel.');
    }

    // Deteksi otomatis baris header dan kolom NIM / Nama / Kelas
    let headerRowIdx = -1;
    let nimCol = -1;
    let nameCol = -1;
    let classCol = -1;

    const nimHeaders = ['nim', 'no induk', 'nomor induk', 'npm', 'nis', 'nisn', 'id mahasiswa', 'student id', 'id'];
    const nameHeaders = ['nama', 'nama lengkap', 'nama mahasiswa', 'mahasiswa', 'peserta', 'name', 'full name'];
    const classHeaders = ['kelas', 'prodi', 'jurusan', 'kelas / prodi', 'kelas/prodi', 'program studi', 'class', 'angkatan'];

    for (let r = 0; r < Math.min(rows.length, 10); r++) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const lowered = row.map((c) => String(c ?? '').trim().toLowerCase());
      const foundNim = lowered.findIndex((h) => nimHeaders.some((k) => h === k || h.includes('nim') || h.includes('npm')));
      const foundName = lowered.findIndex((h) => nameHeaders.some((k) => h === k || h.includes('nama')));
      const foundClass = lowered.findIndex((h) => classHeaders.some((k) => h === k || h.includes('kelas') || h.includes('prodi')));
      if (foundNim >= 0 || foundName >= 0) {
        headerRowIdx = r;
        nimCol = foundNim;
        nameCol = foundName;
        classCol = foundClass;
        break;
      }
    }

    // Fallback urutan kolom jika file tanpa header: [No?, NIM, Nama, Kelas] atau [NIM, Nama, Kelas]
    if (nimCol < 0 && nameCol < 0) {
      const sample = Array.isArray(rows[0]) ? rows[0] : [];
      const firstVal = String(sample[0] ?? '').trim();
      const secondVal = String(sample[1] ?? '').trim();
      const startsWithRowNum = /^\d{1,3}$/.test(firstVal) && /^[a-zA-Z0-9_-]{5,}$/.test(secondVal);
      nimCol = startsWithRowNum ? 1 : 0;
      nameCol = startsWithRowNum ? 2 : 1;
      classCol = startsWithRowNum ? 3 : 2;
    } else {
      if (nimCol < 0) nimCol = nameCol === 0 ? 1 : 0;
      if (nameCol < 0) nameCol = nimCol === 0 ? 1 : 0;
    }

    const startRow = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;
    const dedupMap = new Map<string, StudentRosterRecord>();
    let skipped = 0;

    for (let r = startRow; r < rows.length; r++) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const rawNim = row[nimCol];
      const rawName = row[nameCol];
      const rawClass = classCol >= 0 ? row[classCol] : '';

      const isCompletelyEmpty =
        String(rawNim ?? '').trim() === '' && String(rawName ?? '').trim() === '';
      if (isCompletelyEmpty) continue;

      const nim = normalizeNim(rawNim);
      const name = clampString(rawName, 80, '');
      const className = clampString(rawClass, 60, '');

      if (!NIM_VALID_REGEX.test(nim) || !name) {
        skipped++;
        continue;
      }
      dedupMap.set(nim, { nim, name, className });
    }

    return {
      students: Array.from(dedupMap.values()),
      skipped,
      sheetName: firstSheetName,
    };
  }

  downloadStudentExcelTemplate(): void {
    const sampleRows = [
      { NIM: '210101001', 'Nama Lengkap': 'Ahmad Fauzan', 'Kelas / Prodi': 'IAT-3A' },
      { NIM: '210101002', 'Nama Lengkap': 'Siti Aisyah', 'Kelas / Prodi': 'IAT-3A' },
      { NIM: '210101003', 'Nama Lengkap': 'Muhammad Rizki', 'Kelas / Prodi': 'PAI-3B' },
    ];
    const worksheet = XLSX.utils.json_to_sheet(sampleRows);
    worksheet['!cols'] = [{ wch: 18 }, { wch: 28 }, { wch: 18 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Data Mahasiswa');
    XLSX.writeFile(workbook, 'Template_Data_Mahasiswa_QuranCBT.xlsx');
  }

  downloadExamReportXlsx(params: {
    filename: string;
    sheetName?: string;
    headers: string[];
    rows: (string | number)[][];
    summaryRows?: (string | number)[][];
    textColIndices?: number[];
  }): void {
    const headers = Array.isArray(params.headers) ? params.headers : [];
    const dataRows = Array.isArray(params.rows) ? params.rows : [];
    const aoa: (string | number)[][] = [headers, ...dataRows];
    const worksheet = XLSX.utils.aoa_to_sheet(aoa);

    // Paksa kolom teks tertentu (misalnya NIM dan PIN) bertipe string agar nol di depan tidak hilang di Excel
    const textCols = new Set(Array.isArray(params.textColIndices) ? params.textColIndices : []);
    if (textCols.size > 0) {
      for (let r = 1; r < aoa.length; r++) {
        textCols.forEach((c) => {
          const addr = XLSX.utils.encode_cell({ r, c });
          const cell = worksheet[addr];
          if (cell && cell.v !== undefined && cell.v !== null) {
            cell.t = 's';
            cell.v = String(cell.v);
            cell.z = '@';
          }
        });
      }
    }

    // Hitung lebar kolom otomatis agar rapi saat dibuka di Microsoft Excel
    worksheet['!cols'] = headers.map((hdr, colIdx) => {
      let maxLen = String(hdr || '').length;
      for (let r = 0; r < dataRows.length; r++) {
        const val = dataRows[r] && dataRows[r][colIdx];
        const len = String(val ?? '').length;
        if (len > maxLen) maxLen = len;
      }
      return { wch: Math.max(10, Math.min(42, maxLen + 4)) };
    });

    const workbook = XLSX.utils.book_new();
    const cleanSheetName = String(params.sheetName || 'Rekap Nilai')
      .replace(/[\\/?*[\]:]/g, ' ')
      .trim()
      .slice(0, 31) || 'Rekap Nilai';
    XLSX.utils.book_append_sheet(workbook, worksheet, cleanSheetName);

    if (Array.isArray(params.summaryRows) && params.summaryRows.length > 0) {
      const summarySheet = XLSX.utils.aoa_to_sheet(params.summaryRows);
      summarySheet['!cols'] = [{ wch: 24 }, { wch: 48 }];
      XLSX.utils.book_append_sheet(workbook, summarySheet, 'Info Sesi');
    }

    const baseName = String(params.filename || 'laporan_nilai_cbt')
      .replace(/\.xlsx$/i, '')
      .replace(/[<>:"/\\|?*]+/g, '_')
      .trim() || 'laporan_nilai_cbt';
    XLSX.writeFile(workbook, `${baseName}.xlsx`);
  }

  // =========================================================================
  // Cross-Device Shared Host Workspace Sync (/hostWorkspaces/{workspaceId})
  // Ensures identical PINs, sessions, packs, questions, and students across
  // all devices logged into the same lecturer account (even without Google Auth)
  // =========================================================================

  setHostWorkspaceCredentials(
    workspaceId: string,
    workspaceKey: string,
    ownerLabel = 'admin'
  ): boolean {
    const cleanId = String(workspaceId || '').trim();
    const cleanKey = String(workspaceKey || '').trim();
    if (
      !QuranCbtFirebaseBridge.WORKSPACE_ID_REGEX.test(cleanId) ||
      cleanKey.length < 32 ||
      cleanKey.length > 64
    ) {
      return false;
    }
    if (this.hostWorkspaceId !== cleanId) {
      this.hostWorkspaceInitialized = false;
      this.hostWorkspaceRevision = 0;
    }
    this.hostWorkspaceId = cleanId;
    this.hostWorkspaceKey = cleanKey;
    this.hostWorkspaceOwnerLabel = clampString(ownerLabel, 80, 'admin');
    return true;
  }

  hasHostWorkspace(): boolean {
    return (
      QuranCbtFirebaseBridge.WORKSPACE_ID_REGEX.test(this.hostWorkspaceId) &&
      this.hostWorkspaceKey.length >= 32
    );
  }

  stopHostWorkspaceListeners(): void {
    for (const unsub of this.hostWorkspaceUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    this.hostWorkspaceUnsubs = [];
  }

  clearHostWorkspaceCredentials(): void {
    this.stopHostWorkspaceListeners();
    this.hostWorkspaceId = '';
    this.hostWorkspaceKey = '';
    this.hostWorkspaceOwnerLabel = 'admin';
    this.hostWorkspaceInitialized = false;
    this.hostWorkspaceRevision = 0;
  }

  private enqueueWorkspaceWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.workspaceWriteQueue.then(task, task);
    this.workspaceWriteQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async ensureHostWorkspaceInitialized(): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    if (this.hostWorkspaceInitialized) return true;

    const wsId = this.hostWorkspaceId;
    const wsRef = doc(db, 'hostWorkspaces', wsId);
    const authRef = doc(db, 'hostWorkspaces', wsId, 'auth', 'secret');
    try {
      const snap = await getDoc(wsRef);
      if (snap.exists()) {
        const data = snap.data() as Record<string, unknown>;
        this.hostWorkspaceRevision = typeof data.revision === 'number' ? data.revision : 0;
        this.hostWorkspaceInitialized = true;
        return true;
      }

      const nonce = generateRandomToken(20);
      const proof = await sha256HexUpper(`${nonce}:${this.hostWorkspaceKey}`);
      const batch = writeBatch(db);
      batch.set(wsRef, {
        id: wsId,
        ownerLabel: clampString(this.hostWorkspaceOwnerLabel, 80, 'admin'),
        activeSessionId: '',
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(authRef, {
        workspaceId: wsId,
        workspaceKey: this.hostWorkspaceKey,
        nonce,
        proof,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      this.hostWorkspaceRevision = 1;
      this.hostWorkspaceInitialized = true;
      return true;
    } catch (error) {
      console.warn('Gagal menginisialisasi HostWorkspace di Cloud Firestore:', error);
      return false;
    }
  }

  private async attachWorkspaceAuthUpdate(
    batch: ReturnType<typeof writeBatch>
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const ready = await this.ensureHostWorkspaceInitialized();
    if (!ready) return false;
    const wsId = this.hostWorkspaceId;
    const nonce = generateRandomToken(20);
    const proof = await sha256HexUpper(`${nonce}:${this.hostWorkspaceKey}`);
    batch.update(doc(db, 'hostWorkspaces', wsId, 'auth', 'secret'), {
      nonce,
      proof,
      updatedAt: serverTimestamp(),
    });
    return true;
  }

  private buildWorkspaceSessionPayload(
    wsId: string,
    sess: {
      id: string;
      label: string;
      createdAt?: number;
      room: {
        pin: string;
        packId?: string;
        timePerQuestion?: number;
        objPoints?: number;
        isianPoints?: number;
        phase?: string;
        currentQIndex?: number;
        questionStartTime?: number;
        timeLeft?: number;
      };
    },
    isCreate: boolean
  ) {
    const r = sess.room || ({} as any);
    const safePhase: 'LOBBY' | 'QUESTION' | 'LEADERBOARD' | 'FINAL' | 'CLOSED' =
      r.phase === 'QUESTION' ||
      r.phase === 'LEADERBOARD' ||
      r.phase === 'FINAL' ||
      r.phase === 'CLOSED'
        ? r.phase
        : 'LOBBY';
    const rawObj = Number(r.objPoints);
    const safeObj =
      Number.isFinite(rawObj) && rawObj >= 0 ? Math.round(Math.min(1000, rawObj) * 100) / 100 : 1;
    const rawIsian = Number(r.isianPoints);
    const safeIsian =
      Number.isFinite(rawIsian) && rawIsian >= 0
        ? Math.round(Math.min(1000, rawIsian) * 100) / 100
        : 2.5;
    const safeId = sanitizeId(sess.id, 64, 'sess');
    const safeDuration = Math.max(60, Math.min(10800, Math.floor(Number(r.timePerQuestion) || 3600)));
    const safeTimeLeft = Math.max(0, Math.min(10800, Math.floor(Number(r.timeLeft ?? safeDuration))));
    const common = {
      label: clampString(sess.label, 80, 'Sesi 1'),
      pin: String(r.pin || '').trim(),
      packId: sanitizeId(r.packId || 'sq_pack1', 64, 'pack'),
      timePerQuestion: safeDuration,
      objPoints: safeObj,
      isianPoints: safeIsian,
      phase: safePhase,
      currentQIndex: Math.max(-1, Math.min(200, Math.floor(Number(r.currentQIndex) || 0))),
      questionStartTime: Math.max(0, Math.floor(Number(r.questionStartTime) || 0)),
      timeLeft: safeTimeLeft,
      createdAtMs: Math.max(0, Math.floor(Number(sess.createdAt) || Date.now())),
      updatedAt: serverTimestamp(),
    };
    if (isCreate) {
      return {
        id: safeId,
        workspaceId: wsId,
        ...common,
        createdAt: serverTimestamp(),
      };
    }
    return common;
  }

  private firestoreDocToWorkspaceSession(docId: string, data: Record<string, unknown>) {
    const pin = String(data.pin || '');
    const timePerQuestion = Math.max(60, Math.min(10800, Math.floor(Number(data.timePerQuestion) || 3600)));
    return {
      id: String(data.id || docId),
      label: typeof data.label === 'string' && data.label.trim() ? data.label : 'Sesi 1',
      createdAt: typeof data.createdAtMs === 'number' ? data.createdAtMs : Date.now(),
      room: {
        pin,
        packId: typeof data.packId === 'string' && data.packId ? data.packId : 'sq_pack1',
        timePerQuestion,
        objPoints: typeof data.objPoints === 'number' && Number.isFinite(data.objPoints) ? data.objPoints : 1,
        isianPoints:
          typeof data.isianPoints === 'number' && Number.isFinite(data.isianPoints)
            ? data.isianPoints
            : 2.5,
        phase: typeof data.phase === 'string' ? data.phase : 'LOBBY',
        currentQIndex: typeof data.currentQIndex === 'number' ? data.currentQIndex : 0,
        players: [] as LiveRoomPlayerPayload[],
        questionStartTime: typeof data.questionStartTime === 'number' ? data.questionStartTime : 0,
        timeLeft: typeof data.timeLeft === 'number' ? data.timeLeft : timePerQuestion,
      },
    };
  }

  async loadHostWorkspaceSnapshot(): Promise<{
    exists: boolean;
    activeSessionId: string;
    sessions: Array<{
      id: string;
      label: string;
      createdAt: number;
      room: {
        pin: string;
        packId: string;
        timePerQuestion: number;
        objPoints: number;
        isianPoints: number;
        phase: string;
        currentQIndex: number;
        players: LiveRoomPlayerPayload[];
        questionStartTime: number;
        timeLeft: number;
      };
    }>;
    packs: AppPack[];
    students: StudentRosterRecord[];
    examResults: HostExamResultRecord[];
  } | null> {
    if (!this.hasHostWorkspace()) return null;
    const wsId = this.hostWorkspaceId;
    try {
      const wsSnap = await getDoc(doc(db, 'hostWorkspaces', wsId));
      if (!wsSnap.exists()) {
        return { exists: false, activeSessionId: '', sessions: [], packs: [], students: [], examResults: [] };
      }
      const wsData = wsSnap.data() as Record<string, unknown>;
      this.hostWorkspaceInitialized = true;
      this.hostWorkspaceRevision = typeof wsData.revision === 'number' ? wsData.revision : 1;
      const activeSessionId = typeof wsData.activeSessionId === 'string' ? wsData.activeSessionId : '';

      const [sessSnap, packsSnap, studentsSnap, resultsSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'sessions'),
            where('workspaceId', '==', wsId),
            limit(30)
          )
        ),
        getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'packs'),
            where('workspaceId', '==', wsId),
            limit(30)
          )
        ),
        getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'students'),
            where('workspaceId', '==', wsId),
            limit(500)
          )
        ),
        getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'examResults'),
            where('workspaceId', '==', wsId),
            limit(80)
          )
        ),
      ]);

      const sessions = sessSnap.docs
        .map((d) => this.firestoreDocToWorkspaceSession(d.id, d.data() as Record<string, unknown>))
        .filter((s) => PIN_CLEAN_REGEX.test(s.room.pin) && s.room.phase !== 'CLOSED')
        .sort((a, b) => a.createdAt - b.createdAt);

      // Sinkronkan status liveRoom terbaru (phase / timeLeft / bobot) untuk setiap PIN sesi
      await Promise.all(
        sessions.map(async (s) => {
          try {
            const liveSnap = await getDoc(doc(db, 'liveRooms', s.room.pin));
            if (liveSnap.exists()) {
              const live = firestoreDocToLiveRoom(liveSnap.data() as Record<string, unknown>);
              if (live.phase && live.phase !== 'CLOSED') {
                s.room.phase = live.phase;
                s.room.timePerQuestion = live.timePerQuestion || s.room.timePerQuestion;
                s.room.questionStartTime = live.questionStartTime || s.room.questionStartTime;
                s.room.timeLeft = typeof live.timeLeft === 'number' ? live.timeLeft : s.room.timeLeft;
                if (typeof live.objPoints === 'number') s.room.objPoints = live.objPoints;
                if (typeof live.isianPoints === 'number') s.room.isianPoints = live.isianPoints;
                if (live.packId) s.room.packId = live.packId;
              }
            }
          } catch {
            // Abaikan error per-room
          }
        })
      );

      const packs: AppPack[] = [];
      for (const packDoc of packsSnap.docs) {
        const pd = packDoc.data() as Record<string, unknown>;
        const packId = String(pd.id || packDoc.id);
        try {
          const qSnap = await getDocs(
            query(
              collection(db, 'hostWorkspaces', wsId, 'packs', packId, 'questions'),
              where('workspaceId', '==', wsId),
              where('packId', '==', packId),
              limit(200)
            )
          );
          const questions = qSnap.docs
            .map((qd) => firestoreDocToAppQuestion(qd.id, qd.data() as Record<string, unknown>))
            .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
          packs.push({
            id: packId,
            title: typeof pd.title === 'string' ? pd.title : 'Paket CBT',
            subtitle: typeof pd.subtitle === 'string' ? pd.subtitle : 'Bank Soal Studi Qur\'an',
            badge: typeof pd.badge === 'string' ? pd.badge : 'CBT',
            themeColor: typeof pd.themeColor === 'string' ? pd.themeColor : 'teal',
            questions,
          });
        } catch (err) {
          console.warn(`Gagal memuat soal workspace pack ${packId}:`, err);
        }
      }

      const students: StudentRosterRecord[] = studentsSnap.docs
        .map((d) => {
          const raw = d.data() as Record<string, unknown>;
          return {
            nim: normalizeNim(raw.nim || d.id),
            name: clampString(raw.name, 80, ''),
            className: clampString(raw.className, 60, ''),
            locked: Boolean(raw.locked),
            lockedAt: typeof raw.lockedAt === 'number' ? raw.lockedAt : 0,
            lockReason: typeof raw.lockReason === 'string' ? raw.lockReason : '',
            violationCount: typeof raw.violationCount === 'number' ? raw.violationCount : 0,
            lockedPin: typeof raw.lockedPin === 'string' ? raw.lockedPin : '',
          };
        })
        .filter((s) => NIM_VALID_REGEX.test(s.nim) && Boolean(s.name))
        .sort((a, b) => a.nim.localeCompare(b.nim, 'id'));

      const examResults: HostExamResultRecord[] = resultsSnap.docs
        .map((d) => this.firestoreDocToHostExamResult(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));

      return {
        exists: true,
        activeSessionId,
        sessions,
        packs,
        students,
        examResults,
      };
    } catch (error) {
      console.warn('Gagal memuat HostWorkspace snapshot dari Cloud Firestore:', error);
      return null;
    }
  }

  async saveHostWorkspaceSessions(
    sessions: Array<{
      id: string;
      label: string;
      createdAt?: number;
      room: {
        pin: string;
        packId?: string;
        timePerQuestion?: number;
        objPoints?: number;
        isianPoints?: number;
        phase?: string;
        currentQIndex?: number;
        questionStartTime?: number;
        timeLeft?: number;
      };
    }>,
    activeSessionId = ''
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const validSessions = (Array.isArray(sessions) ? sessions : []).filter(
      (s) => s && s.room && PIN_CLEAN_REGEX.test(String(s.room.pin || ''))
    );
    if (validSessions.length === 0) return false;

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;

      try {
        const existingSnap = await getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'sessions'),
            where('workspaceId', '==', wsId),
            limit(50)
          )
        );
        const existingIds = new Set(existingSnap.docs.map((d) => d.id));
        const nextIds = new Set(validSessions.map((s) => sanitizeId(s.id, 64, 'sess')));

        const batch = writeBatch(db);
        const authed = await this.attachWorkspaceAuthUpdate(batch);
        if (!authed) return false;

        for (const sess of validSessions) {
          const safeId = sanitizeId(sess.id, 64, 'sess');
          const sessRef = doc(db, 'hostWorkspaces', wsId, 'sessions', safeId);
          if (existingIds.has(safeId)) {
            batch.update(sessRef, this.buildWorkspaceSessionPayload(wsId, sess, false));
          } else {
            batch.set(sessRef, this.buildWorkspaceSessionPayload(wsId, sess, true));
          }
        }

        // Hapus sesi lama yang sudah ditutup di device ini
        existingIds.forEach((oldId) => {
          if (!nextIds.has(oldId)) {
            batch.delete(doc(db, 'hostWorkspaces', wsId, 'sessions', oldId));
          }
        });

        this.hostWorkspaceRevision += 1;
        const safeActive = sanitizeId(activeSessionId || validSessions[0].id, 64, 'sess');
        batch.update(doc(db, 'hostWorkspaces', wsId), {
          ownerLabel: clampString(this.hostWorkspaceOwnerLabel, 80, 'admin'),
          activeSessionId: safeActive,
          revision: this.hostWorkspaceRevision,
          updatedAt: serverTimestamp(),
        });

        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menyinkronkan sesi HostWorkspace ke Cloud Firestore:', error);
        return false;
      }
    });
  }

  async deleteHostWorkspaceSession(sessionId: string, nextActiveSessionId = ''): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safeId = sanitizeId(sessionId, 64, 'sess');
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const batch = writeBatch(db);
        const authed = await this.attachWorkspaceAuthUpdate(batch);
        if (!authed) return false;
        batch.delete(doc(db, 'hostWorkspaces', wsId, 'sessions', safeId));
        this.hostWorkspaceRevision += 1;
        batch.update(doc(db, 'hostWorkspaces', wsId), {
          ownerLabel: clampString(this.hostWorkspaceOwnerLabel, 80, 'admin'),
          activeSessionId: nextActiveSessionId ? sanitizeId(nextActiveSessionId, 64, 'sess') : '',
          revision: this.hostWorkspaceRevision,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menghapus sesi di HostWorkspace:', error);
        return false;
      }
    });
  }

  async saveWorkspacePackBatch(pack: AppPack, questions: AppQuestion[]): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safePackId = sanitizeId(pack.id, 64, 'pack');
    const bounded = (Array.isArray(questions) ? questions : []).slice(0, 200);

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;

      try {
        const packRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId);
        const [packSnap, existingQSnap] = await Promise.all([
          getDoc(packRef),
          getDocs(
            query(
              collection(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions'),
              where('workspaceId', '==', wsId),
              where('packId', '==', safePackId),
              limit(250)
            )
          ),
        ]);

        const existingQIds = new Set(existingQSnap.docs.map((d) => d.id));
        const nextQIds = new Set<string>();
        const entries = bounded.map((q, idx) => {
          const qId = sanitizeId(q.id || `${safePackId}_q${idx + 1}`, 64, 'q');
          nextQIds.add(qId);
          return { qId, q, idx };
        });

        const deleteIds: string[] = [];
        existingQIds.forEach((oldId) => {
          if (!nextQIds.has(oldId)) deleteIds.push(oldId);
        });

        // Batch pertama: upsert pack metadata + sebagian soal pertama (<= 180 op per batch)
        const CHUNK_SIZE = 180;
        const firstChunk = entries.slice(0, CHUNK_SIZE);
        const batch0 = writeBatch(db);
        const auth0 = await this.attachWorkspaceAuthUpdate(batch0);
        if (!auth0) return false;

        if (packSnap.exists()) {
          batch0.update(packRef, {
            title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
            subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
            badge: clampString(pack.badge, 60, 'CBT'),
            themeColor: clampString(pack.themeColor, 40, 'teal'),
            questionCount: bounded.length,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch0.set(packRef, {
            id: safePackId,
            workspaceId: wsId,
            title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
            subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
            badge: clampString(pack.badge, 60, 'CBT'),
            themeColor: clampString(pack.themeColor, 40, 'teal'),
            questionCount: bounded.length,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        for (const item of firstChunk) {
          const qRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions', item.qId);
          const fields = buildNormalizedFields(item.q, item.idx, pack.badge || 'CBT');
          if (existingQIds.has(item.qId)) {
            batch0.update(qRef, { ...fields, updatedAt: serverTimestamp() });
          } else {
            batch0.set(qRef, {
              id: item.qId,
              workspaceId: wsId,
              packId: safePackId,
              ...fields,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
        await batch0.commit();

        // Sisa soal (jika > 180)
        for (let i = CHUNK_SIZE; i < entries.length; i += CHUNK_SIZE) {
          const chunk = entries.slice(i, i + CHUNK_SIZE);
          const b = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(b))) return false;
          for (const item of chunk) {
            const qRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions', item.qId);
            const fields = buildNormalizedFields(item.q, item.idx, pack.badge || 'CBT');
            if (existingQIds.has(item.qId)) {
              b.update(qRef, { ...fields, updatedAt: serverTimestamp() });
            } else {
              b.set(qRef, {
                id: item.qId,
                workspaceId: wsId,
                packId: safePackId,
                ...fields,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
          }
          await b.commit();
        }

        // Hapus soal yang dibuang
        for (let i = 0; i < deleteIds.length; i += CHUNK_SIZE) {
          const chunk = deleteIds.slice(i, i + CHUNK_SIZE);
          const b = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(b))) return false;
          for (const delId of chunk) {
            b.delete(doc(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions', delId));
          }
          await b.commit();
        }
        return true;
      } catch (error) {
        console.warn(`Gagal menyimpan paket ${safePackId} ke HostWorkspace:`, error);
        return false;
      }
    });
  }

  async saveWorkspaceQuestion(
    pack: AppPack,
    q: AppQuestion,
    orderIndex: number,
    totalCount: number
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safePackId = sanitizeId(pack.id, 64, 'pack');
    const safeQId = sanitizeId(q.id || `${safePackId}_q${Date.now().toString(36)}`, 64, 'q');

    const wsIdCheck = this.hostWorkspaceId;
    try {
      const packExistsSnap = await getDoc(doc(db, 'hostWorkspaces', wsIdCheck, 'packs', safePackId));
      if (!packExistsSnap.exists() && Array.isArray(pack.questions) && pack.questions.length > 1) {
        return this.saveWorkspacePackBatch(pack, pack.questions);
      }
    } catch {
      // Lanjutkan ke alur standar
    }

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;

      try {
        const packRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId);
        const qRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions', safeQId);
        const [packSnap, qSnap] = await Promise.all([getDoc(packRef), getDoc(qRef)]);

        const batch = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;

        if (!packSnap.exists()) {
          batch.set(packRef, {
            id: safePackId,
            workspaceId: wsId,
            title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
            subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
            badge: clampString(pack.badge, 60, 'CBT'),
            themeColor: clampString(pack.themeColor, 40, 'teal'),
            questionCount: Math.max(0, Math.min(200, Math.floor(totalCount))),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.update(packRef, {
            title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
            subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
            badge: clampString(pack.badge, 60, 'CBT'),
            themeColor: clampString(pack.themeColor, 40, 'teal'),
            questionCount: Math.max(0, Math.min(200, Math.floor(totalCount))),
            updatedAt: serverTimestamp(),
          });
        }

        const fields = buildNormalizedFields(q, orderIndex, pack.badge || 'CBT');
        if (qSnap.exists()) {
          batch.update(qRef, { ...fields, updatedAt: serverTimestamp() });
        } else {
          batch.set(qRef, {
            id: safeQId,
            workspaceId: wsId,
            packId: safePackId,
            ...fields,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menyimpan soal tunggal ke HostWorkspace:', error);
        return false;
      }
    });
  }

  async deleteWorkspaceQuestion(
    pack: AppPack,
    questionId: string,
    remainingCount: number
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safePackId = sanitizeId(pack.id, 64, 'pack');
    const safeQId = sanitizeId(questionId, 64, 'q');

    const wsIdCheck = this.hostWorkspaceId;
    try {
      const packExistsSnap = await getDoc(doc(db, 'hostWorkspaces', wsIdCheck, 'packs', safePackId));
      if (!packExistsSnap.exists()) {
        return this.saveWorkspacePackBatch(pack, Array.isArray(pack.questions) ? pack.questions : []);
      }
    } catch {
      // Lanjutkan ke alur standar
    }

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const packRef = doc(db, 'hostWorkspaces', wsId, 'packs', safePackId);
        const packSnap = await getDoc(packRef);
        if (!packSnap.exists()) return true;
        const batch = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
        batch.delete(doc(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions', safeQId));
        batch.update(packRef, {
          title: clampString(pack.title, 160, 'Paket CBT Studi Qur\'an'),
          subtitle: clampString(pack.subtitle, 240, 'RPS Matakuliah Studi Qur\'an'),
          badge: clampString(pack.badge, 60, 'CBT'),
          themeColor: clampString(pack.themeColor, 40, 'teal'),
          questionCount: Math.max(0, Math.min(200, Math.floor(remainingCount))),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menghapus soal di HostWorkspace:', error);
        return false;
      }
    });
  }

  async deleteWorkspacePack(packId: string): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safePackId = sanitizeId(packId, 64, 'pack');
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const qSnap = await getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'packs', safePackId, 'questions'),
            where('workspaceId', '==', wsId),
            where('packId', '==', safePackId),
            limit(250)
          )
        );
        const qDocs = qSnap.docs;
        const CHUNK = 180;
        for (let i = 0; i < qDocs.length; i += CHUNK) {
          const b = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(b))) return false;
          for (const d of qDocs.slice(i, i + CHUNK)) {
            b.delete(d.ref);
          }
          await b.commit();
        }
        const bFinal = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(bFinal))) return false;
        bFinal.delete(doc(db, 'hostWorkspaces', wsId, 'packs', safePackId));
        await bFinal.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menghapus paket di HostWorkspace:', error);
        return false;
      }
    });
  }

  private firestoreDocToHostExamResult(
    docId: string,
    raw: Record<string, unknown>
  ): HostExamResultRecord {
    return {
      id: String(raw.id || docId),
      sessionId: String(raw.sessionId || 'sess_1'),
      sessionLabel: clampString(raw.sessionLabel, 80, 'Sesi Ujian'),
      pin: String(raw.pin || '000000'),
      packId: String(raw.packId || 'sq_pack1'),
      packTitle: clampString(raw.packTitle, 160, 'CBT Studi Qur\'an'),
      totalQuestions: Math.max(0, Math.floor(Number(raw.totalQuestions) || 0)),
      durationSec: Math.max(60, Math.floor(Number(raw.durationSec) || 3600)),
      objPoints: typeof raw.objPoints === 'number' ? raw.objPoints : 1,
      isianPoints: typeof raw.isianPoints === 'number' ? raw.isianPoints : 2.5,
      maxScore: roundScore2(raw.maxScore ?? 100),
      participantCount: Math.max(0, Math.floor(Number(raw.participantCount) || 0)),
      submittedCount: Math.max(0, Math.floor(Number(raw.submittedCount) || 0)),
      averageScore: roundScore2(raw.averageScore ?? 0),
      highestScore: roundScore2(raw.highestScore ?? 0),
      examStartedAt: Math.max(0, Math.floor(Number(raw.examStartedAt) || 0)),
      finishedAt: Math.max(0, Math.floor(Number(raw.finishedAt) || 0)),
    };
  }

  private firestoreDocToHostExamResultEntry(
    docId: string,
    raw: Record<string, unknown>
  ): HostExamResultEntryRecord {
    return {
      id: String(raw.id || docId),
      pin: String(raw.pin || '000000'),
      nim: normalizeNim(raw.nim || ''),
      name: clampString(raw.name, 80, 'Mahasiswa'),
      className: clampString(raw.className, 60, ''),
      score: roundScore2(raw.score ?? 0),
      correctCount: Math.max(0, Math.floor(Number(raw.correctCount) || 0)),
      objCorrectCount: typeof raw.objCorrectCount === 'number' ? Math.max(0, Math.floor(raw.objCorrectCount)) : undefined,
      answeredCount: Math.max(0, Math.floor(Number(raw.answeredCount) || 0)),
      totalQuestions: Math.max(0, Math.floor(Number(raw.totalQuestions) || 0)),
      maxScore: roundScore2(raw.maxScore ?? 100),
      submitted: Boolean(raw.submitted),
      submittedAt: Math.max(0, Math.floor(Number(raw.submittedAt) || 0)),
      answerTimeLeft: Math.max(0, Math.floor(Number(raw.answerTimeLeft) || 0)),
      locked: Boolean(raw.locked),
      violationCount: Math.max(0, Math.floor(Number(raw.violationCount) || 0)),
      isBot: Boolean(raw.isBot),
      isianResponses: sanitizeIsianResponses(raw.isianResponses),
      isianOverrides: sanitizeIsianOverrides(raw.isianOverrides),
    };
  }

  async saveHostExamResult(
    summary: Omit<HostExamResultRecord, 'participantCount' | 'submittedCount' | 'averageScore' | 'highestScore'>,
    entries: HostExamResultEntryRecord[]
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    if (!PIN_CLEAN_REGEX.test(String(summary.pin || ''))) return false;
    const safeResultId = sanitizeId(summary.id, 64, 'res');
    const safeSessionId = sanitizeId(summary.sessionId, 64, 'sess');
    const safePackId = sanitizeId(summary.packId, 64, 'pack');
    const boundedEntries = (Array.isArray(entries) ? entries : []).slice(0, 400);

    const participantCount = boundedEntries.length;
    const submittedCount = boundedEntries.filter((e) => Boolean(e.submitted)).length;
    const scoreValues = boundedEntries.map((e) => roundScore2(e.score));
    const highestScore = scoreValues.length > 0 ? Math.max(...scoreValues) : 0;
    const averageScore =
      scoreValues.length > 0
        ? roundScore2(scoreValues.reduce((acc, v) => acc + v, 0) / scoreValues.length)
        : 0;

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;

      try {
        const resRef = doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId);
        const [resSnap, existingEntriesSnap] = await Promise.all([
          getDoc(resRef),
          getDocs(
            query(
              collection(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries'),
              where('workspaceId', '==', wsId),
              where('resultId', '==', safeResultId),
              limit(450)
            )
          ),
        ]);
        const existingEntryIds = new Set(existingEntriesSnap.docs.map((d) => d.id));

        const buildEntryCommon = (item: HostExamResultEntryRecord) => {
          const base: Record<string, unknown> = {
            pin: String(summary.pin).trim(),
            nim: normalizeNim(item.nim || ''),
            name: clampString(item.name, 80, 'Mahasiswa'),
            className: clampString(item.className, 60, ''),
            score: roundScore2(item.score),
            correctCount: Math.max(0, Math.min(200, Math.floor(Number(item.correctCount) || 0))),
            answeredCount: Math.max(0, Math.min(200, Math.floor(Number(item.answeredCount) || 0))),
            totalQuestions: Math.max(0, Math.min(200, Math.floor(Number(item.totalQuestions ?? summary.totalQuestions) || 0))),
            maxScore: roundScore2(item.maxScore ?? summary.maxScore ?? 100),
            submitted: Boolean(item.submitted),
            submittedAt: Math.max(0, Math.floor(Number(item.submittedAt) || 0)),
            answerTimeLeft: Math.max(0, Math.min(10800, Math.floor(Number(item.answerTimeLeft) || 0))),
            locked: Boolean(item.locked),
            violationCount: Math.max(0, Math.min(100, Math.floor(Number(item.violationCount) || 0))),
            isBot: Boolean(item.isBot),
            isianResponses: sanitizeIsianResponses(item.isianResponses),
            isianOverrides: sanitizeIsianOverrides(item.isianOverrides),
            updatedAt: serverTimestamp(),
          };
          if (typeof item.objCorrectCount === 'number') {
            base.objCorrectCount = Math.max(0, Math.min(200, Math.floor(item.objCorrectCount)));
          }
          return base;
        };

        const commonSummary = {
          sessionId: safeSessionId,
          sessionLabel: clampString(summary.sessionLabel, 80, 'Sesi Ujian'),
          pin: String(summary.pin).trim(),
          packId: safePackId,
          packTitle: clampString(summary.packTitle, 160, 'CBT Studi Qur\'an'),
          totalQuestions: Math.max(0, Math.min(200, Math.floor(Number(summary.totalQuestions) || 0))),
          durationSec: Math.max(60, Math.min(10800, Math.floor(Number(summary.durationSec) || 3600))),
          objPoints: Math.max(0, Math.min(1000, Math.round((Number(summary.objPoints) || 1) * 100) / 100)),
          isianPoints: Math.max(0, Math.min(1000, Math.round((Number(summary.isianPoints) || 2.5) * 100) / 100)),
          maxScore: roundScore2(summary.maxScore ?? 100),
          participantCount: Math.max(0, Math.min(500, participantCount)),
          submittedCount: Math.max(0, Math.min(500, submittedCount)),
          averageScore,
          highestScore,
          examStartedAt: Math.max(0, Math.floor(Number(summary.examStartedAt) || Date.now())),
          finishedAt: Math.max(0, Math.floor(Number(summary.finishedAt) || Date.now())),
          updatedAt: serverTimestamp(),
        };

        const CHUNK = 180;
        const firstChunk = boundedEntries.slice(0, CHUNK);
        const batch0 = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch0))) return false;

        if (resSnap.exists()) {
          batch0.update(resRef, commonSummary);
        } else {
          batch0.set(resRef, {
            id: safeResultId,
            workspaceId: wsId,
            ...commonSummary,
            createdAt: serverTimestamp(),
          });
        }

        for (const item of firstChunk) {
          const safeEntryId = sanitizeId(item.id || (item.nim ? `nim_${item.nim.toLowerCase()}` : 'p'), 64, 'p');
          const entryRef = doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries', safeEntryId);
          const entryCommon = buildEntryCommon(item);
          if (existingEntryIds.has(safeEntryId)) {
            batch0.update(entryRef, entryCommon);
          } else {
            batch0.set(entryRef, {
              id: safeEntryId,
              workspaceId: wsId,
              resultId: safeResultId,
              ...entryCommon,
              createdAt: serverTimestamp(),
            });
          }
        }
        await batch0.commit();

        for (let i = CHUNK; i < boundedEntries.length; i += CHUNK) {
          const chunk = boundedEntries.slice(i, i + CHUNK);
          const batch = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
          for (const item of chunk) {
            const safeEntryId = sanitizeId(item.id || (item.nim ? `nim_${item.nim.toLowerCase()}` : 'p'), 64, 'p');
            const entryRef = doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries', safeEntryId);
            const entryCommon = buildEntryCommon(item);
            if (existingEntryIds.has(safeEntryId)) {
              batch.update(entryRef, entryCommon);
            } else {
              batch.set(entryRef, {
                id: safeEntryId,
                workspaceId: wsId,
                resultId: safeResultId,
                ...entryCommon,
                createdAt: serverTimestamp(),
              });
            }
          }
          await batch.commit();
        }
        return true;
      } catch (error) {
        console.warn('Gagal menyimpan arsip nilai ujian ke HostWorkspace:', error);
        return false;
      }
    });
  }

  async hostUpdateExamResultEntryGrading(
    resultId: string,
    entryId: string,
    payload: {
      score: number;
      correctCount: number;
      objCorrectCount: number;
      isianOverrides: Record<string, boolean>;
      isianResponses?: Record<string, IsianResponseItem>;
      submitted?: boolean;
      submittedAt?: number;
      answeredCount?: number;
      averageScore: number;
      highestScore: number;
    }
  ): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safeResultId = sanitizeId(resultId, 64, 'res');
    const safeEntryId = sanitizeId(entryId, 64, 'p');
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const resRef = doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId);
        const entryRef = doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries', safeEntryId);
        const [resSnap, entrySnap] = await Promise.all([getDoc(resRef), getDoc(entryRef)]);
        if (!resSnap.exists() || !entrySnap.exists()) {
          return false;
        }
        const batch = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
        const entryUpdate: Record<string, unknown> = {
          score: roundScore2(payload.score),
          correctCount: Math.max(0, Math.min(200, Math.floor(Number(payload.correctCount) || 0))),
          objCorrectCount: Math.max(0, Math.min(200, Math.floor(Number(payload.objCorrectCount) || 0))),
          isianOverrides: sanitizeIsianOverrides(payload.isianOverrides),
          updatedAt: serverTimestamp(),
        };
        if (payload.isianResponses && typeof payload.isianResponses === 'object') {
          entryUpdate.isianResponses = sanitizeIsianResponses(payload.isianResponses);
        }
        if (typeof payload.submitted === 'boolean') {
          entryUpdate.submitted = payload.submitted;
        }
        if (typeof payload.submittedAt === 'number' && payload.submittedAt > 0) {
          entryUpdate.submittedAt = Math.max(0, Math.floor(payload.submittedAt));
        }
        if (typeof payload.answeredCount === 'number' && payload.answeredCount >= 0) {
          entryUpdate.answeredCount = Math.max(0, Math.min(200, Math.floor(payload.answeredCount)));
        }
        batch.update(entryRef, entryUpdate);
        batch.update(resRef, {
          averageScore: roundScore2(payload.averageScore),
          highestScore: roundScore2(payload.highestScore),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal memperbarui koreksi isian pada arsip nilai:', error);
        return false;
      }
    });
  }

  async loadHostExamResultEntries(resultId: string): Promise<HostExamResultEntryRecord[]> {
    if (!this.hasHostWorkspace()) return [];
    const wsId = this.hostWorkspaceId;
    const safeResultId = sanitizeId(resultId, 64, 'res');
    try {
      const snap = await getDocs(
        query(
          collection(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries'),
          where('workspaceId', '==', wsId),
          where('resultId', '==', safeResultId),
          limit(450)
        )
      );
      return snap.docs
        .map((d) => this.firestoreDocToHostExamResultEntry(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => (b.score - a.score) || (b.correctCount - a.correctCount) || a.name.localeCompare(b.name, 'id'));
    } catch (error) {
      console.warn('Gagal memuat detail nilai ujian dari HostWorkspace:', error);
      return [];
    }
  }

  async deleteHostExamResult(resultId: string): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const safeResultId = sanitizeId(resultId, 64, 'res');
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const entriesSnap = await getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'examResults', safeResultId, 'entries'),
            where('workspaceId', '==', wsId),
            where('resultId', '==', safeResultId),
            limit(450)
          )
        );
        const docs = entriesSnap.docs;
        const CHUNK = 180;
        for (let i = 0; i < docs.length; i += CHUNK) {
          const b = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(b))) return false;
          for (const d of docs.slice(i, i + CHUNK)) {
            b.delete(d.ref);
          }
          await b.commit();
        }
        const bFinal = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(bFinal))) return false;
        bFinal.delete(doc(db, 'hostWorkspaces', wsId, 'examResults', safeResultId));
        await bFinal.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menghapus arsip nilai ujian:', error);
        return false;
      }
    });
  }

  async upsertWorkspaceStudent(record: StudentRosterRecord): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const nim = normalizeNim(record.nim);
    const name = clampString(record.name, 80, '');
    const className = clampString(record.className, 60, '');
    if (!NIM_VALID_REGEX.test(nim) || !name) return false;

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const ref = doc(db, 'hostWorkspaces', wsId, 'students', nim);
        const pubRef = doc(db, 'students', nim);
        const [snap, pubSnap] = await Promise.all([getDoc(ref), getDoc(pubRef)]);
        const batch = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;

        const locked = Boolean(record.locked);
        const lockedAt = Math.max(0, Math.floor(Number(record.lockedAt) || 0));
        const lockReason = clampString(record.lockReason || '', 200, '');
        const violationCount = Math.max(0, Math.min(100, Math.floor(Number(record.violationCount) || 0)));
        const rawPin = String(record.lockedPin || '').trim();
        const lockedPin = PIN_CLEAN_REGEX.test(rawPin) ? rawPin : '';

        if (snap.exists()) {
          batch.update(ref, {
            name,
            className,
            locked,
            lockedAt,
            lockReason,
            violationCount,
            lockedPin,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            nim,
            workspaceId: wsId,
            name,
            className,
            locked,
            lockedAt,
            lockReason,
            violationCount,
            lockedPin,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        // Mirror ke /students/{nim} agar login NIM mahasiswa bekerja lintas perangkat walau tanpa Google Sign-In
        if (!pubSnap.exists()) {
          batch.set(pubRef, {
            nim,
            name,
            className,
            locked: false,
            lockedAt: 0,
            lockReason: '',
            violationCount: 0,
            lockedPin: '',
            ownerId: wsId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const pubOwner = String((pubSnap.data() as Record<string, unknown>).ownerId || '');
          if (pubOwner === wsId || Boolean(auth.currentUser)) {
            batch.update(pubRef, {
              name,
              className,
              locked,
              lockedAt,
              lockReason,
              violationCount,
              lockedPin,
              updatedAt: serverTimestamp(),
            });
          }
        }

        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menyimpan mahasiswa ke HostWorkspace:', error);
        return false;
      }
    });
  }

  async bulkUpsertWorkspaceStudents(records: StudentRosterRecord[]): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const dedup = new Map<string, StudentRosterRecord>();
    for (const r of Array.isArray(records) ? records : []) {
      const nim = normalizeNim(r.nim);
      const name = clampString(r.name, 80, '');
      if (!NIM_VALID_REGEX.test(nim) || !name) continue;
      dedup.set(nim, {
        ...r,
        nim,
        name,
        className: clampString(r.className, 60, ''),
      });
    }
    const list = Array.from(dedup.values());
    if (list.length === 0) return true;

    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const existingSnap = await getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'students'),
            where('workspaceId', '==', wsId),
            limit(500)
          )
        );
        const existingIds = new Set(existingSnap.docs.map((d) => d.id));
        const CHUNK = 90;
        for (let i = 0; i < list.length; i += CHUNK) {
          const slice = list.slice(i, i + CHUNK);
          const pubSnaps = await Promise.all(
            slice.map((rec) => getDoc(doc(db, 'students', rec.nim)).catch(() => null))
          );

          const batch = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
          slice.forEach((rec, idx) => {
            const ref = doc(db, 'hostWorkspaces', wsId, 'students', rec.nim);
            const rawPin = String(rec.lockedPin || '').trim();
            const lockedPin = PIN_CLEAN_REGEX.test(rawPin) ? rawPin : '';
            const fields = {
              name: rec.name,
              className: rec.className,
              locked: Boolean(rec.locked),
              lockedAt: Math.max(0, Math.floor(Number(rec.lockedAt) || 0)),
              lockReason: clampString(rec.lockReason || '', 200, ''),
              violationCount: Math.max(0, Math.min(100, Math.floor(Number(rec.violationCount) || 0))),
              lockedPin,
              updatedAt: serverTimestamp(),
            };
            if (existingIds.has(rec.nim)) {
              batch.update(ref, fields);
            } else {
              batch.set(ref, {
                nim: rec.nim,
                workspaceId: wsId,
                ...fields,
                createdAt: serverTimestamp(),
              });
            }

            // Mirror ke /students/{nim} agar lookup NIM siswa lintas perangkat langsung aktif
            const pubRef = doc(db, 'students', rec.nim);
            const pubSnap = pubSnaps[idx];
            if (pubSnap && !pubSnap.exists()) {
              batch.set(pubRef, {
                nim: rec.nim,
                name: rec.name,
                className: rec.className,
                locked: false,
                lockedAt: 0,
                lockReason: '',
                violationCount: 0,
                lockedPin: '',
                ownerId: wsId,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            } else if (pubSnap && pubSnap.exists()) {
              const pubOwner = String((pubSnap.data() as Record<string, unknown>).ownerId || '');
              if (pubOwner === wsId || Boolean(auth.currentUser)) {
                batch.update(pubRef, fields);
              }
            }
          });
          await batch.commit();
        }
        return true;
      } catch (error) {
        console.warn('Gagal menyinkronkan daftar mahasiswa ke HostWorkspace:', error);
        return false;
      }
    });
  }

  async deleteWorkspaceStudent(rawNim: string): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    const nim = normalizeNim(rawNim);
    if (!NIM_VALID_REGEX.test(nim)) return false;
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const pubRef = doc(db, 'students', nim);
        const pubSnap = await getDoc(pubRef).catch(() => null);
        const batch = writeBatch(db);
        if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
        batch.delete(doc(db, 'hostWorkspaces', wsId, 'students', nim));
        if (pubSnap && pubSnap.exists()) {
          const pubOwner = String((pubSnap.data() as Record<string, unknown>).ownerId || '');
          if (pubOwner === wsId || Boolean(auth.currentUser)) {
            batch.delete(pubRef);
          }
        }
        await batch.commit();
        return true;
      } catch (error) {
        console.warn('Gagal menghapus mahasiswa di HostWorkspace:', error);
        return false;
      }
    });
  }

  async clearAllWorkspaceStudents(): Promise<boolean> {
    if (!this.hasHostWorkspace()) return false;
    return this.enqueueWorkspaceWrite(async () => {
      const wsId = this.hostWorkspaceId;
      const ready = await this.ensureHostWorkspaceInitialized();
      if (!ready) return false;
      try {
        const snap = await getDocs(
          query(
            collection(db, 'hostWorkspaces', wsId, 'students'),
            where('workspaceId', '==', wsId),
            limit(500)
          )
        );
        const CHUNK = 90;
        for (let i = 0; i < snap.docs.length; i += CHUNK) {
          const slice = snap.docs.slice(i, i + CHUNK);
          const pubSnaps = await Promise.all(
            slice.map((d) => getDoc(doc(db, 'students', d.id)).catch(() => null))
          );
          const batch = writeBatch(db);
          if (!(await this.attachWorkspaceAuthUpdate(batch))) return false;
          slice.forEach((d, idx) => {
            batch.delete(d.ref);
            const pubSnap = pubSnaps[idx];
            if (pubSnap && pubSnap.exists()) {
              const pubOwner = String((pubSnap.data() as Record<string, unknown>).ownerId || '');
              if (pubOwner === wsId || Boolean(auth.currentUser)) {
                batch.delete(doc(db, 'students', d.id));
              }
            }
          });
          await batch.commit();
        }
        return true;
      } catch (error) {
        console.warn('Gagal menghapus seluruh mahasiswa di HostWorkspace:', error);
        return false;
      }
    });
  }

  subscribeHostWorkspace(callbacks: {
    onSessionsChanged?: (
      sessions: Array<{
        id: string;
        label: string;
        createdAt: number;
        room: {
          pin: string;
          packId: string;
          timePerQuestion: number;
          objPoints: number;
          isianPoints: number;
          phase: string;
          currentQIndex: number;
          players: LiveRoomPlayerPayload[];
          questionStartTime: number;
          timeLeft: number;
        };
      }>
    ) => void;
    onPackUpdated?: (pack: AppPack) => void;
    onPackRemoved?: (packId: string) => void;
    onStudentsChanged?: (students: StudentRosterRecord[]) => void;
    onExamResultsChanged?: (results: HostExamResultRecord[]) => void;
  }): void {
    this.stopHostWorkspaceListeners();
    if (!this.hasHostWorkspace()) return;
    const wsId = this.hostWorkspaceId;

    // 1. Live listener sesi (PIN, label, timer, bobot, phase)
    const sessionsQuery = query(
      collection(db, 'hostWorkspaces', wsId, 'sessions'),
      where('workspaceId', '==', wsId),
      limit(30)
    );
    const unsubSessions = onSnapshot(
      sessionsQuery,
      (snap) => {
        const list = snap.docs
          .map((d) => this.firestoreDocToWorkspaceSession(d.id, d.data() as Record<string, unknown>))
          .filter((s) => PIN_CLEAN_REGEX.test(s.room.pin) && s.room.phase !== 'CLOSED')
          .sort((a, b) => a.createdAt - b.createdAt);
        if (callbacks.onSessionsChanged) {
          callbacks.onSessionsChanged(list);
        }
      },
      (err) => {
        console.warn('HostWorkspace sessions listener warning:', err);
      }
    );
    this.hostWorkspaceUnsubs.push(unsubSessions);

    // 2. Live listener paket soal & isi soalnya
    const packsQuery = query(
      collection(db, 'hostWorkspaces', wsId, 'packs'),
      where('workspaceId', '==', wsId),
      limit(30)
    );
    let knownPackIds = new Set<string>();
    const unsubPacks = onSnapshot(
      packsQuery,
      async (snap) => {
        const currentIds = new Set<string>();
        for (const change of snap.docChanges()) {
          const pd = change.doc.data() as Record<string, unknown>;
          const packId = String(pd.id || change.doc.id);
          if (change.type === 'removed') {
            if (callbacks.onPackRemoved) callbacks.onPackRemoved(packId);
            continue;
          }
          currentIds.add(packId);
          try {
            const qSnap = await getDocs(
              query(
                collection(db, 'hostWorkspaces', wsId, 'packs', packId, 'questions'),
                where('workspaceId', '==', wsId),
                where('packId', '==', packId),
                limit(200)
              )
            );
            const questions = qSnap.docs
              .map((qd) => firestoreDocToAppQuestion(qd.id, qd.data() as Record<string, unknown>))
              .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
            if (callbacks.onPackUpdated) {
              callbacks.onPackUpdated({
                id: packId,
                title: typeof pd.title === 'string' ? pd.title : 'Paket CBT',
                subtitle: typeof pd.subtitle === 'string' ? pd.subtitle : 'Bank Soal Studi Qur\'an',
                badge: typeof pd.badge === 'string' ? pd.badge : 'CBT',
                themeColor: typeof pd.themeColor === 'string' ? pd.themeColor : 'teal',
                questions,
              });
            }
          } catch (err) {
            console.warn(`Gagal refresh soal pack ${packId}:`, err);
          }
        }
        snap.docs.forEach((d) => currentIds.add(String((d.data() as Record<string, unknown>).id || d.id)));
        knownPackIds.forEach((oldId) => {
          if (!currentIds.has(oldId) && callbacks.onPackRemoved) {
            callbacks.onPackRemoved(oldId);
          }
        });
        knownPackIds = currentIds;
      },
      (err) => {
        console.warn('HostWorkspace packs listener warning:', err);
      }
    );
    this.hostWorkspaceUnsubs.push(unsubPacks);

    // 3. Live listener daftar mahasiswa & status blokir
    const studentsQuery = query(
      collection(db, 'hostWorkspaces', wsId, 'students'),
      where('workspaceId', '==', wsId),
      limit(500)
    );
    const unsubStudents = onSnapshot(
      studentsQuery,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const raw = d.data() as Record<string, unknown>;
            return {
              nim: normalizeNim(raw.nim || d.id),
              name: clampString(raw.name, 80, ''),
              className: clampString(raw.className, 60, ''),
              locked: Boolean(raw.locked),
              lockedAt: typeof raw.lockedAt === 'number' ? raw.lockedAt : 0,
              lockReason: typeof raw.lockReason === 'string' ? raw.lockReason : '',
              violationCount: typeof raw.violationCount === 'number' ? raw.violationCount : 0,
              lockedPin: typeof raw.lockedPin === 'string' ? raw.lockedPin : '',
            };
          })
          .filter((s) => NIM_VALID_REGEX.test(s.nim) && Boolean(s.name))
          .sort((a, b) => a.nim.localeCompare(b.nim, 'id'));
        if (callbacks.onStudentsChanged) {
          callbacks.onStudentsChanged(list);
        }
      },
      (err) => {
        console.warn('HostWorkspace students listener warning:', err);
      }
    );
    this.hostWorkspaceUnsubs.push(unsubStudents);

    // 4. Live listener arsip riwayat nilai ujian permanen
    const resultsQuery = query(
      collection(db, 'hostWorkspaces', wsId, 'examResults'),
      where('workspaceId', '==', wsId),
      limit(80)
    );
    const unsubResults = onSnapshot(
      resultsQuery,
      (snap) => {
        const list = snap.docs
          .map((d) => this.firestoreDocToHostExamResult(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
        if (callbacks.onExamResultsChanged) {
          callbacks.onExamResultsChanged(list);
        }
      },
      (err) => {
        console.warn('HostWorkspace examResults listener warning:', err);
      }
    );
    this.hostWorkspaceUnsubs.push(unsubResults);
  }
}

const bridge = new QuranCbtFirebaseBridge();

declare global {
  interface Window {
    QuranCbtFirebase?: QuranCbtFirebaseBridge;
  }
}

window.QuranCbtFirebase = bridge;
window.dispatchEvent(new CustomEvent('qurancbt:firebase-ready'));
