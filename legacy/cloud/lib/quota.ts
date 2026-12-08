export const QUOTA_INITIALIZE_SQL = `
  INSERT INTO daily_usage(owner_day, count, token) VALUES(?, 0, NULL)
  ON CONFLICT(owner_day) DO UPDATE SET token = NULL`;

export const QUOTA_RESERVE_SQL = `
  UPDATE daily_usage SET count = count + 1, token = ?
  WHERE owner_day = ? AND count < 10
    AND NOT EXISTS(SELECT 1 FROM interviews WHERE id = ?)`;

export const QUOTA_INSERT_SQL = `
  INSERT OR IGNORE INTO interviews(id, owner, version, created_at, updated_at, payload)
  SELECT ?, ?, ?, ?, ?, ? FROM daily_usage WHERE owner_day = ? AND token = ?`;

export function quotaKey(owner: string, createdAt: number): string {
  return `${owner}:${new Date(createdAt).toISOString().slice(0, 10)}`;
}
