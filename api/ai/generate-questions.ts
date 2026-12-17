import {
  extractBearerToken,
  readJsonBody,
  sendApiJson,
  verifySessionToken,
} from '../_auth.js';
import { generateCbtQuestionsWithAi } from '../_gemini.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    sendApiJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  const token = extractBearerToken(req.headers?.authorization);
  const session = verifySessionToken(token);
  if (!session) {
    sendApiJson(res, 401, { ok: false, error: 'Sesi Dosen tidak valid. Silakan login kembali.' });
    return;
  }

  const body = await readJsonBody(req);
  const topic = String(body?.topic || '').trim();
  const count = Number(body?.count) || 10;
  const questionType = String(body?.questionType || 'mixed') as any;
  const difficulty = String(body?.difficulty || 'sedang') as any;
  const instructions = String(body?.instructions || '').trim();

  if (!topic) {
    sendApiJson(res, 400, { ok: false, error: 'Topik atau materi ujian wajib diisi.' });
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
    sendApiJson(res, 200, { ok: true, questions, count: questions.length });
  } catch (err: any) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    sendApiJson(res, status, {
      ok: false,
      error: err?.message || 'Gagal menghasilkan soal dengan AI.',
    });
  }
}
