import { sendApiJson } from './_auth.js';

export default function handler(_req: any, res: any) {
  sendApiJson(res, 200, { ok: true, platform: 'vercel', realtime: 'firestore' });
}
