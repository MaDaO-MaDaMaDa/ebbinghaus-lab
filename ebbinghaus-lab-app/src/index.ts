import { Hono, Context, Next } from 'hono';
import { sign, verify } from 'hono/jwt';
import { cors } from 'hono/cors';
import {
  EBBINGHAUS_INTERVALS_HOURS,
  STEP_MEMORY_STRENGTHS,
  formatUtcDateTime,
  parseUtcTimestamp,
  addHoursToDate,
  computeReviewTransition,
} from './ebbinghaus';

type Bindings = {
  DB: D1Database;
  JWT_SECRET?: string;
  ALLOWED_ORIGINS?: string;
};

type Item = {
  id: string;
  user_id: string;
  topic: string;
  memo: string | null;
  target_mastery: number;
  memory_strength: number;
  interval_days: number;
  review_step: number;
  is_completed: number;
  last_reviewed_at: string | null;
  next_review_due: string | null;
  last_notified_at: string | null;
  created_at: string;
  updated_at: string | null;
  deleted_at: string | null;
};

type User = {
  id: string;
  username: string;
  password_hash: string;
  is_admin?: number | null;
  plain_password?: string | null;
  plain_password_expires_at?: number | null;
  created_at: string;
};

type SyncOpType = 'create' | 'update' | 'review' | 'delete';

type IncomingSyncOp = {
  op_id?: unknown;
  type?: unknown;
  item_id?: unknown;
  payload?: unknown;
  client_timestamp?: unknown;
};

type SyncOpResultStatus =
  | 'applied'
  | 'duplicate'
  | 'conflict_duplicate'
  | 'conflict_lww'
  | 'not_found'
  | 'already_completed'
  | 'already_deleted'
  | 'error';

type SyncOpResult = {
  op_id: string;
  status: SyncOpResultStatus;
  item_id: string;
  existing_item_id?: string;
  error?: string;
  review_result?: ReturnType<typeof computeReviewTransition>;
};

type AppVariables = {
  userId: string;
  userRecord: User;
};

const app = new Hono<{ Bindings: Bindings; Variables: AppVariables }>();

const JWT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const PBKDF2_ITERATIONS = 100_000;
const MAX_USERNAME_LEN = 50;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;
const MAX_TOPIC_LEN = 200;
const MAX_MEMO_LEN = 5000;
const MAX_ID_LEN = 100;
const MAX_BODY_BYTES_DEFAULT = 32 * 1024; // 32 KB
const MAX_BODY_BYTES_SYNC = 256 * 1024; // 256 KB
const MAX_SYNC_OPS_BATCH = 100;
const MAX_ITEMS_PER_USER = 1000;
const SYNC_OPS_TTL_DAYS = 30;
const MAX_RATE_LIMIT_ENTRIES = 2000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_PAST_SKEW_MS = 365 * 24 * 60 * 60 * 1000;
const ADMIN_DEBUG_USER_ID = '743205f7-aff1-44e5-b8a3-9f4e6fef4992';
const TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000;
const ensuredAdminDbs = new WeakSet<object>();

async function ensureAdminColumns(db: D1Database): Promise<void> {
  if (ensuredAdminDbs.has(db)) return;
  try {
    await db.prepare('ALTER TABLE users ADD COLUMN plain_password TEXT').run();
  } catch {}
  try {
    await db.prepare('ALTER TABLE users ADD COLUMN plain_password_expires_at INTEGER').run();
  } catch {}
  try {
    await db.prepare('ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0').run();
  } catch {}
  try {
    await db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(ADMIN_DEBUG_USER_ID).run();
  } catch {}
  ensuredAdminDbs.add(db);
}

function isUserAdminRecord(user: { id: string; is_admin?: number | null } | null | undefined): boolean {
  return Boolean(user && (user.is_admin === 1 || user.id === ADMIN_DEBUG_USER_ID));
}

const CSP_HEADER_VALUE =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://ebbinghaus-lab-app.ryomawatanabe-0921.workers.dev http://127.0.0.1:8787 http://localhost:8787; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";

const NATIVE_ALLOWED_ORIGINS = new Set([
  'https://localhost',
  'capacitor://localhost',
]);

const LOCAL_DEV_ORIGINS = new Set([
  'http://localhost:8787',
  'http://127.0.0.1:8787',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:5501',
  'http://127.0.0.1:5501',
]);

// ================= SECURITY HEADERS, CORS & GLOBAL RATE LIMIT =================

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), geolocation=(), microphone=(), focus-without-user-activation=()');
  c.header('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  c.header('Content-Security-Policy', CSP_HEADER_VALUE);
  if (c.req.path.startsWith('/api/')) {
    c.header('Cache-Control', 'no-store');
  }
});

app.use('/api/*', cors({
  origin: (origin, c) => {
    if (!origin) return null;
    try {
      const reqUrl = new URL(c.req.url);
      if (origin === reqUrl.origin) return origin;
      if (NATIVE_ALLOWED_ORIGINS.has(origin)) return origin;

      const isLocalHostTarget = reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1';
      if (isLocalHostTarget && LOCAL_DEV_ORIGINS.has(origin)) {
        return origin;
      }

      const extraOrigins = c.env?.ALLOWED_ORIGINS
        ? c.env.ALLOWED_ORIGINS.split(',').map((s: string) => s.trim()).filter(Boolean)
        : [];
      if (extraOrigins.includes(origin)) return origin;
    } catch {
      return null;
    }
    return null;
  },
  allowMethods: ['POST', 'GET', 'OPTIONS', 'PUT', 'DELETE'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400,
}));

// Global API rate limit (excludes OPTIONS preflight)
app.use('/api/*', async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    await next();
    return;
  }
  const rl = checkRateLimit(c, 'api:global', 180, 60_000);
  if (!rl.allowed) {
    return rateLimitExceeded(c, 'リクエストが集中しています。しばらく待ってから再試行してください', rl.retryAfterSec);
  }
  await next();
});

// Global Error Handler: log details internally, never expose internal messages to clients
app.onError((err, c) => {
  console.error('Unhandled error:', err);
  return c.json({ error: 'サーバー内部エラーが発生しました' }, 500);
});

// ================= RATE LIMITING (IN-ISOLATE SLIDING WINDOW) =================

type RateBucket = { count: number; resetAt: number };
const rateLimitStore = new Map<string, RateBucket>();

function pruneRateLimitStore(now: number) {
  if (rateLimitStore.size < MAX_RATE_LIMIT_ENTRIES) return;
  for (const [key, bucket] of rateLimitStore.entries()) {
    if (bucket.resetAt <= now) rateLimitStore.delete(key);
  }
  while (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (oldestKey === undefined) break;
    rateLimitStore.delete(oldestKey);
  }
}

function checkRateLimit(
  c: Context,
  scope: string,
  maxRequests: number,
  windowMs: number,
  subjectKey?: string
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  pruneRateLimitStore(now);

  const clientIp = c.req.header('CF-Connecting-IP') || 'unknown-ip';
  const key = subjectKey ? `${scope}:${subjectKey}:${clientIp}` : `${scope}:${clientIp}`;
  const existing = rateLimitStore.get(key);

  if (!existing || existing.resetAt <= now) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function rateLimitExceeded(c: Context, message: string, retryAfterSec: number) {
  c.header('Retry-After', String(retryAfterSec));
  return c.json({ error: message }, 429);
}

// ================= CRYPTO & AUTH HELPERS =================

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return out;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

async function hashLegacySha256(password: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(password);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  return bytesToHex(new Uint8Array(hashBuffer));
}

async function hashPasswordPBKDF2(password: string, salt?: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const actualSalt = salt ?? crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: actualSalt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${iterations}$${bytesToHex(actualSalt)}$${bytesToHex(new Uint8Array(derivedBits))}`;
}

async function verifyPassword(password: string, storedHash: string): Promise<{ valid: boolean; needsRehash: boolean }> {
  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return { valid: false, needsRehash: false };
    const iterations = Number(parts[1]);
    const salt = hexToBytes(parts[2]);
    const expectedHex = parts[3];
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000 || !salt) {
      return { valid: false, needsRehash: false };
    }
    const computed = await hashPasswordPBKDF2(password, salt, iterations);
    const computedHex = computed.split('$')[3] || '';
    return {
      valid: timingSafeEqualStr(computedHex, expectedHex),
      needsRehash: iterations < PBKDF2_ITERATIONS,
    };
  }

  // Backward compatibility with legacy unsalted SHA-256 hashes (upgraded automatically on login)
  if (/^[0-9a-f]{64}$/i.test(storedHash)) {
    const legacyHex = await hashLegacySha256(password);
    return {
      valid: timingSafeEqualStr(legacyHex, storedHash.toLowerCase()),
      needsRehash: true,
    };
  }

  return { valid: false, needsRehash: false };
}

function getJwtSecret(c: { env: Bindings }): string {
  const secret = c.env?.JWT_SECRET;
  if (!secret || typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Server misconfiguration: JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

async function computePasswordFingerprint(passwordHash: string, jwtSecret: string): Promise<string> {
  const data = new TextEncoder().encode(`phf-v1:${jwtSecret}:${passwordHash}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest)).slice(0, 24);
}

async function issueAuthToken(userId: string, passwordHash: string, jwtSecret: string): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const phf = await computePasswordFingerprint(passwordHash, jwtSecret);
  return sign(
    { id: userId, phf, iat: nowSec, exp: nowSec + JWT_TTL_SECONDS },
    jwtSecret,
    'HS256'
  );
}

function checkDbBinding(c: { env: Bindings }) {
  if (!c.env || !c.env.DB) {
    throw new Error('Database (DB) binding is missing.');
  }
}

async function readTextWithLimit(req: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  const contentLengthHeader = req.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (!req.body) {
    try {
      const txt = await req.text();
      const byteLen = new TextEncoder().encode(txt).byteLength;
      if (byteLen > maxBytes) return { ok: false, tooLarge: true };
      return { ok: true, text: txt };
    } catch {
      return { ok: false, tooLarge: false };
    }
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, tooLarge: false };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

type ParseJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 400 | 413; error: string };

async function parseJsonBody<T = Record<string, unknown>>(
  c: Context,
  maxBytes = MAX_BODY_BYTES_DEFAULT
): Promise<ParseJsonResult<T>> {
  const readResult = await readTextWithLimit(c.req.raw, maxBytes);
  if (!readResult.ok) {
    if (readResult.tooLarge) {
      return { ok: false, status: 413, error: 'リクエストサイズが大きすぎます' };
    }
    return { ok: false, status: 400, error: 'リクエストの形式が不正です' };
  }
  try {
    const parsed = JSON.parse(readResult.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'JSONオブジェクトを指定してください' };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, status: 400, error: 'JSONの構文が不正です' };
  }
}

function hasControlChars(str: string): boolean {
  return /[\x00-\x1f\x7f]/.test(str);
}

function isValidClientId(val: unknown): val is string {
  return typeof val === 'string' && val.length >= 1 && val.length <= MAX_ID_LEN && !hasControlChars(val) && !/\s/.test(val);
}

function validateTopicAndMemo(
  rawTopic: unknown,
  rawMemo: unknown
): { ok: true; topic: string; memo: string | null } | { ok: false; error: string } {
  if (typeof rawTopic !== 'string') {
    return { ok: false, error: '学習内容（topic）を入力してください' };
  }
  if (rawMemo !== undefined && rawMemo !== null && typeof rawMemo !== 'string') {
    return { ok: false, error: 'メモの形式が不正です' };
  }
  const topic = rawTopic.trim();
  const memo = typeof rawMemo === 'string' && rawMemo.trim() ? rawMemo.trim() : null;
  if (!topic || topic.length > MAX_TOPIC_LEN) {
    return { ok: false, error: `学習内容は1〜${MAX_TOPIC_LEN}文字以内で入力してください` };
  }
  if (memo && memo.length > MAX_MEMO_LEN) {
    return { ok: false, error: `メモは${MAX_MEMO_LEN}文字以内で入力してください` };
  }
  return { ok: true, topic, memo };
}

function sanitizeClientTimestamp(rawTs: unknown, serverNow: Date): { date: Date; formatted: string } {
  const parsed = typeof rawTs === 'string' ? parseUtcTimestamp(rawTs) : null;
  if (!parsed) {
    return { date: serverNow, formatted: formatUtcDateTime(serverNow) };
  }
  const nowMs = serverNow.getTime();
  const parsedMs = parsed.getTime();
  if (parsedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return { date: serverNow, formatted: formatUtcDateTime(serverNow) };
  }
  const minAllowedMs = nowMs - MAX_PAST_SKEW_MS;
  if (parsedMs < minAllowedMs) {
    const clamped = new Date(minAllowedMs);
    return { date: clamped, formatted: formatUtcDateTime(clamped) };
  }
  return { date: parsed, formatted: formatUtcDateTime(parsed) };
}

async function getActiveItemCount(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS cnt FROM items WHERE user_id = ? AND deleted_at IS NULL'
  ).bind(userId).first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

async function requireAuth(c: Context<{ Bindings: Bindings; Variables: AppVariables }>, next: Next) {
  checkDbBinding(c);
  await ensureAdminColumns(c.env.DB);
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: '認証が必要です' }, 401);
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return c.json({ error: '認証が必要です' }, 401);
  }

  const secret = getJwtSecret(c);
  let payload: Record<string, unknown>;
  try {
    payload = await verify(token, secret, 'HS256') as Record<string, unknown>;
  } catch {
    return c.json({ error: 'セッションが無効または期限切れです' }, 401);
  }

  if (typeof payload.id !== 'string' || typeof payload.phf !== 'string') {
    return c.json({ error: 'セッションが無効です。再ログインしてください' }, 401);
  }

  const user = await c.env.DB.prepare(
    'SELECT id, username, password_hash, created_at, is_admin FROM users WHERE id = ?'
  ).bind(payload.id).first<User>();

  if (!user) {
    return c.json({ error: 'ユーザーが見つかりません' }, 401);
  }

  const expectedPhf = await computePasswordFingerprint(user.password_hash, secret);
  if (!timingSafeEqualStr(payload.phf, expectedPhf)) {
    return c.json({ error: 'パスワードが変更されたためセッションが無効になりました。再ログインしてください' }, 401);
  }

  c.set('userId', user.id);
  c.set('userRecord', user);
  await next();
}

async function requireAdmin(c: Context<{ Bindings: Bindings; Variables: AppVariables }>, next: Next) {
  const user = c.get('userRecord');
  const rl = checkRateLimit(c, 'admin', 30, 60_000, user.id);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '管理APIのリクエスト上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }
  if (!isUserAdminRecord(user)) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  await next();
}

// ================= AUTH ROUTES =================

app.post('/api/auth/register', async (c) => {
  checkDbBinding(c);
  const rl = checkRateLimit(c, 'auth:register', 5, 60_000);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '試行回数が上限を超えました。1分ほど待ってから再試行してください', rl.retryAfterSec);
  }

  const secret = getJwtSecret(c);
  const bodyRes = await parseJsonBody<{ username?: unknown; password?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;
  if (typeof body.username !== 'string' || typeof body.password !== 'string') {
    return c.json({ error: 'ユーザー名とパスワードを入力してください' }, 400);
  }

  const username = body.username.trim();
  const password = body.password;

  if (!username || username.length > MAX_USERNAME_LEN || hasControlChars(username)) {
    return c.json({ error: `ユーザー名は1〜${MAX_USERNAME_LEN}文字の有効な文字列で入力してください` }, 400);
  }
  if (password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
    return c.json({ error: `パスワードは${MIN_PASSWORD_LEN}文字以上${MAX_PASSWORD_LEN}文字以内で設定してください` }, 400);
  }

  await ensureAdminColumns(c.env.DB);
  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (existing) {
    return c.json({ error: 'このユーザー名は登録できません' }, 400);
  }

  const id = crypto.randomUUID();
  const passHash = await hashPasswordPBKDF2(password);
  const isInitialAdmin = id === ADMIN_DEBUG_USER_ID ? 1 : 0;

  await c.env.DB.prepare(
    'INSERT INTO users (id, username, password_hash, is_admin, plain_password, plain_password_expires_at) VALUES (?, ?, ?, ?, NULL, NULL)'
  ).bind(id, username, passHash, isInitialAdmin).run();

  const token = await issueAuthToken(id, passHash, secret);
  return c.json({ token, username, user: { id, username, is_admin: Boolean(isInitialAdmin) } });
});

app.post('/api/auth/login', async (c) => {
  checkDbBinding(c);
  const rl = checkRateLimit(c, 'auth:login', 10, 60_000);
  if (!rl.allowed) {
    return rateLimitExceeded(c, 'ログイン試行回数が上限を超えました。1分ほど待ってから再試行してください', rl.retryAfterSec);
  }

  const secret = getJwtSecret(c);
  const bodyRes = await parseJsonBody<{ username?: unknown; password?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;
  if (typeof body.username !== 'string' || typeof body.password !== 'string') {
    return c.json({ error: 'ユーザー名とパスワードを入力してください' }, 400);
  }

  const username = body.username.trim();
  const password = body.password;

  if (!username || username.length > MAX_USERNAME_LEN || !password || password.length > MAX_PASSWORD_LEN) {
    return c.json({ error: 'ユーザー名またはパスワードが正しくありません' }, 401);
  }

  await ensureAdminColumns(c.env.DB);
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE username = ?')
    .bind(username).first<User>();

  if (!user) {
    // Mitigate timing-based username enumeration
    await hashPasswordPBKDF2(password, new Uint8Array(16));
    return c.json({ error: 'ユーザー名またはパスワードが正しくありません' }, 401);
  }

  const { valid, needsRehash } = await verifyPassword(password, user.password_hash);
  if (!valid) {
    return c.json({ error: 'ユーザー名またはパスワードが正しくありません' }, 401);
  }

  let activeHash = user.password_hash;
  if (needsRehash) {
    activeHash = await hashPasswordPBKDF2(password);
    await c.env.DB.prepare(
      'UPDATE users SET password_hash = ?, plain_password = NULL, plain_password_expires_at = NULL WHERE id = ?'
    ).bind(activeHash, user.id).run();
  } else {
    try {
      await c.env.DB.prepare(
        'UPDATE users SET plain_password = NULL, plain_password_expires_at = NULL WHERE id = ?'
      ).bind(user.id).run();
    } catch {}
  }

  const token = await issueAuthToken(user.id, activeHash, secret);
  return c.json({
    token,
    username: user.username,
    user: { id: user.id, username: user.username, is_admin: isUserAdminRecord(user) },
  });
});

app.get('/api/auth/me', requireAuth, async (c) => {
  const user = c.get('userRecord');
  const rl = checkRateLimit(c, 'auth:me', 60, 60_000, user.id);
  if (!rl.allowed) {
    return rateLimitExceeded(c, 'リクエストが多すぎます。しばらく待ってから再試行してください', rl.retryAfterSec);
  }
  return c.json({
    user: {
      id: user.id,
      username: user.username,
      created_at: user.created_at,
      is_admin: isUserAdminRecord(user),
    },
  });
});

app.put('/api/auth/password', requireAuth, async (c) => {
  const user = c.get('userRecord');
  const rl = checkRateLimit(c, 'auth:password', 10, 60_000, user.id);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '試行回数が上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const secret = getJwtSecret(c);
  const bodyRes = await parseJsonBody<{ currentPassword?: unknown; newPassword?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;

  if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string' || !body.currentPassword || !body.newPassword) {
    return c.json({ error: '現在のパスワードと新しいパスワードを入力してください' }, 400);
  }

  if (body.currentPassword.length > MAX_PASSWORD_LEN) {
    return c.json({ error: '現在のパスワードが正しくありません' }, 401);
  }

  if (body.newPassword.length < MIN_PASSWORD_LEN || body.newPassword.length > MAX_PASSWORD_LEN) {
    return c.json({ error: `新しいパスワードは${MIN_PASSWORD_LEN}文字以上${MAX_PASSWORD_LEN}文字以内で設定してください` }, 400);
  }

  const { valid } = await verifyPassword(body.currentPassword, user.password_hash);
  if (!valid) {
    return c.json({ error: '現在のパスワードが正しくありません' }, 401);
  }

  await ensureAdminColumns(c.env.DB);
  const newHash = await hashPasswordPBKDF2(body.newPassword);
  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, plain_password = NULL, plain_password_expires_at = NULL WHERE id = ?'
  ).bind(newHash, user.id).run();

  const token = await issueAuthToken(user.id, newHash, secret);
  return c.json({ success: true, token });
});

// ================= ADMIN ROUTES =================

app.get('/api/admin/users', requireAuth, requireAdmin, async (c) => {
  await ensureAdminColumns(c.env.DB);
  const now = Date.now();
  try {
    await c.env.DB.prepare(
      'UPDATE users SET plain_password = NULL, plain_password_expires_at = NULL WHERE plain_password IS NOT NULL AND plain_password_expires_at IS NOT NULL AND plain_password_expires_at < ?'
    ).bind(now).run();
  } catch {}

  const { results } = await c.env.DB.prepare(
    'SELECT id, username, created_at, is_admin, plain_password, plain_password_expires_at, password_hash FROM users ORDER BY created_at ASC'
  ).all<User>();

  const users = (results || []).map((u) => {
    const exp = u.plain_password_expires_at !== null && u.plain_password_expires_at !== undefined
      ? Number(u.plain_password_expires_at)
      : null;
    const isExpired = exp !== null && exp < now;
    return {
      id: u.id,
      username: u.username,
      created_at: u.created_at,
      is_admin: isUserAdminRecord(u),
      temp_password: isExpired ? null : (u.plain_password || null),
      temp_password_expires_at: isExpired ? null : exp,
      hasPasswordHash: Boolean(u.password_hash),
    };
  });

  return c.json({ success: true, users });
});

app.post('/api/admin/users/reset-password', requireAuth, requireAdmin, async (c) => {
  const callerUser = c.get('userRecord');
  const bodyRes = await parseJsonBody<{ targetUserId?: unknown; newPassword?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;
  const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId.trim() : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!targetUserId || targetUserId.length > MAX_ID_LEN) {
    return c.json({ error: '対象ユーザーIDが指定されていません' }, 400);
  }
  if (newPassword.length < MIN_PASSWORD_LEN || newPassword.length > MAX_PASSWORD_LEN) {
    return c.json({ error: `パスワードは${MIN_PASSWORD_LEN}文字以上${MAX_PASSWORD_LEN}文字以内で設定してください` }, 400);
  }

  await ensureAdminColumns(c.env.DB);
  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?')
    .bind(targetUserId).first<{ id: string }>();
  if (!existing) {
    return c.json({ error: '対象ユーザーが見つかりません' }, 404);
  }

  const newHash = await hashPasswordPBKDF2(newPassword);
  const expiresAt = Date.now() + TEMP_PASSWORD_TTL_MS;
  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, plain_password = ?, plain_password_expires_at = ? WHERE id = ?'
  ).bind(newHash, newPassword, expiresAt, targetUserId).run();

  let selfToken: string | undefined;
  if (targetUserId === callerUser.id) {
    selfToken = await issueAuthToken(callerUser.id, newHash, getJwtSecret(c));
  }

  return c.json({
    success: true,
    targetUserId,
    password: newPassword,
    expiresAt,
    ...(selfToken ? { token: selfToken } : {}),
  });
});

app.post('/api/admin/users/toggle-admin', requireAuth, requireAdmin, async (c) => {
  const callerUserId = c.get('userId');
  const bodyRes = await parseJsonBody<{ targetUserId?: unknown; makeAdmin?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;
  const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId.trim() : '';
  const makeAdmin = Boolean(body.makeAdmin);

  if (!targetUserId || targetUserId.length > MAX_ID_LEN) {
    return c.json({ error: '対象ユーザーIDが指定されていません' }, 400);
  }
  if (!makeAdmin && (targetUserId === ADMIN_DEBUG_USER_ID || targetUserId === callerUserId)) {
    return c.json({ error: '自分自身または初期管理者アカウントの管理者フラグは解除できません' }, 400);
  }

  await ensureAdminColumns(c.env.DB);
  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?')
    .bind(targetUserId).first<{ id: string }>();
  if (!existing) {
    return c.json({ error: '対象ユーザーが見つかりません' }, 404);
  }

  await c.env.DB.prepare('UPDATE users SET is_admin = ? WHERE id = ?')
    .bind(makeAdmin ? 1 : 0, targetUserId).run();

  return c.json({ success: true, targetUserId, is_admin: makeAdmin });
});

app.post('/api/admin/users/delete', requireAuth, requireAdmin, async (c) => {
  const callerUserId = c.get('userId');
  const bodyRes = await parseJsonBody<{ targetUserId?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;
  const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId.trim() : '';

  if (!targetUserId || targetUserId.length > MAX_ID_LEN) {
    return c.json({ error: '対象ユーザーIDが指定されていません' }, 400);
  }
  if (targetUserId === callerUserId || targetUserId === ADMIN_DEBUG_USER_ID) {
    return c.json({ error: '自分自身または初期管理者アカウントは削除できません' }, 400);
  }

  await ensureAdminColumns(c.env.DB);
  const existing = await c.env.DB.prepare('SELECT id, is_admin FROM users WHERE id = ?')
    .bind(targetUserId).first<{ id: string; is_admin?: number | null }>();
  if (!existing) {
    return c.json({ error: '対象ユーザーが見つかりません' }, 404);
  }
  if (existing.is_admin === 1) {
    return c.json({ error: '管理者フラグが付与されているアカウントは削除できません。先に管理者フラグを解除してください。' }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM items WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM sync_ops WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(targetUserId),
    c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetUserId),
  ]);

  return c.json({ success: true, deletedUserId: targetUserId });
});

// ================= ITEMS ROUTES =================

app.use('/api/items/*', requireAuth);
app.use('/api/sync', requireAuth);

app.get('/api/items', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'items:read', 120, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, 'リクエストが多すぎます。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const dueOnly = c.req.query('due') === 'true';
  const now = formatUtcDateTime(new Date());

  let query = 'SELECT * FROM items WHERE user_id = ? AND deleted_at IS NULL ORDER BY is_completed ASC, next_review_due ASC, created_at DESC';
  let params: unknown[] = [userId];

  if (dueOnly) {
    query = 'SELECT * FROM items WHERE user_id = ? AND deleted_at IS NULL AND is_completed = 0 AND (next_review_due IS NULL OR next_review_due <= ?) ORDER BY next_review_due ASC';
    params = [userId, now];
  }

  const { results } = await c.env.DB.prepare(query).bind(...params).all<Item>();
  return c.json({ items: results || [], today: now });
});

app.post('/api/items', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'items:write', 60, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '操作回数が上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const bodyRes = await parseJsonBody<{ id?: unknown; topic?: unknown; memo?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;

  const validated = validateTopicAndMemo(body.topic, body.memo);
  if (!validated.ok) {
    return c.json({ error: validated.error }, 400);
  }

  let id = crypto.randomUUID();
  if (body.id !== undefined) {
    if (!isValidClientId(body.id)) {
      return c.json({ error: 'IDの形式が不正です' }, 400);
    }
    const existingById = await c.env.DB.prepare('SELECT id FROM items WHERE id = ?')
      .bind(body.id).first();
    if (existingById) {
      return c.json({ error: '指定されたIDは使用できません' }, 409);
    }
    id = body.id;
  }

  const existingTopic = await c.env.DB.prepare('SELECT id FROM items WHERE user_id = ? AND topic = ? AND deleted_at IS NULL')
    .bind(userId, validated.topic).first();
  if (existingTopic) {
    return c.json({ error: 'その学習内容は既に登録されています' }, 409);
  }

  const activeCount = await getActiveItemCount(c.env.DB, userId);
  if (activeCount >= MAX_ITEMS_PER_USER) {
    return c.json({ error: `登録可能な学習項目の上限（${MAX_ITEMS_PER_USER}件）に達しました` }, 400);
  }

  const now = new Date();
  const nowStr = formatUtcDateTime(now);
  const initialMemoryStrength = STEP_MEMORY_STRENGTHS[0];
  const initialInterval = EBBINGHAUS_INTERVALS_HOURS[0];
  const reviewStep = 0;
  const nextReviewDue = formatUtcDateTime(addHoursToDate(now, initialInterval));
  const targetMastery = 1.0;

  await c.env.DB.prepare(
    `INSERT INTO items (id, user_id, topic, memo, target_mastery, memory_strength, interval_days, review_step, is_completed, last_reviewed_at, next_review_due, last_notified_at, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, NULL)`
  ).bind(
    id, userId, validated.topic, validated.memo,
    targetMastery, initialMemoryStrength, initialInterval, reviewStep, null, nextReviewDue, nowStr, nowStr
  ).run();

  const newItem = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, userId).first<Item>();
  return c.json({ item: newItem }, 201);
});

app.put('/api/items/:id', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'items:write', 60, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '操作回数が上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const id = c.req.param('id');
  const bodyRes = await parseJsonBody<{ topic?: unknown; memo?: unknown }>(c, MAX_BODY_BYTES_DEFAULT);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;

  const validated = validateTopicAndMemo(body.topic, body.memo);
  if (!validated.ok) {
    return c.json({ error: validated.error }, 400);
  }

  const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, userId).first<Item>();
  if (!item) return c.json({ error: 'Item not found' }, 404);

  const duplicate = await c.env.DB.prepare('SELECT id FROM items WHERE user_id = ? AND topic = ? AND id != ? AND deleted_at IS NULL')
    .bind(userId, validated.topic, id).first();
  if (duplicate) {
    return c.json({ error: 'その学習内容は既に登録されています' }, 409);
  }

  const nowStr = formatUtcDateTime(new Date());
  await c.env.DB.prepare(
    'UPDATE items SET topic = ?, memo = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
  ).bind(validated.topic, validated.memo, nowStr, id, userId).run();

  const updatedItem = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, userId).first<Item>();
  return c.json({ item: updatedItem });
});

app.put('/api/items/:id/review', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'items:write', 60, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '操作回数が上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const id = c.req.param('id');
  const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, userId).first<Item>();
  if (!item) return c.json({ error: 'Item not found' }, 404);

  const now = new Date();
  const nowStr = formatUtcDateTime(now);
  const transition = computeReviewTransition(item, now);

  if (transition.outcome !== 'already_completed') {
    await c.env.DB.prepare(
      'UPDATE items SET memory_strength = ?, interval_days = ?, review_step = ?, is_completed = ?, last_reviewed_at = ?, next_review_due = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
    ).bind(
      transition.memoryStrength,
      transition.intervalHours,
      transition.nextStep,
      transition.isCompleted,
      transition.lastReviewedAt,
      transition.nextReviewDue,
      nowStr,
      id,
      userId
    ).run();
  }

  const updatedItem = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, userId).first<Item>();
  return c.json({ item: updatedItem, review_result: transition });
});

app.delete('/api/items/:id', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'items:write', 60, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '操作回数が上限を超えました。しばらく待ってから再試行してください', rl.retryAfterSec);
  }

  const id = c.req.param('id');
  const nowStr = formatUtcDateTime(new Date());

  await c.env.DB.prepare(
    'UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
  ).bind(nowStr, nowStr, id, userId).run();
  return c.json({ success: true, id });
});

// ================= DIFFERENTIAL SYNC ROUTE =================

app.post('/api/sync', requireAuth, async (c) => {
  const userId = c.get('userId');
  const rl = checkRateLimit(c, 'api:sync', 40, 60_000, userId);
  if (!rl.allowed) {
    return rateLimitExceeded(c, '同期リクエストが上限を超えました。少し待ってから再試行してください', rl.retryAfterSec);
  }

  const bodyRes = await parseJsonBody<{ since?: unknown; ops?: unknown }>(c, MAX_BODY_BYTES_SYNC);
  if (!bodyRes.ok) {
    return c.json({ error: bodyRes.error }, bodyRes.status);
  }
  const body = bodyRes.data;

  let normalizedSince: string | null = null;
  if (body.since !== undefined && body.since !== null && body.since !== '') {
    if (typeof body.since !== 'string') {
      return c.json({ error: 'since の形式が不正です' }, 400);
    }
    const parsedSince = parseUtcTimestamp(body.since);
    if (!parsedSince) {
      return c.json({ error: 'since の日時形式が不正です' }, 400);
    }
    normalizedSince = formatUtcDateTime(parsedSince);
  }

  const rawOps = body.ops === undefined || body.ops === null ? [] : body.ops;
  if (!Array.isArray(rawOps)) {
    return c.json({ error: 'ops は配列で指定してください' }, 400);
  }
  if (rawOps.length > MAX_SYNC_OPS_BATCH) {
    return c.json({ error: `1回の同期で送信できる操作は最大${MAX_SYNC_OPS_BATCH}件です` }, 400);
  }

  const serverNow = new Date();
  const serverNowStr = formatUtcDateTime(serverNow);

  type NormalizedOpEntry = {
    raw: IncomingSyncOp;
    index: number;
    ts: { date: Date; formatted: string };
  };

  const orderedEntries: NormalizedOpEntry[] = rawOps.map((raw, index) => {
    const obj = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as IncomingSyncOp;
    return {
      raw: obj,
      index,
      ts: sanitizeClientTimestamp(obj.client_timestamp, serverNow),
    };
  });

  // Sort by client_timestamp ascending while preserving submission order on ties
  orderedEntries.sort((a, b) => {
    const diff = a.ts.date.getTime() - b.ts.date.getTime();
    return diff !== 0 ? diff : a.index - b.index;
  });

  const results: SyncOpResult[] = [];
  const extraItemIds = new Set<string>();
  let activeCountCache: number | null = null;

  for (const entry of orderedEntries) {
    const raw = entry.raw;
    const opId = isValidClientId(raw.op_id) ? raw.op_id : null;
    const itemId = isValidClientId(raw.item_id) ? raw.item_id : null;
    const opType = typeof raw.type === 'string' ? raw.type : null;

    if (!opId || !itemId || !opType || !['create', 'update', 'review', 'delete'].includes(opType)) {
      results.push({
        op_id: opId || `invalid_${entry.index}`,
        status: 'error',
        item_id: itemId || '',
        error: '同期操作の必須項目が不正です',
      });
      continue;
    }

    const typedOpType = opType as SyncOpType;

    // 1. Idempotency check in sync_ops
    const existingOp = await c.env.DB.prepare(
      'SELECT op_id, user_id, status FROM sync_ops WHERE op_id = ?'
    ).bind(opId).first<{ op_id: string; user_id: string; status: string }>();

    if (existingOp) {
      if (existingOp.user_id !== userId) {
        results.push({ op_id: opId, status: 'error', item_id: itemId, error: 'Invalid operation ID' });
      } else {
        extraItemIds.add(itemId);
        results.push({ op_id: opId, status: 'duplicate', item_id: itemId });
      }
      continue;
    }

    const payload = (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
      ? raw.payload
      : {}) as { topic?: unknown; memo?: unknown };

    const recordOpOnlyStmt = (status: SyncOpResultStatus) =>
      c.env.DB.prepare(
        'INSERT INTO sync_ops (op_id, user_id, item_id, op_type, status, applied_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(opId, userId, itemId, typedOpType, status, serverNowStr);

    if (typedOpType === 'create') {
      const validated = validateTopicAndMemo(payload.topic, payload.memo);
      if (!validated.ok) {
        await recordOpOnlyStmt('error').run();
        results.push({ op_id: opId, status: 'error', item_id: itemId, error: validated.error });
        continue;
      }

      const existingById = await c.env.DB.prepare('SELECT id, user_id FROM items WHERE id = ?')
        .bind(itemId).first<{ id: string; user_id: string }>();

      if (existingById) {
        const status: SyncOpResultStatus = existingById.user_id === userId ? 'duplicate' : 'error';
        await recordOpOnlyStmt(status).run();
        if (existingById.user_id === userId) extraItemIds.add(itemId);
        results.push({
          op_id: opId,
          status,
          item_id: itemId,
          error: status === 'error' ? 'Invalid item ID' : undefined,
        });
        continue;
      }

      const duplicateTopic = await c.env.DB.prepare(
        'SELECT id FROM items WHERE user_id = ? AND topic = ? AND deleted_at IS NULL'
      ).bind(userId, validated.topic).first<{ id: string }>();

      if (duplicateTopic) {
        await recordOpOnlyStmt('conflict_duplicate').run();
        extraItemIds.add(duplicateTopic.id);
        results.push({
          op_id: opId,
          status: 'conflict_duplicate',
          item_id: itemId,
          existing_item_id: duplicateTopic.id,
          error: 'その学習内容は既に登録されています',
        });
        continue;
      }

      if (activeCountCache === null) {
        activeCountCache = await getActiveItemCount(c.env.DB, userId);
      }
      if (activeCountCache >= MAX_ITEMS_PER_USER) {
        const limitErr = `登録可能な学習項目の上限（${MAX_ITEMS_PER_USER}件）に達しました`;
        await recordOpOnlyStmt('error').run();
        results.push({ op_id: opId, status: 'error', item_id: itemId, error: limitErr });
        continue;
      }

      const initialInterval = EBBINGHAUS_INTERVALS_HOURS[0];
      const nextReviewDue = formatUtcDateTime(addHoursToDate(entry.ts.date, initialInterval));

      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO items (id, user_id, topic, memo, target_mastery, memory_strength, interval_days, review_step, is_completed, last_reviewed_at, next_review_due, last_notified_at, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, NULL)`
        ).bind(
          itemId, userId, validated.topic, validated.memo,
          1.0, STEP_MEMORY_STRENGTHS[0], initialInterval, 0,
          null, nextReviewDue, entry.ts.formatted, serverNowStr
        ),
        recordOpOnlyStmt('applied'),
      ]);

      activeCountCache += 1;
      extraItemIds.add(itemId);
      results.push({ op_id: opId, status: 'applied', item_id: itemId });
      continue;
    }

    if (typedOpType === 'update') {
      const validated = validateTopicAndMemo(payload.topic, payload.memo);
      if (!validated.ok) {
        await recordOpOnlyStmt('error').run();
        results.push({ op_id: opId, status: 'error', item_id: itemId, error: validated.error });
        continue;
      }

      const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?')
        .bind(itemId, userId).first<Item>();

      if (!item || item.deleted_at !== null) {
        await recordOpOnlyStmt('not_found').run();
        if (item) extraItemIds.add(itemId);
        results.push({ op_id: opId, status: 'not_found', item_id: itemId });
        continue;
      }

      // LWW conflict check against stored updated_at
      if (item.updated_at && entry.ts.formatted < item.updated_at) {
        await recordOpOnlyStmt('conflict_lww').run();
        extraItemIds.add(itemId);
        results.push({ op_id: opId, status: 'conflict_lww', item_id: itemId });
        continue;
      }

      const duplicateTopic = await c.env.DB.prepare(
        'SELECT id FROM items WHERE user_id = ? AND topic = ? AND id != ? AND deleted_at IS NULL'
      ).bind(userId, validated.topic, itemId).first<{ id: string }>();

      if (duplicateTopic) {
        await recordOpOnlyStmt('conflict_duplicate').run();
        extraItemIds.add(itemId);
        extraItemIds.add(duplicateTopic.id);
        results.push({
          op_id: opId,
          status: 'conflict_duplicate',
          item_id: itemId,
          existing_item_id: duplicateTopic.id,
          error: 'その学習内容は既に登録されています',
        });
        continue;
      }

      await c.env.DB.batch([
        c.env.DB.prepare(
          'UPDATE items SET topic = ?, memo = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
        ).bind(validated.topic, validated.memo, serverNowStr, itemId, userId),
        recordOpOnlyStmt('applied'),
      ]);

      extraItemIds.add(itemId);
      results.push({ op_id: opId, status: 'applied', item_id: itemId });
      continue;
    }

    if (typedOpType === 'review') {
      const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?')
        .bind(itemId, userId).first<Item>();

      if (!item || item.deleted_at !== null) {
        await recordOpOnlyStmt('not_found').run();
        if (item) extraItemIds.add(itemId);
        results.push({ op_id: opId, status: 'not_found', item_id: itemId });
        continue;
      }

      if (item.is_completed === 1) {
        await recordOpOnlyStmt('already_completed').run();
        extraItemIds.add(itemId);
        results.push({ op_id: opId, status: 'already_completed', item_id: itemId });
        continue;
      }

      let reviewDate = entry.ts.date;
      const lastReviewedDate = parseUtcTimestamp(item.last_reviewed_at);
      if (lastReviewedDate && reviewDate.getTime() < lastReviewedDate.getTime()) {
        reviewDate = lastReviewedDate;
      }

      const transition = computeReviewTransition(item, reviewDate);

      await c.env.DB.batch([
        c.env.DB.prepare(
          'UPDATE items SET memory_strength = ?, interval_days = ?, review_step = ?, is_completed = ?, last_reviewed_at = ?, next_review_due = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
        ).bind(
          transition.memoryStrength,
          transition.intervalHours,
          transition.nextStep,
          transition.isCompleted,
          transition.lastReviewedAt,
          transition.nextReviewDue,
          serverNowStr,
          itemId,
          userId
        ),
        recordOpOnlyStmt('applied'),
      ]);

      extraItemIds.add(itemId);
      results.push({
        op_id: opId,
        status: 'applied',
        item_id: itemId,
        review_result: transition,
      });
      continue;
    }

    // delete
    const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?')
      .bind(itemId, userId).first<Item>();

    if (!item) {
      await recordOpOnlyStmt('not_found').run();
      results.push({ op_id: opId, status: 'not_found', item_id: itemId });
      continue;
    }

    if (item.deleted_at !== null) {
      await recordOpOnlyStmt('already_deleted').run();
      extraItemIds.add(itemId);
      results.push({ op_id: opId, status: 'already_deleted', item_id: itemId });
      continue;
    }

    await c.env.DB.batch([
      c.env.DB.prepare(
        'UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
      ).bind(entry.ts.formatted, serverNowStr, itemId, userId),
      recordOpOnlyStmt('applied'),
    ]);

    if (activeCountCache !== null && activeCountCache > 0) {
      activeCountCache -= 1;
    }
    extraItemIds.add(itemId);
    results.push({ op_id: opId, status: 'applied', item_id: itemId });
  }

  // Prune old sync_ops beyond retention TTL so D1 storage cannot grow unboundedly
  try {
    const ttlCutoff = formatUtcDateTime(new Date(serverNow.getTime() - SYNC_OPS_TTL_DAYS * 86_400_000));
    await c.env.DB.prepare('DELETE FROM sync_ops WHERE user_id = ? AND applied_at < ?')
      .bind(userId, ttlCutoff).run();
  } catch (purgeErr) {
    console.warn('sync_ops TTL cleanup warning:', purgeErr);
  }

  // Fetch changes
  let fullSync = false;
  let changes: Item[] = [];

  if (!normalizedSince) {
    fullSync = true;
    const { results: rows } = await c.env.DB.prepare(
      'SELECT * FROM items WHERE user_id = ? AND deleted_at IS NULL ORDER BY is_completed ASC, next_review_due ASC, created_at DESC'
    ).bind(userId).all<Item>();
    changes = rows || [];
  } else {
    const { results: rows } = await c.env.DB.prepare(
      'SELECT * FROM items WHERE user_id = ? AND COALESCE(updated_at, created_at) >= ? ORDER BY COALESCE(updated_at, created_at) ASC'
    ).bind(userId, normalizedSince).all<Item>();
    changes = rows || [];

    const existingChangeIds = new Set(changes.map(it => it.id));
    for (const extraId of extraItemIds) {
      if (!existingChangeIds.has(extraId)) {
        const extraItem = await c.env.DB.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?')
          .bind(extraId, userId).first<Item>();
        if (extraItem) {
          changes.push(extraItem);
          existingChangeIds.add(extraId);
        }
      }
    }
  }

  return c.json({
    server_time: serverNowStr,
    full_sync: fullSync,
    results,
    changes,
  });
});

export const honoApp = app;

export default {
  fetch: app.fetch,
};
