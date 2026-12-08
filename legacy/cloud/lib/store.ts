import { env } from 'cloudflare:workers';
import type { Session } from './types';
import { QUOTA_INITIALIZE_SQL, QUOTA_RESERVE_SQL, QUOTA_INSERT_SQL, quotaKey } from './quota';

function db() { if (!env.DB) throw new Error('Database unavailable'); return env.DB; }
export async function findSession(id:string, owner:string):Promise<Session|null> {
  const row=await db().prepare('SELECT payload FROM interviews WHERE id=? AND owner=?').bind(id,owner).first<{payload:string}>();
  return row ? JSON.parse(row.payload) : null;
}
export async function listSessions(owner:string):Promise<Session[]> {
  const rows=await db().prepare('SELECT payload FROM interviews WHERE owner=? ORDER BY updated_at DESC LIMIT 30').bind(owner).all<{payload:string}>();
  return rows.results.map(row=>JSON.parse(row.payload));
}
export async function insertSession(session:Session):Promise<boolean> {
  const database=db();const day=quotaKey(session.owner,session.createdAt);
  // D1 batch is a transaction: reserve quota and create the session together.
  const results=await database.batch([
    database.prepare(QUOTA_INITIALIZE_SQL).bind(day),
    database.prepare(QUOTA_RESERVE_SQL).bind(session.id,day,session.id),
    database.prepare(QUOTA_INSERT_SQL).bind(session.id,session.owner,session.version,session.createdAt,session.updatedAt,JSON.stringify(session),day,session.id),
  ]);
  return results[2].meta.changes===1;
}
export async function compareAndSwap(previous:Session, next:Session):Promise<boolean> {
  const payload=JSON.stringify(next);
  if(new TextEncoder().encode(payload).length>1_800_000) throw new Error('Session storage limit');
  const r=await db().prepare('UPDATE interviews SET version=?,updated_at=?,payload=? WHERE id=? AND owner=? AND version=?').bind(next.version,next.updatedAt,payload,previous.id,previous.owner,previous.version).run();
  return r.meta.changes===1;
}
export async function removeSession(id:string,owner:string) { await db().prepare('DELETE FROM interviews WHERE id=? AND owner=?').bind(id,owner).run(); }
