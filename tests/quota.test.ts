import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { QUOTA_INITIALIZE_SQL, QUOTA_RESERVE_SQL, QUOTA_INSERT_SQL, quotaKey } from '../legacy/cloud/lib/quota.ts';

const day = Date.UTC(2026, 9, 23, 12);

function fixture() {
  const database = new DatabaseSync(':memory:');
  const migrations = new URL('../legacy/cloud/drizzle/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    database.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const initialize = database.prepare(QUOTA_INITIALIZE_SQL);
  const reserve = database.prepare(QUOTA_RESERVE_SQL);
  const insert = database.prepare(QUOTA_INSERT_SQL);
  const insertSession = (id: string, owner = 'owner', at = day) => {
    const key = quotaKey(owner, at);
    // D1 serializes each batch as a transaction. Use the exact production SQL.
    database.exec('BEGIN IMMEDIATE');
    try {
      initialize.run(key);
      reserve.run(id, key, id);
      const result = insert.run(id, owner, 0, at, at, JSON.stringify({ id, owner }), key, id);
      database.exec('COMMIT');
      return result.changes === 1;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  };
  const used = (owner = 'owner', at = day) => Number(database.prepare('SELECT count FROM daily_usage WHERE owner_day = ?').get(quotaKey(owner, at))?.count ?? 0);
  return { database, insertSession, used };
}

test('only ten serialized admissions succeed even when callers all observed an empty list', () => {
  const { database, insertSession, used } = fixture();
  try {
    // All callers can pass an earlier read; admission must rely on SQL, not it.
    const staleCounts = Array.from({ length: 20 }, () => database.prepare('SELECT count(*) AS count FROM interviews').get()!.count);
    assert.ok(staleCounts.every(count => count === 0));
    const outcomes = Array.from({ length: 20 }, (_, index) => insertSession(`session-${index}`));
    assert.equal(outcomes.filter(Boolean).length, 10);
    assert.equal(used(), 10);
    assert.equal(database.prepare('SELECT count(*) AS count FROM interviews').get()!.count, 10);
  } finally { database.close(); }
});

test('replaying an existing session consumes no extra admission, including at the limit', () => {
  const { database, insertSession, used } = fixture();
  try {
    assert.equal(insertSession('same-request'), true);
    assert.equal(insertSession('same-request'), false);
    assert.equal(used(), 1);
    for (let index = 1; index < 10; index++) assert.equal(insertSession(`other-${index}`), true);
    assert.equal(insertSession('same-request'), false);
    assert.equal(used(), 10);
    assert.ok(database.prepare('SELECT id FROM interviews WHERE id = ?').get('same-request'));
  } finally { database.close(); }
});

test('deleting sessions does not refund quota or allow stale-token reinsertion of the last ID', () => {
  const { database, insertSession, used } = fixture();
  try {
    for (let index = 0; index < 10; index++) assert.equal(insertSession(`session-${index}`), true);
    database.prepare('DELETE FROM interviews WHERE id = ?').run('session-9');
    assert.equal(used(), 10);
    // The last token would authorize this insert if the first statement did not reset it.
    assert.equal(insertSession('session-9'), false);
    database.exec('DELETE FROM interviews');
    assert.equal(insertSession('new-request'), false);
    assert.equal(used(), 10);
    assert.equal(database.prepare('SELECT count(*) AS count FROM interviews').get()!.count, 0);
  } finally { database.close(); }
});

test('quota belongs to an owner and resets on UTC midnight, independent of host timezone', () => {
  const { database, insertSession, used } = fixture();
  const before = Date.UTC(2026, 9, 23, 23, 59, 59);
  const after = Date.UTC(2026, 9, 24, 0, 0, 0);
  try {
    for (let index = 0; index < 10; index++) assert.equal(insertSession(`today-${index}`, 'owner', before), true);
    assert.equal(insertSession('blocked', 'owner', before), false);
    assert.equal(insertSession('tomorrow', 'owner', after), true);
    assert.equal(insertSession('another-owner', 'other', before), true);
    assert.equal(used('owner', before), 10);
    assert.equal(used('owner', after), 1);
    assert.equal(used('other', before), 1);
    assert.equal(quotaKey('owner', after), 'owner:2026-10-24');
  } finally { database.close(); }
});

test('a failed insert transaction rolls back the quota reservation', () => {
  const { database, insertSession, used } = fixture();
  try {
    database.exec("CREATE TRIGGER reject_test BEFORE INSERT ON interviews WHEN NEW.id = 'rejected' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(() => insertSession('rejected'), /test failure/);
    assert.equal(used(), 0);
    assert.equal(insertSession('accepted'), true);
    assert.equal(used(), 1);
  } finally { database.close(); }
});
