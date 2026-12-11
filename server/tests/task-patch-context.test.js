import { jest } from '@jest/globals';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import crypto from 'crypto';

const tempDir = mkdtempSync(join(tmpdir(), 'cavendo-task-patch-context-'));
const tempDbPath = join(tempDir, 'test.db');
process.env.DATABASE_PATH = tempDbPath;
process.env.DB_DRIVER = 'sqlite';
process.env.SESSION_SECRET = 'test-secret-for-task-patch-context';
process.env.NODE_ENV = 'test';
if (!process.env.ENCRYPTION_KEY) {
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
}

const FAKE_HASH = '$2b$10$fakehashfortest';
jest.unstable_mockModule('bcrypt', () => ({
  default: { hash: async () => FAKE_HASH, compare: async () => true },
  hash: async () => FAKE_HASH,
  compare: async () => true,
}));

const { default: express } = await import('express');
const { default: cookieParser } = await import('cookie-parser');
const { default: supertest } = await import('supertest');
const { initializeDatabase } = await import('../db/init.js');
const { runMigrations } = await import('../db/migrator.js');
const { default: tasksRouter } = await import('../routes/tasks.js');
const { hashApiKey } = await import('../utils/crypto.js');
const { default: db } = await import('../db/adapter.js');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/tasks', tasksRouter);
  return app;
}


let app;
let projectId;
let userApiKey;
let taskId;

const DISPATCHER_STATE = {
  lastExecutionError: {
    error: '[anthropic] Rate limit exceeded',
    category: 'rate_limited',
    timestamp: '2026-02-20T10:00:00.000Z',
    retryable: true,
  },
  dispatcherQuarantine: { reason: 'repeated_failures' },
  _lastOverdueNotify: '2026-02-20T09:00:00.000Z',
};

beforeAll(async () => {
  await initializeDatabase(db);
  await runMigrations(db);

  const { lastInsertRowid: userId } = await db.insert(`
    INSERT INTO users (email, password_hash, name, role, status)
    VALUES ('admin-patch-ctx@test.local', ?, 'Patch Admin', 'admin', 'active')
  `, [FAKE_HASH]);

  userApiKey = 'cav_uk_task_patch_context_admin';
  await db.insert(`
    INSERT INTO user_keys (user_id, key_hash, key_prefix, name)
    VALUES (?, ?, ?, ?)
  `, [userId, hashApiKey(userApiKey), userApiKey.slice(0, 15), 'Patch context user key']);

  const project = await db.insert(`
    INSERT INTO projects (name, description, status)
    VALUES ('Patch Context Project', 'Regression fixture', 'active')
  `, []);
  projectId = project.lastInsertRowid;

  const task = await db.insert(`
    INSERT INTO tasks (project_id, title, description, status, priority, tags, context)
    VALUES (?, 'Failed task', 'Has dispatcher retry state', 'assigned', 2, '[]', ?)
  `, [projectId, JSON.stringify({ projectPhase: 'review', ...DISPATCHER_STATE })]);
  taskId = task.lastInsertRowid;

  app = buildApp();
});

afterAll(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function storedContext() {
  const row = await db.one('SELECT context FROM tasks WHERE id = ?', [taskId]);
  return JSON.parse(row.context);
}

describe('PATCH /api/tasks/:id context', () => {
  test('replaces user context but keeps dispatcher retry state', async () => {
    const res = await supertest(app)
      .patch(`/api/tasks/${taskId}`)
      .set('Authorization', `Bearer ${userApiKey}`)
      .send({ context: { projectPhase: 'draft' } });

    expect(res.status).toBe(200);
    const context = await storedContext();
    expect(context.projectPhase).toBe('draft');
    expect(context.lastExecutionError).toEqual(DISPATCHER_STATE.lastExecutionError);
    expect(context.dispatcherQuarantine).toEqual(DISPATCHER_STATE.dispatcherQuarantine);
    expect(context._lastOverdueNotify).toBe(DISPATCHER_STATE._lastOverdueNotify);
  });

  test('still drops user keys that are absent from the new context', async () => {
    await supertest(app)
      .patch(`/api/tasks/${taskId}`)
      .set('Authorization', `Bearer ${userApiKey}`)
      .send({ context: { other: 1 } });

    const context = await storedContext();
    expect(context.other).toBe(1);
    expect(context.projectPhase).toBeUndefined();
    expect(context.lastExecutionError).toBeDefined();
  });

  test('a client cannot overwrite dispatcher state through context', async () => {
    await supertest(app)
      .patch(`/api/tasks/${taskId}`)
      .set('Authorization', `Bearer ${userApiKey}`)
      .send({ context: { lastExecutionError: null } });

    const context = await storedContext();
    expect(context.lastExecutionError).toEqual(DISPATCHER_STATE.lastExecutionError);
  });

  test('tasks without dispatcher state are replaced as before', async () => {
    const plain = await db.insert(`
      INSERT INTO tasks (project_id, title, status, priority, tags, context)
      VALUES (?, 'Plain task', 'pending', 2, '[]', '{"a":1}')
    `, [projectId]);

    const res = await supertest(app)
      .patch(`/api/tasks/${plain.lastInsertRowid}`)
      .set('Authorization', `Bearer ${userApiKey}`)
      .send({ context: { b: 2 } });

    expect(res.status).toBe(200);
    const row = await db.one('SELECT context FROM tasks WHERE id = ?', [plain.lastInsertRowid]);
    expect(JSON.parse(row.context)).toEqual({ b: 2 });
  });
});
