import crypto from 'crypto';
import fs from 'fs';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer, WebSocket } from 'ws';
import {
  createSessionToken,
  deriveHostWorkspaceCredentials,
  extractBearerToken,
  verifyAdminCredentials,
  verifySessionToken,
} from './api/_auth.ts';
import { generateCbtQuestionsWithAi } from './api/_gemini.ts';

interface PlayerAvatar {
  id: string;
  emoji: string;
  label: string;
  bg: string;
}

interface RoomPlayer {
  id: string;
  name: string;
  nim?: string;
  className?: string;
  avatar: PlayerAvatar;
  score: number;
  lastDelta: number;
  lastBasePoints?: number;
  lastStreakBonus?: number;
  streak: number;
  correctCount: number;
  objCorrectCount?: number;
  isBot: boolean;
  currentAnswer: number | string | string[] | null;
  answerTimeLeft: number;
  answeredCount?: number;
  submitted?: boolean;
  submittedAt?: number;
  locked?: boolean;
  lockedAt?: number;
  lockReason?: string;
  violationCount?: number;
  isianResponses?: Record<string, unknown>;
  isianOverrides?: Record<string, boolean>;
  skill?: number;
}

interface StudentRosterRecord {
  nim: string;
  name: string;
  className: string;
  locked?: boolean;
  lockedAt?: number;
  lockReason?: string;
  violationCount?: number;
  lockedPin?: string;
  updatedAt: number;
}

interface RoomQuestion {
  type?: 'mcq' | 'tf' | 'arrange' | 'isian';
  topic?: string;
  q: string;
  arabic: string;
  explanation: string;
  options?: string[];
  correct?: number;
  words?: string[];
  correctOrder?: string[];
  shuffledWords?: string[];
}

interface RoomState {
  pin: string;
  packId: string;
  timePerQuestion: number;
  objPoints?: number;
  isianPoints?: number;
  phase: 'LOBBY' | 'QUESTION' | 'LEADERBOARD' | 'FINAL';
  currentQIndex: number;
  questions: RoomQuestion[];
  players: RoomPlayer[];
  questionStartTime: number;
  timeLeft: number;
}

interface StoredRoom {
  state: RoomState;
  hostSocket: WebSocket | null;
  clients: Set<WebSocket>;
  updatedAt: number;
  sessionId?: string;
  label?: string;
  createdAt?: number;
}

interface ClientMeta {
  pin: string | null;
  role: 'HOST' | 'PLAYER' | null;
  playerId: string | null;
  adminToken: string | null;
}

interface AdminSession {
  username: string;
  expiresAt: number;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PIN_REGEX = /^\d{6}$/;
const ROOM_TTL_MS = 4 * 60 * 60 * 1000; // 4 jam
const LOGIN_WINDOW_MS = 5 * 60 * 1000; // 5 menit
const MAX_LOGIN_ATTEMPTS = 15;

const rooms = new Map<string, StoredRoom>();
const clientMeta = new WeakMap<WebSocket, ClientMeta>();
const revokedTokens = new Set<string>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

const STUDENTS_DATA_DIR = path.resolve(__dirname, 'data');
const STUDENTS_FILE_PATH = path.join(STUDENTS_DATA_DIR, 'students.json');
const NIM_REGEX = /^[a-zA-Z0-9_-]{3,32}$/;
const studentRoster = new Map<string, StudentRosterRecord>();
const lastUnlockedAtByNim = new Map<string, number>();

function extractNimFromRoomPlayer(player: RoomPlayer | undefined | null): string {
  if (!player) return '';
  const direct = normalizeNimValue(player.nim);
  if (direct) return direct;
  const pid = String(player.id || '');
  if (pid.startsWith('nim_')) {
    return normalizeNimValue(pid.slice(4));
  }
  return '';
}

function mergeIncomingHostRoomState(
  prevRoom: RoomState | undefined,
  nextRoom: RoomState
): { merged: RoomState; unnotifiedLocks: RoomPlayer[] } {
  const unnotifiedLocks: RoomPlayer[] = [];
  if (!prevRoom || prevRoom.phase !== 'QUESTION' || nextRoom.phase !== 'QUESTION') {
    return { merged: nextRoom, unnotifiedLocks };
  }
  if (
    prevRoom.questionStartTime > 0 &&
    nextRoom.questionStartTime > 0 &&
    prevRoom.questionStartTime !== nextRoom.questionStartTime
  ) {
    return { merged: nextRoom, unnotifiedLocks };
  }

  const prevPlayers = Array.isArray(prevRoom.players) ? prevRoom.players : [];
  const nextPlayers = Array.isArray(nextRoom.players) ? nextRoom.players.map((p) => ({ ...p })) : [];

  for (const prevP of prevPlayers) {
    if (!prevP || prevP.isBot || !prevP.locked || prevP.submitted) continue;
    const nim = extractNimFromRoomPlayer(prevP);
    const unlockedAt = nim ? lastUnlockedAtByNim.get(nim) || 0 : 0;
    const prevLockedAt = Number(prevP.lockedAt) || 0;
    // Jika Dosen sudah secara eksplisit membuka blokir setelah kejadian kunci ini, hormati status unlocked
    if (unlockedAt > 0 && unlockedAt >= prevLockedAt) continue;

    const matchIdx = nextPlayers.findIndex(
      (np) => np.id === prevP.id || (nim && extractNimFromRoomPlayer(np) === nim)
    );
    if (matchIdx >= 0) {
      const np = nextPlayers[matchIdx];
      if (!np.locked && !np.submitted) {
        nextPlayers[matchIdx] = {
          ...np,
          locked: true,
          lockedAt: prevLockedAt || Date.now(),
          lockReason: prevP.lockReason || 'Terdeteksi minimize atau keluar dari layar ujian CBT.',
          violationCount: Math.max(1, Number(prevP.violationCount) || 1),
          score: 0,
          lastDelta: 0,
          lastBasePoints: 0,
          lastStreakBonus: 0,
          streak: 0,
          correctCount: 0,
          currentAnswer: null,
          answerTimeLeft: 0,
          answeredCount: 0,
          submitted: false,
          submittedAt: 0,
        };
        unnotifiedLocks.push(nextPlayers[matchIdx]);
      }
    }
  }

  return {
    merged: {
      ...nextRoom,
      players: nextPlayers,
    },
    unnotifiedLocks,
  };
}

function normalizeNimValue(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toUpperCase()
    .slice(0, 32);
}

function loadStudentsFromDisk(): void {
  try {
    if (!fs.existsSync(STUDENTS_FILE_PATH)) return;
    const raw = fs.readFileSync(STUDENTS_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      const nim = normalizeNimValue(item?.nim);
      const name = String(item?.name ?? '').trim().slice(0, 80);
      const className = String(item?.className ?? '').trim().slice(0, 60);
      if (NIM_REGEX.test(nim) && name) {
        studentRoster.set(nim, {
          nim,
          name,
          className,
          locked: Boolean(item?.locked),
          lockedAt: Math.max(0, Math.floor(Number(item?.lockedAt) || 0)),
          lockReason: String(item?.lockReason ?? '').trim().slice(0, 200),
          violationCount: Math.max(0, Math.min(100, Math.floor(Number(item?.violationCount) || 0))),
          lockedPin: PIN_REGEX.test(String(item?.lockedPin || '')) ? String(item.lockedPin) : '',
          updatedAt: Number(item?.updatedAt) || Date.now(),
        });
      }
    }
  } catch (err) {
    console.warn('Gagal memuat data mahasiswa dari disk:', err);
  }
}

function saveStudentsToDisk(): void {
  try {
    if (!fs.existsSync(STUDENTS_DATA_DIR)) {
      fs.mkdirSync(STUDENTS_DATA_DIR, { recursive: true });
    }
    const list = Array.from(studentRoster.values()).sort((a, b) => a.nim.localeCompare(b.nim));
    fs.writeFileSync(STUDENTS_FILE_PATH, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.warn('Gagal menyimpan data mahasiswa ke disk:', err);
  }
}

function getSortedStudentRoster(): StudentRosterRecord[] {
  return Array.from(studentRoster.values()).sort((a, b) => a.nim.localeCompare(b.nim));
}

loadStudentsFromDisk();

function getValidSession(token?: string | null): AdminSession | null {
  if (!token || revokedTokens.has(token)) return null;
  return verifySessionToken(token);
}

function sendJson(ws: WebSocket | null, data: unknown): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(data));
  } catch {
    // Abaikan error pengiriman ke koneksi yang sudah terputus
  }
}

function detachClientFromRoom(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta) return;
  if (meta.role === 'HOST') {
    for (const entry of rooms.values()) {
      entry.clients.delete(ws);
      if (entry.hostSocket === ws) {
        entry.hostSocket = null;
      }
    }
  } else if (meta.pin) {
    const entry = rooms.get(meta.pin);
    if (entry) {
      entry.clients.delete(ws);
      if (entry.hostSocket === ws) {
        entry.hostSocket = null;
      }
    }
  }
  meta.pin = null;
  meta.role = null;
}

function attachClientToRoom(
  ws: WebSocket,
  pin: string,
  role: 'HOST' | 'PLAYER',
  playerId?: string | null,
  adminToken?: string | null
): StoredRoom | undefined {
  const meta = clientMeta.get(ws) || { pin: null, role: null, playerId: null, adminToken: null };
  if (role !== 'HOST' && meta.pin && meta.pin !== pin) {
    detachClientFromRoom(ws);
  }
  const entry = rooms.get(pin);
  if (!entry) return undefined;

  entry.clients.add(ws);
  if (role === 'HOST') {
    entry.hostSocket = ws;
  }
  meta.pin = pin;
  meta.role = role;
  if (playerId !== undefined) {
    meta.playerId = playerId;
  }
  if (adminToken !== undefined) {
    meta.adminToken = adminToken;
  }
  clientMeta.set(ws, meta);
  return entry;
}

function broadcastRoomSync(entry: StoredRoom, exclude?: WebSocket): void {
  const msg = { type: 'ROOM_SYNC', payload: entry.state, ts: Date.now() };
  for (const client of entry.clients) {
    if (client !== exclude && client.readyState === WebSocket.OPEN) {
      sendJson(client, msg);
    }
  }
}

function closeRoomAndKickPlayers(pin: string, reason = 'Sesi ujian CBT telah ditutup oleh Dosen/Pengawas.'): boolean {
  const entry = rooms.get(pin);
  if (!entry) return false;

  const closeMsg = {
    type: 'ROOM_CLOSED',
    payload: { pin, reason },
    ts: Date.now(),
  };

  for (const client of Array.from(entry.clients)) {
    if (client !== entry.hostSocket && client.readyState === WebSocket.OPEN) {
      sendJson(client, closeMsg);
    }
    const meta = clientMeta.get(client);
    if (meta && meta.pin === pin) {
      meta.pin = null;
      meta.role = null;
    }
  }

  entry.clients.clear();
  entry.hostSocket = null;
  rooms.delete(pin);
  return true;
}

// Bersihkan room & sesi yang sudah kedaluwarsa secara berkala
setInterval(() => {
  const now = Date.now();
  for (const [pin, entry] of rooms.entries()) {
    if (now - entry.updatedAt > ROOM_TTL_MS && entry.clients.size === 0) {
      rooms.delete(pin);
    }
  }
  for (const [ip, record] of loginAttempts.entries()) {
    if (now > record.resetAt) {
      loginAttempts.delete(ip);
    }
  }
}, 15 * 60 * 1000);

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, platform: 'express', realtime: 'firestore' });
  });

  // Endpoint Login Dosen / Admin (verifikasi khusus di server)
  app.post('/api/admin/login', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const attempt = loginAttempts.get(clientIp);
    if (attempt && now < attempt.resetAt && attempt.count >= MAX_LOGIN_ATTEMPTS) {
      res.status(429).json({
        ok: false,
        error: 'Terlalu banyak percobaan login. Silakan coba lagi beberapa menit lagi.',
      });
      return;
    }

    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username.trim() || !password) {
      res.status(400).json({ ok: false, error: 'Username dan password wajib diisi.' });
      return;
    }

    if (!verifyAdminCredentials(username, password)) {
      const nextCount = attempt && now < attempt.resetAt ? attempt.count + 1 : 1;
      loginAttempts.set(clientIp, {
        count: nextCount,
        resetAt: attempt && now < attempt.resetAt ? attempt.resetAt : now + LOGIN_WINDOW_MS,
      });
      res.status(401).json({ ok: false, error: 'Username atau password salah!' });
      return;
    }

    loginAttempts.delete(clientIp);
    const cleanUser = username.trim();
    const token = createSessionToken(cleanUser);
    const { workspaceId, workspaceKey } = deriveHostWorkspaceCredentials(cleanUser);

    res.json({ ok: true, token, username: cleanUser, workspaceId, workspaceKey });
  });

  app.get('/api/admin/session', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    const session = getValidSession(token);
    if (!session) {
      res.status(401).json({ ok: false });
      return;
    }
    const { workspaceId, workspaceKey } = deriveHostWorkspaceCredentials(session.username);
    res.json({ ok: true, username: session.username, workspaceId, workspaceKey });
  });

  app.post('/api/admin/logout', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (token) {
      revokedTokens.add(token);
    }
    res.json({ ok: true });
  });

  // Endpoint khusus Dosen: Generate soal CBT otomatis menggunakan AI (Gemini 4 Hydrogen Interactions API)
  app.post('/api/ai/generate-questions', async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }

    const topic = String(req.body?.topic ?? '').trim();
    const count = Number(req.body?.count) || 10;
    const questionType = String(req.body?.questionType ?? 'mixed') as any;
    const difficulty = String(req.body?.difficulty ?? 'sedang') as any;
    const instructions = String(req.body?.instructions ?? '').trim();

    if (!topic) {
      res.status(400).json({ ok: false, error: 'Topik atau materi ujian wajib diisi.' });
      return;
    }

    try {
      const questions = await generateCbtQuestionsWithAi({
        topic,
        count,
        questionType,
        difficulty,
        instructions,
      });
      res.json({ ok: true, questions, count: questions.length });
    } catch (err: any) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
      res.status(status).json({
        ok: false,
        error: err?.message || 'Gagal menghasilkan soal dengan AI.',
      });
    }
  });

  // Endpoint khusus Dosen: ambil seluruh sesi/ruang CBT yang masih aktif agar tidak hilang setelah logout & login kembali
  app.get('/api/rooms', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Pengajar tidak valid. Silakan login kembali.' });
      return;
    }

    const sessions = Array.from(rooms.values())
      .filter((entry) => entry && entry.state && PIN_REGEX.test(entry.state.pin))
      .sort((a, b) => (a.createdAt || a.updatedAt) - (b.createdAt || b.updatedAt))
      .map((entry, idx) => ({
        id: entry.sessionId || `sess_${entry.state.pin}`,
        label: entry.label || `Sesi ${idx + 1}`,
        createdAt: entry.createdAt || entry.updatedAt || Date.now(),
        room: entry.state,
      }));

    res.json({ ok: true, sessions });
  });

  // Endpoint cari ruang CBT yang sedang aktif (memudahkan mahasiswa masuk langsung dengan NIM)
  app.get('/api/rooms/active', (_req, res) => {
    const activeEntries = Array.from(rooms.values())
      .filter((entry) => entry.state.phase === 'LOBBY' || entry.state.phase === 'QUESTION')
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (activeEntries.length === 0) {
      res.json({ ok: true, count: 0, room: null });
      return;
    }

    const latest = activeEntries[0].state;
    res.json({
      ok: true,
      count: activeEntries.length,
      room: {
        pin: latest.pin,
        phase: latest.phase,
        packId: latest.packId,
      },
    });
  });

  // Endpoint validasi & ambil state room berdasarkan PIN (untuk perangkat peserta lain)
  app.get('/api/rooms/:pin', (req, res) => {
    const pin = String(req.params.pin || '').trim();
    if (!PIN_REGEX.test(pin)) {
      res.status(400).json({ ok: false, error: 'Format PIN harus 6 digit angka.' });
      return;
    }
    const entry = rooms.get(pin);
    if (!entry) {
      res.status(404).json({ ok: false, error: 'Room tidak ditemukan.' });
      return;
    }
    res.json({ ok: true, room: entry.state });
  });

  // Endpoint verifikasi NIM tunggal untuk login mahasiswa (tanpa membuka daftar seluruh mahasiswa)
  app.get('/api/students/lookup/:nim', (req, res) => {
    const nim = normalizeNimValue(req.params.nim);
    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'Format NIM tidak valid (minimal 3 karakter huruf/angka).' });
      return;
    }
    const found = studentRoster.get(nim);
    if (!found) {
      res.status(404).json({ ok: false, error: 'NIM belum terdaftar di Data Mahasiswa.' });
      return;
    }
    res.json({ ok: true, student: found });
  });

  // Endpoint khusus Dosen: ambil daftar seluruh Data Mahasiswa
  app.get('/api/students', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    res.json({ ok: true, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: tambah / perbarui satu mahasiswa
  app.post('/api/students', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    const nim = normalizeNimValue(req.body?.nim);
    const name = String(req.body?.name ?? '').trim().slice(0, 80);
    const className = String(req.body?.className ?? '').trim().slice(0, 60);

    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'NIM wajib 3–32 karakter (angka/huruf tanpa spasi).' });
      return;
    }
    if (!name) {
      res.status(400).json({ ok: false, error: 'Nama lengkap mahasiswa wajib diisi.' });
      return;
    }

    const prev = studentRoster.get(nim);
    const record: StudentRosterRecord = {
      nim,
      name,
      className,
      locked: Boolean(prev?.locked),
      lockedAt: prev?.lockedAt || 0,
      lockReason: prev?.lockReason || '',
      violationCount: prev?.violationCount || 0,
      lockedPin: prev?.lockedPin || '',
      updatedAt: Date.now(),
    };
    const existed = Boolean(prev);
    studentRoster.set(nim, record);
    saveStudentsToDisk();
    res.json({ ok: true, updated: existed, student: record, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: impor massal Data Mahasiswa (hasil unggah Excel/CSV)
  app.post('/api/students/import', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    const rawList = Array.isArray(req.body?.students) ? req.body.students.slice(0, 2000) : [];
    if (rawList.length === 0) {
      res.status(400).json({ ok: false, error: 'Daftar mahasiswa yang diunggah kosong.' });
      return;
    }

    let added = 0;
    let updated = 0;
    let skipped = 0;
    const now = Date.now();

    for (const item of rawList) {
      const nim = normalizeNimValue(item?.nim);
      const name = String(item?.name ?? '').trim().slice(0, 80);
      const className = String(item?.className ?? '').trim().slice(0, 60);
      if (!NIM_REGEX.test(nim) || !name) {
        skipped++;
        continue;
      }
      const prev = studentRoster.get(nim);
      if (prev) {
        updated++;
      } else {
        added++;
      }
      studentRoster.set(nim, {
        nim,
        name,
        className,
        locked: Boolean(prev?.locked),
        lockedAt: prev?.lockedAt || 0,
        lockReason: prev?.lockReason || '',
        violationCount: prev?.violationCount || 0,
        lockedPin: prev?.lockedPin || '',
        updatedAt: now,
      });
    }

    saveStudentsToDisk();
    res.json({
      ok: true,
      added,
      updated,
      skipped,
      total: studentRoster.size,
      students: getSortedStudentRoster(),
    });
  });

  // Endpoint khusus Dosen: hapus satu mahasiswa berdasarkan NIM
  app.delete('/api/students/:nim', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    const nim = normalizeNimValue(req.params.nim);
    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'Format NIM tidak valid.' });
      return;
    }
    studentRoster.delete(nim);
    saveStudentsToDisk();
    res.json({ ok: true, students: getSortedStudentRoster() });
  });

  // Endpoint penguncian otomatis saat mahasiswa terdeteksi minimize / keluar layar ujian
  app.post('/api/students/:nim/lock', express.text({ type: ['text/plain', 'application/octet-stream'], limit: '16kb' }), (req, res) => {
    let parsedBody: Record<string, unknown> = {};
    if (req.body && typeof req.body === 'object') {
      parsedBody = req.body as Record<string, unknown>;
    } else if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
      try {
        parsedBody = JSON.parse(req.body) as Record<string, unknown>;
      } catch {}
    }

    const nim = normalizeNimValue(req.params.nim);
    const pin = String(parsedBody.pin || '').trim();
    const playerId = String(parsedBody.playerId || '').trim();
    const studentName = String(parsedBody.name || '').trim().slice(0, 80);
    const className = String(parsedBody.className || '').trim().slice(0, 60);
    const reason =
      String(parsedBody.reason || '').trim().slice(0, 200) ||
      'Terdeteksi minimize atau keluar dari layar ujian CBT.';

    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'Format NIM tidak valid.' });
      return;
    }

    const now = Date.now();
    const lockedAt = Math.max(0, Math.floor(Number(parsedBody.lockedAt) || 0)) || now;
    const entry = PIN_REGEX.test(pin) ? rooms.get(pin) : undefined;
    const targetPlayer = entry
      ? entry.state.players.find(
          (p) =>
            !p.isBot &&
            (p.id === playerId || normalizeNimValue(p.nim) === nim)
        )
      : undefined;

    const fromHost = Boolean(req.body?.fromHost);

    if (entry && (entry.state.phase === 'QUESTION' || entry.state.phase === 'FINAL') && targetPlayer && !targetPlayer.submitted) {
      const alreadyLockedSameEvent = Boolean(
        targetPlayer.locked && Math.abs((targetPlayer.lockedAt || 0) - lockedAt) < 10000
      );
      targetPlayer.score = 0;
      targetPlayer.lastDelta = 0;
      targetPlayer.lastBasePoints = 0;
      targetPlayer.lastStreakBonus = 0;
      targetPlayer.streak = 0;
      targetPlayer.correctCount = 0;
      targetPlayer.currentAnswer = null;
      targetPlayer.answerTimeLeft = 0;
      targetPlayer.answeredCount = 0;
      targetPlayer.submitted = false;
      targetPlayer.submittedAt = 0;
      targetPlayer.locked = true;
      targetPlayer.lockedAt = lockedAt;
      targetPlayer.lockReason = reason;
      if (!alreadyLockedSameEvent) {
        targetPlayer.violationCount = Math.min(50, (targetPlayer.violationCount || 0) + 1);
      }
      entry.updatedAt = now;

      if (!alreadyLockedSameEvent && !fromHost) {
        if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_VIOLATION',
            payload: {
              pin,
              playerId: targetPlayer.id,
              nim,
              name: targetPlayer.name || studentName || nim,
              reason,
              lockedAt,
              violationCount: targetPlayer.violationCount || 1,
            },
            ts: now,
          });
        }
        broadcastRoomSync(entry);
      }
    }

    let rosterEntry = studentRoster.get(nim);
    if (rosterEntry) {
      const alreadyLockedSameEvent = Boolean(
        rosterEntry.locked && Math.abs((rosterEntry.lockedAt || 0) - lockedAt) < 4000
      );
      rosterEntry.locked = true;
      rosterEntry.lockedAt = lockedAt;
      rosterEntry.lockReason = reason;
      if (!alreadyLockedSameEvent) {
        rosterEntry.violationCount = Math.min(100, (rosterEntry.violationCount || 0) + 1);
      }
      rosterEntry.lockedPin = PIN_REGEX.test(pin) ? pin : rosterEntry.lockedPin || '';
      rosterEntry.updatedAt = now;
      studentRoster.set(nim, rosterEntry);
      saveStudentsToDisk();
    } else if (studentName || targetPlayer?.name) {
      rosterEntry = {
        nim,
        name: targetPlayer?.name || studentName || nim,
        className: targetPlayer?.className || className || '',
        locked: true,
        lockedAt,
        lockReason: reason,
        violationCount: 1,
        lockedPin: PIN_REGEX.test(pin) ? pin : '',
        updatedAt: now,
      };
      studentRoster.set(nim, rosterEntry);
      saveStudentsToDisk();
    }

    res.json({ ok: true, locked: true, lockedAt, student: rosterEntry || null });
  });

  // Endpoint khusus Dosen: reset & buka kunci akun satu mahasiswa agar bisa login kembali
  app.post('/api/students/:nim/unlock', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    const nim = normalizeNimValue(req.params.nim);
    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'Format NIM tidak valid.' });
      return;
    }

    const now = Date.now();
    lastUnlockedAtByNim.set(nim, now);
    const rosterEntry = studentRoster.get(nim);
    if (rosterEntry) {
      rosterEntry.locked = false;
      rosterEntry.lockedAt = 0;
      rosterEntry.lockReason = '';
      rosterEntry.lockedPin = '';
      rosterEntry.updatedAt = now;
      studentRoster.set(nim, rosterEntry);
      saveStudentsToDisk();
    }

    // Buka kunci & pastikan jawaban tetap 0 di seluruh ruang ujian aktif untuk NIM tersebut
    for (const entry of rooms.values()) {
      let modified = false;
      for (const p of entry.state.players) {
        if (normalizeNimValue(p.nim) === nim || p.id === `nim_${nim.toLowerCase()}`) {
          p.locked = false;
          p.lockedAt = 0;
          p.lockReason = '';
          p.score = 0;
          p.lastDelta = 0;
          p.lastBasePoints = 0;
          p.lastStreakBonus = 0;
          p.streak = 0;
          p.correctCount = 0;
          p.currentAnswer = null;
          p.answerTimeLeft = 0;
          p.answeredCount = 0;
          p.submitted = false;
          p.submittedAt = 0;
          modified = true;
        }
      }
      if (modified) {
        entry.updatedAt = now;
        broadcastRoomSync(entry);
      }
    }

    res.json({ ok: true, student: rosterEntry || null, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: reset & buka kunci seluruh akun mahasiswa yang terkunci
  app.post('/api/students/unlock-all', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }

    const now = Date.now();
    let unlockedCount = 0;
    for (const [nim, rec] of studentRoster.entries()) {
      if (rec.locked) {
        rec.locked = false;
        rec.lockedAt = 0;
        rec.lockReason = '';
        rec.lockedPin = '';
        rec.updatedAt = now;
        studentRoster.set(nim, rec);
        lastUnlockedAtByNim.set(nim, now);
        unlockedCount++;
      }
    }
    if (unlockedCount > 0) saveStudentsToDisk();

    for (const entry of rooms.values()) {
      let modified = false;
      for (const p of entry.state.players) {
        if (p.locked) {
          const pNim = extractNimFromRoomPlayer(p);
          if (pNim) lastUnlockedAtByNim.set(pNim, now);
          p.locked = false;
          p.lockedAt = 0;
          p.lockReason = '';
          p.score = 0;
          p.correctCount = 0;
          p.answeredCount = 0;
          p.submitted = false;
          p.submittedAt = 0;
          modified = true;
        }
      }
      if (modified) {
        entry.updatedAt = now;
        broadcastRoomSync(entry);
      }
    }

    res.json({ ok: true, unlockedCount, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: hapus seluruh riwayat pelanggaran minimize/buka tab lain (reset violationCount)
  app.post('/api/students/clear-violations', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }

    const now = Date.now();
    let clearedCount = 0;
    for (const [nim, rec] of studentRoster.entries()) {
      if ((rec.violationCount || 0) > 0) {
        rec.violationCount = 0;
        rec.updatedAt = now;
        studentRoster.set(nim, rec);
        clearedCount++;
      }
    }
    if (clearedCount > 0) saveStudentsToDisk();

    for (const entry of rooms.values()) {
      let modified = false;
      for (const p of entry.state.players) {
        if ((p.violationCount || 0) > 0) {
          p.violationCount = 0;
          modified = true;
        }
      }
      if (modified) {
        entry.updatedAt = now;
        broadcastRoomSync(entry);
      }
    }

    res.json({ ok: true, clearedCount, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: hapus riwayat pelanggaran satu mahasiswa berdasarkan NIM
  app.post('/api/students/:nim/clear-violations', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    const nim = normalizeNimValue(req.params.nim);
    if (!NIM_REGEX.test(nim)) {
      res.status(400).json({ ok: false, error: 'Format NIM tidak valid.' });
      return;
    }

    const now = Date.now();
    const rosterEntry = studentRoster.get(nim);
    if (rosterEntry) {
      rosterEntry.violationCount = 0;
      rosterEntry.updatedAt = now;
      studentRoster.set(nim, rosterEntry);
      saveStudentsToDisk();
    }

    for (const entry of rooms.values()) {
      let modified = false;
      for (const p of entry.state.players) {
        if (normalizeNimValue(p.nim) === nim || p.id === `nim_${nim.toLowerCase()}`) {
          if ((p.violationCount || 0) > 0) {
            p.violationCount = 0;
            modified = true;
          }
        }
      }
      if (modified) {
        entry.updatedAt = now;
        broadcastRoomSync(entry);
      }
    }

    res.json({ ok: true, student: rosterEntry || null, students: getSortedStudentRoster() });
  });

  // Endpoint khusus Dosen: hapus seluruh Data Mahasiswa
  app.delete('/api/students', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
      return;
    }
    studentRoster.clear();
    saveStudentsToDisk();
    res.json({ ok: true, students: [] });
  });

  // Endpoint HTTP terautentikasi untuk registrasi/sinkronisasi awal room dari Host
  app.post('/api/rooms/:pin/sync', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Pengajar tidak valid. Silakan login kembali.' });
      return;
    }

    const pin = String(req.params.pin || '').trim();
    const room = req.body?.room as RoomState | undefined;
    if (!PIN_REGEX.test(pin) || !room || room.pin !== pin) {
      res.status(400).json({ ok: false, error: 'Data room tidak valid.' });
      return;
    }

    const incomingSessionId =
      typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim().slice(0, 64) : '';
    const incomingLabel =
      typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) : '';
    const incomingCreatedAt =
      typeof req.body?.createdAt === 'number' && req.body.createdAt > 0
        ? Math.floor(req.body.createdAt)
        : 0;

    let entry = rooms.get(pin);
    if (!entry) {
      entry = {
        state: room,
        hostSocket: null,
        clients: new Set(),
        updatedAt: Date.now(),
        sessionId: incomingSessionId || undefined,
        label: incomingLabel || undefined,
        createdAt: incomingCreatedAt || Date.now(),
      };
      rooms.set(pin, entry);
    } else {
      const { merged, unnotifiedLocks } = mergeIncomingHostRoomState(entry.state, room);
      entry.state = merged;
      entry.updatedAt = Date.now();
      if (incomingSessionId) entry.sessionId = incomingSessionId;
      if (incomingLabel) entry.label = incomingLabel;
      if (incomingCreatedAt && !entry.createdAt) entry.createdAt = incomingCreatedAt;
      if (unnotifiedLocks.length > 0 && entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
        for (const lp of unnotifiedLocks) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_VIOLATION',
            payload: {
              pin,
              playerId: lp.id,
              nim: extractNimFromRoomPlayer(lp),
              name: lp.name || 'Mahasiswa',
              reason: lp.lockReason || 'Terdeteksi minimize atau keluar dari layar ujian CBT.',
              lockedAt: lp.lockedAt || Date.now(),
              violationCount: lp.violationCount || 1,
            },
            ts: Date.now(),
          });
        }
      }
    }

    broadcastRoomSync(entry);
    res.json({ ok: true });
  });

  // Endpoint HTTP terautentikasi untuk menutup room & mengeluarkan seluruh peserta
  app.post('/api/rooms/:pin/close', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!getValidSession(token)) {
      res.status(401).json({ ok: false, error: 'Sesi Pengajar tidak valid.' });
      return;
    }

    const pin = String(req.params.pin || '').trim();
    if (!PIN_REGEX.test(pin)) {
      res.status(400).json({ ok: false, error: 'Format PIN tidak valid.' });
      return;
    }

    closeRoomAndKickPlayers(pin);
    res.json({ ok: true });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    clientMeta.set(ws, { pin: null, role: null, playerId: null, adminToken: null });

    ws.on('message', (raw) => {
      let msg: { type?: string; payload?: any; token?: string };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      const { type, payload, token } = msg;

      if (type === 'ROOM_SYNC') {
        const room = payload as RoomState | undefined;
        if (!room || !PIN_REGEX.test(String(room.pin || ''))) return;

        const meta = clientMeta.get(ws);
        const effectiveToken = typeof token === 'string' ? token : meta?.adminToken;
        if (!getValidSession(effectiveToken)) {
          sendJson(ws, {
            type: 'ERROR',
            payload: { message: 'Sesi Pengajar berakhir. Silakan login kembali.' },
          });
          return;
        }

        let entry = rooms.get(room.pin);
        let unnotifiedLocks: RoomPlayer[] = [];
        if (!entry) {
          entry = {
            state: room,
            hostSocket: ws,
            clients: new Set([ws]),
            updatedAt: Date.now(),
          };
          rooms.set(room.pin, entry);
        } else {
          const mergedResult = mergeIncomingHostRoomState(entry.state, room);
          entry.state = mergedResult.merged;
          unnotifiedLocks = mergedResult.unnotifiedLocks;
          entry.updatedAt = Date.now();
        }
        attachClientToRoom(ws, room.pin, 'HOST', null, effectiveToken || null);
        if (unnotifiedLocks.length > 0 && ws.readyState === WebSocket.OPEN) {
          for (const lp of unnotifiedLocks) {
            sendJson(ws, {
              type: 'PLAYER_VIOLATION',
              payload: {
                pin: room.pin,
                playerId: lp.id,
                nim: extractNimFromRoomPlayer(lp),
                name: lp.name || 'Mahasiswa',
                reason: lp.lockReason || 'Terdeteksi minimize atau keluar dari layar ujian CBT.',
                lockedAt: lp.lockedAt || Date.now(),
                violationCount: lp.violationCount || 1,
              },
              ts: Date.now(),
            });
          }
        }
        broadcastRoomSync(entry, ws);
        return;
      }

      if (type === 'ROOM_SUBSCRIBE') {
        const pin = String(payload?.pin || '').trim();
        const playerId = payload?.playerId ? String(payload.playerId) : null;
        if (!PIN_REGEX.test(pin)) return;

        const entry = attachClientToRoom(ws, pin, 'PLAYER', playerId);
        if (entry) {
          sendJson(ws, { type: 'ROOM_SYNC', payload: entry.state, ts: Date.now() });
        }
        // Jangan kirim ROOM_CLOSED jika PIN tidak ada di memori Express karena ruang bisa aktif di Cloud Firestore
        return;
      }

      if (type === 'PLAYER_JOIN') {
        const pin = String(payload?.pin || '').trim();
        const player = payload?.player;
        if (!PIN_REGEX.test(pin) || !player || !player.id || !player.name) return;

        const entry = attachClientToRoom(ws, pin, 'PLAYER', String(player.id));
        if (!entry) {
          sendJson(ws, {
            type: 'ROOM_CLOSED',
            payload: { pin, reason: 'Room dengan PIN tersebut sudah ditutup atau tidak ditemukan.' },
          });
          return;
        }
        if (entry.state.phase !== 'LOBBY') {
          sendJson(ws, { type: 'ERROR', payload: { message: 'Game dengan PIN tersebut sudah dimulai atau selesai.' } });
          return;
        }

        const cleanPlayerNim = normalizeNimValue(player.nim);
        const rosterRec = cleanPlayerNim ? studentRoster.get(cleanPlayerNim) : undefined;
        const existingInRoom = entry.state.players.find((p) => p.id === player.id);
        if (rosterRec?.locked || existingInRoom?.locked) {
          sendJson(ws, {
            type: 'ERROR',
            payload: {
              message:
                'Akun Anda terkunci karena terdeteksi minimize/keluar dari layar ujian. Minta Dosen untuk mereset akun Anda terlebih dahulu.',
            },
          });
          return;
        }

        if (!existingInRoom) {
          entry.state.players.push({
            id: String(player.id),
            name: String(player.name).slice(0, 80),
            nim: cleanPlayerNim,
            className: String(player.className ?? '').trim().slice(0, 60),
            avatar: player.avatar,
            score: 0,
            lastDelta: 0,
            lastBasePoints: 0,
            lastStreakBonus: 0,
            streak: 0,
            correctCount: 0,
            isBot: false,
            currentAnswer: null,
            answerTimeLeft: 0,
            answeredCount: 0,
            submitted: false,
            submittedAt: 0,
            locked: false,
            lockedAt: 0,
            lockReason: '',
            violationCount: 0,
          });
          entry.updatedAt = Date.now();
        }

        if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_JOIN',
            payload: { pin, player },
            ts: Date.now(),
          });
        }

        for (const client of entry.clients) {
          if (client !== entry.hostSocket && client.readyState === WebSocket.OPEN) {
            sendJson(client, { type: 'ROOM_SYNC', payload: entry.state, ts: Date.now() });
          }
        }
        return;
      }

      if (type === 'PLAYER_LEAVE') {
        const pin = String(payload?.pin || '').trim();
        const playerId = String(payload?.playerId || '').trim();
        if (!PIN_REGEX.test(pin) || !playerId) return;

        const entry = rooms.get(pin);
        if (!entry) return;

        const prevLen = entry.state.players.length;
        entry.state.players = entry.state.players.filter((p) => p.id !== playerId);
        if (entry.state.players.length !== prevLen) {
          entry.updatedAt = Date.now();
          if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
            sendJson(entry.hostSocket, {
              type: 'PLAYER_LEAVE',
              payload: { pin, playerId },
              ts: Date.now(),
            });
          }
          for (const client of entry.clients) {
            if (client !== ws && client !== entry.hostSocket && client.readyState === WebSocket.OPEN) {
              sendJson(client, { type: 'ROOM_SYNC', payload: entry.state, ts: Date.now() });
            }
          }
        }
        detachClientFromRoom(ws);
        return;
      }

      if (type === 'PLAYER_ANSWER') {
        const pin = String(payload?.pin || '').trim();
        if (!PIN_REGEX.test(pin)) return;

        const entry = rooms.get(pin);
        if (!entry) return;

        if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_ANSWER',
            payload,
            ts: Date.now(),
          });
        }
        return;
      }

      if (type === 'PLAYER_PROGRESS') {
        const pin = String(payload?.pin || '').trim();
        const playerId = String(payload?.playerId || '').trim();
        if (!PIN_REGEX.test(pin) || !playerId) return;

        const entry = rooms.get(pin);
        if (!entry) return;

        const target = entry.state.players.find((p) => p.id === playerId);
        if (target && !target.submitted) {
          target.answeredCount = Math.max(0, Math.min(200, Math.floor(Number(payload?.answeredCount) || 0)));
          entry.updatedAt = Date.now();
        }

        if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_PROGRESS',
            payload,
            ts: Date.now(),
          });
        }
        return;
      }

      if (type === 'PLAYER_CBT_SUBMIT') {
        const pin = String(payload?.pin || '').trim();
        const playerId = String(payload?.playerId || '').trim();
        if (!PIN_REGEX.test(pin) || !playerId) return;

        const entry = rooms.get(pin);
        if (!entry) return;

        const target = entry.state.players.find((p) => p.id === playerId);
        if (target && !target.submitted) {
          target.answeredCount = Math.max(0, Math.min(200, Math.floor(Number(payload?.answeredCount) || 0)));
          target.correctCount = Math.max(0, Math.min(200, Math.floor(Number(payload?.correctCount) || 0)));
          if (typeof payload?.objCorrectCount === 'number' && Number.isFinite(payload.objCorrectCount)) {
            target.objCorrectCount = Math.max(0, Math.min(200, Math.floor(payload.objCorrectCount)));
          }
          const rawScore = Number(payload?.score);
          target.score = Number.isFinite(rawScore) && rawScore > 0
            ? Math.min(1000000, Math.round(rawScore * 100) / 100)
            : 0;
          target.answerTimeLeft = Math.max(0, Math.min(10800, Math.floor(Number(payload?.answerTimeLeft) || 0)));
          target.submitted = true;
          target.submittedAt = Math.max(0, Math.floor(Number(payload?.submittedAt) || Date.now()));
          if (payload?.isianResponses && typeof payload.isianResponses === 'object' && !Array.isArray(payload.isianResponses)) {
            target.isianResponses = payload.isianResponses as Record<string, unknown>;
          }
          target.isianOverrides = {};
          entry.updatedAt = Date.now();
        }

        if (entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_CBT_SUBMIT',
            payload,
            ts: Date.now(),
          });
        }
        return;
      }

      if (type === 'PLAYER_VIOLATION') {
        const pin = String(payload?.pin || '').trim();
        const playerId = String(payload?.playerId || '').trim();
        const nim = normalizeNimValue(payload?.nim);
        const studentName = String(payload?.name || '').trim().slice(0, 80);
        const reason =
          String(payload?.reason || '').trim().slice(0, 200) ||
          'Terdeteksi minimize atau keluar dari layar ujian CBT.';
        if (!PIN_REGEX.test(pin) || !playerId) return;

        const now = Date.now();
        const lockedAt = Math.max(0, Math.floor(Number(payload?.lockedAt) || 0)) || now;
        const entry = rooms.get(pin);
        const target =
          entry && (entry.state.phase === 'QUESTION' || entry.state.phase === 'FINAL')
            ? entry.state.players.find(
                (p) => !p.isBot && (p.id === playerId || (nim && normalizeNimValue(p.nim) === nim))
              )
            : undefined;

        if (entry && target && !target.submitted) {
          const alreadyLockedSameEvent = Boolean(
            target.locked && Math.abs((target.lockedAt || 0) - lockedAt) < 4000
          );
          target.score = 0;
          target.lastDelta = 0;
          target.lastBasePoints = 0;
          target.lastStreakBonus = 0;
          target.streak = 0;
          target.correctCount = 0;
          target.currentAnswer = null;
          target.answerTimeLeft = 0;
          target.answeredCount = 0;
          target.submitted = false;
          target.submittedAt = 0;
          target.locked = true;
          target.lockedAt = lockedAt;
          target.lockReason = reason;
          if (!alreadyLockedSameEvent) {
            target.violationCount = Math.min(50, (target.violationCount || 0) + 1);
          }
          entry.updatedAt = now;
        }

        const effectiveNim = nim || normalizeNimValue(target?.nim);
        if (effectiveNim) {
          const rosterRec = studentRoster.get(effectiveNim);
          if (rosterRec) {
            const alreadyLockedSameEvent = Boolean(
              rosterRec.locked && Math.abs((rosterRec.lockedAt || 0) - lockedAt) < 4000
            );
            rosterRec.locked = true;
            rosterRec.lockedAt = lockedAt;
            rosterRec.lockReason = reason;
            if (!alreadyLockedSameEvent) {
              rosterRec.violationCount = Math.min(100, (rosterRec.violationCount || 0) + 1);
            }
            rosterRec.lockedPin = pin;
            rosterRec.updatedAt = now;
            studentRoster.set(effectiveNim, rosterRec);
            saveStudentsToDisk();
          } else if (studentName || target?.name) {
            studentRoster.set(effectiveNim, {
              nim: effectiveNim,
              name: target?.name || studentName || effectiveNim,
              className: target?.className || '',
              locked: true,
              lockedAt,
              lockReason: reason,
              violationCount: 1,
              lockedPin: pin,
              updatedAt: now,
            });
            saveStudentsToDisk();
          }
        }

        if (entry && entry.hostSocket && entry.hostSocket.readyState === WebSocket.OPEN) {
          sendJson(entry.hostSocket, {
            type: 'PLAYER_VIOLATION',
            payload: {
              pin,
              playerId: target?.id || playerId,
              nim: effectiveNim,
              name: target?.name || studentName || effectiveNim || 'Mahasiswa',
              reason,
              lockedAt,
              violationCount: target?.violationCount || 1,
            },
            ts: now,
          });
        }
        if (entry) {
          broadcastRoomSync(entry, ws);
        }
        return;
      }

      if (type === 'ROOM_CLOSE') {
        const pin = String(payload?.pin || '').trim();
        if (!PIN_REGEX.test(pin)) return;

        const entry = rooms.get(pin);
        const meta = clientMeta.get(ws);
        const effectiveToken = typeof token === 'string' ? token : meta?.adminToken;
        const isAuthorizedHost =
          (entry && entry.hostSocket === ws) || Boolean(getValidSession(effectiveToken));

        if (!isAuthorizedHost) return;

        closeRoomAndKickPlayers(pin);
        if (meta && meta.pin === pin && meta.role !== 'HOST') {
          detachClientFromRoom(ws);
        }
      }
    });

    ws.on('close', () => {
      detachClientFromRoom(ws);
    });
  });

  // Pastikan permintaan /api/* yang tidak cocok tidak jatuh ke Vite middleware atau SPA HTML
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan.' });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`UAS Studi Qur'an CBT server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
