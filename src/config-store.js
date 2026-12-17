'use strict';
// config.json for the headless mode (cli.js). Same file and format as the desktop app, so one login
// serves both. Secrets (apiHash, session, chaveCifra) are stored as "<name>Enc":
//   "l1:<base64>"  AES-256-GCM with the key in chave-local.bin  (what the desktop app uses when the
//                  system has no keyring, and what the headless mode always writes)
//   "<base64>"     system keyring through Electron: cannot be opened without Electron. Such a value
//                  is kept untouched in the file and reported in `ilegiveis`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];

/** Default data folder: where `npm start` keeps it too. */
function pastaPadrao() {
  if (process.env.TELE2DRIVE_DATA) return path.resolve(process.env.TELE2DRIVE_DATA);
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'tele2drive', 'dados');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'tele2drive', 'dados');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'tele2drive', 'dados');
}

class ConfigStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.arquivo = path.join(dataDir, 'config.json');
    this.ilegiveis = {}; // secrets written by the system keyring: preserved as they were
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }

  _chaveLocal() {
    const p = path.join(this.dataDir, 'chave-local.bin');
    try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
    const k = crypto.randomBytes(32);
    fs.writeFileSync(p, k, { mode: 0o600 });
    return k;
  }

  _cifrar(v) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', this._chaveLocal(), iv);
    const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
    return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
  }

  _decifrar(enc) {
    if (!enc.startsWith('l1:')) throw new Error('stored in the system keyring by the desktop app');
    const b = Buffer.from(enc.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', this._chaveLocal(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }

  load() {
    let raw = {};
    for (const f of [this.arquivo, this.arquivo + '.bak']) {
      try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); break; } catch {}
    }
    const cfg = { ...raw };
    this.ilegiveis = {};
    for (const k of SECRET_KEYS) {
      if (!raw[k + 'Enc']) continue;
      try { cfg[k] = this._decifrar(raw[k + 'Enc']); }
      catch { cfg[k] = ''; this.ilegiveis[k] = raw[k + 'Enc']; }
      delete cfg[k + 'Enc'];
    }
    return cfg;
  }

  save(cfg) {
    const out = { ...cfg };
    for (const k of SECRET_KEYS) {
      if (out[k]) { out[k + 'Enc'] = this._cifrar(out[k]); delete this.ilegiveis[k]; }
      else if (this.ilegiveis[k]) out[k + 'Enc'] = this.ilegiveis[k];
      delete out[k];
    }
    const txt = JSON.stringify(out, null, 2);
    const tmp = this.arquivo + '.tmp';
    fs.writeFileSync(tmp, txt, { mode: 0o600 });
    fs.renameSync(tmp, this.arquivo);
    try { fs.writeFileSync(this.arquivo + '.bak', txt, { mode: 0o600 }); } catch {}
  }
}

module.exports = { ConfigStore, pastaPadrao, SECRET_KEYS };
