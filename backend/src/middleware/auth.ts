import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import db from '../lib/db';
import { canDelete } from '../lib/permissions';

export interface AuthRequest extends Request {
  manager?: { id: number; name: string; email: string; role: string; is_test?: boolean; can_delete?: boolean };
}

export function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET || 'dev-secret') as {
      id: number; name: string; email: string; role: string; is_test?: boolean; can_delete?: boolean;
    };
    // The token says who; the DATABASE says what they may do right now. A
    // disabled user is refused on their very next request, and a role change
    // applies immediately — neither waits for an 8-hour token to run out.
    const raw = db.prepare('SELECT id, name, email, role, is_test, can_delete, status FROM managers WHERE id = ?').get(payload.id) as any;
    const row = raw ? Object.assign({}, raw) : null;
    if (!row || (row.status ?? 'active') !== 'active') {
      return res.status(401).json({ error: 'This account is not active.' });
    }
    req.manager = {
      id: row.id, name: row.name, email: row.email, role: row.role,
      is_test: !!row.is_test,
      // Effective: Owner and Admin always have it; a Manager only by grant.
      can_delete: canDelete(row),
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}
