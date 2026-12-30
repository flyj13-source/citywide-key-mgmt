// ── Emailed Key Form links that keep working ─────────────────────────────────
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'citywide-kflinks-'));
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
let links: typeof import('../src/lib/signatureLink');

const AM1 = 'ZZ Test AM One';
const MAILBOX = 'keys@citywidekeys.com';
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
const obj = (r: any) => (r ? Object.assign({}, r) : null);
const form = (id: number) => obj(db.prepare('SELECT * FROM key_form_docs WHERE id = ?').get(id));
const idOf = (bc: string) => Number(obj(db.prepare('SELECT id FROM accounts WHERE bc_client_number = ?').get(bc)).id);

beforeAll(async () => {
  app = (await import('../src/index')).default;
  (await import('../src/lib/autoSeed')).autoSeedIfEmpty();
  fx = await import('../src/lib/testFixtures');
  links = await import('../src/lib/signatureLink');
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
  fx.seedTestFixtures();
  sent.length = 0;
});

const issue = async () => (await auth(request(app).post('/api/assignments/checkout')).send({
  account_id: idOf('09999900001'), holder: AM1, holder_email: MAILBOX, holder_type: 'employee',
  keys: [{ type: 'metal', qty: 1 }], sign_mode: 'email',
})).body;
const open = (tok: string) => request(app).get(`/api/key-forms/token/${tok}`);
const sign = (tok: string) => request(app).post(`/api/key-forms/token/${tok}/sign`).send({ signature_data: SIG, typed_name: AM1 });

describe('OPENING THE LINK NEVER USES IT UP', () => {
  it('five GETs (a scanner, a preview, the holder) change nothing; the signature still goes through', async () => {
    const out = await issue();
    const before = form(out.key_form.id);
    for (let i = 0; i < 5; i++) expect((await open(before.token)).status).toBe(200);
    const after = form(out.key_form.id);
    expect(after.token).toBe(before.token);
    expect(after.token_expires_at).toBe(before.token_expires_at);
    expect(after.signed_at).toBeNull();
    expect((await sign(before.token)).status).toBe(200);
  });
});

describe('AN OLDER COPY OF THE EMAIL STILL WORKS', () => {
  it('after auto-renewal the original link opens and signs the form', async () => {
    const out = await issue();
    const original = form(out.key_form.id).token;
    db.prepare('UPDATE key_form_docs SET token_expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), out.key_form.id);
    links.sweepSignatureLinks();
    expect(form(out.key_form.id).token).not.toBe(original);       // renewed

    const r = await open(original);
    expect(r.status).toBe(200);
    expect(r.body.form_no).toBe(out.key_form.form_no);
    expect((await sign(original)).status).toBe(200);
    expect(form(out.key_form.id).status).toBe('signed');
  });

  it('after signing through the receipt link, the form link says "already signed", not an error', async () => {
    const out = await issue();
    const kfToken = form(out.key_form.id).token;
    const custodyToken = out.signoff_link.split('/').pop();
    expect((await request(app).post(`/api/signoff/${custodyToken}/sign`).send({ signature_data: SIG, typed_name: AM1 })).status).toBe(200);
    expect(form(out.key_form.id).token).toBeNull();

    const r = await open(kfToken);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ already_signed: true, form_no: out.key_form.form_no });
    expect((await sign(kfToken)).status).toBe(409);
  });
});

describe('A LINK THAT CANNOT BE SIGNED SAYS WHY', () => {
  it('voided, superseded, expired and unknown each get their own answer', async () => {
    const a = await issue();
    const tokA = form(a.key_form.id).token;
    db.prepare("UPDATE key_form_docs SET status = 'voided' WHERE id = ?").run(a.key_form.id);
    expect((await open(tokA)).body.code).toBe('FORM_VOIDED');

    const b = await issue();
    const tokB = form(b.key_form.id).token;
    db.prepare("UPDATE key_form_docs SET status = 'superseded', superseded_by = 999 WHERE id = ?").run(b.key_form.id);
    expect((await open(tokB)).body.code).toBe('FORM_SUPERSEDED');
    expect((await sign(tokB)).status).toBe(410);                    // a replaced form cannot be signed

    const c = await issue();
    const tokC = form(c.key_form.id).token;
    db.prepare('UPDATE key_form_docs SET link_exhausted_at = ?, token_expires_at = ? WHERE id = ?')
      .run(new Date().toISOString(), new Date(Date.now() - 1000).toISOString(), c.key_form.id);
    expect((await open(tokC)).body.code).toBe('LINK_EXPIRED');

    expect((await open('nope')).status).toBe(404);
  });
});

describe('THE EMAIL BUTTON SURVIVES OUTLOOK', () => {
  it('the signing email carries a VML button for Outlook and a table button for everyone else', async () => {
    await issue();
    const msg = sent.find((m) => String(m.html).includes('Sign for these keys'));
    expect(msg).toBeTruthy();
    const html = String(msg.html);
    expect(html).toContain('<!--[if mso]>');
    expect(html).toMatch(/<v:roundrect[^>]+href="https?:\/\/[^"]+\/key-signoff\/[0-9a-f]{64}"/);
    expect(html).toMatch(/<td align="center" bgcolor="#[0-9A-Fa-f]{6}"/);
    expect(html).toContain('xmlns:v="urn:schemas-microsoft-com:vml"');
    // The bare link stays as the fallback.
    expect(html).toMatch(/word-break:break-all">https?:\/\/[^<]+\/key-signoff\//);
  });
});
