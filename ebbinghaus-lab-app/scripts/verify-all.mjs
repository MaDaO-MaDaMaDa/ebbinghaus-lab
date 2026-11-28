import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const workerDir = path.join(repoRoot, 'ebbinghaus-lab-app');
const appRequire = createRequire(path.join(workerDir, 'package.json'));
const esbuild = appRequire('esbuild');

console.log('=== [1/5] Static, Offline Asset & Security Audit ===');
const html = fs.readFileSync(path.join(workerDir, 'public', 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(workerDir, 'public', 'sw.js'), 'utf8');
const engineJs = fs.readFileSync(path.join(workerDir, 'public', 'ebbinghaus-engine.js'), 'utf8');
const offlineStoreJs = fs.readFileSync(path.join(workerDir, 'public', 'offline-store.js'), 'utf8');
const stylesCss = fs.readFileSync(path.join(workerDir, 'public', 'styles.css'), 'utf8');
const headersFile = fs.readFileSync(path.join(workerDir, 'public', '_headers'), 'utf8');
const honoPkg = JSON.parse(fs.readFileSync(path.join(workerDir, 'node_modules', 'hono', 'package.json'), 'utf8'));
const migrationSql = fs.readFileSync(path.join(workerDir, 'migrations', '0001_offline_sync.sql'), 'utf8');
const schemaSql = fs.readFileSync(path.join(workerDir, 'schema.sql'), 'utf8');

const [hMaj, hMin, hPatch] = honoPkg.version.split('.').map(Number);
assert.ok(hMaj > 4 || (hMaj === 4 && (hMin > 13 || (hMin === 13 && hPatch >= 16))), `hono version must be >= 4.13.16 (found ${honoPkg.version})`);
assert.ok(headersFile.includes("default-src 'self'") && headersFile.includes("connect-src 'self'") && headersFile.includes("worker-src 'self'"), '_headers must contain hardened CSP directives');

assert.equal(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\b|pw\.value\s*===\s*['"]0921['"]/.test(html), false, 'Forbidden DOM sink or hardcoded PIN found in index.html');
assert.equal(/cdn\.tailwindcss\.com|fonts\.googleapis\.com|fonts\.gstatic\.com/.test(html), false, 'External CDN or Google Fonts dependency still present in index.html');
assert.equal(/navigator\.serviceWorker\.getRegistrations[\s\S]*?unregister\(\)/.test(html), false, 'SW unregister/reload loop still present in index.html');
assert.equal(/SET_TOKEN|pushsubscriptionchange|EbbinghausSWStore/.test(sw), false, 'Legacy SW token/push code present in sw.js');
assert.ok(sw.includes("ebbinghaus-v9") && sw.includes('/styles.css') && sw.includes('/ebbinghaus-engine.js') && sw.includes('/offline-store.js'), 'sw.js must cache all local offline assets with ebbinghaus-v9');
assert.ok(html.includes('ADMIN_DEBUG_USER_ID') && html.includes('isCurrentUserAdmin') && html.includes('debug-admin-user-section'), 'index.html must include admin-only debug mode guard and user management section');
assert.ok(stylesCss.includes('bg-lab-bg') && stylesCss.includes('text-lab-cyan') && stylesCss.includes('bg-lab-pink') && stylesCss.includes('.lab-panel') && stylesCss.includes('.scanline'), 'styles.css missing required utility or custom classes');
assert.equal(/ALTER TABLE\s+items\s+ADD COLUMN\s+updated_at\s+TEXT\s+DEFAULT/i.test(migrationSql), false, 'Migration SQL must not use DEFAULT CURRENT_TIMESTAMP in ALTER TABLE ADD COLUMN');
assert.ok(schemaSql.includes('CREATE TABLE sync_ops') && migrationSql.includes('CREATE TABLE IF NOT EXISTS sync_ops'), 'sync_ops table missing from schema/migration');

const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let match;
let scriptCount = 0;
while ((match = scriptRegex.exec(html)) !== null) {
  scriptCount++;
  new vm.Script(match[1], { filename: `index.html#script-${scriptCount}` });
}
new vm.Script(sw, { filename: 'sw.js' });
new vm.Script(engineJs, { filename: 'ebbinghaus-engine.js' });
new vm.Script(offlineStoreJs, { filename: 'offline-store.js' });
console.log(`PASS: Parsed ${scriptCount} inline <script> blocks + sw.js + ebbinghaus-engine.js + offline-store.js + local Tailwind CSS verified.`);

// Load compiled worker bundle and frontend IIFE engine
console.log('=== [2/5] Forgetting Curve Mathematical Verification (6-Step Cycle) ===');
const bundledBackend = esbuild.buildSync({
  entryPoints: [path.join(workerDir, 'src', 'index.ts')],
  bundle: true,
  platform: 'neutral',
  format: 'cjs',
  write: false,
  external: ['hono', 'hono/jwt', 'hono/cors'],
});
const backendExports = {};
const backendModule = { exports: backendExports };
new Function('exports', 'require', 'module', bundledBackend.outputFiles[0].text)(backendExports, appRequire, backendModule);
const { honoApp } = backendModule.exports;

const bundledEngine = esbuild.buildSync({
  entryPoints: [path.join(workerDir, 'src', 'ebbinghaus.ts')],
  bundle: true,
  format: 'cjs',
  write: false,
});
const engineTsExports = {};
const engineTsModule = { exports: engineTsExports };
new Function('exports', 'require', 'module', bundledEngine.outputFiles[0].text)(engineTsExports, appRequire, engineTsModule);

const browserCtx = { globalThis: null };
browserCtx.globalThis = browserCtx;
vm.runInNewContext(engineJs, browserCtx);
const browserEngine = browserCtx.EbbinghausEngine;
assert.ok(browserEngine, 'Browser IIFE EbbinghausEngine must attach to globalThis');

for (const engine of [engineTsModule.exports, browserEngine]) {
  assert.deepEqual([...engine.EBBINGHAUS_INTERVALS_HOURS], [1, 9, 24, 48, 144, 744]);
  assert.deepEqual([...engine.STEP_MEMORY_STRENGTHS], [0.10, 0.25, 0.42, 0.60, 0.78, 0.90, 1.00]);

  const start = new Date('2026-11-01T00:00:00Z');
  let item = engine.createNewItemRecord({ id: 't1', user_id: 'u1', topic: 'Test', memo: null, now: start });
  assert.equal(item.review_step, 0);
  assert.equal(item.memory_strength, 0.10);
  assert.equal(item.interval_days, 1);
  assert.equal(item.next_review_due, '2026-11-01 01:00:00');

  const expectedIntervals = [1, 9, 24, 48, 144, 744];
  let cursor = new Date(start.getTime());
  for (let step = 0; step < 6; step++) {
    cursor = new Date(cursor.getTime() + expectedIntervals[step] * 3_600_000);
    const res = engine.computeReviewTransition(item, cursor);
    assert.ok(Math.abs(res.retention - 0.5) < 1e-12, `At exact due interval step ${step}, retention should be 0.50`);
    assert.equal(res.nextStep, step + 1);
    if (step < 5) {
      assert.equal(res.isCompleted, 0);
      assert.equal(res.outcome, 'advanced');
      assert.equal(res.intervalHours, expectedIntervals[step + 1]);
      assert.equal(res.memoryStrength, engine.STEP_MEMORY_STRENGTHS[step + 1]);
      assert.ok(res.nextReviewDue !== null);
    } else {
      assert.equal(res.isCompleted, 1);
      assert.equal(res.outcome, 'completed');
      assert.equal(res.memoryStrength, 1.0);
      assert.equal(res.nextReviewDue, null);
    }
    item = {
      ...item,
      review_step: res.nextStep,
      is_completed: res.isCompleted,
      memory_strength: res.memoryStrength,
      interval_days: res.intervalHours,
      last_reviewed_at: res.lastReviewedAt,
      next_review_due: res.nextReviewDue,
    };
  }

  // Delay tier checks at step 2 (I_2 = 24h, S_2 = 24 / ln2)
  const step2Anchor = '2026-11-01 00:00:00';
  const step2Item = { review_step: 2, is_completed: 0, last_reviewed_at: step2Anchor, created_at: step2Anchor };

  // Slightly < 2x interval -> R >= 0.25 -> step up to 3
  const rAdvance = engine.computeReviewTransition(step2Item, new Date('2026-11-02T23:59:00Z'));
  assert.equal(rAdvance.outcome, 'advanced');
  assert.equal(rAdvance.nextStep, 3);
  assert.equal(rAdvance.memoryStrength, 0.60);

  // Moderate delay (60h elapsed: R = 2^(-60/24) = 0.1767 in [0.10, 0.25)) -> maintain step 2
  const rMaintain = engine.computeReviewTransition(step2Item, new Date('2026-11-03T12:00:00Z'));
  assert.equal(rMaintain.outcome, 'maintained');
  assert.equal(rMaintain.nextStep, 2);
  assert.equal(rMaintain.intervalHours, 24);
  assert.equal(rMaintain.memoryStrength, 0.42);

  // Heavy delay (90h elapsed: R = 2^(-90/24) = 0.0743 < 0.10) -> regress step 2 -> 1
  const rRegress = engine.computeReviewTransition(step2Item, new Date('2026-11-04T18:00:00Z'));
  assert.equal(rRegress.outcome, 'regressed');
  assert.equal(rRegress.nextStep, 1);
  assert.equal(rRegress.intervalHours, 9);
  assert.equal(rRegress.memoryStrength, 0.25);

  // Lower bound clamp at step 0
  const step0Item = { review_step: 0, is_completed: 0, created_at: step2Anchor };
  const rClamp = engine.computeReviewTransition(step0Item, new Date('2026-11-02T00:00:00Z'));
  assert.equal(rClamp.outcome, 'regressed');
  assert.equal(rClamp.nextStep, 0);
}
console.log('PASS: Backend TS & Frontend IIFE EbbinghausEngine 6-step math and delay tiers verified.');

// Full In-Memory D1 Mock supporting users, items (updated_at/deleted_at), sync_ops, and batch()
function createMockD1() {
  const users = new Map();
  const items = new Map();
  const syncOps = new Map();

  function parseParamsAndExecute(sql, args) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    return {
      async first() {
        if (normalized.startsWith('SELECT id FROM users WHERE username = ?')) {
          for (const u of users.values()) if (u.username === args[0]) return { id: u.id };
          return null;
        }
        if (normalized.startsWith('SELECT * FROM users WHERE username = ?')) {
          for (const u of users.values()) if (u.username === args[0]) return { ...u };
          return null;
        }
        if (normalized.startsWith('SELECT id, username, password_hash, created_at, is_admin FROM users WHERE id = ?')) {
          const u = users.get(args[0]);
          return u ? { ...u } : null;
        }
        if (normalized.startsWith('SELECT id, username, password_hash, created_at FROM users WHERE id = ?')) {
          const u = users.get(args[0]);
          return u ? { ...u } : null;
        }
        if (normalized.startsWith('SELECT id, is_admin FROM users WHERE id = ?')) {
          const u = users.get(args[0]);
          return u ? { id: u.id, is_admin: u.is_admin ?? 0 } : null;
        }
        if (normalized.startsWith('SELECT id FROM users WHERE id = ?')) {
          const u = users.get(args[0]);
          return u ? { id: u.id } : null;
        }
        if (normalized.startsWith('SELECT op_id, user_id, status FROM sync_ops WHERE op_id = ?')) {
          const op = syncOps.get(args[0]);
          return op ? { ...op } : null;
        }
        if (normalized.startsWith('SELECT COUNT(*) AS cnt FROM items WHERE user_id = ? AND deleted_at IS NULL')) {
          let cnt = 0;
          for (const it of items.values()) {
            if (it.user_id === args[0] && it.deleted_at === null) cnt += 1;
          }
          return { cnt };
        }
        if (normalized.startsWith('SELECT id, user_id FROM items WHERE id = ?')) {
          const it = items.get(args[0]);
          return it ? { id: it.id, user_id: it.user_id } : null;
        }
        if (normalized.startsWith('SELECT id FROM items WHERE id = ?')) {
          const it = items.get(args[0]);
          return it ? { id: it.id } : null;
        }
        if (normalized.startsWith('SELECT id FROM items WHERE user_id = ? AND topic = ? AND id != ? AND deleted_at IS NULL')) {
          for (const it of items.values()) {
            if (it.user_id === args[0] && it.topic === args[1] && it.id !== args[2] && it.deleted_at === null) return { id: it.id };
          }
          return null;
        }
        if (normalized.startsWith('SELECT id FROM items WHERE user_id = ? AND topic = ? AND deleted_at IS NULL')) {
          for (const it of items.values()) {
            if (it.user_id === args[0] && it.topic === args[1] && it.deleted_at === null) return { id: it.id };
          }
          return null;
        }
        if (normalized.startsWith('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL')) {
          const it = items.get(args[0]);
          return it && it.user_id === args[1] && it.deleted_at === null ? { ...it } : null;
        }
        if (normalized.startsWith('SELECT * FROM items WHERE id = ? AND user_id = ?')) {
          const it = items.get(args[0]);
          return it && it.user_id === args[1] ? { ...it } : null;
        }
        return null;
      },
      async run() {
        if (normalized.startsWith('ALTER TABLE users ADD COLUMN')) {
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO users')) {
          if (args.length === 4) {
            const [id, username, password_hash, is_admin] = args;
            users.set(id, {
              id,
              username,
              password_hash,
              is_admin,
              plain_password: null,
              plain_password_expires_at: null,
              created_at: '2026-11-26 00:00:00',
            });
          } else {
            const [id, username, password_hash] = args;
            users.set(id, {
              id,
              username,
              password_hash,
              is_admin: 0,
              plain_password: null,
              plain_password_expires_at: null,
              created_at: '2026-11-26 00:00:00',
            });
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET is_admin = 1 WHERE id = ?')) {
          const u = users.get(args[0]);
          if (u) u.is_admin = 1;
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET is_admin = ? WHERE id = ?')) {
          const u = users.get(args[1]);
          if (u) u.is_admin = args[0];
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET password_hash = ?, plain_password = ?, plain_password_expires_at = ? WHERE id = ?')) {
          const [password_hash, plain_password, plain_password_expires_at, id] = args;
          const u = users.get(id);
          if (u) {
            u.password_hash = password_hash;
            u.plain_password = plain_password;
            u.plain_password_expires_at = plain_password_expires_at;
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET password_hash = ?, plain_password = NULL, plain_password_expires_at = NULL WHERE id = ?')) {
          const [password_hash, id] = args;
          const u = users.get(id);
          if (u) {
            u.password_hash = password_hash;
            u.plain_password = null;
            u.plain_password_expires_at = null;
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET plain_password = NULL, plain_password_expires_at = NULL WHERE id = ?')) {
          const u = users.get(args[0]);
          if (u) {
            u.plain_password = null;
            u.plain_password_expires_at = null;
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET plain_password = NULL, plain_password_expires_at = NULL WHERE plain_password IS NOT NULL')) {
          const cutoff = args[0];
          for (const u of users.values()) {
            if (u.plain_password !== null && u.plain_password_expires_at !== null && u.plain_password_expires_at < cutoff) {
              u.plain_password = null;
              u.plain_password_expires_at = null;
            }
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE users SET password_hash = ? WHERE id = ?')) {
          const u = users.get(args[1]);
          if (u) u.password_hash = args[0];
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM items WHERE user_id = ?')) {
          const userId = args[0];
          for (const [k, it] of items.entries()) {
            if (it.user_id === userId) items.delete(k);
          }
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM sync_ops WHERE user_id = ? AND applied_at < ?')) {
          const [user_id, cutoff] = args;
          for (const [k, op] of syncOps.entries()) {
            if (op.user_id === user_id && op.applied_at < cutoff) {
              syncOps.delete(k);
            }
          }
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM sync_ops WHERE user_id = ?')) {
          const userId = args[0];
          for (const [k, op] of syncOps.entries()) {
            if (op.user_id === userId) syncOps.delete(k);
          }
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM subscriptions WHERE user_id = ?')) {
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM users WHERE id = ?')) {
          users.delete(args[0]);
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO sync_ops')) {
          const [op_id, user_id, item_id, op_type, status, applied_at] = args;
          if (syncOps.has(op_id)) throw new Error('UNIQUE constraint failed: sync_ops.op_id');
          syncOps.set(op_id, { op_id, user_id, item_id, op_type, status, applied_at });
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO items')) {
          const [
            id, user_id, topic, memo, target_mastery, memory_strength,
            interval_days, review_step, last_reviewed_at, next_review_due,
            created_at, updated_at
          ] = args;
          items.set(id, {
            id, user_id, topic, memo, target_mastery, memory_strength,
            interval_days, review_step, is_completed: 0,
            last_reviewed_at, next_review_due, last_notified_at: null,
            created_at, updated_at, deleted_at: null
          });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE items SET topic = ?, memo = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL')) {
          const [topic, memo, updated_at, id, user_id] = args;
          const it = items.get(id);
          if (it && it.user_id === user_id && it.deleted_at === null) {
            it.topic = topic;
            it.memo = memo;
            it.updated_at = updated_at;
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE items SET memory_strength = ?, interval_days = ?, review_step = ?, is_completed = ?, last_reviewed_at = ?, next_review_due = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL')) {
          const [memory_strength, interval_days, review_step, is_completed, last_reviewed_at, next_review_due, updated_at, id, user_id] = args;
          const it = items.get(id);
          if (it && it.user_id === user_id && it.deleted_at === null) {
            it.memory_strength = memory_strength;
            it.interval_days = interval_days;
            it.review_step = review_step;
            it.is_completed = is_completed;
            it.last_reviewed_at = last_reviewed_at;
            it.next_review_due = next_review_due;
            it.updated_at = updated_at;
          }
          return { success: true };
        }
        if (normalized.startsWith('UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL')) {
          const [deleted_at, updated_at, id, user_id] = args;
          const it = items.get(id);
          if (it && it.user_id === user_id && it.deleted_at === null) {
            it.deleted_at = deleted_at;
            it.updated_at = updated_at;
          }
          return { success: true };
        }
        return { success: true };
      },
      async all() {
        if (normalized.includes('FROM users ORDER BY created_at ASC')) {
          const results = [...users.values()]
            .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
            .map(u => ({ ...u }));
          return { results };
        }
        if (normalized.includes('FROM items WHERE user_id = ? AND deleted_at IS NULL AND is_completed = 0')) {
          const [user_id, now] = args;
          const results = [...items.values()]
            .filter(it => it.user_id === user_id && it.deleted_at === null && it.is_completed === 0 && (!it.next_review_due || it.next_review_due <= now))
            .map(it => ({ ...it }));
          return { results };
        }
        if (normalized.includes('FROM items WHERE user_id = ? AND deleted_at IS NULL')) {
          const [user_id] = args;
          const results = [...items.values()]
            .filter(it => it.user_id === user_id && it.deleted_at === null)
            .map(it => ({ ...it }));
          return { results };
        }
        if (normalized.includes('COALESCE(updated_at, created_at) >= ?')) {
          const [user_id, since] = args;
          const results = [...items.values()]
            .filter(it => it.user_id === user_id && (it.updated_at || it.created_at) >= since)
            .map(it => ({ ...it }));
          return { results };
        }
        return { results: [] };
      }
    };
  }

  return {
    users,
    items,
    syncOps,
    prepare(sql) {
      const noBind = parseParamsAndExecute(sql, []);
      return {
        bind(...args) {
          return parseParamsAndExecute(sql, args);
        },
        first: noBind.first,
        run: noBind.run,
        all: noBind.all,
      };
    },
    async batch(statements) {
      const out = [];
      for (const st of statements) {
        out.push(await st.run());
      }
      return out;
    }
  };
}

console.log('=== [3/5] Running Security Regression Suite ===');
const db = createMockD1();
const STRONG_SECRET = 'super-strong-random-jwt-secret-at-least-32-chars!!';

{
  const res = await honoApp.request('https://app.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.1' },
    body: JSON.stringify({ username: 'alice', password: 'password123' }),
  }, { DB: db });
  assert.equal(res.status, 500);
  const json = await res.json();
  assert.equal(json.error, 'サーバー内部エラーが発生しました');
}

let aliceToken = '';
{
  const okRes = await honoApp.request('https://app.example/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.2' },
    body: JSON.stringify({ username: 'alice', password: 'correct-horse-battery' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(okRes.status, 200);
  const data = await okRes.json();
  aliceToken = data.token;
  assert.ok(data.user && data.user.id && data.user.username === 'alice');
}

{
  const legacyPass = 'oldpw';
  const legacySha = crypto.createHash('sha256').update(legacyPass).digest('hex');
  db.users.set('legacy-1', { id: 'legacy-1', username: 'bob_legacy', password_hash: legacySha, created_at: '2026-08-01 00:00:00' });
  const loginRes = await honoApp.request('https://app.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.3' },
    body: JSON.stringify({ username: 'bob_legacy', password: legacyPass }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(loginRes.status, 200);
  assert.match(db.users.get('legacy-1').password_hash, /^pbkdf2\$100000\$/);
}

{
  const pwRes = await honoApp.request('https://app.example/api/auth/password', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${aliceToken}`,
      'CF-Connecting-IP': '10.0.0.4',
    },
    body: JSON.stringify({ currentPassword: 'correct-horse-battery', newPassword: 'new-strong-password-99' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(pwRes.status, 200);
  const { token: newAliceToken } = await pwRes.json();
  const oldCheck = await honoApp.request('https://app.example/api/items', {
    headers: { 'Authorization': `Bearer ${aliceToken}` },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(oldCheck.status, 401);
  aliceToken = newAliceToken;
}

{
  const capRes = await honoApp.request('https://app.example/api/items', {
    method: 'OPTIONS',
    headers: { 'Origin': 'https://localhost', 'Access-Control-Request-Method': 'GET' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(capRes.headers.get('Access-Control-Allow-Origin'), 'https://localhost');
  assert.equal(capRes.headers.get('X-Frame-Options'), 'DENY');
}

{
  let lastStatus = 0;
  let lastRetryAfter = null;
  for (let i = 0; i < 11; i++) {
    const r = await honoApp.request('https://app.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
      body: JSON.stringify({ username: 'alice', password: 'wrong-password' }),
    }, { DB: db, JWT_SECRET: STRONG_SECRET });
    lastStatus = r.status;
    lastRetryAfter = r.headers.get('Retry-After');
  }
  assert.equal(lastStatus, 429);
  assert.ok(Number(lastRetryAfter) >= 1, '429 response must include Retry-After header');
}

// Hardened CSP, 401 on all protected routes, 413 body limit, batch cap, ID collision 409
{
  const unauthRoutes = [
    ['GET', '/api/auth/me'],
    ['GET', '/api/items'],
    ['POST', '/api/items'],
    ['PUT', '/api/items/item-x'],
    ['PUT', '/api/items/item-x/review'],
    ['DELETE', '/api/items/item-x'],
    ['POST', '/api/sync'],
    ['GET', '/api/admin/users'],
    ['POST', '/api/admin/users/reset-password'],
    ['POST', '/api/admin/users/toggle-admin'],
    ['POST', '/api/admin/users/delete'],
  ];
  for (const [method, routePath] of unauthRoutes) {
    const r = await honoApp.request(`https://app.example${routePath}`, {
      method,
      headers: { 'CF-Connecting-IP': '203.0.113.50' },
    }, { DB: db, JWT_SECRET: STRONG_SECRET });
    assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method} ${routePath}`);
    const csp = r.headers.get('Content-Security-Policy') || '';
    assert.ok(csp.includes("default-src 'self'") && csp.includes("connect-src 'self'") && csp.includes("worker-src 'self'"), 'Hardened CSP missing from API response');
  }

  // Oversized login payload (>32KB) -> 413
  const bigLoginPayload = JSON.stringify({ username: 'alice', password: 'x'.repeat(40 * 1024) });
  const bigLoginRes = await honoApp.request('https://app.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.51' },
    body: bigLoginPayload,
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(bigLoginRes.status, 413);

  // Oversized /api/sync payload (>256KB) -> 413
  const bigSyncPayload = JSON.stringify({ since: null, ops: [{ op_id: '1', type: 'create', item_id: '1', payload: { topic: 'a', memo: 'z'.repeat(270 * 1024) } }] });
  const bigSyncRes = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}`, 'CF-Connecting-IP': '203.0.113.52' },
    body: bigSyncPayload,
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(bigSyncRes.status, 413);

  // Too many sync ops (>100) -> 400
  const manyOps = Array.from({ length: 101 }, (_, idx) => ({
    op_id: `op-${idx}`,
    type: 'delete',
    item_id: `item-${idx}`,
    payload: {},
    client_timestamp: '2026-11-27 00:00:00',
  }));
  const manyOpsRes = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}`, 'CF-Connecting-IP': '203.0.113.53' },
    body: JSON.stringify({ since: null, ops: manyOps }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(manyOpsRes.status, 400);

  // POST /api/items ID collision -> 409 (never 500)
  const fixedId = crypto.randomUUID();
  const c1 = await honoApp.request('https://app.example/api/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}`, 'CF-Connecting-IP': '203.0.113.54' },
    body: JSON.stringify({ id: fixedId, topic: 'Collision Check 1' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(c1.status, 201);

  const c2 = await honoApp.request('https://app.example/api/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}`, 'CF-Connecting-IP': '203.0.113.54' },
    body: JSON.stringify({ id: fixedId, topic: 'Collision Check 2' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(c2.status, 409);

  // Clean up test item so later /api/items check stays exact
  await honoApp.request(`https://app.example/api/items/${fixedId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${aliceToken}`, 'CF-Connecting-IP': '203.0.113.54' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
}
console.log('PASS: Security regressions & DoS/CSP hardening verified.');

console.log('=== [4/5] Running Backend Differential Sync (/api/sync) & Soft-Delete Tests ===');
{
  const now = new Date();
  const oneHourAgo = new Date(now.getTime() - 3_600_000);
  const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000);
  const fmt = engineTsModule.exports.formatUtcDateTime;

  const offlineItemId = crypto.randomUUID();
  const opCreateId = crypto.randomUUID();
  const opReviewId = crypto.randomUUID();

  // Send offline create (2h ago) + offline review (1h ago) in reverse order to test timestamp sorting
  const syncRes1 = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({
      since: null,
      ops: [
        { op_id: opReviewId, type: 'review', item_id: offlineItemId, payload: {}, client_timestamp: fmt(oneHourAgo) },
        { op_id: opCreateId, type: 'create', item_id: offlineItemId, payload: { topic: 'Offline Topic', memo: 'Initial memo' }, client_timestamp: fmt(twoHoursAgo) },
      ],
    }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(syncRes1.status, 200);
  const d1 = await syncRes1.json();
  assert.equal(d1.full_sync, true);
  assert.deepEqual(d1.results.map(r => r.status), ['applied', 'applied']);
  const syncedItem = d1.changes.find(it => it.id === offlineItemId);
  assert.ok(syncedItem);
  assert.equal(syncedItem.review_step, 1);
  assert.equal(syncedItem.interval_days, 9);
  assert.equal(syncedItem.memory_strength, 0.25);

  // Resend same ops -> idempotency check (must return duplicate and NOT advance step to 2)
  const syncRes2 = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({
      since: d1.server_time,
      ops: [
        { op_id: opCreateId, type: 'create', item_id: offlineItemId, payload: { topic: 'Offline Topic', memo: 'Initial memo' }, client_timestamp: fmt(twoHoursAgo) },
        { op_id: opReviewId, type: 'review', item_id: offlineItemId, payload: {}, client_timestamp: fmt(oneHourAgo) },
      ],
    }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(syncRes2.status, 200);
  const d2 = await syncRes2.json();
  assert.equal(d2.full_sync, false);
  assert.deepEqual(d2.results.map(r => r.status), ['duplicate', 'duplicate']);
  assert.equal(db.items.get(offlineItemId).review_step, 1);

  // Stale update (older than updated_at) -> conflict_lww
  const staleTs = fmt(new Date(now.getTime() - 10 * 3_600_000));
  const syncResLww = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({
      since: d1.server_time,
      ops: [
        { op_id: crypto.randomUUID(), type: 'update', item_id: offlineItemId, payload: { topic: 'Stale Title', memo: null }, client_timestamp: staleTs },
      ],
    }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const dLww = await syncResLww.json();
  assert.equal(dLww.results[0].status, 'conflict_lww');
  assert.equal(db.items.get(offlineItemId).topic, 'Offline Topic');

  // Duplicate topic creation -> conflict_duplicate
  const dupId = crypto.randomUUID();
  const syncResDup = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({
      since: d1.server_time,
      ops: [
        { op_id: crypto.randomUUID(), type: 'create', item_id: dupId, payload: { topic: 'Offline Topic', memo: null }, client_timestamp: fmt(now) },
      ],
    }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const dDup = await syncResDup.json();
  assert.equal(dDup.results[0].status, 'conflict_duplicate');
  assert.equal(dDup.results[0].existing_item_id, offlineItemId);

  // Soft delete -> GET /api/items hides it, differential /api/sync returns tombstone, and recreating same topic succeeds
  const syncResDel = await honoApp.request('https://app.example/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({
      since: d2.server_time,
      ops: [
        { op_id: crypto.randomUUID(), type: 'delete', item_id: offlineItemId, payload: {}, client_timestamp: fmt(new Date()) },
      ],
    }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const dDel = await syncResDel.json();
  assert.equal(dDel.results[0].status, 'applied');
  const tombstone = dDel.changes.find(it => it.id === offlineItemId);
  assert.ok(tombstone && tombstone.deleted_at !== null, 'Differential sync must propagate tombstone deleted_at');

  const getItemsAfterDel = await honoApp.request('https://app.example/api/items', {
    headers: { 'Authorization': `Bearer ${aliceToken}` },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const activeAfterDel = await getItemsAfterDel.json();
  assert.equal(activeAfterDel.items.length, 0);

  const recreateRes = await honoApp.request('https://app.example/api/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
    body: JSON.stringify({ topic: 'Offline Topic', memo: 'Reborn' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(recreateRes.status, 201);
}
console.log('PASS: Differential sync, idempotency, LWW, duplicate conflict, and soft delete verified.');

console.log('=== [4.5/5] Running Admin Debug Access & Password Reset Tests ===');
{
  // Non-admin user receives 403 on all /api/admin/* endpoints
  for (const [method, routePath] of [
    ['GET', '/api/admin/users'],
    ['POST', '/api/admin/users/reset-password'],
    ['POST', '/api/admin/users/toggle-admin'],
    ['POST', '/api/admin/users/delete'],
  ]) {
    const r = await honoApp.request(`https://app.example${routePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${aliceToken}`,
        'CF-Connecting-IP': '203.0.113.60',
      },
      body: method === 'GET' ? undefined : JSON.stringify({ targetUserId: 'any' }),
    }, { DB: db, JWT_SECRET: STRONG_SECRET });
    assert.equal(r.status, 403, `Non-admin must get 403 on ${method} ${routePath}`);
  }

  // Seed initial admin user (ryoma) using legacy SHA-256 so login also verifies PBKDF2 upgrade
  const ADMIN_ID = '743205f7-aff1-44e5-b8a3-9f4e6fef4992';
  const adminSha = crypto.createHash('sha256').update('admin-secret-99').digest('hex');
  db.users.set(ADMIN_ID, {
    id: ADMIN_ID,
    username: 'ryoma',
    password_hash: adminSha,
    is_admin: 0,
    plain_password: null,
    plain_password_expires_at: null,
    created_at: '2026-08-05 04:42:32',
  });

  const adminLoginRes = await honoApp.request('https://app.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.61' },
    body: JSON.stringify({ username: 'ryoma', password: 'admin-secret-99' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(adminLoginRes.status, 200);
  const adminLoginJson = await adminLoginRes.json();
  assert.equal(adminLoginJson.user.is_admin, true);
  const adminToken = adminLoginJson.token;

  // Register disposable user charlie and create an item for him
  const charlieRegRes = await honoApp.request('https://app.example/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.62' },
    body: JSON.stringify({ username: 'charlie', password: 'charlie-init-pw' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(charlieRegRes.status, 200);
  const charlieData = await charlieRegRes.json();
  assert.equal(charlieData.user.is_admin, false);
  const charlieId = charlieData.user.id;
  let charlieToken = charlieData.token;

  const charlieItemRes = await honoApp.request('https://app.example/api/items', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${charlieToken}`,
      'CF-Connecting-IP': '203.0.113.62',
    },
    body: JSON.stringify({ topic: 'Charlie Topic' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(charlieItemRes.status, 201);

  // Admin lists users (must not expose password_hash)
  const listRes1 = await honoApp.request('https://app.example/api/admin/users', {
    headers: { 'Authorization': `Bearer ${adminToken}`, 'CF-Connecting-IP': '203.0.113.63' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(listRes1.status, 200);
  const listJson1 = await listRes1.json();
  assert.equal(listJson1.success, true);
  assert.ok(listJson1.users.some(u => u.id === ADMIN_ID && u.is_admin === true));
  assert.ok(listJson1.users.every(u => u.password_hash === undefined));

  // Admin resets charlie's password -> temp_password appears, charlie's old JWT becomes invalid (401)
  const resetRes = await honoApp.request('https://app.example/api/admin/users/reset-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.64',
    },
    body: JSON.stringify({ targetUserId: charlieId, newPassword: 'temp-reset-pw-123' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.password, 'temp-reset-pw-123');

  const listRes2 = await honoApp.request('https://app.example/api/admin/users', {
    headers: { 'Authorization': `Bearer ${adminToken}`, 'CF-Connecting-IP': '203.0.113.64' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const charlieEntry2 = (await listRes2.json()).users.find(u => u.id === charlieId);
  assert.equal(charlieEntry2.temp_password, 'temp-reset-pw-123');

  const oldTokenCheck = await honoApp.request('https://app.example/api/items', {
    headers: { 'Authorization': `Bearer ${charlieToken}`, 'CF-Connecting-IP': '203.0.113.65' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(oldTokenCheck.status, 401);

  // Charlie logs in with temporary password -> temp_password is automatically cleared
  const charlieRelogin = await honoApp.request('https://app.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.66' },
    body: JSON.stringify({ username: 'charlie', password: 'temp-reset-pw-123' }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(charlieRelogin.status, 200);

  const listRes3 = await honoApp.request('https://app.example/api/admin/users', {
    headers: { 'Authorization': `Bearer ${adminToken}`, 'CF-Connecting-IP': '203.0.113.66' },
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  const charlieEntry3 = (await listRes3.json()).users.find(u => u.id === charlieId);
  assert.equal(charlieEntry3.temp_password, null);

  // Toggle admin ON -> delete blocked with 400 -> Toggle admin OFF -> delete succeeds with 200
  const toggleOnRes = await honoApp.request('https://app.example/api/admin/users/toggle-admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.67',
    },
    body: JSON.stringify({ targetUserId: charlieId, makeAdmin: true }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(toggleOnRes.status, 200);

  const blockedDeleteRes = await honoApp.request('https://app.example/api/admin/users/delete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.67',
    },
    body: JSON.stringify({ targetUserId: charlieId }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(blockedDeleteRes.status, 400);

  const toggleOffRes = await honoApp.request('https://app.example/api/admin/users/toggle-admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.67',
    },
    body: JSON.stringify({ targetUserId: charlieId, makeAdmin: false }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(toggleOffRes.status, 200);

  const okDeleteRes = await honoApp.request('https://app.example/api/admin/users/delete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.67',
    },
    body: JSON.stringify({ targetUserId: charlieId }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(okDeleteRes.status, 200);
  assert.equal(db.users.has(charlieId), false);
  assert.equal([...db.items.values()].some(it => it.user_id === charlieId), false);

  // Initial admin / self protection checks
  const selfDemoteRes = await honoApp.request('https://app.example/api/admin/users/toggle-admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.68',
    },
    body: JSON.stringify({ targetUserId: ADMIN_ID, makeAdmin: false }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(selfDemoteRes.status, 400);

  const selfDeleteRes = await honoApp.request('https://app.example/api/admin/users/delete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'CF-Connecting-IP': '203.0.113.68',
    },
    body: JSON.stringify({ targetUserId: ADMIN_ID }),
  }, { DB: db, JWT_SECRET: STRONG_SECRET });
  assert.equal(selfDeleteRes.status, 400);
}
console.log('PASS: Admin-only API authorization, password reset + auto-hash, admin toggle & delete protection verified.');

console.log('=== [5/5] Running Client OfflineStore & Outbox Compaction Verification ===');
{
  const lsBacking = new Map();
  const mockLocalStorage = {
    getItem: (k) => (lsBacking.has(k) ? lsBacking.get(k) : null),
    setItem: (k, v) => lsBacking.set(k, String(v)),
    removeItem: (k) => lsBacking.delete(k),
  };

  const storeCtx = {
    globalThis: null,
    localStorage: mockLocalStorage,
    crypto: crypto.webcrypto,
  };
  storeCtx.globalThis = storeCtx;
  vm.runInNewContext(offlineStoreJs, storeCtx);
  const store = storeCtx.OfflineStore;

  const user = { id: 'u-offline-1', username: 'ryoma' };
  store.setCachedUser(user);
  assert.deepEqual(JSON.parse(JSON.stringify(store.getCachedUser())), {
    id: 'u-offline-1',
    username: 'ryoma',
    is_admin: false,
    created_at: null,
  });

  const itemA = 'item-a';
  await store.saveUserState(user.id, { user, items: [{ id: itemA, topic: 'T1' }], last_synced_at: null });

  // Offline create -> edit (merged into create) -> review (kept after create)
  await store.enqueueOperation(user.id, { op_id: 'op1', type: 'create', item_id: itemA, payload: { topic: 'T1', memo: null }, client_timestamp: '2026-11-26 10:00:00' });
  await store.enqueueOperation(user.id, { op_id: 'op2', type: 'update', item_id: itemA, payload: { topic: 'T1-edited', memo: 'M1' }, client_timestamp: '2026-11-26 10:01:00' });
  await store.enqueueOperation(user.id, { op_id: 'op3', type: 'review', item_id: itemA, payload: {}, client_timestamp: '2026-11-26 11:00:00' });

  // Simulate app cold restart in offline mode (new VM context sharing persisted localStorage)
  const storeCtx2 = { globalThis: null, localStorage: mockLocalStorage, crypto: crypto.webcrypto };
  storeCtx2.globalThis = storeCtx2;
  vm.runInNewContext(offlineStoreJs, storeCtx2);
  const store2 = storeCtx2.OfflineStore;

  const restoredUser = store2.getCachedUser();
  assert.equal(restoredUser.id, user.id);
  const restoredState = await store2.loadUserState(user.id);
  assert.equal(restoredState.items.length, 1);
  const restoredOutbox = await store2.loadOutbox(user.id);
  assert.equal(restoredOutbox.length, 2);
  assert.equal(restoredOutbox[0].type, 'create');
  assert.equal(restoredOutbox[0].payload.topic, 'T1-edited');
  assert.equal(restoredOutbox[1].type, 'review');

  // Offline delete of offline-created item offsets all operations for itemA
  const afterOffset = await store2.enqueueOperation(user.id, { op_id: 'op4', type: 'delete', item_id: itemA, payload: {}, client_timestamp: '2026-11-26 11:05:00' });
  assert.equal(afterOffset.length, 0);

  // Existing synced item: update + delete keeps only delete
  const itemB = 'item-b';
  await store2.enqueueOperation(user.id, { op_id: 'op5', type: 'update', item_id: itemB, payload: { topic: 'B2', memo: null }, client_timestamp: '2026-11-26 12:00:00' });
  const afterDelB = await store2.enqueueOperation(user.id, { op_id: 'op6', type: 'delete', item_id: itemB, payload: {}, client_timestamp: '2026-11-26 12:01:00' });
  assert.equal(afterDelB.length, 1);
  assert.equal(afterDelB[0].type, 'delete');
  assert.equal(afterDelB[0].item_id, itemB);
}
console.log('PASS: OfflineStore persistence, cold restart restoration, and Outbox compaction verified.');
console.log('\nALL VERIFICATION CHECKS PASSED!');
