import crypto from 'crypto';

const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD_SALT = 'nahwuhoot_mahad_v1_salt';
// Hash scrypt terverifikasi untuk default password (lughoh123)
const DEFAULT_ADMIN_PASSWORD_HASH =
  'c815e2ad0a3d91f544b774f293794dd4f5b7863c7465db04821ddfa7b1e897f4a495050dc1eeb3b3838105756d23dbb7dc9a2de8510d61789b871705d8cc096f';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function getSessionSecret(): string {
  return (
    process.env.ADMIN_SESSION_SECRET ||
    `${DEFAULT_ADMIN_PASSWORD_SALT}:${DEFAULT_ADMIN_PASSWORD_HASH}`
  );
}

export function verifyAdminCredentials(username: string, password: string): boolean {
  const expectedUsername = (process.env.ADMIN_USERNAME || DEFAULT_ADMIN_USERNAME).trim();
  const cleanUser = String(username || '').trim();
  const rawPass = String(password || '');

  const userBuf = Buffer.from(cleanUser, 'utf8');
  const expectedUserBuf = Buffer.from(expectedUsername, 'utf8');
  const userMatches =
    userBuf.length === expectedUserBuf.length &&
    crypto.timingSafeEqual(userBuf, expectedUserBuf);

  let passMatches = false;
  if (process.env.ADMIN_PASSWORD) {
    const passBuf = Buffer.from(rawPass, 'utf8');
    const expectedPassBuf = Buffer.from(process.env.ADMIN_PASSWORD, 'utf8');
    passMatches =
      passBuf.length === expectedPassBuf.length &&
      crypto.timingSafeEqual(passBuf, expectedPassBuf);
  } else {
    const derived = crypto.scryptSync(rawPass, DEFAULT_ADMIN_PASSWORD_SALT, 64);
    const expectedHash = Buffer.from(DEFAULT_ADMIN_PASSWORD_HASH, 'hex');
    passMatches =
      derived.length === expectedHash.length &&
      crypto.timingSafeEqual(derived, expectedHash);
  }

  return userMatches && passMatches;
}

export function createSessionToken(username: string): string {
  const payload = {
    u: username.trim(),
    exp: Date.now() + SESSION_TTL_MS,
    n: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function deriveHostWorkspaceCredentials(username: string): {
  workspaceId: string;
  workspaceKey: string;
} {
  const cleanUser = String(username || DEFAULT_ADMIN_USERNAME).trim().toLowerCase() || DEFAULT_ADMIN_USERNAME;
  const secret = getSessionSecret();
  const idDigest = crypto
    .createHmac('sha256', secret)
    .update(`host_workspace_id:v1:${cleanUser}`)
    .digest('hex')
    .slice(0, 24);
  const keyDigest = crypto
    .createHmac('sha256', secret)
    .update(`host_workspace_key:v1:${cleanUser}`)
    .digest('hex')
    .slice(0, 48);
  return {
    workspaceId: `ws_${idDigest}`,
    workspaceKey: keyDigest,
  };
}

export function verifySessionToken(
  token: string | null | undefined
): { username: string; expiresAt: number } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      u?: string;
      exp?: number;
    };
    if (
      typeof decoded.u !== 'string' ||
      !decoded.u.trim() ||
      typeof decoded.exp !== 'number' ||
      Date.now() > decoded.exp
    ) {
      return null;
    }
    return { username: decoded.u, expiresAt: decoded.exp };
  } catch {
    return null;
  }
}

export function extractBearerToken(headerValue?: string | string[]): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export async function readJsonBody(req: any): Promise<Record<string, any>> {
  if (req && req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req?.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk: Buffer | string) => {
      raw += chunk.toString();
      if (raw.length > 1024 * 1024) {
        req.destroy();
        resolve({});
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

export function sendApiJson(res: any, statusCode: number, payload: Record<string, unknown>) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}
