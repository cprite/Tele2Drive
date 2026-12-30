#!/usr/bin/env node
'use strict';
// Tele2Drive without a window: sign in from the terminal, mount the drive, run as a service.
// Uses the same engine as the desktop app (src/engine.js) and plain Node: no Electron, no display.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const QRCode = require('qrcode');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const { ConfigStore, pastaPadrao } = require('./src/config-store');
const { localizarRclone, pontoPadrao, expandir, IS_WIN, IS_MAC, IS_LINUX } = require('./src/mount');

const AJUDA = `Tele2Drive headless mode

Usage: node cli.js <command> [options]

  key <api_id> <api_hash>   Save your Telegram app key (my.telegram.org -> API development tools)
  login                     Sign in by scanning a QR code with the Telegram app on your phone
  login --phone +441234...  Sign in with a phone number and the code Telegram sends
  run                       Connect, mount the drive and keep running (Ctrl+C unmounts and exits)
  status                    What the running "run" process is doing
  put <drive path>          Upload standard input straight to Telegram as one file, no local copy:
                              tar -c dir | zstd | node cli.js put /backups/dir.tar.zst
  restic <restic args...>   Run restic (snapshot backups) against a folder of the running drive:
                              node cli.js restic init
                              node cli.js restic backup ~/Documents
                              node cli.js restic snapshots   |   restic restore latest --target ~/restored
                            --folder NAME before "restic" picks the drive folder (default: restic-<this computer>)
                            On macOS the computer is kept awake while a backup, restore, prune or check runs.
  speedtest                 Measure this computer's upload/download speed to Telegram (drive stopped)
  encrypt on                Encrypt every new upload with a password (AES-256, done on this computer)
  encrypt off               Stop encrypting new uploads (encrypted files still open)
  encrypt change            Change the encryption password
  encrypt status            Is encryption on, and is the password known on this computer?
  unlock                    Enter the encryption password on another computer of the same account
  logout                    End the Telegram session on this computer
  service install           Start "run" at boot (systemd user unit on Linux, LaunchAgent on macOS)
  service uninstall         Remove it
  backup-run                Run the restic backups listed in backup.json (in the data folder), one after another
                            --test-alert only posts a test line to the webhooks of backup.json
  service install-backup    Run "backup-run" every day (--at HH:MM, default 13:00); needs the file restic-password
  service uninstall-backup  Remove the daily backup

Options for "run" (remembered for next time):
  --mount-point <folder>    Where the drive appears (default ${IS_WIN ? 'T' : '~/Tele2Drive'})
  --mode direct|cache       direct: upload while copying, nothing kept on disk (default)
                            cache:  copy finishes fast, upload continues in the background
  --cache-size <GB>         Limit of the upload cache in "cache" mode (default 10)
  --cache-dir <folder>      Where caches live (default: the data folder)
  --no-mount                Do not mount a folder (no rclone/FUSE needed): a server for "put" only

Everywhere:
  --data <folder>           Data folder (default ${pastaPadrao()}; or TELE2DRIVE_DATA)
  --size <MB>               speedtest: how much to send (default 20)
  --no-check                key: do not ask Telegram whether the key is valid
  --password-file <file>    encrypt/unlock: read the password from the first line of a file
  --new-password-file <f>   encrypt change: the new password
  --json                    status: machine-readable output
`;

// ---------- arguments
const argv = process.argv.slice(2);
const pos = [], opt = {};
const COM_VALOR = new Set(['folder', 'size', 'data', 'mount-point', 'mode', 'cache-size', 'cache-dir', 'phone', 'password-file', 'new-password-file', 'at']);
let resticArgs = null; // everything after "restic" belongs to restic, untouched
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === 'restic' && !pos.length) { pos.push(a); resticArgs = argv.slice(i + 1); break; }
  if (!a.startsWith('--')) { pos.push(a); continue; }
  const [k, v] = a.slice(2).split(/=(.*)/s);
  if (COM_VALOR.has(k)) { opt[k] = v !== undefined ? v : argv[++i]; if (opt[k] === undefined) morrer(`--${k} needs a value.`); }
  else opt[k] = true;
}
function morrer(msg, code = 1) { console.error(msg); process.exit(code); }

const dataDir = opt.data ? path.resolve(opt.data) : pastaPadrao();
const arqStatus = path.join(dataDir, 'status.json');
const arqPid = path.join(dataDir, 'headless.pid');
const arqServidor = path.join(dataDir, 'server.json'); // port + token of the running drive, for `put` (private file)
const arqRegistro = path.join(dataDir, 'registro.log');

function registrar(line) {
  try { if (fs.statSync(arqRegistro).size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1'); } catch {}
  try { fs.appendFileSync(arqRegistro, line + os.EOL); } catch {}
}

/** pid of a live "run" process using this data folder, or 0. */
function pidRodando() {
  try {
    const pid = Number(fs.readFileSync(arqPid, 'utf8').trim());
    if (pid && pid !== process.pid) { process.kill(pid, 0); return pid; }
  } catch (e) { if (e.code === 'EPERM') return -1; }
  return 0;
}
function exigirParado(oQue) {
  const pid = pidRodando();
  if (pid) morrer(`Tele2Drive is running (pid ${pid}) with this data folder. Stop it before ${oQue}.`);
}

function criarEngine({ silencioso, onState } = {}) {
  const store = new ConfigStore(dataDir);
  const config = store.load();
  const perdidos = Object.keys(store.ilegiveis);
  const engine = new Engine({
    dataDir,
    rclonePath: localizarRclone(path.join(__dirname, 'vendor')),
    config,
    saveConfig: (c) => store.save(c),
    log: (line) => { registrar(line); if (!silencioso) console.log(line); },
    onState: onState || (() => {}),
  });
  return { engine, config, store, perdidos };
}

// ---------- terminal input
function perguntar(texto, { oculto } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (oculto) rl._writeToOutput = (s) => { if (s.includes(texto)) rl.output.write(texto); }; // do not echo the password
    let respondeu = false;
    rl.question(texto, (r) => { respondeu = true; rl.close(); if (oculto) process.stdout.write('\n'); resolve(r.trim()); });
    rl.on('close', () => { if (!respondeu) morrer('\nInput closed before an answer: nothing was changed.'); });
    rl.on('SIGINT', () => { rl.close(); process.stdout.write('\n'); process.exit(130); });
  });
}

const traduz = (e) => {
  const m = (e && (e.errorMessage || e.message)) || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +1 555 000 0000',
    PHONE_CODE_INVALID: 'Wrong code.',
    PHONE_CODE_EXPIRED: 'The code expired. Run login again.',
    PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
    API_ID_INVALID: 'This Telegram app key is not valid. Check the api_id and api_hash.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
};

// ---------- commands
async function cmdKey() {
  const [id, hash] = pos.slice(1);
  if (!id || !hash) morrer('Usage: node cli.js key <api_id> <api_hash>');
  exigirParado('changing the app key');
  if (!opt['no-check']) { process.stdout.write('Checking the key with Telegram... '); await validarChave(id, hash); console.log('ok'); }
  const { engine } = criarEngine({ silencioso: true });
  await engine.setApiKey(id, hash);
  console.log(`App key saved (api_id ${String(id).trim()}). Next: node cli.js login`);
}

async function senhaDuasEtapas(engine) {
  for (let i = 0; i < 3; i++) {
    const pw = await perguntar('Two-step verification password: ', { oculto: true });
    try { await engine.checkPassword(pw); return; }
    catch (e) { if (!/PASSWORD_HASH_INVALID/.test(e.errorMessage || e.message || '') || i === 2) throw e; console.log('Wrong password, try again.'); }
  }
}

async function cmdLogin() {
  exigirParado('signing in again');
  let ultimoQr = '';
  const { engine } = criarEngine({
    silencioso: true,
    onState: (s) => {
      if (!s.qr || !s.qr.url || s.qr.url === ultimoQr) return;
      ultimoQr = s.qr.url;
      QRCode.toString(s.qr.url, { type: 'terminal', small: true }).then((txt) => {
        console.log('\nOn your phone: Telegram > Settings > Devices > Link Desktop Device, then scan:\n');
        console.log(txt);
        console.log('(the code renews by itself every ~30 s; Ctrl+C cancels)');
      }).catch(() => {});
    },
  });
  if (!engine._api()) morrer('No Telegram app key yet. Run first: node cli.js key <api_id> <api_hash>');
  if (opt.phone) {
    const r = await engine.sendCode(opt.phone);
    console.log(r.viaApp ? 'Telegram sent a code to your Telegram app.' : 'Telegram sent a code by SMS.');
    const r2 = await engine.signIn(await perguntar('Code: '));
    if (r2.needPassword) await senhaDuasEtapas(engine);
  } else {
    if (!process.stdout.isTTY) morrer('QR login needs a terminal. Use: node cli.js login --phone +<number>');
    const r = await engine.startQr();
    if (r && r.cancelled) morrer('Cancelled.');
    if (r && r.needPassword) await senhaDuasEtapas(engine);
  }
  const st = engine.state();
  console.log(`\nSigned in as ${(st.user && (st.user.name || st.user.phone)) || '?'}. Channel: ${st.channel ? st.channel.title : '?'}. ${st.stats.files} file(s) in the index.`);
  if (st.cifra && st.cifra.precisaSenha) console.log('This account has encrypted files: run "node cli.js unlock" to open them here.');
  await engine.shutdown();
  console.log('Next: node cli.js run');
}

async function cmdRun() {
  exigirParado('starting another one');
  let ultimoStatus = 0, pendente = null;
  const gravarStatus = (s, agora) => {
    const escrever = () => {
      ultimoStatus = Date.now(); pendente = null;
      const out = { pid: process.pid, atualizado: new Date().toISOString(), status: s.status, semRede: s.semRede, user: s.user, channel: s.channel, mounted: s.mounted, modoEnvio: s.modoEnvio, stats: s.stats, activity: s.activity, limiteEnvio: s.limiteEnvio, cifra: s.cifra, rclone: s.rclone, fuse: s.fuse };
      try { fs.writeFileSync(arqStatus + '.tmp', JSON.stringify(out)); fs.renameSync(arqStatus + '.tmp', arqStatus); } catch {}
    };
    clearTimeout(pendente);
    if (agora || Date.now() - ultimoStatus > 2000) escrever(); else pendente = setTimeout(escrever, 2000);
  };
  const { engine, config, store, perdidos } = criarEngine({ onState: (s) => gravarStatus(s) });
  if (perdidos.length) console.error(`Note: ${perdidos.join(', ')} was saved in the system keyring by the desktop app and cannot be read here.`);

  // options given on the command line are remembered
  if (opt['mount-point']) config.mountPoint = IS_WIN ? undefined : expandir(opt['mount-point']);
  if (opt['mount-point'] && IS_WIN) config.letter = String(opt['mount-point']).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
  if (opt.mode && !['direct', 'cache'].includes(opt.mode)) morrer('--mode must be "direct" or "cache".');
  if (opt['cache-size']) engine.setCacheSize(opt['cache-size']);
  if (opt.mode || opt['cache-dir']) engine.setOpcoesCache({ modoEnvio: opt.mode ? (opt.mode === 'cache' ? 'cache' : 'direto') : undefined, pastaCache: opt['cache-dir'] ? path.resolve(opt['cache-dir']) : undefined });
  store.save(config);

  if (!engine._api()) morrer('No Telegram app key yet. Run: node cli.js key <api_id> <api_hash>, then node cli.js login');
  if (!config.session) morrer('Not signed in. Run: node cli.js login');

  fs.writeFileSync(arqPid, String(process.pid));
  let saindo = false;
  const sair = async (code, motivo) => {
    if (saindo) return; saindo = true;
    if (motivo) engine.log(motivo);
    const limite = setTimeout(() => process.exit(code || 1), 20000); limite.unref();
    try { await engine.shutdown(); } catch {}
    try { fs.rmSync(arqPid, { force: true }); fs.rmSync(arqStatus, { force: true }); fs.rmSync(arqServidor, { force: true }); } catch {}
    process.exit(code);
  };
  process.on('SIGINT', () => sair(0, 'Stopping (Ctrl+C): unmounting...'));
  process.on('SIGTERM', () => sair(0, 'Stopping: unmounting...'));
  process.on('SIGHUP', () => sair(0, 'Terminal closed: unmounting...'));

  // an upload that makes no progress at all for 15 minutes while connected: nothing inside has recovered it, and a
  // restart always does. Leave with an error so the service manager (systemd, launchd) starts the drive again.
  const parados = new Map(), PARADO = Number(process.env.TELE2DRIVE_STALL_MS) || 15 * 60 * 1000;
  const vigia = setInterval(() => {
    const agora = Date.now(), vistos = new Set();
    if (!engine.server || !['conectado', 'montado'].includes(engine.status)) { parados.clear(); return; }
    for (const [k, a] of engine.server.active) {
      if (a.type !== 'enviando') continue;
      vistos.add(k);
      const p = parados.get(k);
      if (!p || p.done !== a.done) { parados.set(k, { done: a.done, desde: agora }); continue; }
      if (agora - p.desde >= PARADO) return sair(1, `The upload of ${a.name} has made no progress for ${Math.round(PARADO / 60000)} minutes: restarting the drive.`);
    }
    for (const k of parados.keys()) if (!vistos.has(k)) parados.delete(k);
  }, Math.min(60000, PARADO / 3));
  vigia.unref();

  // the connection to Telegram can go silent without an error (seen on a laptop and on a server that never sleeps):
  // requests then wait for ever. Ask Telegram something small now and then; three questions in a row without any
  // answer while "connected" and the drive leaves, so the service manager starts a fresh one.
  const PULSO = Number(process.env.TELE2DRIVE_PULSE_MS) || 2 * 60 * 1000;
  let mudos = 0, perguntando = false;
  const pulso = setInterval(async () => {
    if (perguntando || saindo || !engine.tg || !['conectado', 'montado'].includes(engine.status) || engine._semRede) { if (!perguntando) mudos = 0; return; }
    perguntando = true;
    let relogio;
    const respondeu = await Promise.race([
      Promise.resolve().then(() => engine.tg.sessaoValida()).then(() => true, () => true), // an error is an answer too
      new Promise((r) => { relogio = setTimeout(() => r(false), Math.min(30000, PULSO / 2)); }),
    ]);
    clearTimeout(relogio); perguntando = false;
    mudos = respondeu ? 0 : mudos + 1;
    if (mudos >= 3) sair(1, `Telegram has not answered for ${Math.round((3 * PULSO) / 60000)} minutes although the drive is connected: restarting the drive.`);
  }, PULSO);
  pulso.unref();

  // rclone died or the drive was unmounted from outside: leave, so the service manager starts us again
  const antes = engine.mounter.onUnexpectedExit;
  engine.mounter.onUnexpectedExit = (c) => { if (antes) antes(c); sair(1, 'The drive went away: exiting.'); };
  // the same port and token every time, so clients survive a restart of the drive
  const arqFixo = path.join(dataDir, 'server-keep.json');
  try { const f = JSON.parse(fs.readFileSync(arqFixo, 'utf8')); if (f.port && f.token) engine.servidorFixo = f; } catch {}
  engine.onServer = (s) => {
    try { fs.writeFileSync(arqServidor, JSON.stringify(s), { mode: 0o600 }); } catch {}
    try { fs.writeFileSync(arqFixo, JSON.stringify(s), { mode: 0o600 }); } catch {}
  };
  engine.onLoggedIn = () => {
    if (opt['no-mount']) { engine.log('Running without a mounted folder (--no-mount): use "node cli.js put" to upload.'); gravarStatus(engine.state(), true); return; }
    engine.mount().then(() => gravarStatus(engine.state(), true)).catch((e) => sair(1, 'Could not mount: ' + e.message + (/not empty|mount point/.test(e.message) ? '  (use: node cli.js run --mount-point <empty folder>)' : '')));
  };
  const ok = await engine.resume(); // waits for the network for as long as it takes
  if (!ok && !saindo) sair(2, 'Not signed in any more. Run: node cli.js login');
}

/**
 * Streams stdin into the running drive's own server, which forwards it to Telegram as it arrives:
 * nothing is spooled to disk (a copy through the mounted folder is). Files over 1.9 GB are split as usual.
 */
/**
 * restic keeps dated, deduplicated snapshots in write-once packs, which is what Telegram stores well.
 * It talks to the running drive's local server through rclone (no mount involved, nothing spooled).
 */
async function cmdRestic() {
  const { spawn, spawnSync } = require('child_process');
  if (!pidRodando()) morrer('The drive is not running. Start it first: node cli.js run');
  let srv;
  try { srv = JSON.parse(fs.readFileSync(arqServidor, 'utf8')); } catch { morrer('Cannot find the running drive (no server.json in the data folder).'); }
  const rclone = localizarRclone(path.join(__dirname, 'vendor'));
  try { fs.accessSync(rclone, fs.constants.X_OK); } catch { morrer('rclone is missing. Run: npm run fetch-rclone'); }
  if (spawnSync('restic', ['version'], { stdio: 'ignore' }).error) morrer('restic is not installed. macOS: brew install restic   Debian/Ubuntu: sudo apt install restic');
  const pasta = String(opt.folder || 'restic-' + os.hostname().split('.')[0]).replace(/^\/+|\/+$/g, '');
  if (!pasta || pasta.includes('/')) morrer('--folder must be one top-level folder name.');
  const env = Object.assign({}, process.env, {
    RCLONE_CONFIG_T2D_TYPE: 'webdav', RCLONE_CONFIG_T2D_URL: `http://127.0.0.1:${srv.port}/`,
    RCLONE_CONFIG_T2D_VENDOR: 'other', RCLONE_CONFIG_T2D_BEARER_TOKEN: srv.token,
    RESTIC_REPOSITORY: `rclone:t2d:${pasta}`,
  });
  const arqSenha = path.join(dataDir, 'restic-password');
  if (!env.RESTIC_PASSWORD_FILE && !env.RESTIC_PASSWORD && !env.RESTIC_PASSWORD_COMMAND && fs.existsSync(arqSenha)) env.RESTIC_PASSWORD_FILE = arqSenha;
  let args = ['-o', `rclone.program=${rclone}`, ...(resticArgs || [])];
  // big packs: fewer Telegram messages (16 MB is restic's default)
  if (['backup', 'prune', 'forget'].includes((resticArgs || [])[0]) && !args.some((a) => a.startsWith('--pack-size'))) args.push('--pack-size', '128');
  const filho = spawn('restic', args, { stdio: 'inherit', env });
  // macOS: keep the computer from idle-sleeping while a long restic run is going (ends with restic)
  let acordado = null;
  if (process.platform === 'darwin' && filho.pid && ['backup', 'restore', 'prune', 'forget', 'check', 'copy'].includes((resticArgs || [])[0])) {
    try {
      acordado = spawn('caffeinate', ['-i', '-w', String(filho.pid)], { stdio: 'ignore' });
      acordado.on('error', () => { acordado = null; });
    } catch { acordado = null; }
  }
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { try { filho.kill(s); } catch {} });
  const code = await new Promise((r) => filho.on('exit', (c, sig) => r(c == null ? (sig ? 130 : 1) : c)));
  if (acordado) { try { acordado.kill(); } catch {} }
  process.exit(code);
}

/**
 * Scheduled backups: every job of <data>/backup.json is one "restic backup" (one snapshot per job).
 *   { "jobs": [ { "paths": ["~"], "args": ["--exclude-file", "~/.restic-excludes"] }, { "paths": ["/Applications"] } ] }
 * A leading ~ is the home folder. restic's "some files could not be read" (exit 3) counts as done.
 */
function lerTrabalhos() {
  const arq = path.join(dataDir, 'backup.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(arq, 'utf8')); } catch (e) { morrer(`Cannot read ${arq}: ${e.code === 'ENOENT' ? 'the file does not exist' : e.message}`); }
  const casa = (x) => String(x).replace(/^~(?=\/|$)/, os.homedir());
  const jobs = (cfg && Array.isArray(cfg.jobs) ? cfg.jobs : []).map((j) => ({
    paths: (Array.isArray(j.paths) ? j.paths : []).map(casa),
    args: (Array.isArray(j.args) ? j.args : []).map(casa),
  }));
  if (!jobs.length || jobs.some((j) => !j.paths.length)) morrer(`${arq} needs "jobs", each with at least one entry in "paths".`);
  return jobs;
}

/**
 * Archives of backup.json: a plain tar of some folders, uploaded as one file every N days, the last "keep" kept.
 *   "archives": [ { "name": "deck", "paths": ["~"], "args": ["--exclude-from", "~/x"], "every_days": 7, "keep": 8, "folder": "deck-tar" } ]
 * tar runs from / with the paths made relative (so patterns in "args" look like home/me/.cache).
 */
function lerArquivos() {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup.json'), 'utf8')); } catch { return []; }
  const casa = (x) => String(x).replace(/^~(?=\/|$)/, os.homedir());
  return (cfg && Array.isArray(cfg.archives) ? cfg.archives : []).map((a) => ({
    name: String(a.name || '').replace(/[^A-Za-z0-9._-]/g, ''),
    paths: (Array.isArray(a.paths) ? a.paths : []).map(casa),
    args: (Array.isArray(a.args) ? a.args : []).map(casa),
    dias: Number(a.every_days) > 0 ? Number(a.every_days) : 7,
    manter: Number.isInteger(Number(a.keep)) && Number(a.keep) > 0 ? Number(a.keep) : 0,
    pasta: String(a.folder || '').replace(/^\/+|\/+$/g, ''),
  })).filter((a) => a.name && a.paths.length && a.pasta && !a.pasta.includes('/'));
}

/** One request to the running drive's local server. */
function pedirDrive(method, caminho, headers) {
  const http = require('http');
  const srv = JSON.parse(fs.readFileSync(arqServidor, 'utf8'));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, method, path: caminho.split('/').map(encodeURIComponent).join('/'), headers: Object.assign({ Authorization: `Bearer ${srv.token}` }, headers || {}) }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, texto: t }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Post one line to the webhook of backup.json ("alert_webhook": Discord, Slack-compatible {content, text}). Never throws. */
function avisar(url, texto, prazo = 10000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve(false); }
    const corpo = Buffer.from(JSON.stringify({ content: texto, text: texto }));
    const req = require(u.protocol === 'http:' ? 'http' : 'https').request(u, { method: 'POST', timeout: prazo, headers: { 'content-type': 'application/json', 'content-length': corpo.length } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end(corpo);
  });
}

/** "keep": { "daily": 7, "weekly": 4, "monthly": 12, "last": 3, ... } of backup.json, as restic forget flags. */
function regraManter() {
  let k;
  try { k = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup.json'), 'utf8')).keep; } catch { return []; }
  const args = [];
  for (const nome of ['last', 'hourly', 'daily', 'weekly', 'monthly', 'yearly']) {
    const n = k && Number(k[nome]);
    if (Number.isInteger(n) && n > 0) args.push(`--keep-${nome}`, String(n));
  }
  return args;
}

async function cmdBackupRun() {
  const { spawn } = require('child_process');
  const hora = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const maquina = os.hostname().split('.')[0];
  const arqPendente = path.join(dataDir, 'backup-alerts-pending.txt'), arqMarca = path.join(dataDir, 'backup-running.json');
  let webhook = null, diario = null;
  try { const c = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup.json'), 'utf8')); webhook = c.alert_webhook || null; diario = c.log_webhook || null; } catch {}
  const inicio = Date.now();
  // "log_webhook": one line for every run, saved or not (a channel to look at to see that backups still happen)
  const registrar = async (texto, tentativas = 3) => {
    if (!diario) return;
    for (let t = 0; t < tentativas; t++) {
      if (await avisar(diario, texto)) return;
      if (t < tentativas - 1) await new Promise((r) => setTimeout(r, Number(process.env.TELE2DRIVE_ALERT_WAIT_MS) || 20000));
    }
    console.log(`[${hora()}] the line for the log webhook could not be sent`);
  };
  // an alert that cannot be sent now (no network) is kept and sent by the next run
  const alerta = async (texto, tentativas = 3) => {
    const linha = `Tele2Drive backup on ${maquina}: ${texto}`;
    console.log(`[${hora()}] ALERT: ${texto}`);
    if (diario !== webhook) await registrar(`🛑 ${linha}`, tentativas);
    if (!webhook) return;
    for (let t = 0; t < tentativas; t++) {
      if (await avisar(webhook, linha)) return;
      if (t < tentativas - 1) await new Promise((r) => setTimeout(r, Number(process.env.TELE2DRIVE_ALERT_WAIT_MS) || 20000));
    }
    try { fs.appendFileSync(arqPendente, `${linha} (reported late; happened ${hora()} UTC)\n`); } catch {}
    console.log(`[${hora()}] the alert could not be sent; kept for the next run`);
  };
  if (opt['test-alert']) {
    if (!webhook && !diario) morrer(`No "alert_webhook" or "log_webhook" in ${path.join(dataDir, 'backup.json')}.`);
    let ok = true;
    if (webhook) {
      const r = await avisar(webhook, `Tele2Drive backup on ${maquina}: test alert. Failed or interrupted backups are reported here.`);
      console.log(r ? 'Test alert sent.' : 'The test alert could NOT be sent (check the webhook address and the network).');
      ok = ok && r;
    }
    if (diario) {
      const r = await avisar(diario, `Tele2Drive backup on ${maquina}: test line. Every backup run is reported here, saved or not.`);
      console.log(r ? 'Test line sent to the log webhook.' : 'The test line could NOT be sent to the log webhook (check the address and the network).');
      ok = ok && r;
    }
    process.exit(ok ? 0 : 1);
  }
  const sair = async (code, texto, n) => { if (texto) await alerta(texto, n); try { fs.rmSync(arqMarca, { force: true }); } catch {} process.exit(code); };

  // a run that is still going: leave it alone. A marker without its process: that run was cut short.
  try {
    const m = JSON.parse(fs.readFileSync(arqMarca, 'utf8'));
    let vivo = false;
    try { process.kill(m.pid, 0); vivo = m.pid !== process.pid; } catch (e) { vivo = e.code === 'EPERM'; }
    if (vivo) { console.log(`[${hora()}] another backup run (pid ${m.pid}) is still going; not starting a second one`); process.exit(0); }
    await alerta(`the run started ${m.started} UTC never finished (killed, crash, power loss or shutdown)${m.job ? ` while backing up ${m.job}` : ''}.`);
  } catch {}
  if (webhook) {
    try {
      const antigos = fs.readFileSync(arqPendente, 'utf8').split('\n').filter(Boolean);
      if (antigos.length && await avisar(webhook, antigos.join('\n').slice(0, 1900))) fs.rmSync(arqPendente, { force: true });
    } catch {}
  }
  const marcar = (job) => { try { fs.writeFileSync(arqMarca, JSON.stringify({ pid: process.pid, started: hora(), job })); } catch {} };
  marcar(null);

  let jobs;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup.json'), 'utf8'));
    if (!cfg || !Array.isArray(cfg.jobs)) throw new Error('no "jobs"');
  } catch (e) { console.error(`Cannot use ${path.join(dataDir, 'backup.json')}: ${e.message}`); await sair(1, `not started: backup.json is missing or broken (${e.message}).`); }
  jobs = lerTrabalhos();
  if (!process.env.RESTIC_PASSWORD_FILE && !process.env.RESTIC_PASSWORD && !process.env.RESTIC_PASSWORD_COMMAND && !fs.existsSync(path.join(dataDir, 'restic-password'))) {
    console.error(`No restic password for an unattended run. Put it in ${path.join(dataDir, 'restic-password')} (readable only by you).`);
    await sair(1, 'not started: the file restic-password is missing.');
  }
  const tentativas = Number(process.env.TELE2DRIVE_BACKUP_TRIES) || 3, pausa = Number(process.env.TELE2DRIVE_BACKUP_WAIT_MS) || 60000;
  const base = [path.resolve(__filename), ...(opt.data ? ['--data', dataDir] : []), ...(opt.folder ? ['--folder', String(opt.folder)] : []), 'restic', 'backup'];
  let filho = null, parar = null, acordar = null;
  const falhas = [], parciais = [];
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { parar = parar || s; try { if (filho) filho.kill(s === 'SIGHUP' ? 'SIGTERM' : s); } catch {} if (acordar) acordar(); });
  for (const j of jobs) {
    const nome = j.paths.join(' ');
    let code = 1;
    marcar(nome);
    for (let t = 1; t <= tentativas && !parar; t++) {
      console.log(`[${hora()}] backup ${nome}${t > 1 ? ` (try ${t})` : ''}`);
      filho = spawn(process.execPath, [...base, ...j.args, ...j.paths], { stdio: ['ignore', 'inherit', 'inherit'] });
      code = await new Promise((r) => filho.on('exit', (c) => r(c == null ? 130 : c)));
      filho = null;
      if (code === 0 || code === 3 || parar) break;
      console.log(`[${hora()}] failed with code ${code}${t < tentativas ? `; trying again in ${Math.round(pausa / 1000)} s` : ''}`);
      if (t < tentativas) await new Promise((r) => { acordar = r; setTimeout(r, pausa); });
      acordar = null;
    }
    if (parar) { console.log(`[${hora()}] stopped`); await sair(130, `stopped by ${parar} while backing up ${nome} (logout, shutdown or a manual stop). This snapshot was not saved.`, 1); }
    console.log(`[${hora()}] ${code === 0 ? 'done' : code === 3 ? 'done, some files could not be read' : 'FAILED'}: ${nome}`);
    if (code !== 0 && code !== 3) falhas.push(`${nome} (restic exit code ${code})`);
    if (code === 3) parciais.push(nome);
  }
  if (falhas.length) await sair(1, `FAILED after ${tentativas} tries: ${falhas.join('; ')}. Log: ${path.join(dataDir, 'backup.log')}`);
  // retention ("keep" of backup.json), only after a run in which every job was saved
  const manter = regraManter();
  if (manter.length) {
    marcar('retention (forget --prune)');
    console.log(`[${hora()}] retention: forget ${manter.join(' ')} --prune`);
    filho = spawn(process.execPath, [...base.slice(0, -1), 'forget', '--group-by', 'host,paths', ...manter, '--prune'], { stdio: ['ignore', 'inherit', 'inherit'] });
    const code = await new Promise((r) => filho.on('exit', (c) => r(c == null ? 130 : c)));
    filho = null;
    if (parar) await sair(130, `stopped by ${parar} during retention (forget --prune). The backups of this run were saved.`, 1);
    if (code !== 0) await sair(1, `the backups were saved, but retention (forget --prune) failed with restic exit code ${code}. Log: ${path.join(dataDir, 'backup.log')}`);
    console.log(`[${hora()}] retention done`);
  }
  // tar archives ("archives" of backup.json), each only when its last one is old enough
  const arqEstado = path.join(dataDir, 'backup-archives.json');
  const feitos = [];
  for (const a of lerArquivos()) {
    let estado = {};
    try { estado = JSON.parse(fs.readFileSync(arqEstado, 'utf8')); } catch {}
    if (estado[a.name] && Date.now() - Date.parse(estado[a.name]) < a.dias * 86400000 - 6 * 3600000) continue; // 6 h of slack: runs do not start at the same second
    marcar(`archive ${a.name}`);
    const zstd = !require('child_process').spawnSync('zstd', ['--version'], { stdio: 'ignore' }).error;
    const nomeArq = `${a.name}-${new Date().toISOString().slice(0, 10)}.tar.${zstd ? 'zst' : 'gz'}`;
    console.log(`[${hora()}] archive ${a.pasta}/${nomeArq}`);
    const tar = spawn('tar', ['-C', '/', '-c', zstd ? '--zstd' : '-z', '-f', '-', ...a.args, ...a.paths.map((x) => x.replace(/^\/+/, '') || '.')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const envia = spawn(process.execPath, [path.resolve(__filename), ...(opt.data ? ['--data', dataDir] : []), 'put', `/${a.pasta}/${nomeArq}`], { stdio: ['pipe', 'inherit', 'inherit'] });
    tar.stdout.pipe(envia.stdin);
    envia.stdin.on('error', () => {});
    filho = { kill: (s) => { try { tar.kill(s); } catch {} try { envia.kill(s); } catch {} } };
    const [cTar, cPut] = await Promise.all([tar, envia].map((p) => new Promise((r) => { p.on('error', () => r(127)); p.on('exit', (c) => r(c == null ? 130 : c)); })));
    filho = null;
    if (parar) await sair(130, `stopped by ${parar} while uploading the archive ${nomeArq}. The restic backups of this run were saved.`, 1);
    // tar's exit code 1 is "a file changed while it was read": the archive is complete
    if ((cTar !== 0 && cTar !== 1) || cPut !== 0) {
      try { await pedirDrive('DELETE', `/${a.pasta}/${nomeArq}`); } catch {}
      await sair(1, `the restic backups were saved, but the archive ${nomeArq} failed (tar exit code ${cTar}, upload exit code ${cPut}). Log: ${path.join(dataDir, 'backup.log')}`);
    }
    estado[a.name] = new Date().toISOString();
    try { fs.writeFileSync(arqEstado, JSON.stringify(estado, null, 2)); } catch {}
    let restam = '';
    if (a.manter) {
      try {
        const r = await pedirDrive('PROPFIND', `/${a.pasta}`, { Depth: '1' });
        const nomes = [...new Set([...r.texto.matchAll(/<(?:[A-Za-z]+:)?href>([^<]+)</g)].map((m) => decodeURIComponent(m[1]).replace(/\/+$/, '').split('/').pop()))]
          .filter((n) => n.startsWith(a.name + '-') && /^\d{4}-\d\d-\d\d\.tar\.(zst|gz)$/.test(n.slice(a.name.length + 1))).sort();
        for (const velho of nomes.slice(0, Math.max(0, nomes.length - a.manter))) {
          const d = await pedirDrive('DELETE', `/${a.pasta}/${velho}`);
          console.log(`[${hora()}] old archive ${velho} ${d.status >= 200 && d.status < 300 ? 'removed' : `NOT removed (HTTP ${d.status})`}`);
        }
        restam = ` (${Math.min(nomes.length, a.manter)} kept)`;
      } catch (e) { console.log(`[${hora()}] could not thin out old archives: ${e.message}`); }
    }
    console.log(`[${hora()}] archive done: ${nomeArq}${restam}`);
    feitos.push(`${nomeArq}${restam}`);
  }
  const min = Math.max(1, Math.round((Date.now() - inicio) / 60000));
  await registrar(`✅ Tele2Drive backup on ${maquina}: saved ${jobs.map((j) => j.paths.join(' ')).join(', ')} in ${min} min${parciais.length ? ` (some files could not be read in ${parciais.join(', ')})` : ''}${manter.length ? ', retention done' : ''}${feitos.length ? `; archive ${feitos.join(', ')}` : ''}.`);
  await sair(0);
}

async function cmdPut() {
  const http = require('http');
  let destino = pos[1];
  if (!destino) morrer('Usage: <something> | node cli.js put /folder/name');
  if (process.stdin.isTTY) morrer('put reads the file from standard input: pipe something into it.');
  if (!pidRodando()) morrer('The drive is not running. Start it first: node cli.js run');
  let srv;
  try { srv = JSON.parse(fs.readFileSync(arqServidor, 'utf8')); } catch { morrer('Cannot find the running drive (no server.json in the data folder).'); }
  destino = '/' + destino.split('/').filter(Boolean).join('/');
  const url = (p) => p.split('/').map(encodeURIComponent).join('/');
  const pedir = (method, p, corpo) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, method, path: url(p), headers: { Authorization: `Bearer ${srv.token}` } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, texto: t }));
    });
    req.on('error', reject);
    if (corpo) corpo.pipe(req); else req.end();
  });
  // folders first: a new top-level folder is a new private channel, and only MKCOL creates it
  const partes = destino.split('/').filter(Boolean);
  for (let i = 1; i < partes.length; i++) {
    const r = await pedir('MKCOL', '/' + partes.slice(0, i).join('/'));
    if (![201, 405].includes(r.status)) morrer(`Could not create the folder /${partes.slice(0, i).join('/')} (HTTP ${r.status} ${r.texto})`);
  }
  let bytes = 0; const t0 = Date.now();
  process.stdin.on('data', (d) => { bytes += d.length; });
  const aviso = setInterval(() => process.stderr.write(`  ${(bytes / 1073741824).toFixed(2)} GB sent (${(bytes / 1048576 / ((Date.now() - t0) / 1000)).toFixed(2)} MB/s)\n`), 60000);
  aviso.unref();
  const r = await pedir('PUT', destino, process.stdin);
  clearInterval(aviso);
  if (![201, 204].includes(r.status)) morrer(`Upload failed (HTTP ${r.status}): ${r.texto || 'see the drive log'}`);
  const seg = (Date.now() - t0) / 1000;
  console.log(`${destino}: ${bytes} bytes in ${Math.round(seg)} s (${(bytes / 1048576 / Math.max(seg, 0.1)).toFixed(2)} MB/s)`);
}

function cmdStatus() {
  const pid = pidRodando();
  let s = null;
  try { s = JSON.parse(fs.readFileSync(arqStatus, 'utf8')); } catch {}
  if (!pid || !s) {
    const cfg = new ConfigStore(dataDir).load();
    const out = { running: false, signedIn: !!cfg.session, appKey: !!(cfg.apiId && cfg.apiHash), mountPoint: IS_WIN ? `${cfg.letter || 'T'}:` : (cfg.mountPoint || pontoPadrao()), dataDir };
    if (opt.json) console.log(JSON.stringify(out));
    else console.log(`Not running.\n  app key:     ${out.appKey ? 'saved' : 'missing (node cli.js key ...)'}\n  signed in:   ${out.signedIn ? 'yes' : 'no (node cli.js login)'}\n  mount point: ${out.mountPoint}\n  data folder: ${dataDir}`);
    process.exit(3);
  }
  if (opt.json) { console.log(JSON.stringify({ running: true, ...s })); return; }
  const gb = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : (n / 1048576).toFixed(1) + ' MB');
  const nomes = { reconectando: s.semRede ? 'waiting for the network' : 'connecting', conectado: 'connected, no folder mounted', montado: 'mounted', desconectado: 'signed out' };
  console.log(`Running (pid ${s.pid}) — ${nomes[s.status] || s.status}`);
  if (s.user) console.log(`  account:     ${s.user.name || s.user.phone || '?'}`);
  if (s.mounted) console.log(`  drive:       ${s.mounted.path} (${s.mounted.via}, ${s.modoEnvio === 'cache' ? 'disk cache' : 'direct upload'})`);
  if (s.stats) console.log(`  contents:    ${s.stats.files} file(s), ${s.stats.dirs} folder(s), ${gb(s.stats.bytes)}`);
  if (s.cifra) console.log(`  encryption:  ${s.cifra.ligado ? 'on' : s.cifra.bloqueado ? 'ON but locked here: uploads refused (node cli.js unlock)' : s.cifra.precisaSenha ? 'password needed (node cli.js unlock)' : 'off'}`);
  if (s.limiteEnvio) console.log(`  speed limit: Telegram is limiting uploads since ${new Date(s.limiteEnvio.desde).toLocaleTimeString('en-GB')} (${s.limiteEnvio.esperas} waits so far)`);
  for (const a of s.activity || []) console.log(`  ${a.type === 'enviando' ? 'uploading  ' : 'downloading'}  ${a.name}  ${a.total ? Math.floor((a.done / a.total) * 100) + '%' : gb(a.done)}`);
  console.log(`  updated:     ${s.atualizado}`);
}

// ---------- encryption password
function senhaDeArquivo(arq) {
  let t;
  try { t = fs.readFileSync(path.resolve(arq), 'utf8'); } catch (e) { morrer(`Cannot read ${arq}: ${e.message}`); }
  const s = t.split(/\r?\n/)[0];
  if (!s) morrer(`${arq} is empty.`);
  return s;
}
async function senhaNova(arq) {
  if (arq) return senhaDeArquivo(arq);
  for (;;) {
    const a = await perguntar('New encryption password (at least 6 characters; longer is better): ', { oculto: true });
    if (a.length < 6) { console.log('Too short.'); continue; }
    if (a === await perguntar('Type it again: ', { oculto: true })) return a;
    console.log('The two do not match, try again.');
  }
}
const AVISO_SENHA = `Keep this password somewhere safe, off this computer.
If it is lost, the encrypted files cannot be recovered by anyone, Telegram included.`;

/** Engine signed in and with the index loaded (the key vault lives in the index), nothing mounted. */
async function engineConectado() {
  const { engine, config } = criarEngine({ silencioso: true });
  if (!config.session) morrer('Not signed in. Run: node cli.js login');
  engine.onLoggedIn = null;
  if (!(await engine.resume())) morrer('Could not sign in with the saved login. Run: node cli.js login');
  return engine;
}

function estadoCifraLocal() {
  const cfg = new ConfigStore(dataDir).load();
  let cofre = null;
  try { cofre = (JSON.parse(fs.readFileSync(path.join(dataDir, 'indice.json'), 'utf8')).meta || {}).cifra || null; } catch {}
  const temChave = !!cfg.chaveCifra;
  const quer = cofre && typeof cofre.ativa === 'boolean' ? cofre.ativa : !!cfg.cifrar; // account-wide switch, see engine._querCifrar
  return { ligado: quer && temChave, existe: !!cofre, desbloqueada: temChave, precisaSenha: !!cofre && !temChave, bloqueado: quer && !temChave };
}

async function cmdEncrypt() {
  const acao = pos[1] || 'status';
  if (acao === 'status') {
    let c = null;
    if (pidRodando()) { try { c = JSON.parse(fs.readFileSync(arqStatus, 'utf8')).cifra; } catch {} }
    c = c || estadoCifraLocal();
    if (opt.json) { console.log(JSON.stringify(c)); return; }
    console.log(c.ligado ? 'Encryption is ON for this account: every new upload, from any computer, is encrypted before it leaves.'
      : c.bloqueado ? 'Encryption is ON for this account, but the password was not entered on this computer: uploads from here are refused until you run "node cli.js unlock".'
      : c.precisaSenha ? 'This account has encrypted files, but the password was not entered on this computer (node cli.js unlock).'
      : c.existe ? 'Encryption is OFF for new uploads. Files encrypted earlier still open here.'
      : 'Encryption is OFF. Turn it on with: node cli.js encrypt on');
    if (c.ligado || c.existe) console.log('Not hidden by encryption: file and folder names, sizes and dates (kept in the index, in your channel).');
    return;
  }
  if (!['on', 'off', 'change'].includes(acao)) morrer('Usage: node cli.js encrypt on|off|change|status');
  exigirParado('changing encryption (the running drive would not notice the change)');

  if (acao === 'off') {
    const { engine } = criarEngine({ silencioso: true });
    engine.desligarCifra();
    console.log('Encryption is off for the next uploads. Files already encrypted stay encrypted and still open here.');
    return;
  }
  const engine = await engineConectado();
  try {
    if (acao === 'on') {
      await engine.buscarMudancas().catch(() => {}); // another computer may have created the password already
      const c = engine._cifraInfo();
      if (c.existe && c.desbloqueada) await engine.ligarCifra();
      else if (c.existe) await engine.ligarCifra(opt['password-file'] ? senhaDeArquivo(opt['password-file']) : await perguntar('Encryption password of this account: ', { oculto: true }));
      else { await engine.ligarCifra(await senhaNova(opt['password-file'])); console.log(AVISO_SENHA); }
      console.log('Encryption is ON: files uploaded from now on are encrypted. Files already on the drive are not changed.');
    } else {
      if (!engine.index.meta.cifra) morrer('Encryption was never turned on in this account. Use: node cli.js encrypt on');
      const atual = opt['password-file'] ? senhaDeArquivo(opt['password-file']) : await perguntar('Current encryption password: ', { oculto: true });
      engine.trocarSenhaCifra(atual, await senhaNova(opt['new-password-file']));
      console.log('Encryption password changed. Other computers of this account will ask for the new one.');
      console.log(AVISO_SENHA);
    }
    await engine.backupNow().catch(() => {}); // the wrapped key travels in the index: save it now
  } finally { await engine.shutdown(); }
}

/** Sends random data straight to Telegram and reads it back: the drive, rclone and the disk are not involved. */
async function cmdSpeedtest() {
  exigirParado('running the speed test (it uses the same Telegram session)');
  const mb = Math.max(1, Math.min(2000, Number(opt.size) || 20));
  const engine = await engineConectado();
  const tg = engine.tg, MB = 1024 * 1024;
  const fmt = (bytes, ms) => `${(bytes / MB / (ms / 1000)).toFixed(2)} MB/s`;
  let msgId = null;
  try {
    console.log(`Node ${process.version} on ${process.platform}/${process.arch}`);
    // round trips of a tiny request: the latency to Telegram, and where Telegram thinks we are (a VPN shows here)
    try {
      const { Api } = require('telegram');
      const tempos = []; let dc = null;
      for (let i = 0; i < 5; i++) { const t = Date.now(); dc = await tg.client.invoke(new Api.help.GetNearestDc()); tempos.push(Date.now() - t); }
      tempos.sort((a, b) => a - b);
      console.log(`Latency: ${tempos[2]} ms median (min ${tempos[0]}, max ${tempos[4]}) — account on DC${dc.thisDc}, nearest DC${dc.nearestDc}, seen from country ${dc.country}`);
    } catch (e) { console.log('Latency: could not measure (' + (e.errorMessage || e.message) + ')'); }

    const dados = require('crypto').randomBytes(MB);
    tg.esperas = 0; tg.esperaSeg = 0;
    const envio = tg.novoEnvio({ nome: 'tele2drive-speedtest.bin', tamanho: mb * MB });
    let t0 = Date.now();
    for (let i = 0; i < mb; i++) await envio.escrever(dados);
    const r = await envio.concluir('Tele2Drive speed test (safe to delete)');
    msgId = r.msgId;
    const up = Date.now() - t0;
    console.log(`Upload:   ${mb} MB in ${(up / 1000).toFixed(1)} s = ${fmt(mb * MB, up)}` + (tg.esperas ? `   (Telegram rate limit hit ${tg.esperas}x, ${tg.esperaSeg}s spent waiting)` : '   (no rate limiting)'));
    t0 = Date.now(); let lidos = 0;
    for await (const b of tg.readRange({ msgId, size: r.size }, 0, r.size - 1)) lidos += b.length;
    const down = Date.now() - t0;
    console.log(`Download: ${(lidos / MB).toFixed(0)} MB in ${(down / 1000).toFixed(1)} s = ${fmt(lidos, down)}`);
  } finally {
    if (msgId) await tg.deleteMessages([msgId]).catch(() => console.log('Could not delete the test file: remove "tele2drive-speedtest.bin" from the Tele2Drive channel by hand.'));
    await engine.shutdown();
  }
}

async function cmdUnlock() {
  exigirParado('entering the encryption password');
  const { engine, config } = criarEngine({ silencioso: true });
  if (!config.session) morrer('Not signed in. Run: node cli.js login');
  if (!(await engine.resume())) morrer('Could not sign in with the saved login. Run: node cli.js login');
  try {
    if (!engine.index.meta.cifra) { console.log('This account has no encrypted files.'); return; }
    engine.desbloquearCifra(opt['password-file'] ? senhaDeArquivo(opt['password-file']) : await perguntar('Encryption password: ', { oculto: true }));
    console.log('Password accepted: encrypted files open on this computer now.' + (engine._querCifrar() ? ' New uploads from here are encrypted.' : ' Encryption of new uploads is off for this account (node cli.js encrypt on).'));
  } finally { await engine.shutdown(); }
}

async function cmdLogout() {
  exigirParado('signing out');
  const { engine, config } = criarEngine({ silencioso: true });
  if (!config.session) { console.log('Already signed out.'); return; }
  engine.onLoggedIn = null;
  await Promise.race([engine.resume(), new Promise((r) => setTimeout(r, 30000))]);
  engine.pararReconexao();
  await engine.logout();
  console.log('Signed out. The files stay in your Telegram channel.');
}

function servicoBackup(instalar, node, script, extra) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(opt.at || '13:00'));
  if (!m || +m[1] > 23 || +m[2] > 59) morrer('--at needs a time like 13:00');
  const hh = +m[1], mm = +m[2], quando = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  const pastaExtra = opt.folder ? ['--folder', String(opt.folder)] : [];
  const cmd = [node, script, ...extra, ...pastaExtra, 'backup-run'];
  const log = path.join(dataDir, 'backup.log');
  if (IS_LINUX) {
    const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
    const unit = path.join(dir, 'tele2drive-backup.service'), timer = path.join(dir, 'tele2drive-backup.timer');
    if (!instalar) {
      fs.rmSync(unit, { force: true }); fs.rmSync(timer, { force: true });
      console.log(`Removed ${unit} and ${timer}\nIf it was enabled, finish with:\n  systemctl --user disable --now tele2drive-backup.timer\n  systemctl --user daemon-reload`);
      return;
    }
    lerTrabalhos();
    const q = (x) => (/[\s"\\$]/.test(x) ? `"${x.replace(/(["\\$])/g, '\\$1')}"` : x);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(unit, `[Unit]\nDescription=Tele2Drive daily restic backup\n\n[Service]\nType=oneshot\nExecStart=${cmd.map(q).join(' ')}\nStandardOutput=append:${log}\nStandardError=append:${log}\n`);
    fs.writeFileSync(timer, `[Unit]\nDescription=Tele2Drive daily restic backup\n\n[Timer]\nOnCalendar=*-*-* ${quando}:00\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`);
    console.log(`Wrote ${unit}\nWrote ${timer}\nDaily at ${quando}. Turn it on with:\n  systemctl --user daemon-reload\n  systemctl --user enable --now tele2drive-backup.timer\nLog: ${log}`);
  } else if (IS_MAC) {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.dimzfrantic.tele2drive.backup.plist');
    if (!instalar) {
      console.log(`If it is loaded, first run:\n  launchctl unload ${plist}`);
      fs.rmSync(plist, { force: true });
      console.log(`Removed ${plist}`);
      return;
    }
    lerTrabalhos();
    const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    // launchd starts jobs with a bare PATH: keep the one in use now, so restic (Homebrew) is found
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.dimzfrantic.tele2drive.backup</string>
  <key>ProgramArguments</key><array>${cmd.map((a) => `<string>${x(a)}</string>`).join('')}</array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hh}</integer><key>Minute</key><integer>${mm}</integer></dict>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(process.env.PATH || '/usr/bin:/bin')}</string></dict>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict></plist>
`);
    console.log(`Wrote ${plist}\nDaily at ${quando} (if the Mac is asleep then, at the next wake). Turn it on with:\n  launchctl load ${plist}\nRun it once now:  launchctl start com.dimzfrantic.tele2drive.backup\nLog: ${log}\nmacOS: give Full Disk Access to ${node} (System Settings > Privacy & Security), or protected folders are skipped.`);
  } else morrer('On Windows use Task Scheduler to run:  node cli.js backup-run');
}

function cmdService() {
  const acao = pos[1];
  if (!['install', 'uninstall', 'install-backup', 'uninstall-backup'].includes(acao)) morrer('Usage: node cli.js service install|uninstall|install-backup|uninstall-backup');
  const node = process.execPath, script = path.resolve(__filename);
  const extra = opt.data ? ['--data', dataDir] : [];
  if (acao.endsWith('-backup')) return servicoBackup(acao === 'install-backup', node, script, extra);
  if (IS_LINUX) {
    const unit = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', 'tele2drive.service');
    if (acao === 'uninstall') {
      fs.rmSync(unit, { force: true });
      console.log(`Removed ${unit}\nIf it was enabled, finish with:\n  systemctl --user disable --now tele2drive.service\n  systemctl --user daemon-reload`);
      return;
    }
    const q = (x) => (/[\s"\\$]/.test(x) ? `"${x.replace(/(["\\$])/g, '\\$1')}"` : x);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, `[Unit]
Description=Tele2Drive (Telegram as a drive)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${[node, script, 'run', ...extra].map(q).join(' ')}
Restart=on-failure
RestartSec=15
TimeoutStopSec=30

[Install]
WantedBy=default.target
`);
    console.log(`Wrote ${unit}\nTurn it on with:\n  systemctl --user daemon-reload\n  systemctl --user enable --now tele2drive.service\nTo start at boot without logging in:\n  sudo loginctl enable-linger ${os.userInfo().username}\nLogs: journalctl --user -u tele2drive -f`);
  } else if (IS_MAC) {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.dimzfrantic.tele2drive.plist');
    if (acao === 'uninstall') {
      console.log(`If it is loaded, first run:\n  launchctl unload ${plist}`);
      fs.rmSync(plist, { force: true });
      console.log(`Removed ${plist}`);
      return;
    }
    const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.dimzfrantic.tele2drive</string>
  <key>ProgramArguments</key><array>${[node, script, 'run', ...extra].map((a) => `<string>${x(a)}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${x(path.join(dataDir, 'headless.out.log'))}</string>
  <key>StandardErrorPath</key><string>${x(path.join(dataDir, 'headless.out.log'))}</string>
</dict></plist>
`);
    console.log(`Wrote ${plist}\nTurn it on with:\n  launchctl load ${plist}`);
  } else morrer('On Windows use Task Scheduler to run:  node cli.js run');
}

(async () => {
  const cmd = pos[0];
  if (!cmd || cmd === 'help' || opt.help) { console.log(AJUDA); return; }
  const cmds = { key: cmdKey, login: cmdLogin, run: cmdRun, put: cmdPut, restic: cmdRestic, 'backup-run': cmdBackupRun, status: cmdStatus, speedtest: cmdSpeedtest, encrypt: cmdEncrypt, unlock: cmdUnlock, logout: cmdLogout, service: cmdService };
  if (!cmds[cmd]) morrer(`Unknown command "${cmd}".\n\n${AJUDA}`);
  await cmds[cmd]();
  if (cmd !== 'run') process.exit(0);
})().catch((e) => morrer('Error: ' + traduz(e)));
