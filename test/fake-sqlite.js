// Minimal in-memory stand-in for better-sqlite3, used only by test/run-local.js.
// The native module on the build machine does not match the bundled node ABI,
// so the self-test runs the server against this stub. It keeps just enough
// state for what the self-test checks (the token issued to a terminal); every
// other statement succeeds and returns nothing.

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql.replace(/\s+/g, ' ').trim(); }
  run(...args) {
    if (/^UPDATE terminals SET token = \?/.test(this.sql)) this.db.tokens.set(args[1], args[0]);
    return { changes: 0, lastInsertRowid: ++this.db.rowid };
  }
  get(...args) {
    if (/^SELECT token FROM terminals WHERE imei = \?/.test(this.sql)) {
      return this.db.tokens.has(args[0]) ? { token: this.db.tokens.get(args[0]) } : undefined;
    }
    return undefined;
  }
  all() { return []; }
}

class Database {
  constructor() { this.tokens = new Map(); this.rowid = 0; }
  pragma() {}
  exec() {}
  prepare(sql) { return new Statement(this, sql); }
}

module.exports = Database;
