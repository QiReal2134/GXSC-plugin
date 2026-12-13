import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createPgliteDb, extractRows, type PgliteDbHandle } from '@server/db/client';
import { escapeLike, ilikeEscaped, toLikeContainsPattern } from '@server/db/escape';
import { bumpUserExp, awardUserExp } from '@server/db/queries/exp';
import { mediaAssets, posts, users } from '@server/db/schema';

let h: PgliteDbHandle;

async function insertUser(id: string, exp = 0, level = 1, role = 'user') {
  await h.client.query(
    `INSERT INTO users (id, username, name, password_hash, role, exp, level)
     VALUES ($1, $2, $3, 'x', $4, $5, $6)`,
    [id, `u_${id}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32), `name_${id}`, role, exp, level],
  );
}

beforeAll(async () => {
  h = await createPgliteDb({ applySchema: true });
}, 60_000);

afterAll(async () => {
  await h?.close();
});

describe('initial PostgreSQL migration on PGlite', () => {
  it('creates all 20 business tables', async () => {
    const res = await h.client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = new Set(res.rows.map((r) => r.table_name));
    for (const t of [
      'site_config', 'users', 'sessions', 'auth_lockout', 'blocks', 'block_members', 'posts',
      'post_visibility_allow', 'post_likes', 'bookmarks', 'follows', 'votes', 'vote_records',
      'pinned_items', 'chat_messages', 'user_checkins', 'forbidden_words', 'ip_access_logs',
      'audit_logs', 'media_assets', 'content_reports', 'moderation_logs',
    ]) {
      expect(names.has(t), `missing table ${t}`).toBe(true);
    }
  });

  it('is idempotent (re-applying does not throw)', async () => {
    await expect(h.applySchema()).resolves.toBeUndefined();
  });

  it('users.permissions is BIGINT default 31 and holds 38-bit masks', async () => {
    await insertUser('perm_u');
    const big = ((1n << 38n) - 1n).toString();
    await h.client.query(`UPDATE users SET permissions = $1 WHERE id = 'perm_u'`, [big]);
    const r = await h.client.query<{ permissions: string | number | bigint }>(
      `SELECT permissions::text AS permissions FROM users WHERE id = 'perm_u'`,
    );
    expect(String(r.rows[0]?.permissions)).toBe(big);
    const d = await h.client.query<{ column_default: string; data_type: string }>(
      `SELECT column_default, data_type FROM information_schema.columns WHERE table_name='users' AND column_name='permissions'`,
    );
    expect(d.rows[0]?.data_type).toBe('bigint');
    expect(d.rows[0]?.column_default).toContain('31');
  });

  it('content_reports has unique (target_type, target_id, reporter_id)', async () => {
    const r = await h.client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'content_reports' AND indexdef ILIKE '%UNIQUE%'`,
    );
    expect(r.rows.some((x) => /target_type.*target_id.*reporter_id/.test(x.indexdef))).toBe(true);
  });

  it('sessions.token_hash is CHAR(64) UNIQUE', async () => {
    const r = await h.client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'sessions' AND indexdef ILIKE '%UNIQUE%token_hash%'`,
    );
    expect(r.rows.length).toBeGreaterThan(0);
  });
});

describe('escapeLike / ILIKE ESCAPE (P1-1 / P1-3) against real PostgreSQL', () => {
  beforeAll(async () => {
    await h.client.exec(`CREATE TEMP TABLE like_probe (v TEXT);
      INSERT INTO like_probe VALUES ('100%'), ('1000'), ('a_b'), ('axb'), ('x!y'), ('xzy'), ('O''Brien'), ('back\\slash');`);
  });

  it('escapeLike escapes %, _, and ! only', () => {
    expect(escapeLike('100%')).toBe('100!%');
    expect(escapeLike('a_b')).toBe('a!_b');
    expect(escapeLike('x!y')).toBe('x!!y');
    expect(escapeLike('plain\\')).toBe('plain\\');
    expect(toLikeContainsPattern('%')).toBe('%!%%');
    expect(() => escapeLike('x', "'")).toThrow();
    expect(() => escapeLike('x', '\\')).toThrow();
  });

  async function search(q: string): Promise<string[]> {
    const res = await h.db.execute(
      sql`SELECT v FROM like_probe WHERE ${ilikeEscaped(sql.raw('v'), q)} ORDER BY v`,
    );
    return extractRows<{ v: string }>(res).map((r) => r.v);
  }

  it('% is literal', async () => {
    expect(await search('100%')).toEqual(['100%']);
    expect(await search('%')).toEqual(['100%']);
  });

  it('_ is literal', async () => {
    expect(await search('a_b')).toEqual(['a_b']);
    expect(await search('_')).toEqual(['a_b']);
  });

  it('! (escape char) is literal', async () => {
    expect(await search('x!y')).toEqual(['x!y']);
  });

  it('quotes and backslashes are safe (parameterized)', async () => {
    expect(await search("O'Brien")).toEqual(["O'Brien"]);
    expect(await search('\\')).toEqual(['back\\slash']);
    expect(await search("'; DROP TABLE users; --")).toEqual([]);
  });

  it('is case-insensitive', async () => {
    expect(await search('o\'b')).toEqual(["O'Brien"]);
  });
});

describe('bumpUserExp atomic EXP/level (P1-2 / P1-9)', () => {
  it('adds delta once and computes level from old+delta', async () => {
    await insertUser('exp1', 30, 1);
    const r = await awardUserExp(h.db, 'exp1', 15);
    expect(r?.exp).toBe(45);
    expect(r?.level).toBe(1);
    expect(r?.leveledUp).toBe(false);
    const r2 = await awardUserExp(h.db, 'exp1', 5);
    expect(r2?.exp).toBe(50);
    expect(r2?.level).toBe(2);
    expect(r2?.leveledUp).toBe(true);
    const row = (await h.db.select().from(users).where(eq(users.id, 'exp1')))[0];
    expect(row?.exp).toBe(50);
    expect(row?.level).toBe(2);
    expect(row?.nameColor).toBe('#008858');
  });

  it('rolls back with the enclosing transaction (no half-applied EXP)', async () => {
    await insertUser('exp2', 100, 2);
    await expect(
      h.db.transaction(async (tx) => {
        await bumpUserExp(tx, 'exp2', 500);
        throw new Error('simulated audit failure');
      }),
    ).rejects.toThrow('simulated audit failure');
    const row = (await h.db.select().from(users).where(eq(users.id, 'exp2')))[0];
    expect(row?.exp).toBe(100);
    expect(row?.level).toBe(2);
  });

  it('concurrent bumps are serialized (no lost updates)', async () => {
    await insertUser('exp3', 0, 1);
    await Promise.all(Array.from({ length: 10 }, () => awardUserExp(h.db, 'exp3', 10)));
    const row = (await h.db.select().from(users).where(eq(users.id, 'exp3')))[0];
    expect(row?.exp).toBe(100);
    expect(row?.level).toBe(2);
  });

  it('ignores non-positive delta and unknown user', async () => {
    expect(await awardUserExp(h.db, 'exp3', 0)).toBeNull();
    expect(await awardUserExp(h.db, 'exp3', -5)).toBeNull();
    expect(await awardUserExp(h.db, 'nobody', 5)).toBeNull();
  });

  it('admin role keeps admin nameColor on level up', async () => {
    await insertUser('exp4', 0, 1, 'admin');
    const r = await awardUserExp(h.db, 'exp4', 200);
    expect(r?.nameColor).toBe('#C93E37');
    expect(r?.level).toBe(3);
  });
});

/* ======================= Config / Seed / Recommend / v1->v2 Migration ======================= */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSiteConfigRow, saveSiteConfig } from '@server/db/queries/config';
import { listRecommendations } from '../server/db/queries/recommend';
import { hashPasswordLegacyPbkdf2, needsPasswordRehash, verifyPassword } from '@server/services/password';
import { migrateSqliteToPg } from '../../scripts/migrate-from-v1';
import { MemoryStorageService } from '@server/services/storage-r2';

describe('site_config, blocks, and v1 SQLite -> v2 PostgreSQL migration', () => {
  it('saves and reloads normalized site_config with 4-tier moderation settings', async () => {
    await saveSiteConfig(h.db, { siteName: '测试墙', loginWall: 'soft', moderationMode: 'night_guard', nightGuardWindow: '23:00-07:00' });
    const row = await getSiteConfigRow(h.db);
    expect(row.initialized).toBe(true);
    expect(row.config.siteName).toBe('测试墙');
    expect(row.config.loginWall).toBe('soft');
    expect(row.config.moderationMode).toBe('night_guard');
    expect(row.config.nightGuardWindow).toBe('23:00-07:00');
  });

  it('listRecommendations paginates cleanly without any preset blocks', async () => {
    const feed = await listRecommendations(h.db, null, { limit: 10 });
    expect(Array.isArray(feed.items)).toBe(true);
    expect(Array.isArray(feed.pinned)).toBe(true);
  });

  it('migrateSqliteToPg imports v1 SQLite into PGlite preserving legacy pbkdf2$ hashes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-v1-mig-'));
    const sqlitePath = join(tmp, 'v1.sqlite');
    const target = await createPgliteDb({ applySchema: true });
    try {
      const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (p: string) => { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void };
      };
      const legacyHash = await hashPasswordLegacyPbkdf2('v1OldSecret!');
      const sdb = new DatabaseSync(sqlitePath);
      sdb.exec(`
        CREATE TABLE site_config (key TEXT PRIMARY KEY, value TEXT, initialized INTEGER, updated_at TEXT);
        CREATE TABLE user (id TEXT PRIMARY KEY, student_id TEXT, email TEXT, name TEXT, password_hash TEXT, role TEXT, level INTEGER, exp INTEGER, permissions TEXT, is_banned INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE block (id TEXT PRIMARY KEY, slug TEXT, name TEXT, description TEXT, is_anonymous INTEGER, is_private INTEGER, sort_order INTEGER, created_at TEXT);
        CREATE TABLE post (id TEXT PRIMARY KEY, author_id TEXT, block_id TEXT, parent_id TEXT, title TEXT, content TEXT, is_anonymous INTEGER, visibility TEXT, status TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE forbidden_word (id TEXT PRIMARY KEY, word TEXT, category TEXT, action TEXT, is_enabled INTEGER, created_at TEXT, updated_at TEXT);
      `);
      sdb.prepare(`INSERT INTO site_config VALUES (?, ?, 1, '2026-01-01T00:00:00Z')`).run('main', JSON.stringify({ siteName: '三初老站', loginWall: 'none' }));
      sdb.prepare(`INSERT INTO user VALUES ('u_old', '20240001', 'old@s.edu', '老同学', ?, 'user', 3, 200, '31', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(legacyHash);
      sdb.prepare(`INSERT INTO post VALUES ('100001', 'u_old', 'b_discussion', NULL, '老帖', '老内容', 0, 'public', 'published', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`).run();
      sdb.prepare(`INSERT INTO post VALUES ('100002', 'u_old', 'b_discussion', '100001', '', '老评论', 0, 'public', 'published', '2026-01-02T01:00:00Z', '2026-01-02T01:00:00Z')`).run();
      sdb.prepare(`INSERT INTO forbidden_word VALUES ('fw_1', '代考', 'spam', 'block', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
      sdb.close();

      const stats = await migrateSqliteToPg({ sqlitePath, db: target.db });
      expect(stats.users).toBe(1);
      expect(stats.posts).toBe(1);
      expect(stats.comments).toBe(1);
      expect(stats.forbiddenWords).toBe(1);

      // Re-running migration must be idempotent
      await expect(migrateSqliteToPg({ sqlitePath, db: target.db })).resolves.toMatchObject({ users: 1 });

      const migrated = (await target.db.select().from(users).where(eq(users.id, 'u_old')))[0];
      expect(migrated?.passwordHash).toBe(legacyHash);
      expect(await verifyPassword('v1OldSecret!', migrated?.passwordHash)).toBe(true);
      expect(needsPasswordRehash(migrated?.passwordHash)).toBe(true);
      expect(migrated?.permissions).toBe(31n);
    } finally {
      await target.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('imports legacy media URLs as real media IDs and is idempotent', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-v1-media-'));
    const sqlitePath = join(tmp, 'v1.sqlite');
    const target = await createPgliteDb({ applySchema: true });
    try {
      const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (p: string) => { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void };
      };
      const sdb = new DatabaseSync(sqlitePath);
      sdb.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, student_id TEXT, email TEXT, name TEXT, password_hash TEXT, role TEXT, exp INTEGER, level INTEGER, permissions TEXT, is_banned INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE post (id TEXT PRIMARY KEY, author_id TEXT, block_id TEXT, parent_id TEXT, title TEXT, content TEXT, media_json TEXT, is_anonymous INTEGER, visibility TEXT, status TEXT, created_at TEXT, updated_at TEXT);`);
      sdb.prepare(`INSERT INTO user VALUES ('media-user', '20249999', 'media@school.test', '媒体用户', 'x', 'user', 0, 1, '31', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
      sdb.prepare(`INSERT INTO post VALUES ('900000000099', 'media-user', 'b_discussion', NULL, '旧图', '内容', ?, 0, 'public', 'published', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`).run(JSON.stringify(['https://old-cdn.test/photo.png']));
      sdb.close();
      const storage = new MemoryStorageService();
      const fetchFn = (async () => new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]))) as typeof fetch;
      const options = { sqlitePath, db: target.db, storage, fetchFn };
      const first = await migrateSqliteToPg(options);
      expect(first.mediaAssets).toBe(1);
      const [post] = await target.db.select().from(posts).where(eq(posts.id, '900000000099'));
      expect(post.mediaIds).toHaveLength(1);
      expect(post.mediaIds[0]).toMatch(/^med_legacy_/);
      expect(post.mediaIds[0]).not.toContain('https://');
      expect((await target.db.select().from(mediaAssets))[0].status).toBe('review');
      await migrateSqliteToPg(options);
      expect(await target.db.select().from(mediaAssets)).toHaveLength(1);
    } finally {
      await target.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
