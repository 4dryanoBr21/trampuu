// Store do express-session gravado no SQLite (tabela "sessions"), para que os
// usuários não sejam deslogados a cada deploy/reinício do servidor.
const { Store } = require('express-session');
const { one, run } = require('../db');

const DEFAULT_TTL = 1000 * 60 * 60 * 24 * 7; // 7 dias

class SQLiteStore extends Store {
  constructor() {
    super();
    this.cleanup = setInterval(() => run('DELETE FROM sessions WHERE expires < ?', Date.now()), 1000 * 60 * 60);
    this.cleanup.unref();
  }

  expiresOf(sess) {
    const e = sess?.cookie?.expires;
    return e ? new Date(e).getTime() : Date.now() + DEFAULT_TTL;
  }

  get(sid, cb) {
    try {
      const r = one('SELECT sess, expires FROM sessions WHERE sid = ?', sid);
      if (!r || r.expires < Date.now()) return cb(null, null);
      cb(null, JSON.parse(r.sess));
    } catch (e) { cb(e); }
  }

  set(sid, sess, cb = () => {}) {
    try {
      run(`INSERT INTO sessions (sid, sess, expires) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires`,
        sid, JSON.stringify(sess), this.expiresOf(sess));
      cb(null);
    } catch (e) { cb(e); }
  }

  touch(sid, sess, cb = () => {}) {
    try { run('UPDATE sessions SET expires = ? WHERE sid = ?', this.expiresOf(sess), sid); cb(null); }
    catch (e) { cb(e); }
  }

  destroy(sid, cb = () => {}) {
    try { run('DELETE FROM sessions WHERE sid = ?', sid); cb(null); }
    catch (e) { cb(e); }
  }
}

module.exports = SQLiteStore;
