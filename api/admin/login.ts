import {
  createSessionToken,
  deriveHostWorkspaceCredentials,
  readJsonBody,
  sendApiJson,
  verifyAdminCredentials,
} from '../_auth.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    sendApiJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  const body = await readJsonBody(req);
  const username = typeof body?.username === 'string' ? body.username : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!username.trim() || !password) {
    sendApiJson(res, 400, { ok: false, error: 'Username dan password wajib diisi.' });
    return;
  }

  if (!verifyAdminCredentials(username, password)) {
    sendApiJson(res, 401, { ok: false, error: 'Username atau password salah!' });
    return;
  }

  const cleanUser = username.trim();
  const token = createSessionToken(cleanUser);
  const { workspaceId, workspaceKey } = deriveHostWorkspaceCredentials(cleanUser);
  sendApiJson(res, 200, { ok: true, token, username: cleanUser, workspaceId, workspaceKey });
}
