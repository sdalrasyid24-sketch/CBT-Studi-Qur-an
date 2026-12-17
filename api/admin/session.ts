import {
  deriveHostWorkspaceCredentials,
  extractBearerToken,
  sendApiJson,
  verifySessionToken,
} from '../_auth.js';

export default function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    sendApiJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  const token = extractBearerToken(req.headers?.authorization);
  const session = verifySessionToken(token);
  if (!session) {
    sendApiJson(res, 401, { ok: false });
    return;
  }

  const { workspaceId, workspaceKey } = deriveHostWorkspaceCredentials(session.username);
  sendApiJson(res, 200, { ok: true, username: session.username, workspaceId, workspaceKey });
}
