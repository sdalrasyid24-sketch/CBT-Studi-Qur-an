import { GoogleGenAI } from '@google/genai';

export type GeneratedQuestionType = 'mcq' | 'tf' | 'arrange' | 'isian';

export interface GeneratedCbtQuestion {
  type: GeneratedQuestionType;
  topic: string;
  arabic: string;
  q: string;
  options?: string[];
  correct?: number;
  words?: string[];
  explanation: string;
}

export interface GenerateQuestionsInput {
  topic: string;
  count?: number;
  questionType?: 'mixed' | GeneratedQuestionType;
  difficulty?: 'mudah' | 'sedang' | 'sulit';
  instructions?: string;
}

let cachedClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Konfigurasi GEMINI_API_KEY belum tersedia pada server.');
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedClient;
}

function clampText(raw: unknown, maxLen: number, fallback = ''): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return fallback.slice(0, maxLen);
  return trimmed.slice(0, maxLen);
}

function normalizeGeneratedQuestion(
  item: any,
  fallbackTopic: string,
  forcedType?: GeneratedQuestionType | null
): GeneratedCbtQuestion | null {
  if (!item || typeof item !== 'object') return null;

  const rawType = String(item.type || '').trim().toLowerCase();
  const resolvedType: GeneratedQuestionType = forcedType
    ? forcedType
    : rawType === 'isian' || rawType === 'tf' || rawType === 'arrange'
      ? (rawType as GeneratedQuestionType)
      : 'mcq';

  const qText = clampText(item.q || item.question, 500, '');
  if (!qText) return null;

  const topic = clampText(item.topic || fallbackTopic, 120, fallbackTopic || 'Materi CBT');
  const arabic = clampText(item.arabic || '', 500, '');
  const explanation = clampText(
    item.explanation,
    1000,
    'Pembahasan soal dibuat oleh AI dan dapat disesuaikan kembali oleh Dosen.'
  );

  if (resolvedType === 'isian') {
    const rawWords = Array.isArray(item.words)
      ? item.words
      : typeof item.answer === 'string'
        ? item.answer.split('|')
        : Array.isArray(item.options) && item.options.length > 0
          ? [item.options[Number(item.correct) || 0] || item.options[0]]
          : [];
    const words = rawWords
      .map((w: unknown) => clampText(w, 80, ''))
      .filter(Boolean)
      .slice(0, 12);
    if (words.length < 1) return null;
    return {
      type: 'isian',
      topic,
      arabic,
      q: qText,
      words,
      explanation,
    };
  }

  if (resolvedType === 'arrange') {
    const rawWords = Array.isArray(item.words) ? item.words : [];
    const words = rawWords
      .map((w: unknown) => clampText(w, 80, ''))
      .filter(Boolean)
      .slice(0, 12);
    if (words.length < 2) return null;
    return {
      type: 'arrange',
      topic,
      arabic,
      q: qText,
      words,
      explanation,
    };
  }

  if (resolvedType === 'tf') {
    const correctVal = Number(item.correct) === 1 ? 1 : 0;
    return {
      type: 'tf',
      topic,
      arabic,
      q: qText,
      options: ['Benar (صَحِيحٌ)', 'Salah (خَطَأٌ)'],
      correct: correctVal,
      explanation,
    };
  }

  const rawOpts = Array.isArray(item.options) ? item.options : [];
  const options = rawOpts
    .map((o: unknown) => clampText(o, 200, ''))
    .filter(Boolean)
    .slice(0, 4);
  if (options.length < 4) return null;

  const parsedCorrect = Math.floor(Number(item.correct) || 0);
  const correct = parsedCorrect >= 0 && parsedCorrect <= 3 ? parsedCorrect : 0;

  return {
    type: 'mcq',
    topic,
    arabic,
    q: qText,
    options,
    correct,
    explanation,
  };
}

function extractJsonPayload(rawText: string): any {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;
  return JSON.parse(candidate);
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY')) {
    return { status: 503, message: raw };
  }
  if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.toLowerCase().includes('high demand')) {
    return {
      status: 503,
      message: 'Layanan AI sedang mengalami lonjakan permintaan sementara (503). Silakan klik Buat Soal kembali dalam beberapa detik.',
    };
  }
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message: 'Batas kuota permintaan AI sedang penuh. Tunggu beberapa saat lalu coba lagi.',
    };
  }
  if (raw.includes('403') || raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      message: 'Kunci API AI tidak valid atau belum memiliki izin. Periksa pengaturan Secrets aplikasi.',
    };
  }
  return {
    status: 500,
    message: `Gagal menghasilkan soal dengan AI: ${raw.slice(0, 220)}`,
  };
}

export async function generateCbtQuestionsWithAi(
  input: GenerateQuestionsInput
): Promise<GeneratedCbtQuestion[]> {
  const topic = clampText(input.topic, 180, '');
  if (!topic) {
    throw new Error('Topik atau materi ujian wajib diisi.');
  }

  const count = Math.max(1, Math.min(30, Math.floor(Number(input.count) || 10)));
  const qTypeMode =
    input.questionType === 'mcq' ||
    input.questionType === 'isian' ||
    input.questionType === 'tf' ||
    input.questionType === 'arrange'
      ? input.questionType
      : 'mixed';
  const difficulty =
    input.difficulty === 'mudah' || input.difficulty === 'sulit' ? input.difficulty : 'sedang';
  const instructions = clampText(input.instructions || '', 3000, '');

  const typeInstruction =
    qTypeMode === 'mcq'
      ? `Semua ${count} soal WAJIB bertipe "mcq" (Pilihan Ganda dengan tepat 4 opsi string di field "options", serta "correct" berupa angka 0..3).`
      : qTypeMode === 'isian'
        ? `Semua ${count} soal WAJIB bertipe "isian" (Isian singkat; isi field "words" dengan 2 sampai 6 variasi kunci jawaban yang benar dan singkat, serta kosongkan "options": []).`
        : qTypeMode === 'tf'
          ? `Semua ${count} soal WAJIB bertipe "tf" (Benar/Salah; field "options": ["Benar (صَحِيحٌ)", "Salah (خَطَأٌ)"], "correct": 0 untuk Benar atau 1 untuk Salah).`
          : qTypeMode === 'arrange'
            ? `Semua ${count} soal WAJIB bertipe "arrange" (Susun kata/potongan kalimat atau ayat secara berurutan; field "words" berisi 3 sampai 8 potongan kata berurutan yang benar).`
            : `Buat campuran proporsional: sekitar 80% bertipe "mcq" (Pilihan Ganda 4 opsi) dan 20% bertipe "isian" (Isian Singkat dengan 2–5 variasi kunci jawaban pada field "words").`;

  const difficultyDesc =
    difficulty === 'mudah'
      ? 'Pemahaman konsep inti (C2-C3) dengan pengecoh yang tetap realistis dan memerlukan ketelitian membaca.'
      : difficulty === 'sulit'
        ? 'Dominan HOTS tingkat tinggi (C4-C6): studi kasus analitis, kritik metodologi, perbandingan pendapat ulama, serta pengecoh yang sangat mirip dan menjebak.'
        : 'Campuran proporsional: sekitar 55% soal HOTS (C4-C5 analisis kasus, perbandingan konsep/pendapat ulama, evaluasi kekeliruan) dan 45% soal pemahaman-aplikasi tajam (C2-C3), bukan seluruhnya HOTS, tetapi seluruh soal objektif WAJIB memiliki pilihan pengecoh yang sangat meyakinkan dan membuat ragu jika mahasiswa tidak paham dan teliti.';

  const systemInstruction = [
    'Anda adalah Dosen Ahli penyusun soal Computer-Based Test (CBT) perguruan tinggi di Indonesia, khususnya bidang Studi Qur\'an, Ulumul Qur\'an, Bahasa Arab, serta mata kuliah keislaman dan akademik umum.',
    'Tugas Anda: menyusun soal ujian CBT yang akurat secara ilmiah, tajam, lengkap dengan kunci jawaban yang tak terbantahkan dan pembahasan ringkas.',
    'PRINSIP WAJIB PENYUSUNAN PILIHAN JAWABAN OBJEKTIF (MCQ) AGAR MENJEBAK & BERKUALITAS:',
    '- DILARANG KERAS membuat opsi pengecoh yang konyol, jelas salah, terlalu pendek, atau mudah ditebak tanpa belajar.',
    '- Keempat opsi (A, B, C, D) WAJIB memiliki panjang kalimat yang hampir setara, nada akademis yang sama-sama meyakinkan, dan memakai terminologi ilmiah yang relevan.',
    '- Gunakan teknik pengecoh tingkat universitas: (a) pernyataan setengah benar yang keliru pada syarat/klausa kedua, (b) pertukaran halus antar-istilah/tokoh/kaidah yang berdekatan, (c) overgeneralisasi halus ("seluruh" padahal "sebagian/jumhur"), atau (d) miskonsepsi umum mahasiswa yang terdengar logis sekilas.',
    '- Pastikan tetap hanya ada SATU jawaban yang benar secara ilmiah berdasarkan referensi otoritatif, sementara 3 pengecoh lainnya membuat mahasiswa yang kurang teliti atau belum paham betul menjadi bimbang.',
    '- Sebarkan indeks "correct" secara merata antara 0, 1, 2, dan 3 (jangan selalu 0).',
    'Aturan ketat format tiap tipe soal:',
    '1. "mcq": wajib memiliki field "options" berisi TEPAT 4 pilihan jawaban (masing-masing 1-190 karakter) dan "correct" (integer 0, 1, 2, atau 3).',
    '2. "isian": wajib memiliki field "words" berisi 1-6 variasi kunci jawaban singkat yang diakui benar (contoh: ["Asbab al-Nuzul", "Asbabun Nuzul"]), serta "options": [].',
    '3. "tf": wajib memiliki "options": ["Benar (صَحِيحٌ)", "Salah (خَطَأٌ)"] dan "correct": 0 atau 1.',
    '4. "arrange": wajib memiliki field "words" berisi 3-8 potongan kata/ayat sesuai urutan benar.',
    '5. Field "arabic": opsional (isi lafal Arab berharakat lengkap jika relevan dengan topik al-Qur\'an/Arab, atau string kosong "" jika tidak diperlukan).',
    '6. Panjang teks: "topic" <= 110 karakter, "q" <= 480 karakter, "explanation" <= 900 karakter, tiap opsi <= 190 karakter, tiap kata "words" <= 75 karakter.',
    '7. Hindari membuat soal duplikat atau jawaban yang bisa ditebak dari panjang kalimat.',
  ].join('\n');

  const prompt = [
    `Buatlah TEPAT ${count} soal CBT berkualitas tinggi dalam Bahasa Indonesia.`,
    `Topik / Materi Utama: ${topic}`,
    `Tingkat Kesulitan: ${difficultyDesc}`,
    `Ketentuan Tipe Soal: ${typeInstruction}`,
    instructions ? `Catatan / Bahan Ajar Khusus dari Dosen:\n${instructions}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const ai = getGeminiClient();

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: prompt,
        system_instruction: systemInstruction,
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              questions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    type: { type: 'string', enum: ['mcq', 'tf', 'arrange', 'isian'] },
                    topic: { type: 'string' },
                    arabic: { type: 'string' },
                    q: { type: 'string' },
                    options: { type: 'array', items: { type: 'string' } },
                    correct: { type: 'integer' },
                    words: { type: 'array', items: { type: 'string' } },
                    explanation: { type: 'string' },
                  },
                  required: ['type', 'topic', 'q', 'explanation'],
                },
              },
            },
            required: ['questions'],
          },
        },
      });

      const rawOutput = interaction.output_text?.trim() || '';
      if (!rawOutput) {
        throw new Error('Model AI tidak mengembalikan teks JSON.');
      }

      const parsed = extractJsonPayload(rawOutput);
      const rawArray = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.questions)
          ? parsed.questions
          : [];

      const forced = qTypeMode === 'mixed' ? null : qTypeMode;
      const normalized: GeneratedCbtQuestion[] = [];
      for (const item of rawArray) {
        const clean = normalizeGeneratedQuestion(item, topic, forced);
        if (clean) normalized.push(clean);
        if (normalized.length >= 30) break;
      }

      if (normalized.length === 0) {
        throw new Error('Tidak ada soal valid dari hasil AI. Coba perjelas topik atau instruksi.');
      }

      return normalized;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('500') ||
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.toLowerCase().includes('high demand') ||
        msg.includes('fetch') ||
        msg.includes('network');
      if (attempt < 2 && isTransient) {
        const delayMs = 1200 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      break;
    }
  }

  const formatted = formatGeminiError(lastErr);
  const finalErr = new Error(formatted.message) as Error & { statusCode?: number };
  finalErr.statusCode = formatted.status;
  throw finalErr;
}
