// ── "The IC never got the email" — the gaps, closed ──────────────────────────
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'citywide-emailtrack-'));
process.env.CITYWIDE_DB_DIR = TEST_DIR;
delete process.env.DB_PATH;
process.env.JWT_SECRET = 'test-secret';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.SEED_PASSWORD = 'demo1234';
// The Resend path, for real — only the HTTP call itself is stubbed.
process.env.MAIL_PROVIDER = 'resend';
process.env.RESEND_API_KEY = 're_test_key';
process.env.MAIL_FROM_ADDRESS = 'keys@citywidekeys.com';
const WH_SECRET = `whsec_${Buffer.from('test-webhook-secret-bytes').toString('base64')}`;
process.env.RESEND_WEBHOOK_SECRET = WH_SECRET;

const realFetch = globalThis.fetch;
let nextId = 0;
const resendCalls: any[] = [];
globalThis.fetch = (async (url: any, init: any) => {
  if (String(url).startsWith('https://api.resend.com/emails')) {
    resendCalls.push(JSON.parse(init.body));
    const id = `re_${++nextId}`;
    return new Response(JSON.stringify({ id }), { status: 200 });
  }
  return realFetch(url, init);
}) as any;

const DB_FILE = path.join(TEST_DIR, 'citywide.db');
let app: Express;
let token: string;
let db: DatabaseSync;
let fx: typeof import('../src/lib/testFixtures');

const AM1 = 'ZZ Test AM One';
const MAILBOX = 'keys@citywidekeys.com';
const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
const obj = (r: any) => (r ? Object.assign({}, r) : null);
const row = (id: number) => obj(db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(id));
const idOf = (bc: string) => Number(obj(db.prepare('SELECT id FROM accounts WHERE bc_client_number = ?').get(bc)).id);

beforeAll(async () => {
  app = (await import('../src/index')).default;
  (await import('../src/lib/autoSeed')).autoSeedIfEmpty();
  fx = await import('../src/lib/testFixtures');
  token = (await request(app).post('/api/auth/login')
    .send({ email: 'cara@citywideboston.com', password: 'demo1234' })).body.token;
  db = new DatabaseSync(DB_FILE);
});
afterAll(() => { globalThis.fetch = realFetch; });

beforeEach(() => {
  for (const t of ['key_assignments', 'custody_sign_links', 'form_clients', 'key_form_docs', 'audit_log', 'access_codes', 'email_messages']) {
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec('DELETE FROM accounts WHERE COALESCE(is_test,0)=0');
  db.exec('DELETE FROM staff_managers WHERE COALESCE(is_test,0)=0');
  fx.seedTestFixtures();
  resendCalls.length = 0;
});

const issue = (sign_mode: 'email' | 'in_person') => auth(request(app).post('/api/assignments/checkout')).send({
  account_id: idOf('09999900001'), holder: AM1, holder_email: MAILBOX, holder_type: 'employee',
  keys: [{ type: 'metal', qty: 1 }], sign_mode,
});

/** A webhook call signed exactly as Resend (Svix) signs it. */
const webhook = (payload: any, secret = WH_SECRET, tsOffset = 0) => {
  const body = JSON.stringify(payload);
  const id = `msg_${crypto.randomBytes(6).toString('hex')}`;
  const ts = String(Math.floor(Date.now() / 1000) + tsOffset);
  const key = Buffer.from(secret.slice(6), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return request(app).post('/api/webhooks/resend')
    .set('svix-id', id).set('svix-timestamp', ts).set('svix-signature', `v1,${sig}`)
    .set('Content-Type', 'application/json').send(body);
};
const evt = (type: string, email_id: string, extra: any = {}) => ({
  type, created_at: new Date().toISOString(), data: { email_id, to: [MAILBOX], subject: 'x', ...extra },
});

describe('MESSAGE ID ON EVERY CUSTODY EMAIL', () => {
  it('stores Resend\'s ID in the audit entry and marks the signature emailed', async () => {
    const res = await issue('email');
    expect(res.status).toBe(201);
    expect(resendCalls).toHaveLength(1);
    const a = obj(db.prepare("SELECT metadata FROM audit_log WHERE action='custody_email_sent' ORDER BY id DESC LIMIT 1").get());
    expect(JSON.parse(a.metadata)).toMatchObject({ message_id: 're_1', assignment_id: res.body.id });
    expect(row(res.body.id).signoff_emailed_at).toBeTruthy();
    const m = obj(db.prepare('SELECT * FROM email_messages WHERE provider_id = ?').get('re_1'));
    expect(m).toMatchObject({ assignment_id: res.body.id, slot: 'checkout', last_event: 'sent' });
  });

  it('in-person sends nothing and leaves the record "never emailed"; Send signing email fixes it', async () => {
    const res = await issue('in_person');
    expect(resendCalls).toHaveLength(0);
    expect(row(res.body.id).signoff_emailed_at).toBeNull();
    const list = await auth(request(app).get('/api/assignments')).query({ status: 'checked_out', include_test: '1' });
    const r = list.body.assignments.find((x: any) => x.id === res.body.id);
    expect(r).toMatchObject({ signoff_emailed_at: null, signoff_delivery: null });

    const send = await auth(request(app).post(`/api/assignments/${res.body.id}/resend-signoff`)).send({ kind: 'checkout' });
    expect(send.status).toBe(200);
    expect(row(res.body.id).signoff_emailed_at).toBeTruthy();
  });
});

/** The Resend ID of the most recent message the app recorded. */
const lastId = () => String(obj(db.prepare('SELECT provider_id FROM email_messages ORDER BY id DESC LIMIT 1').get()).provider_id);

describe('RESEND WEBHOOK', () => {
  it('records delivered, then bounced; a late "delivered" never overwrites the bounce', async () => {
    const res = await issue('email');
    const rid = lastId();
    expect((await webhook(evt('email.delivered', rid))).body).toMatchObject({ ok: true, matched: true });
    expect(obj(db.prepare("SELECT last_event FROM email_messages WHERE provider_id=?").get(rid)).last_event).toBe('delivered');

    await webhook(evt('email.bounced', rid, { bounce: { type: 'Permanent', subType: 'General', message: 'Mailbox does not exist' } }));
    await webhook(evt('email.delivered', rid));
    const m = obj(db.prepare("SELECT * FROM email_messages WHERE provider_id=?").get(rid));
    expect(m.last_event).toBe('bounced');
    expect(m.event_detail).toContain('Mailbox does not exist');
    expect(obj(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action='email_bounced'").get()).c).toBe(1);

    const list = await auth(request(app).get('/api/assignments')).query({ status: 'checked_out', include_test: '1' });
    expect(list.body.assignments.find((x: any) => x.id === res.body.id).signoff_delivery.event).toBe('bounced');
  });

  it('records a spam complaint', async () => {
    await issue('email');
    const rid = lastId();
    await webhook(evt('email.complained', rid));
    expect(obj(db.prepare("SELECT last_event FROM email_messages WHERE provider_id=?").get(rid)).last_event).toBe('complained');
  });

  it('refuses a bad signature, a replayed (stale) one, and works with nothing it does not know', async () => {
    await issue('email');
    const rid = lastId();
    expect((await webhook(evt('email.delivered', rid), `whsec_${Buffer.from('wrong').toString('base64')}`)).status).toBe(401);
    expect((await webhook(evt('email.delivered', rid), WH_SECRET, -3600)).status).toBe(401);
    expect(obj(db.prepare("SELECT last_event FROM email_messages WHERE provider_id=?").get(rid)).last_event).toBe('sent');
    expect((await webhook(evt('email.opened', rid))).body.ignored).toBe(true);
    expect((await webhook(evt('email.delivered', 're_unknown'))).body.matched).toBe(false);
  });

  it('is closed when no signing secret is configured', async () => {
    const saved = process.env.RESEND_WEBHOOK_SECRET;
    delete process.env.RESEND_WEBHOOK_SECRET;
    try {
      expect((await webhook(evt('email.delivered', 're_any'))).status).toBe(503);
    } finally { process.env.RESEND_WEBHOOK_SECRET = saved; }
  });
});

describe('KEY FORMS — Not sent, and delivery beside "Sent to"', () => {
  it('a never-sent form has no delivery; after Send it shows the latest status', async () => {
    const res = await issue('in_person');
    const formId = res.body.key_form.id;
    const list1 = await auth(request(app).get('/api/key-forms')).query({ limit: '200' });
    const f1 = list1.body.forms.find((f: any) => f.id === formId);
    expect(f1).toMatchObject({ sent_to: [], delivery: null });

    await auth(request(app).post(`/api/key-forms/${formId}/send`)).send({});
    const sentId = `re_${nextId}`;
    await webhook(evt('email.delivered', sentId));
    const list2 = await auth(request(app).get('/api/key-forms')).query({ limit: '200' });
    const f2 = list2.body.forms.find((f: any) => f.id === formId);
    expect(f2.sent_to.length).toBeGreaterThan(0);
    expect(f2.delivery.event).toBe('delivered');
    const a = obj(db.prepare("SELECT metadata FROM audit_log WHERE action='key_form_sent' ORDER BY id DESC LIMIT 1").get());
    expect(JSON.parse(a.metadata).message_id).toBe(sentId);
  });
});

describe('IC VENDOR MATCHING', () => {
  it('finds ic_email despite case, a non-breaking space and doubled spaces', async () => {
    const { holderProfile } = await import('../src/lib/keyForm');
    db.prepare(`INSERT INTO accounts (ic_company_name, record_type, status, archived, ic_email)
      VALUES ('Deluxe  Maintenance\u00a0LLC', 'ic', 'active', 0, 'ops@deluxe.test')`).run();
    expect(holderProfile('deluxe maintenance llc ', 'ic').email).toBe('ops@deluxe.test');
    expect(holderProfile('Nobody Co', 'ic').email).toBeNull();
  });
});
