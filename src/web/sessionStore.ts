import session from "express-session";
import { query } from "../db/client.js";

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Lightweight PostgreSQL-backed express-session store using the existing `sessions` table.
 * Survives Render restarts and container sleeps without extra npm dependencies.
 */
export class PgSessionStore extends session.Store {
  get(sid: string, callback: (err: any, session?: session.SessionData | null) => void): void {
    query(
      `SELECT sess FROM sessions WHERE sid = $1 AND expire > CURRENT_TIMESTAMP;`,
      [sid]
    )
      .then((res) => {
        if (res.rows.length === 0) {
          return callback(null, null);
        }
        const raw = res.rows[0].sess;
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        callback(null, parsed);
      })
      .catch((err) => callback(err));
  }

  set(sid: string, sess: session.SessionData, callback?: (err?: any) => void): void {
    const expires = sess.cookie?.expires
      ? new Date(sess.cookie.expires)
      : new Date(Date.now() + (sess.cookie?.maxAge || DEFAULT_TTL_MS));

    query(
      `INSERT INTO sessions (sid, sess, expire)
       VALUES ($1, $2::json, $3)
       ON CONFLICT (sid) DO UPDATE
       SET sess = EXCLUDED.sess,
           expire = EXCLUDED.expire;`,
      [sid, JSON.stringify(sess), expires]
    )
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }

  destroy(sid: string, callback?: (err?: any) => void): void {
    query(`DELETE FROM sessions WHERE sid = $1;`, [sid])
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }

  touch(sid: string, sess: session.SessionData, callback?: (err?: any) => void): void {
    const expires = sess.cookie?.expires
      ? new Date(sess.cookie.expires)
      : new Date(Date.now() + (sess.cookie?.maxAge || DEFAULT_TTL_MS));

    query(`UPDATE sessions SET expire = $2 WHERE sid = $1;`, [sid, expires])
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }
}
