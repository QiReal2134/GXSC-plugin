import journal from '../../drizzle/meta/_journal.json';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createPgliteDb, extractRows, type PgliteDbHandle } from '@server/db/client';
import { ensureSeeded } from '@server/db/seed';
import { resolveUserIdentifiers } from '@server/db/queries/user-lookup';
import { listActivePinned } from '@server/db/queries/pinned';
import { listRecommendations } from '../server/db/queries/recommend';
import {
  blockMembers,
  blocks,
  chatMessages,
  follows,
  pinnedItems,
  posts,
  users,
  votes,
} from '@server/db/schema';
import { reconcileBaselineMigrations } from '../../scripts/migrate-runtime';
import { migrateSqliteToPg } from '../../scripts/migrate-from-v1';

describe('DB & migration remediation (review #13)', () => {
  let h: PgliteDbHandle;

  beforeAll(async () => {
    h = await createPgliteDb({ applySchema: true });
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  });

  it('0009_custom_titles_and_handle is truly idempotent and preserves custom usernames on re-apply', async () => {
    const seeded = await ensureSeeded(h.db, { force: true });
    expect(seeded).toBe(true);

    const before = await h.db
      .select({ id: users.id, username: users.username, name: users.name })
      .from(users);
    expect(before.find((u) => u.id === 'u_admin')?.username).toBe('admin');
    expect(before.find((u) => u.id === 'u_stu_lin')?.username).toBe('lin_stu');

    // Re-applying full DDL must NOT overwrite usernames with display names
    await h.applySchema();

    const after = await h.db
      .select({ id: users.id, username: users.username })
      .from(users);
    expect(after.find((u) => u.id === 'u_admin')?.username).toBe('admin');
    expect(after.find((u) => u.id === 'u_stu_lin')?.username).toBe('lin_stu');
    expect(after.find((u) => u.id === 'u_stu_zhou')?.username).toBe('zhou_stu');

    // Subsequent ensureSeeded returns false inside transaction lock
    expect(await ensureSeeded(h.db, { force: true })).toBe(false);
  });

  it('resolveUserIdentifiers caps per nickname via ROW_NUMBER without cross-nickname starvation', async () => {
    const baseMs = Date.UTC(2025, 0, 1);
    const bulkUsers = Array.from({ length: 45 }, (_, i) => ({
      id: `u_xm_${i}`,
      username: `xm_user_${i}`,
      name: '小明',
      passwordHash: 'x',
      createdAt: new Date(baseMs + i * 1000),
      updatedAt: new Date(baseMs + i * 1000),
    }));
    bulkUsers.push({
      id: 'u_xh_only',
      username: 'xh_unique',
      name: '小红',
      passwordHash: 'x',
      createdAt: new Date(baseMs + 100_000),
      updatedAt: new Date(baseMs + 100_000),
    });
    await h.db.insert(users).values(bulkUsers);

    // Also verifies DbExecutor typing (works inside a transaction)
    const map = await h.db.transaction((tx) => resolveUserIdentifiers(tx, ['小明', '小红']));
    expect(map.get('小明')?.length).toBe(20);
    expect(map.get('小红')?.length).toBe(1);
    expect(map.get('小红')?.[0]?.id).toBe('u_xh_only');
  });

  it('0018_reply_fk_set_null preserves downstream replies when an intermediate reply author is hard-deleted', async () => {
    await h.db.insert(users).values([
      { id: 'u_fk_a', username: 'fk_a', name: 'A', passwordHash: 'x' },
      { id: 'u_fk_b', username: 'fk_b', name: 'B', passwordHash: 'x' },
      { id: 'u_fk_c', username: 'fk_c', name: 'C', passwordHash: 'x' },
    ]);
    await h.db.insert(posts).values({
      id: 'p_fk_root',
      authorId: 'u_fk_a',
      blockId: 'b_discussion',
      title: 'FK Test Post',
      content: 'Root body',
    });
    await h.db.insert(posts).values({
      id: 'c_fk_top',
      authorId: 'u_fk_a',
      parentId: 'p_fk_root',
      content: 'Top comment',
    });
    await h.db.insert(posts).values({
      id: 'c_fk_mid',
      authorId: 'u_fk_b',
      parentId: 'p_fk_root',
      replyToId: 'c_fk_top',
      rootCommentId: 'c_fk_top',
      content: 'Middle reply by B',
    });
    await h.db.insert(posts).values({
      id: 'c_fk_leaf',
      authorId: 'u_fk_c',
      parentId: 'p_fk_root',
      replyToId: 'c_fk_mid',
      rootCommentId: 'c_fk_top',
      content: 'Leaf reply by C to B',
    });

    // Hard-deleting user B deletes c_fk_mid via author_id CASCADE,
    // but c_fk_leaf must survive with replyToId = NULL
    await h.db.delete(users).where(eq(users.id, 'u_fk_b'));

    const mid = await h.db.select().from(posts).where(eq(posts.id, 'c_fk_mid'));
    expect(mid.length).toBe(0);

    const leaf = await h.db.select().from(posts).where(eq(posts.id, 'c_fk_leaf'));
    expect(leaf.length).toBe(1);
    expect(leaf[0]?.replyToId).toBeNull();
    expect(leaf[0]?.rootCommentId).toBe('c_fk_top');
    expect(leaf[0]?.parentId).toBe('p_fk_root');
  });

  it('listRecommendations uses subquery + LEFT JOIN follows and keeps page 1 / page 2+ pinned exclusions aligned', async () => {
    const recDb = await createPgliteDb({ applySchema: true });
    try {
      await recDb.db.insert(users).values([
        { id: 'u_viewer', username: 'viewer', name: 'Viewer', passwordHash: 'x' },
        { id: 'u_followed', username: 'followed', name: 'Followed', passwordHash: 'x' },
        { id: 'u_other', username: 'other', name: 'Other', passwordHash: 'x' },
      ]);
      await recDb.db.insert(blocks).values({
        id: 'b_gen',
        slug: 'general',
        name: 'General',
      });
      await recDb.db.insert(follows).values({
        followerId: 'u_viewer',
        followingId: 'u_followed',
      });

      const baseTime = Date.UTC(2026, 0, 1);
      // 29 pinned posts + 3 pinned votes + 6 regular posts
      const postRows = [];
      for (let i = 0; i < 29; i += 1) {
        postRows.push({
          id: `p_pin_${String(i).padStart(2, '0')}`,
          authorId: 'u_other',
          blockId: 'b_gen',
          title: `Pinned ${i}`,
          content: `Pinned body ${i}`,
          isPinned: true,
          createdAt: new Date(baseTime + i * 1000),
          updatedAt: new Date(baseTime + i * 1000),
        });
      }
      for (let i = 0; i < 6; i += 1) {
        postRows.push({
          id: `p_reg_${i}`,
          authorId: i % 2 === 0 ? 'u_followed' : 'u_other',
          blockId: 'b_gen',
          title: `Regular ${i}`,
          content: `Regular body ${i}`,
          isPinned: false,
          likeCount: i * 5,
          createdAt: new Date(baseTime + (50 + i) * 1000),
          updatedAt: new Date(baseTime + (50 + i) * 1000),
        });
      }
      await recDb.db.insert(posts).values(postRows);

      for (let i = 0; i < 3; i += 1) {
        await recDb.db.insert(votes).values({
          id: `v_pin_${i}`,
          authorId: 'u_other',
          title: `Vote ${i}`,
          optionsJson: ['A', 'B'],
        });
        await recDb.db.insert(pinnedItems).values({
          id: `pi_v_${i}`,
          targetType: 'vote',
          targetId: `v_pin_${i}`,
        });
      }

      const viewer = { id: 'u_viewer', permissions: 31n, role: 'user' as const };
      const activePinned = await listActivePinned(recDb.db, viewer);
      // 29 pinned posts + 1 pinned vote = 30 total (votes never crowd out pinned posts)
      expect(activePinned.filter((p) => p.targetType === 'post').length).toBe(29);
      expect(activePinned.filter((p) => p.targetType === 'vote').length).toBe(1);

      // The flat feed must cross the pin boundary without dropping higher-scoring regular posts.
      const flat = await listRecommendations(recDb.db, viewer, { includePinned: false, limit: 29 });
      expect(flat.items).toHaveLength(29);
      expect(flat.items.every(item => item.isPinned)).toBe(true);
      expect(flat.nextCursor).toBeTruthy();
      const rest = await listRecommendations(recDb.db, viewer, {
        includePinned: false, limit: 29, cursor: flat.nextCursor,
      });
      expect(rest.items).toHaveLength(6);
      expect(rest.items.every(item => !item.isPinned)).toBe(true);
      expect(new Set([...flat.items, ...rest.items].map(item => item.id)).size).toBe(35);

      const page1 = await listRecommendations(recDb.db, viewer, { limit: 3 });
      expect(page1.pinned.filter((p) => p.targetType === 'post').length).toBe(29);
      expect(page1.items.length).toBe(3);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await listRecommendations(recDb.db, viewer, {
        limit: 3,
        cursor: page1.nextCursor,
      });
      expect(page2.items.length).toBe(3);
      expect(page2.nextCursor).toBeNull();

      const seenRegular = new Set([...page1.items.map((i) => i.id), ...page2.items.map((i) => i.id)]);
      expect(seenRegular.size).toBe(6);
      for (let i = 0; i < 6; i += 1) {
        expect(seenRegular.has(`p_reg_${i}`)).toBe(true);
      }
    } finally {
      await recDb.close();
    }
  });

  it('reconcileBaselineMigrations handles 0012 (with revoked MANAGE_TITLE), 0018, and concurrent calls', async () => {
    const migDb = await createPgliteDb({ applySchema: true });
    try {
      // Admin whose MANAGE_TITLE (1<<32) was explicitly revoked
      await migDb.db.insert(users).values({
        id: 'u_revoked_admin',
        username: 'revoked_admin',
        name: 'Revoked Admin',
        passwordHash: 'x',
        role: 'admin',
        permissions: 1048576n, // MANAGE_USER only, no MANAGE_TITLE
      });

      const [r1, r2] = await Promise.all([
        reconcileBaselineMigrations(migDb.db),
        reconcileBaselineMigrations(migDb.db),
      ]);
      const totalBaselined = r1.baselined + r2.baselined;
      const expected = journal.entries.map(entry => entry.tag);
      expect(totalBaselined).toBe(expected.length);
      expect([...r1.tags, ...r2.tags]).toEqual(expected);
      expect(await reconcileBaselineMigrations(migDb.db)).toEqual({ baselined: 0, tags: [] });

      const cntRes = extractRows<{ cnt: number }>(
        await migDb.db.execute(sql`SELECT COUNT(*)::int AS cnt FROM "drizzle"."__drizzle_migrations"`),
      );
      expect(cntRes[0]?.cnt).toBe(totalBaselined);
    } finally {
      await migDb.close();
    }
  });

  it('migrateSqliteToPg reconciles existing PG usernames, block slug collisions, and recalled chat timestamps', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-v1-remed-'));
    const sqlitePath = join(tmp, 'v1.sqlite');
    const target = await createPgliteDb({ applySchema: true });
    try {
      // Pre-existing PG user whose username collides with v1 student_id '20249999'
      await target.db.insert(users).values({
        id: 'u_existing_pg',
        username: '20249999',
        name: 'Existing PG User',
        passwordHash: 'x',
      });

      const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (p: string) => {
          exec: (s: string) => void;
          prepare: (s: string) => { run: (...a: unknown[]) => void };
          close: () => void;
        };
      };
      const sdb = new DatabaseSync(sqlitePath);
      sdb.exec(`
        CREATE TABLE user (id TEXT PRIMARY KEY, student_id TEXT, email TEXT, name TEXT, password_hash TEXT, role TEXT, level INTEGER, exp INTEGER, permissions TEXT, is_banned INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE block (id TEXT PRIMARY KEY, slug TEXT, name TEXT, description TEXT, is_anonymous INTEGER, is_private INTEGER, sort_order INTEGER, created_at TEXT);
        CREATE TABLE block_member (block_id TEXT, user_id TEXT, permissions TEXT, created_at TEXT);
        CREATE TABLE post (id TEXT PRIMARY KEY, author_id TEXT, block_id TEXT, parent_id TEXT, title TEXT, content TEXT, is_anonymous INTEGER, visibility TEXT, status TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE chat_message (id TEXT PRIMARY KEY, room_id TEXT, author_id TEXT, reply_to_id TEXT, content TEXT, is_deleted INTEGER, created_at TEXT);
      `);
      sdb
        .prepare(
          `INSERT INTO user VALUES ('u_v1_collide', '20249999', 'a@b.c', 'V1 User', 'pbkdf2$x', 'user', 1, 0, '31', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run();
      // Custom v1 block ID with slug 'discussion' (collides with LEGACY_BLOCKS b_discussion)
      sdb
        .prepare(
          `INSERT INTO block VALUES ('blk_custom_disc', 'discussion', 'Old Discussion', '', 0, 0, 1, '2026-01-01T00:00:00Z')`,
        )
        .run();
      sdb
        .prepare(
          `INSERT INTO block_member VALUES ('blk_custom_disc', 'u_v1_collide', '1', '2026-01-01T00:00:00Z')`,
        )
        .run();
      sdb
        .prepare(
          `INSERT INTO post VALUES ('p_v1_1', 'u_v1_collide', 'blk_custom_disc', NULL, 'Hello', 'World', 0, 'public', 'published', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`,
        )
        .run();
      sdb
        .prepare(
          `INSERT INTO chat_message VALUES ('cm_recalled', 'public', 'u_v1_collide', NULL, 'oops', 1, '2026-01-03T12:00:00Z')`,
        )
        .run();
      sdb.close();

      await migrateSqliteToPg({ sqlitePath, db: target.db });

      const v1User = (await target.db.select().from(users).where(eq(users.id, 'u_v1_collide')))[0];
      expect(v1User?.username).toBe('20249999_1');

      const v1Post = (await target.db.select().from(posts).where(eq(posts.id, 'p_v1_1')))[0];
      expect(v1Post?.blockId).toBe('b_discussion');

      const v1Member = (
        await target.db.select().from(blockMembers).where(eq(blockMembers.userId, 'u_v1_collide'))
      )[0];
      expect(v1Member?.blockId).toBe('b_discussion');

      const recalledMsg = (
        await target.db.select().from(chatMessages).where(eq(chatMessages.id, 'cm_recalled'))
      )[0];
      expect(recalledMsg?.isDeleted).toBe(true);
      expect(recalledMsg?.recalledAt).toBeInstanceOf(Date);
      expect(recalledMsg?.recalledAt?.toISOString()).toBe('2026-01-03T12:00:00.000Z');
    } finally {
      await target.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
