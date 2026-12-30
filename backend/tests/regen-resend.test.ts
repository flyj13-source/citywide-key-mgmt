// ── Regenerate & resend expired Key Forms ────────────────────────────────────
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'citywide-regen-'));
process.env.CITYWIDE_DB_DIR = TEST_DIR;
delete process.env.DB_PATH;
process.env.JWT_SECRET = 'test-secret';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.SEED_PASSWORD = 'demo1234';
process.env.SMTP_USER = 'keys@citywideboston.com';
process.env.SMTP_PASS = 'not-a-real-password';

const sent: any[] = [];
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: any) => { sent.push(m); return { messageId: 't' }; } }) },
}));

const DB_FILE = path.join(TEST_DIR, 'citywide.db');
let app: Express;
let token: string;
let db: DatabaseSync;
let fx: typeof import('../src/lib/testFixtures');

const AM1 = 'ZZ Test AM One';
const MAILBOX = 'keys@citywidekeys.com';
const auth = (r: request.Test, t = token) => r.set('Authorization', `Bearer ${t}`);
const obj = (r: any) => (r ? Object.assign({}, r) : null);
const form = (id: number) => obj(db.prepare('SELECT * FROM key_form_docs WHERE id = ?').get(id));
const idOf = (bc: string) => Number(obj(db.prepare('SELECT id FROM accounts WHERE bc_client_number = ?').get(bc)).id);

beforeAll(async () => {
  app = (await import('../src/index')).default;
  (await import('../src/lib/autoSeed')).autoSeedIfEmpty();
  fx = await import('../src/lib/testFixtures');
  token = (await request(app).post('/api/auth/login')
    .send({ email: 'cara@citywideboston.com', password: 'demo1234' })).body.token;
  db = new DatabaseSync(DB_FILE);
});

beforeEach(() => {
  for (const t of ['key_assignments', 'custody_sign_links', 'form_clients', 'key_form_docs', 'audit_log', 'access_codes', 'email_messages', 'key_form_token_history']) {
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec('DELETE FROM accounts WHERE COALESCE(is_test,0)=0');
  db.exec('DELETE FROM staff_managers WHERE COALESCE(is_test,0)=0');
  db.exec("DELETE FROM settings WHERE key LIKE 'regen_expired_kf_2026_12%'");
  fx.seedTestFixtures();
  sent.length = 0;
});

/** An issued form whose link has expired for good (renewals used up). */
const expiredForm = async (keys: any[] = [{ type: 'metal', qty: 1 }, { type: 'card', qty: 1 }]) => {
  const out = (await auth(request(app).post('/api/assignments/checkout')).send({
    account_id: idOf('09999900001'), holder: AM1, holder_email: MAILBOX, holder_type: 'employee',
    keys, sign_mode: 'email',
  })).body;
  db.prepare('UPDATE key_form_docs SET token_expires_at = ?, link_renewals = 2, link_exhausted_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 86_400_000).toISOString(), new Date().toISOString(), out.key_form.id);
  sent.length = 0;
  return out;
};

describe('REGENERATE & RESEND', () => {
  it('new form with the same holder, client and lines; fresh link; sent to the original recipient; old one superseded', async () => {
    const out = await expiredForm();
    const old = form(out.key_form.id);
    const res = await auth(request(app).post('/api/key-forms/regenerate-resend')).send({ ids: [old.id] });
    expect(res.status).toBe(200);
    const r = res.body.results[0];
    expect(r).toMatchObject({ ok: true, old_form_no: old.form_no, sent: true });

    const fresh = form(r.new_id);
    expect(fresh.form_no).toBe(r.new_form_no);
    expect(fresh.holder_name).toBe(old.holder_name);
    expect(fresh.holder_email).toBe(old.holder_email);
    expect(JSON.parse(fresh.scope_json).lines).toEqual(JSON.parse(old.scope_json).lines);
    expect(fresh.doc_kind).toBe(old.doc_kind);
    expect(fresh.token).not.toBe(old.token);
    expect(new Date(fresh.token_expires_at).getTime()).toBeGreaterThan(Date.now() + 4.9 * 86_400_000);
    expect(fresh.supersedes).toBe(old.id);
    // Sent to the original recipient, with the NEW link.
    const mail = sent.find((m) => String(m.html).includes(fresh.token));
    expect(mail).toBeTruthy();
    expect(String(mail.to)).toContain(MAILBOX);

    const after = form(old.id);
    expect(after).toMatchObject({ status: 'superseded', superseded_by: fresh.id });
    const list = await auth(request(app).get('/api/key-forms')).query({ status: 'superseded', limit: '50' });
    expect(list.body.forms.find((f: any) => f.id === old.id).superseded_by_form_no).toBe(fresh.form_no);
    // The custody signature it stands for carries over.
    expect(obj(db.prepare('SELECT COUNT(*) AS c FROM custody_sign_links WHERE form_id = ?').get(fresh.id)).c).toBe(1);
    // The old emailed link now points the holder to the newer email.
    expect((await request(app).get(`/api/key-forms/token/${old.token}`)).body.code).toBe('FORM_SUPERSEDED');
  });

  it('refuses a form that has not expired, a signed one, and an already superseded one', async () => {
    const live = (await auth(request(app).post('/api/assignments/checkout')).send({
      account_id: idOf('09999900001'), holder: AM1, holder_email: MAILBOX, holder_type: 'employee',
      keys: [{ type: 'metal', qty: 1 }], sign_mode: 'email',
    })).body.key_form.id;
    const exp = (await expiredForm([{ type: 'metal', qty: 1 }])).key_form.id;
    await auth(request(app).post('/api/key-forms/regenerate-resend')).send({ ids: [exp] });
    const res = await auth(request(app).post('/api/key-forms/regenerate-resend')).send({ ids: [live, exp] });
    expect(res.body.regenerated).toBe(0);
    expect(res.body.results.map((x: any) => x.reason)).toEqual([
      'Its signature link has not expired', expect.stringMatching(/Already superseded/),
    ]);
  });

  it('is for Cara and granted managers only', async () => {
    const id = Number(db.prepare(`INSERT INTO managers (name, email, password_hash, role, can_delete)
      VALUES ('Plain Manager', 'plain@cw.test', 'x', 'manager', 0)`).run().lastInsertRowid);
    const plain = jwt.sign({ id, email: 'plain@cw.test', role: 'manager' }, 'test-secret');
    const exp = (await expiredForm()).key_form.id;
    const res = await auth(request(app).post('/api/key-forms/regenerate-resend'), plain).send({ ids: [exp] });
    expect(res.status).toBe(403);
    expect(form(exp).status).not.toBe('superseded');
  });
});

describe('ONE-TIME JOB FOR THE FIVE FORMS', () => {
  it('regenerates the named forms that are still expired, skips the rest, and never runs twice', async () => {
    const a = (await expiredForm([{ type: 'metal', qty: 1 }])).key_form.id;
    const b = (await expiredForm([{ type: 'metal', qty: 1 }])).key_form.id;
    db.prepare("UPDATE key_form_docs SET form_no = 'KF-00078' WHERE id = ?").run(a);
    db.prepare("UPDATE key_form_docs SET form_no = 'KF-00077', signed_at = ?, status = 'signed' WHERE id = ?")
      .run(new Date().toISOString(), b);
    const { regenExpired202612 } = await import('../src/lib/regenExpired202612');
    const r = await regenExpired202612();
    const byNo = Object.fromEntries(r.results.map((x: any) => [x.old_form_no, x]));
    expect(byNo['KF-00078']).toMatchObject({ ok: true, sent: true });
    expect(byNo['KF-00077']).toMatchObject({ ok: false, reason: 'Already signed' });
    expect(byNo['KF-00076']).toMatchObject({ ok: false, reason: 'No form with this number' });
    expect(form(a).status).toBe('superseded');
    const sentCount = sent.length;
    expect(await regenExpired202612()).toBeNull();          // never again — no re-send on a later deploy
    expect(sent.length).toBe(sentCount);
    const diag = await auth(request(app).get('/api/_diag'));
    expect(diag.body.regen_expired_2026_12.results).toHaveLength(5);
  });
});
