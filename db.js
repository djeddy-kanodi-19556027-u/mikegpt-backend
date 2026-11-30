/* =====================================================
   db.js: the database (accounts + saved chats)

   - On your server (Render): PostgreSQL. Put its address in the
     DATABASE_URL setting (e.g. a free Neon database). The tables are
     created by themselves the first time the server starts.
   - On your own computer, with no DATABASE_URL: a small local file
     (data/mikegpt.db), so you can test without installing anything.
     (needs Node 22.5 or newer; otherwise set DATABASE_URL)

   The same SQL runs on both, so what you test locally is what runs online.
   ===================================================== */
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, 'data');
let kind = '';          // 'postgres' | 'sqlite'
let pool = null;        // PostgreSQL connections
let lite = null;        // local file database
let liteChain = Promise.resolve();

/* ---------- connect + create the tables ---------- */
async function init() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (url) {
    const { Pool } = require('pg');                                  // npm install pg
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    const ssl = process.env.PGSSL === 'disable' || local ? false : { rejectUnauthorized: false };
    pool = new Pool({ connectionString: url, ssl, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
    kind = 'postgres';
  } else {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); }
    catch { throw new Error('No database. Add DATABASE_URL (the address of your PostgreSQL database) to the .env file.'); }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    lite = new DatabaseSync(path.join(DATA_DIR, 'mikegpt.db'));
    kind = 'sqlite';
  }
  const TS = kind === 'postgres' ? 'TIMESTAMPTZ' : 'TEXT';
  const schema = [
    `CREATE TABLE IF NOT EXISTS users (
       id              TEXT PRIMARY KEY,
       email           TEXT NOT NULL UNIQUE,
       first_name      TEXT NOT NULL,
       last_name       TEXT NOT NULL DEFAULT '',
       phone           TEXT NOT NULL DEFAULT '',
       password_hash   TEXT NOT NULL,
       pending_hash    TEXT,
       pending_expires ${TS},
       google_sub      TEXT,
       created_at      ${TS} NOT NULL,
       last_login_at   ${TS}
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users (google_sub) WHERE google_sub IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS chats (
       user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
       id         TEXT NOT NULL,
       title      TEXT NOT NULL DEFAULT '',
       pinned     INTEGER NOT NULL DEFAULT 0,
       created    BIGINT NOT NULL DEFAULT 0,
       updated_at ${TS} NOT NULL,
       PRIMARY KEY (user_id, id)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_chats_user ON chats (user_id, created)`,
    `CREATE TABLE IF NOT EXISTS messages (
       user_id  TEXT NOT NULL,
       chat_id  TEXT NOT NULL,
       position INTEGER NOT NULL,
       role     TEXT NOT NULL,
       body     TEXT NOT NULL DEFAULT '',
       files    TEXT,
       PRIMARY KEY (user_id, chat_id, position),
       FOREIGN KEY (user_id, chat_id) REFERENCES chats (user_id, id) ON DELETE CASCADE
     )`,
  ];
  for (const sql of schema) await query(sql);
  return kind;
}

/* ---------- one way to ask questions, for both databases ---------- */
const clean = (p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p);
async function query(sql, params = [], client = null) {
  params = params.map(clean);
  if (kind === 'postgres') return (await (client || pool).query(sql, params)).rows;
  const stmt = lite.prepare(sql.replace(/\$(\d+)/g, '?$1'));
  return /^\s*(select|with)\b|\breturning\b/i.test(sql) ? stmt.all(...params).map((r) => ({ ...r })) : (stmt.run(...params), []);
}

// several statements that must all work, or none (a saved chat)
async function tx(fn) {
  if (kind === 'postgres') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn((sql, params) => query(sql, params, client));
      await client.query('COMMIT');
      return out;
    } catch (e) { try { await client.query('ROLLBACK'); } catch {} throw e; }
    finally { client.release(); }
  }
  const run = liteChain.then(async () => {            // the local file handles one transaction at a time
    lite.exec('BEGIN');
    try { const out = await fn((sql, params) => query(sql, params)); lite.exec('COMMIT'); return out; }
    catch (e) { try { lite.exec('ROLLBACK'); } catch {} throw e; }
  });
  liteChain = run.catch(() => {});
  return run;
}

const iso = (v) => (v ? new Date(v).toISOString() : null);
const now = () => new Date().toISOString();

/* ---------- accounts ---------- */
const userOut = (r) => r && ({
  id: r.id, email: r.email, firstName: r.first_name, lastName: r.last_name, phone: r.phone,
  passwordHash: r.password_hash, pendingHash: r.pending_hash, pendingExpires: iso(r.pending_expires), googleSub: r.google_sub,
});
async function findUserByEmail(email) { return userOut((await query('SELECT * FROM users WHERE email = $1', [email]))[0]); }
async function createUser(u) {
  await query(
    `INSERT INTO users (id, email, first_name, last_name, phone, password_hash, google_sub, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [u.id, u.email, u.firstName, u.lastName || '', u.phone || '', u.passwordHash, u.googleSub || null, now()]);
}
const deleteUser = (id) => query('DELETE FROM users WHERE id = $1', [id]);
const setPending = (id, hash, expiresIso) => query('UPDATE users SET pending_hash = $1, pending_expires = $2 WHERE id = $3', [hash, expiresIso, id]);
// the emailed new password was used: it becomes the real password
const promotePending = (id) => query('UPDATE users SET password_hash = pending_hash, pending_hash = NULL, pending_expires = NULL WHERE id = $1 AND pending_hash IS NOT NULL', [id]);
const touchLogin = (id) => query('UPDATE users SET last_login_at = $1 WHERE id = $2', [now(), id]);
const linkGoogle = (id, sub) => query('UPDATE users SET google_sub = $1 WHERE id = $2 AND google_sub IS NULL', [sub, id]);

/* ---------- chats ---------- */
async function listChats(userId) {
  const chats = await query('SELECT id, title, pinned, created FROM chats WHERE user_id = $1 ORDER BY created ASC, id ASC LIMIT 300', [userId]);
  if (!chats.length) return [];
  const msgs = await query('SELECT chat_id, role, body, files FROM messages WHERE user_id = $1 ORDER BY chat_id, position', [userId]);
  const byChat = new Map();
  for (const m of msgs) {
    if (!byChat.has(m.chat_id)) byChat.set(m.chat_id, []);
    let files; try { files = m.files ? JSON.parse(m.files) : undefined; } catch { files = undefined; }
    byChat.get(m.chat_id).push({ role: m.role, text: m.body, ...(files ? { files } : {}) });
  }
  return chats.map((c) => ({ id: c.id, title: c.title, pinned: Number(c.pinned) ? 1 : 0, created: Number(c.created) || 0, messages: byChat.get(c.id) || [] }));
}

async function saveChat(userId, id, chat) {
  await tx(async (q) => {
    await q(
      `INSERT INTO chats (user_id, id, title, pinned, created, updated_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (user_id, id) DO UPDATE SET title = excluded.title, pinned = excluded.pinned, updated_at = excluded.updated_at`,
      [userId, id, chat.title, chat.pinned ? 1 : 0, chat.created || Date.now(), now()]);
    await q('DELETE FROM messages WHERE user_id = $1 AND chat_id = $2', [userId, id]);
    for (let i = 0; i < chat.messages.length; i += 40) {          // 40 messages per statement: fast, even for long chats
      const part = chat.messages.slice(i, i + 40);
      const values = part.map((_, k) => `($${k * 6 + 1},$${k * 6 + 2},$${k * 6 + 3},$${k * 6 + 4},$${k * 6 + 5},$${k * 6 + 6})`).join(',');
      const params = part.flatMap((m, k) => [userId, id, i + k, m.role, m.text, m.files ? JSON.stringify(m.files) : null]);
      await q(`INSERT INTO messages (user_id, chat_id, position, role, body, files) VALUES ${values}`, params);
    }
  });
}

async function removeChat(userId, id) {
  await tx(async (q) => {
    await q('DELETE FROM messages WHERE user_id = $1 AND chat_id = $2', [userId, id]);
    await q('DELETE FROM chats WHERE user_id = $1 AND id = $2', [userId, id]);
  });
}

const ping = () => query('SELECT 1 AS ok');
const which = () => kind;

module.exports = { init, which, ping, findUserByEmail, createUser, deleteUser, setPending, promotePending, touchLogin, linkGoogle, listChats, saveChat, removeChat };