// Minimal in-memory stand-in for better-sqlite3, used only by test/run-local.js.
// The native module on the build machine does not match the bundled node ABI,
// so the self-test runs the server against this stub. It keeps just enough
// state for what the self-test checks (the token issued to a terminal, uploaded
// OTA files); every
// other statement succeeds and returns nothing.

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql.replace(/\s+/g, ' ').trim(); }
  run(...args) {
    if (/^UPDATE terminals SET token = \?/.test(this.sql)) this.db.tokens.set(args[1], args[0]);
    if (/^INSERT INTO ota_files/.test(this.sql)) {
      const id = ++this.db.rowid;
      this.db.otaFiles.push({ id, download_count: 0, uploaded_at: new Date().toISOString(), ...args[0] });
      return { changes: 1, lastInsertRowid: id };
    }
    if (/^DELETE FROM ota_files WHERE id = \?/.test(this.sql)) {
      const n = this.db.otaFiles.length;
      this.db.otaFiles = this.db.otaFiles.filter(f => f.id !== args[0]);
      return { changes: n - this.db.otaFiles.length, lastInsertRowid: 0 };
    }
    return { changes: 0, lastInsertRowid: ++this.db.rowid };
  }
  get(...args) {
    if (/^SELECT token FROM terminals WHERE imei = \?/.test(this.sql)) {
      return this.db.tokens.has(args[0]) ? { token: this.db.tokens.get(args[0]) } : undefined;
    }
    if (/^SELECT \* FROM ota_files WHERE id = \?/.test(this.sql)) return this.db.otaFiles.find(f => f.id === args[0]);
    return undefined;
  }
  all() {
    if (/^SELECT \* FROM ota_files ORDER BY/.test(this.sql)) return [...this.db.otaFiles].reverse();
    return [];
  }
}

class Database {
  constructor() { this.tokens = new Map(); this.rowid = 0; this.otaFiles = []; }
  pragma() {}
  exec() {}
  prepare(sql) { return new Statement(this, sql); }
}

module.exports = Database;
