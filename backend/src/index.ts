import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import path from 'path';

import db, { DATABASE_FILE } from './lib/db';
import { buildInfo } from './lib/buildInfo';
import { autoSeedIfEmpty } from './lib/autoSeed';
import * as signatureLinks from './lib/signatureLink';
import { clearNoKeyHandovers } from './lib/reassign';
import { regenExpired202612 } from './lib/regenExpired202612';
import { inviteJennifer202612 } from './lib/inviteJennifer202612';
import authRouter from './routes/auth';
import importRouter from './routes/import';
import accountsRouter from './routes/accounts';
import managersRouter from './routes/managers';
import assignmentsRouter from './routes/assignments';
import vaultRouter from './routes/vault';
import accessCodesRouter from './routes/accessCodes';
import auditRouter from './routes/audit';
import staffRouter from './routes/staff';
import reportsRouter from './routes/reports';
import claudeRouter from './routes/claude';
import contractorsRouter from './routes/contractors';
import backupsRouter from './routes/backups';
import staffManagersRouter from './routes/staffManagers';
import formsRouter from './routes/forms';
import exportsRouter from './routes/exports';
import signoffRouter from './routes/signoff';
import keyFormsRouter from './routes/keyForms';
import settingsRouter from './routes/settings';
import diagRouter from './routes/diag';
import usersRouter from './routes/users';
import resendWebhookRouter from './routes/resendWebhook';
import dataQualityRouter from './routes/dataQuality';

// Catch crashes before the health check has a chance to respond
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

const app = express();
const PORT = process.env.PORT ?? 3001;

const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
];
app.use(cors({ origin: allowedOrigins, credentials: true }));
// Resend's delivery webhook needs the EXACT bytes it signed, so it gets a raw
// body parser and is mounted before express.json() would parse it.
app.use('/api/webhooks/resend', express.raw({ type: '*/*', limit: '1mb' }), resendWebhookRouter);
app.use(express.json({ limit: '25mb' }));
app.use(morgan('dev'));

app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// ── Desktop offline sync: capture successful local mutations ────────────────
// When running inside Electron, every write that succeeds locally is appended
// to sync_queue so the sync engine can replay it against Render on reconnect.
if (process.env.CITYWIDE_DESKTOP === '1') {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { enqueueMiddleware } = require('./lib/syncQueue');
  app.use('/api', enqueueMiddleware);
}

// ── Health check — registered first so Railway can reach it immediately ──────
app.get('/api/health', (_req, res) => {
  // The deployed commit, resolved from Render's injected RENDER_GIT_COMMIT and
  // falling back to the hash baked into dist/build-info.json at build time — so
  // "which commit is live?" is answerable with one unauthenticated curl.
  const build = buildInfo();
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    commit: build.commit,
    commit_short: build.commitShort,
    commit_source: build.source,
    built_at: build.builtAt,
    // Proof the signature-link scheduler is alive in THIS process: when it
    // last swept and how often it is meant to. null until the first tick.
    signature_sweep: {
      last_at: signatureLinks.lastSweepAt,
      interval_ms: signatureLinks.SWEEP_INTERVAL_MS,
    },
  });
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);
app.use('/api/accounts/import', importRouter);
app.use('/api/accounts', accountsRouter);
app.use('/api/managers', managersRouter);
app.use('/api/staff-managers', staffManagersRouter);
app.use('/api/forms', formsRouter);
app.use('/api/assignments', assignmentsRouter);
app.use('/api/vault', vaultRouter);
app.use('/api/access-codes', accessCodesRouter);
app.use('/api/audit', auditRouter);
app.use('/api/staff', staffRouter);
app.use('/api/exports', exportsRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/backups', backupsRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/claude', claudeRouter);
app.use('/api/contractors', contractorsRouter);
// Public contractor routes (no JWT)
app.use('/api/contractor', contractorsRouter);
// Public key check-out sign-off portal (no JWT — the 5-day token is the credential)
app.use('/api/signoff', signoffRouter);
app.use('/api/key-forms', keyFormsRouter);
// Deployed-state diagnostics (JWT + admin only)
app.use('/api/_diag', diagRouter);
app.use('/api/users', usersRouter);
app.use('/api/data-quality', dataQualityRouter);

// ── Tier 3 boot self-check ──────────────────────────────────────────────────
// One grep-able line per start proving WHERE the DB lives and whether it is on
// the Render persistent disk. If it is not, data is ephemeral and every
// deploy/restart wipes it — make that impossible to miss in the logs.
export function bootSelfCheck(): string {
  const count = (sql: string): number => {
    try {
      return (Object.assign({}, db.prepare(sql).get()) as any).c as number;
    } catch {
      return -1;
    }
  };
  const tables = count("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'");
  const customers = count("SELECT COUNT(*) AS c FROM accounts WHERE record_type = 'customer'");
  const ics = count("SELECT COUNT(*) AS c FROM accounts WHERE record_type = 'ic' OR record_type IS NULL");
  const onMount = DATABASE_FILE.startsWith('/data');

  const line = `BOOT: db=${DATABASE_FILE} onMount=${onMount} tables=${tables} customers=${customers} ics=${ics}`;
  console.log(line);
  if (!onMount) {
    console.log('\x1b[41m\x1b[97m WARNING: DATABASE IS EPHEMERAL — DATA WILL NOT PERSIST \x1b[0m');
    console.log(
      'WARNING: DATABASE IS EPHEMERAL — DATA WILL NOT PERSIST ' +
      `(DB_PATH=${DATABASE_FILE} is not on the /data mounted disk — set DB_PATH=/data/citywide.db)`
    );
  }
  return line;
}

// Only bind a port when run directly (node dist/index.js). When imported by the
// test suite we just want the `app` object for supertest — no open listener.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n🔑  City Wide Boston Key Management API`);
    console.log(`    Server running on port ${PORT}`);
    console.log(`    Health: http://localhost:${PORT}/api/health`);

    // Seed runs AFTER the server is listening and the disk is mounted.
    // Guards inside autoSeedIfEmpty() are idempotent — safe on every restart.
    try {
      autoSeedIfEmpty();
    } catch (err) {
      console.error('[seed] autoSeedIfEmpty failed:', err);
    }

    bootSelfCheck();

    // Signature-link lifecycle: renew expired unsigned links (up to the cap)
    // every 15 minutes. Started after the seed so it sees the mounted disk.
    // The Key Forms list also sweeps on read, so a missed tick never leaves a
    // stale pill on screen.
    // One-time: regenerate & resend KF-00073/75/76/77/78 (expired unsigned).
    // Runs BEFORE the signature-link scheduler starts: its first sweep would
    // silently renew any of these that still had renewals left, and the job
    // would then skip them as no longer expired. Never repeats.
    regenExpired202612()
      .then((r) => {
        if (!r) return;
        for (const x of r.results) {
          console.log(x.ok
            ? `✓ [regen] ${x.old_form_no} → ${x.new_form_no} · ${x.sent ? `sent to ${x.recipients.join(', ')}` : `NOT sent: ${x.error}`}`
            : `• [regen] ${x.old_form_no} skipped: ${x.reason}`);
        }
      })
      .catch((e) => console.error('[regen] failed:', e?.message ?? e))
      .finally(() => signatureLinks.startSignatureLinkScheduler());

    // One-time: create Jennifer Judge's Admin account and email her invite.
    inviteJennifer202612()
      .then((r) => {
        if (!r) return;
        console.log(r.created
          ? `✓ [users] Jennifer Judge invited (Admin) · ${r.invite_email.ok ? `sent, message ${r.invite_email.message_id}` : `NOT sent: ${r.invite_email.error}`}`
          : `• [users] Jennifer Judge not invited: ${r.reason}`);
      })
      .catch((e) => console.error('[users] invite failed:', e?.message ?? e));

    // Handover flags left on clients where the reassigned role holds no keys
    // (reassignments made before the zero-keys rule). Idempotent: a clean
    // registry clears nothing. Each one is audited 'handover_cleared_no_keys'.
    try {
      const cleared = clearNoKeyHandovers();
      console.log(`    Handover flags cleared (no keys to hand over): ${cleared.length}`);
    } catch (err) {
      console.error('[handover] cleanup failed:', err);
    }
    console.log(`    Login: cara@citywideboston.com / demo1234\n`);
  });
}

export default app;
