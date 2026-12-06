#!/usr/bin/env node
// Owner/admin accounts for the /admin dashboard.
//   npm run admin -- create you@example.com     (asks for a password; also resets an existing admin's password)
//   npm run admin -- list
//   npm run admin -- remove you@example.com
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const readline = require('readline');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) {}
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'proof.db'));
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE IF NOT EXISTS admins(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_sessions(token TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE, created INTEGER NOT NULL);`);

function ask(q, hidden) {
  return new Promise(res => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = s => { if (s.includes(q)) process.stdout.write(s); else if (s.includes('\n') || s.includes('\r')) process.stdout.write('\n'); else process.stdout.write('*'); };
    rl.question(q, a => { rl.close(); res(a); });
  });
}
(async () => {
  const [cmd, emailArg] = process.argv.slice(2);
  const email = String(emailArg || '').trim().toLowerCase();
  if (cmd === 'list') {
    const rows = db.prepare('SELECT email, created FROM admins ORDER BY created').all();
    console.log(rows.length ? rows.map(r => `${r.email}  (since ${r.created.slice(0, 10)})`).join('\n') : 'No admins yet. Create one with: npm run admin -- create you@example.com');
  } else if (cmd === 'create' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    let pw = process.env.ADMIN_PASSWORD || '';
    if (!pw) {
      pw = await ask('New admin password (12+ characters): ', true);
      if (pw !== await ask('Type it again: ', true)) { console.error('Passwords did not match. Nothing changed.'); process.exit(1); }
    }
    if (pw.length < 12) { console.error('Use at least 12 characters. Nothing changed.'); process.exit(1); }
    const hash = bcrypt.hashSync(pw, 12), ex = db.prepare('SELECT id FROM admins WHERE email=?').get(email);
    if (ex) { db.prepare('UPDATE admins SET pass=? WHERE id=?').run(hash, ex.id); db.prepare('DELETE FROM admin_sessions WHERE admin_id=?').run(ex.id); console.log(`Password updated for admin ${email}.`); }
    else { db.prepare('INSERT INTO admins VALUES(?,?,?,?)').run(crypto.randomBytes(12).toString('base64url'), email, hash, new Date().toISOString()); console.log(`Admin ${email} created. Sign in at ${(process.env.PUBLIC_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/$/, '')}/admin`); }
  } else if (cmd === 'remove' && email) {
    const r = db.prepare('DELETE FROM admins WHERE email=?').run(email);
    console.log(r.changes ? `Removed admin ${email}.` : `No admin with email ${email}.`);
  } else {
    console.log('Usage:\n  npm run admin -- create you@example.com\n  npm run admin -- list\n  npm run admin -- remove you@example.com');
    process.exit(cmd ? 1 : 0);
  }
})();
