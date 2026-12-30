// ── Individual accounts: Owner, Admin, Manager ───────────────────────────────
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'citywide-users-'));
process.env.CITYWIDE_DB_DIR = TEST_DIR;
delete process.env.DB_PATH;
process.env.JWT_SECRET = 'test-secret';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.SEED_PASSWORD = 'demo1234';
process.env.SMTP_USER = 'keys@citywideboston.com';
process.env.SMTP_PASS = 'not-a-real-password';
process.env.FRONTEND_URL = 'https://keys.example.test';

const sent: any[] = [];
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: any) => { sent.push(m); return { messageId: 't' }; } }) },
}));

const DB_FILE = path.join(TEST_DIR, 'citywide.db');
let app: Express;
let db: DatabaseSync;
let fx: typeof import('../src/lib/testFixtures');
const obj = (r: any) => (r ? Object.assign({}, r) : null);
const as = (t: string) => (r: request.Test) => r.set('Authorization', `Bearer ${t}`);
const login = async (email: string, password: string) =>
  (await request(app).post('/api/auth/login').send({ email, password })).body.token as string;
const userRow = (email: string) => obj(db.prepare('SELECT * FROM managers WHERE LOWER(email) = LOWER(?)').get(email));
const idOf = (bc: string) => Number(obj(db.prepare('SELECT id FROM accounts WHERE bc_client_number = ?').get(bc)).id);

let owner: string; let admin: string; let manager: string;

beforeAll(async () => {
  app = (await import('../src/index')).default;
  (await import('../src/lib/autoSeed')).autoSeedIfEmpty();
  fx = await import('../src/lib/testFixtures');
  db = new DatabaseSync(DB_FILE);
});

beforeEach(async () => {
  db.exec("DELETE FROM managers WHERE email <> 'cara@citywideboston.com' AND COALESCE(is_test,0) = 0");
  db.exec("UPDATE managers SET role = 'owner', status = 'active' WHERE email = 'cara@citywideboston.com'");
  db.exec("DELETE FROM settings WHERE key LIKE 'invite_jennifer%'");
  db.exec('DELETE FROM audit_log');
  db.exec('DELETE FROM access_codes');
  db.exec('DELETE FROM accounts WHERE COALESCE(is_test,0)=0');
  fx.seedTestFixtures();
  const add = db.prepare("INSERT INTO managers (name, email, password_hash, role, status, can_delete) VALUES (?, ?, ?, ?, 'active', 0)");
  add.run('Ada Admin', 'ada@cw.test', bcrypt.hashSync('admin-pass-1', 10), 'admin');
  add.run('Max Manager', 'max@cw.test', bcrypt.hashSync('manager-pass-1', 10), 'manager');
  owner = await login('cara@citywideboston.com', 'demo1234');
  admin = await login('ada@cw.test', 'admin-pass-1');
  manager = await login('max@cw.test', 'manager-pass-1');
  sent.length = 0;
});

describe('CARA IS THE OWNER — her login unchanged', () => {
  it('signs in with the same email and password, as owner', async () => {
    const r = await request(app).post('/api/auth/login').send({ email: 'cara@citywideboston.com', password: 'demo1234' });
    expect(r.status).toBe(200);
    expect(r.body.manager).toMatchObject({ role: 'owner', can_delete: true });
  });
});

describe('ADMIN CAN DO EVERYTHING THE OWNER CAN', () => {
  // Each privileged action, run fresh for each role. Owner and Admin must both
  // be allowed; a plain Manager is refused wherever the action is gated.
  const actions: { name: string; gatedForManager: boolean; run: (t: string) => Promise<request.Response> }[] = [
    { name: 'grant delete permission', gatedForManager: true,
      run: (t) => as(t)(request(app).patch(`/api/managers/${userRow('max@cw.test').id}/permissions`)).send({ can_delete: true }) },
    { name: 'add a door code', gatedForManager: true,
      run: (t) => as(t)(request(app).post('/api/access-codes')).send({ account_id: idOf('09999900001'), code_type: 'front_door', code: '4321' }) },
    { name: 'reveal a door code', gatedForManager: false,
      run: async (t) => {
        const c = await as(owner)(request(app).post('/api/access-codes')).send({ account_id: idOf('09999900001'), code_type: 'alarm', code: '9999' });
        return as(t)(request(app).post(`/api/access-codes/${c.body.code?.id ?? c.body.id}/reveal`)).send({});
      } },
    { name: 'archive a client (delete/archive)', gatedForManager: true,
      run: async (t) => {
        const a = await as(owner)(request(app).post('/api/accounts')).send({ record_type: 'customer', ic_company_name: `ARCH ${crypto.randomUUID()}` });
        return as(t)(request(app).post(`/api/accounts/${a.body.id}/archive`));
      } },
    { name: 'bulk reassign a manager', gatedForManager: true,
      run: (t) => as(t)(request(app).post('/api/managers/bulk-set')).send({
        role: 'am', staffId: Number(obj(db.prepare("SELECT id FROM staff_managers WHERE name = 'ZZ Test AM Two'").get()).id),
        accountIds: [idOf('09999900001')],
      }) },
    { name: 'regenerate & resend forms', gatedForManager: true,
      run: (t) => as(t)(request(app).post('/api/key-forms/regenerate-resend')).send({ ids: [999999] }) },
    { name: 'export the registry', gatedForManager: false,
      run: (t) => as(t)(request(app).post('/api/exports/registry')).send({ scope: 'all', tab: 'customer', format: 'csv' }) },
    { name: 'import template', gatedForManager: false,
      run: (t) => as(t)(request(app).get('/api/accounts/import/template')) },
    { name: 'Settings: test email', gatedForManager: true,
      run: (t) => as(t)(request(app).post('/api/settings/email/test')).send({ to: 'keys@citywidekeys.com' }) },
    { name: 'deployed-state diagnostics', gatedForManager: true,
      run: (t) => as(t)(request(app).get('/api/_diag')) },
    { name: 'Manage Users: list', gatedForManager: true,
      run: (t) => as(t)(request(app).get('/api/users')) },
    { name: 'Manage Users: invite a manager', gatedForManager: true,
      run: (t) => as(t)(request(app).post('/api/users')).send({ name: 'New Person', email: `new-${crypto.randomUUID().slice(0, 6)}@cw.test`, role: 'manager' }) },
  ];

  for (const a of actions) {
    it(a.name, async () => {
      const o = await a.run(owner);
      const ad = await a.run(admin);
      expect(o.status, `owner: ${JSON.stringify(o.body).slice(0, 200)}`).not.toBe(403);
      expect(ad.status, `admin: ${JSON.stringify(ad.body).slice(0, 200)}`).not.toBe(403);
      expect(Math.floor(ad.status / 100)).toBe(Math.floor(o.status / 100));   // same outcome class
      if (a.gatedForManager) expect((await a.run(manager)).status).toBe(403);
    });
  }
});

describe('…EXCEPT CHANGE AN OWNER', () => {
  it('Admin cannot demote or disable the Owner, nor make anyone an Owner', async () => {
    const cara = userRow('cara@citywideboston.com');
    expect((await as(admin)(request(app).patch(`/api/users/${cara.id}/role`)).send({ role: 'manager' })).status).toBe(403);
    expect((await as(admin)(request(app).post(`/api/users/${cara.id}/disable`))).status).toBe(403);
    expect((await as(admin)(request(app).post('/api/users')).send({ name: 'Second Owner', email: 'o2@cw.test', role: 'owner' })).status).toBe(403);
    const ada = userRow('ada@cw.test');
    expect((await as(admin)(request(app).patch(`/api/users/${ada.id}/role`)).send({ role: 'owner' })).status).toBe(403);
    expect(userRow('cara@citywideboston.com')).toMatchObject({ role: 'owner', status: 'active' });
  });

  it('the Owner can; and the last Owner can never be removed', async () => {
    const ada = userRow('ada@cw.test');
    expect((await as(owner)(request(app).patch(`/api/users/${ada.id}/role`)).send({ role: 'owner' })).status).toBe(200);
    expect((await as(owner)(request(app).patch(`/api/users/${ada.id}/role`)).send({ role: 'admin' })).status).toBe(200);
    const cara = userRow('cara@citywideboston.com');
    expect((await as(owner)(request(app).patch(`/api/users/${cara.id}/role`)).send({ role: 'admin' })).status).toBe(409);
  });

  it('Admin manages non-owners: role change and disable', async () => {
    const max = userRow('max@cw.test');
    expect((await as(admin)(request(app).patch(`/api/users/${max.id}/role`)).send({ role: 'admin' })).body.user.role).toBe('admin');
    expect((await as(admin)(request(app).post(`/api/users/${max.id}/disable`))).body.user.status).toBe('disabled');
  });
});

describe('DISABLED USERS', () => {
  it('cannot log in, an existing session is refused at once, and their history stays', async () => {
    await as(manager)(request(app).post('/api/accounts')).send({ record_type: 'customer', ic_company_name: 'BY MAX' });
    const max = userRow('max@cw.test');
    await as(owner)(request(app).post(`/api/users/${max.id}/disable`));
    expect((await request(app).post('/api/auth/login').send({ email: 'max@cw.test', password: 'manager-pass-1' })).status).toBe(401);
    expect((await as(manager)(request(app).get('/api/accounts'))).status).toBe(401);   // token issued before
    expect(Number(obj(db.prepare('SELECT COUNT(*) AS c FROM audit_log WHERE manager_id = ?').get(max.id)).c)).toBeGreaterThan(0);
    expect(userRow('max@cw.test')).toBeTruthy();
  });
});

describe('AUDIT LOG NAMES THE ACTUAL USER', () => {
  it('an Admin\'s action is recorded as theirs, by name and id — not Cara', async () => {
    const a = await as(admin)(request(app).post('/api/accounts')).send({ record_type: 'customer', ic_company_name: 'BY ADA' });
    await as(admin)(request(app).post(`/api/accounts/${a.body.id}/archive`));
    const rows = (db.prepare("SELECT manager, manager_id FROM audit_log WHERE action LIKE 'account_%'").all() as any[]).map(obj);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toEqual({ manager: 'Ada Admin', manager_id: userRow('ada@cw.test').id });
  });
});

describe('INVITES — never a password', () => {
  it('invite → no password, cannot log in → one-time link sets it → link dead', async () => {
    const res = await as(admin)(request(app).post('/api/users')).send({ name: 'Jo Invitee', email: 'jo@cw.test', role: 'manager' });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toMatch(/password|token_hash/i);
    expect(res.body.invite_email.ok).toBe(true);
    const row = userRow('jo@cw.test');
    expect(row.status).toBe('invited');
    expect(row.password_hash.startsWith('$2')).toBe(false);          // no password exists
    expect(new Date(row.invite_expires_at).getTime() - Date.now()).toBeGreaterThan(71.9 * 3600_000);

    const link = /https:\/\/keys\.example\.test\/set-password\/([0-9a-f]{64})/.exec(String(sent[0].html))!;
    expect(link).toBeTruthy();
    const token = link[1];
    expect(row.invite_token_hash).not.toBe(token);                     // only the hash is stored
    expect((await request(app).post('/api/auth/login').send({ email: 'jo@cw.test', password: 'anything-at-all' })).status).toBe(401);

    expect((await request(app).get(`/api/auth/invite/${token}`)).body).toMatchObject({ email: 'jo@cw.test' });
    expect((await request(app).post(`/api/auth/invite/${token}`).send({ password: 'short' })).status).toBe(400);
    expect((await request(app).post(`/api/auth/invite/${token}`).send({ password: 'a-long-enough-pass' })).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email: 'jo@cw.test', password: 'a-long-enough-pass' })).status).toBe(200);
    expect((await request(app).post(`/api/auth/invite/${token}`).send({ password: 'another-long-one' })).status).toBe(404);
  });

  it('an expired link is refused; resending invalidates the old one', async () => {
    await as(admin)(request(app).post('/api/users')).send({ name: 'Ex Pired', email: 'ex@cw.test', role: 'manager' });
    const first = /set-password\/([0-9a-f]{64})/.exec(String(sent[0].html))![1];
    db.prepare("UPDATE managers SET invite_expires_at = '2020-01-01T00:00:00Z' WHERE email = 'ex@cw.test'").run();
    expect((await request(app).get(`/api/auth/invite/${first}`)).status).toBe(410);
    await as(admin)(request(app).post(`/api/users/${userRow('ex@cw.test').id}/resend-invite`));
    const second = /set-password\/([0-9a-f]{64})/.exec(String(sent[1].html))![1];
    expect((await request(app).get(`/api/auth/invite/${first}`)).status).toBe(404);
    expect((await request(app).get(`/api/auth/invite/${second}`)).status).toBe(200);
  });
});

describe('JENNIFER JUDGE — one-time Admin invite', () => {
  it('creates her as an invited Admin, emails the link once, and never again', async () => {
    const { inviteJennifer202612 } = await import('../src/lib/inviteJennifer202612');
    const r = await inviteJennifer202612();
    expect(r).toMatchObject({ created: true, role: 'admin', status: 'invited' });
    expect(r.invite_email.ok).toBe(true);
    expect(String(sent[0].to)).toMatch(/Jennifer\.Judge@gocitywide\.com/i);
    expect(userRow('jennifer.judge@gocitywide.com')).toMatchObject({ role: 'admin', status: 'invited' });
    expect(await inviteJennifer202612()).toBeNull();
    expect(sent).toHaveLength(1);
  });
});

describe('COPY INVITE LINK', () => {
  it('returns the SAME one-time link the email carried, logs every copy, and stops once used', async () => {
    const res = await as(admin)(request(app).post('/api/users')).send({ name: 'Q Quarantined', email: 'q@cw.test', role: 'manager' });
    const emailed = /https:\/\/keys\.example\.test\/set-password\/[0-9a-f]{64}/.exec(String(sent[0].html))![0];
    const id = res.body.user.id;

    const c1 = await as(admin)(request(app).post(`/api/users/${id}/invite-link`));
    expect(c1.status).toBe(200);
    expect(c1.body.link).toBe(emailed);                      // not a new link — the emailed one still works
    await as(owner)(request(app).post(`/api/users/${id}/invite-link`));
    const logs = (db.prepare("SELECT manager FROM audit_log WHERE action = 'user_invite_link_copied' ORDER BY id").all() as any[]).map(obj);
    expect(logs.map((l) => l.manager)).toEqual(['Ada Admin', 'Cara Angeloni']);

    expect((await as(manager)(request(app).post(`/api/users/${id}/invite-link`))).status).toBe(403);
    expect(JSON.stringify((await as(admin)(request(app).get('/api/users'))).body)).not.toMatch(/invite_token/);

    const token = emailed.split('/').pop()!;
    expect((await request(app).post(`/api/auth/invite/${token}`).send({ password: 'q-long-password' })).status).toBe(200);
    expect((await as(admin)(request(app).post(`/api/users/${id}/invite-link`))).status).toBe(409);
  });

  it('a disabled invitee\'s link cannot be copied or used', async () => {
    const res = await as(admin)(request(app).post('/api/users')).send({ name: 'D Gone', email: 'dgone@cw.test', role: 'manager' });
    const token = /set-password\/([0-9a-f]{64})/.exec(String(sent[0].html))![1];
    await as(admin)(request(app).post(`/api/users/${res.body.user.id}/disable`));
    expect((await as(admin)(request(app).post(`/api/users/${res.body.user.id}/invite-link`))).status).toBe(409);
    expect((await request(app).get(`/api/auth/invite/${token}`)).status).toBe(404);
  });
});
