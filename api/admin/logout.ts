import { sendApiJson } from '../_auth.js';

export default function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    sendApiJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  sendApiJson(res, 200, { ok: true });
}
