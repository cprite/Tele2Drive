'use strict';
// Mounts the local WebDAV server as a drive.
//  Windows: rclone + WinFsp -> drive letter (fallback: native WebDAV client, `net use`, 50 MB per file).
//  Linux:   rclone + FUSE (fusermount3) -> a folder, by default ~/Tele2Drive.
//  macOS:   rclone + macFUSE or FUSE-T -> a folder; with neither installed, `rclone nfsmount`
//           (rclone serves NFS on localhost and macOS mounts it: no kernel extension needed).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

function winfspInstalled() {
  if (!IS_WIN) return false;
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// GUI apps on macOS (and some Linux desktops) start with a minimal PATH: look in the usual places too.
const DIRS_EXTRAS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/snap/bin', '/opt/local/bin', path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), 'bin')];
function acharNoPath(nome) {
  const dirs = [...String(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...(IS_WIN ? [] : DIRS_EXTRAS)];
  for (const d of dirs) {
    const p = path.join(d, nome);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

/**
 * Where rclone is. The bundled copy wins; on Linux/macOS a system-wide rclone (apt, brew, ...) also works.
 *  packaged:  <vendorDir>/rclone[.exe]
 *  dev tree:  <vendorDir>/rclone.exe (Windows) or <vendorDir>/<linux|mac>-<arch>/rclone (npm run fetch-rclone)
 */
function localizarRclone(vendorDir) {
  if (IS_WIN) return path.join(vendorDir, 'rclone.exe');
  const so = IS_MAC ? 'mac' : 'linux';
  const candidatos = [path.join(vendorDir, 'rclone'), path.join(vendorDir, `${so}-${process.arch}`, 'rclone')];
  for (const p of candidatos) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {} }
  return acharNoPath('rclone') || candidatos[0];
}

/**
 * Is the piece that turns rclone into a real drive present?
 *  { ok, tipo: 'winfsp'|'fuse'|'macfuse'|'fuse-t'|'nfs'|null, dica }
 */
function fuseStatus() {
  if (IS_WIN) return winfspInstalled() ? { ok: true, tipo: 'winfsp', dica: '' } : { ok: false, tipo: null, dica: 'WinFsp is missing.' };
  if (IS_MAC) {
    if (fs.existsSync('/Library/Filesystems/macfuse.fs')) return { ok: true, tipo: 'macfuse', dica: '' };
    if (fs.existsSync('/Library/Application Support/fuse-t') || fs.existsSync('/usr/local/lib/libfuse-t.dylib')) return { ok: true, tipo: 'fuse-t', dica: '' };
    return { ok: true, tipo: 'nfs', dica: '' }; // rclone nfsmount: nothing to install
  }
  const fm = acharNoPath('fusermount3') || acharNoPath('fusermount');
  if (fm && fs.existsSync('/dev/fuse')) return { ok: true, tipo: 'fuse', dica: '', fusermount: fm };
  return { ok: false, tipo: null, dica: 'FUSE is missing, so the drive cannot be mounted. Install it and try again:  sudo apt install fuse3  (Debian/Ubuntu)  ·  sudo dnf install fuse3  (Fedora)  ·  sudo pacman -S fuse3  (Arch)' };
}

const pontoPadrao = () => path.join(os.homedir(), 'Tele2Drive');

function expandir(p) {
  p = String(p || '').trim();
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

const execP = (cmd, args, ms = 15000) => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: ms }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));

/** Mount table, read WITHOUT touching the mounted folders (this process serves them: a stat could deadlock). */
async function tabelaDeMontagens() {
  if (IS_LINUX) {
    const des = (x) => x.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    const txt = await fs.promises.readFile('/proc/self/mounts', 'utf8').catch(() => '');
    return txt.split('\n').map((l) => l.split(' ')).filter((c) => c.length >= 3).map((c) => ({ origem: des(c[0]), ponto: des(c[1]), tipo: c[2] }));
  }
  if (IS_MAC) {
    const r = await execP('/sbin/mount', []);
    return r.out.split('\n').map((l) => /^(.*) on (\/.*) \(([^,)]+)/.exec(l)).filter(Boolean).map((m) => ({ origem: m[1], ponto: m[2], tipo: m[3] }));
  }
  return [];
}

/** Real path of a (maybe mounted) folder, resolving only its parent (never the folder itself). */
async function caminhoReal(dir) {
  try { return path.join(await fs.promises.realpath(path.dirname(dir)), path.basename(dir)); } catch { return dir; }
}

async function infoMontagem(dir) {
  const real = await caminhoReal(dir);
  const t = await tabelaDeMontagens();
  return t.reverse().find((m) => m.ponto === real || m.ponto === dir) || null;
}

const DEVNAME = 'Tele2Drive';
/** Does this mount-table entry look like one of ours (left behind by a crash, for example)? */
const eNossa = (m) => m.origem === DEVNAME || m.tipo === 'fuse.rclone' || (/^nfs/.test(m.tipo) && /^(localhost|127\.0\.0\.1):/.test(m.origem));

async function desmontarForcado(dir) {
  if (IS_LINUX) {
    const fm = acharNoPath('fusermount3') || acharNoPath('fusermount');
    if (fm) await execP(fm, ['-uz', dir]);
    if (await infoMontagem(dir)) await execP('umount', ['-l', dir]);
  } else if (IS_MAC) {
    await execP('/sbin/umount', ['-f', dir]);
    if (await infoMontagem(dir)) await execP('/usr/sbin/diskutil', ['unmount', 'force', dir]);
  }
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
  fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
  if (!IS_WIN) return []; // no drive letters outside Windows: the drive is a folder
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * O rclone cria uma pasta de cache por montagem (o endereço muda a cada vez), e as antigas nunca eram
 * reaproveitadas: em versões anteriores isso enchia o disco C:. Apaga as pastas antigas que não têm
 * nenhum envio pendente ("Dirty"). Devolve {apagados, bytes, mantidas}.
 */
async function limparCacheAntigo(cacheDir, manter) {
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), dados = path.join(cacheDir, 'vfs');
  let pastas = [];
  try { pastas = await fsp.readdir(dados); } catch { return r; }
  const tamanho = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const temPendente = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of pastas) {
    if (manter && p === manter) continue;
    if (await temPendente(path.join(meta, p))) { r.mantidas++; continue; }
    r.bytes += await tamanho(path.join(dados, p));
    await fsp.rm(path.join(dados, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.apagados++;
  }
  return r;
}

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null; // Windows: 'T' · Linux/macOS: the mounted folder (truthy = mounted)
    this.root = null;   // what to open in the file manager: 'T:\\' or '/home/me/Tele2Drive'
    this.via = null;    // 'winfsp' | 'fuse' | 'macfuse' | 'fuse-t' | 'nfs' | 'netuse'
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount(o) {
    if (!IS_WIN) return this._mountPosix(o);
    let { letter, port, token, label, cacheSizeGB, comCache } = o;
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`Drive ${letter}: is already in use. Pick another one.`);
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, port, token, label, cacheSizeGB, comCache });
    if (!winfspInstalled()) this.log('WinFsp not found — using the native Windows mode (50 MB limit per file).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    // rclone buffers uploads in a temp folder. Without --temp-dir it uses the Windows temp
    // folder on C:, which can hold gigabytes during large copies. Keep it next to the cache.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = ['mount', ':webdav:', `${letter}:`, ...this._argsComuns({ port, token, label, cacheSizeGB, comCache, tmpRclone }), '-o', 'FileSystemName=Tele2Drive'];
    this.log('Mounting with rclone at', `${letter}:`, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone },
    });
    this.proc = proc;
    let lastErr = '';
    // avisos normais do modo direto (o Windows tenta reservar o tamanho do arquivo antes de copiar)
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; this.root = null; this.via = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await driveExists(letter)) { this.mode = 'rclone'; this.letter = letter; this.root = `${letter}:\\`; this.via = 'winfsp'; return { mode: 'rclone', letter, path: this.root, rotulo: `${letter}:` }; }
      await sleep(500);
    }
    this.unmount();
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async _mountNetUse({ letter, port }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Native mode failed (net use): ' + r.out.trim() + '\nInstall WinFsp (winfsp.dev) for full mode.');
    this.mode = 'netuse'; this.letter = letter; this.root = `${letter}:\\`; this.via = 'netuse';
    return { mode: 'netuse', letter, path: this.root, rotulo: `${letter}:` };
  }

  async unmount() {
    if (!IS_WIN) return this._unmountPosix();
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch {}
      // garante que o processo saiu (o WinFsp desmonta junto)
      await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    }
    this.mode = null; this.letter = null; this.root = null; this.via = null;
  }

  /** rclone flags shared by every platform. */
  _argsComuns({ port, token, label, cacheSizeGB, comCache, tmpRclone }) {
    return [
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      // Default: direct upload (cache off). The copy goes straight to Telegram, nothing is written to the
      // local disk. "With cache" (option) keeps copies on disk and allows editing files on the drive.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // icons/thumbnails read little: do not pull 16 MB ahead of each file
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
  }

  // ------------------------------------------------------------------ Linux / macOS

  /** Makes sure the folder exists, is empty and is not somebody else's mount. Returns extra rclone flags. */
  async _prepararPonto(dir) {
    let m = await infoMontagem(dir);
    if (m && eNossa(m)) {
      this.log('Found a stale Tele2Drive mount at', dir, '(left by a previous run): cleaning it up.');
      await desmontarForcado(dir);
      await sleep(500);
      m = await infoMontagem(dir);
    }
    if (m) throw new Error(`${dir} is already a mount point (${m.tipo}). Pick another folder.`);
    await fs.promises.mkdir(dir, { recursive: true });
    const itens = await fs.promises.readdir(dir);
    if (itens.some((n) => n !== '.DS_Store')) throw new Error(`The folder ${dir} is not empty. The drive needs an empty folder: pick another one.`);
    // While nothing is mounted the folder is read-only: a copy made "into the drive" at that moment fails
    // loudly instead of landing on the local disk (and then blocking the next mount).
    await this._trancar(dir);
    return itens.length ? ['--allow-non-empty'] : []; // only Finder's .DS_Store in there
  }

  /** Unmounted folder -> read-only (fusermount needs it writable, so _tentarPosix opens it just before mounting). */
  async _trancar(dir) {
    if (!dir || await infoMontagem(dir)) return; // never chmod the mounted drive itself
    await fs.promises.chmod(dir, 0o555).catch(() => {});
  }

  async _mountPosix({ letter, port, token, label, cacheSizeGB, comCache }) {
    const dir = expandir(letter || pontoPadrao());
    if (this.proc) throw new Error('The drive is already mounted.');
    if (!this.hasRclone()) throw new Error(IS_MAC
      ? 'rclone was not found. Install it (brew install rclone, or the download at rclone.org) and try again.'
      : 'rclone was not found. Install it (sudo apt install rclone, or the download at rclone.org) and try again.');
    const f = fuseStatus();
    if (!f.ok) throw new Error(f.dica);
    const extras = await this._prepararPonto(dir);
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });

    // macOS: try FUSE first when macFUSE/FUSE-T is there; fall back to NFS (also covers rclone builds
    // without `mount`, such as Homebrew's). Linux: FUSE only (an NFS mount would need root).
    const tentativas = IS_MAC ? (f.tipo === 'nfs' ? ['nfs'] : [f.tipo, 'nfs']) : ['fuse'];
    let ultimoErro = null;
    for (const via of tentativas) {
      try { return await this._tentarPosix({ via, dir, extras, port, token, label, cacheSizeGB, comCache, tmpRclone }); }
      catch (e) { ultimoErro = e; if (tentativas.length > 1 && via !== 'nfs') this.log(`Mounting with ${via} failed (${e.message}). Trying the built-in NFS mode...`); }
    }
    throw ultimoErro;
  }

  async _tentarPosix({ via, dir, extras, port, token, label, cacheSizeGB, comCache, tmpRclone }) {
    const nfs = via === 'nfs';
    // The macOS NFS client writes blocks out of order, which only works with rclone's disk cache.
    const cache = comCache || nfs;
    if (nfs && !comCache) this.log('NFS mode needs the disk cache: using it for this mount (install macFUSE or FUSE-T for direct upload).');
    const args = [
      nfs ? 'nfsmount' : 'mount', ':webdav:', dir,
      ...this._argsComuns({ port, token, label, cacheSizeGB, comCache: cache, tmpRclone }),
      ...(nfs ? [] : [`--devname=${DEVNAME}`]),
      ...extras,
    ];
    await fs.promises.chmod(dir, 0o755).catch(() => {});
    this.log('Mounting with rclone at', dir, `(${via}${cache ? ', with disk cache' : ', direct upload, no disk cache'})`);
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpRclone, PATH: [process.env.PATH, ...DIRS_EXTRAS].filter(Boolean).join(path.delimiter) },
    });
    this.proc = proc;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common|--vfs-cache-mode writes or full is recommended|failing create to indicate lack of support for 'exclusive' mode/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false, falhaAoIniciar = null;
    proc.on('error', (e) => { falhaAoIniciar = e; exited = true; if (this.proc === proc) this.proc = null; });
    proc.on('exit', (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc === proc) {
        const estavaMontado = !!this.letter;
        this.proc = null; this.mode = null; this.letter = null; this.root = null; this.via = null;
        if (estavaMontado) { desmontarForcado(dir).catch(() => {}).then(() => this._trancar(dir)); if (this.onUnexpectedExit) this.onUnexpectedExit(code); }
      }
    });
    for (let i = 0; i < 60; i++) {
      if (exited) { await this._trancar(dir); throw new Error('rclone could not mount: ' + (falhaAoIniciar ? falhaAoIniciar.message : lastErr)); }
      if (await infoMontagem(dir)) {
        this.mode = 'rclone'; this.letter = dir; this.root = dir; this.via = via;
        return { mode: 'rclone', letter: dir, path: dir, rotulo: dir, via };
      }
      await sleep(500);
    }
    await this._unmountPosix();
    await this._trancar(dir);
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  async _unmountPosix() {
    const dir = this.letter, p = this.proc;
    this.proc = null; this.mode = null; this.letter = null; this.root = null; this.via = null;
    if (p) {
      // SIGTERM makes rclone unmount by itself and flush what it can
      const saiu = new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) r(); else p.once('exit', r); });
      try { p.kill('SIGTERM'); } catch {}
      await Promise.race([saiu, sleep(8000)]);
      if (p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch {} await Promise.race([saiu, sleep(2000)]); }
    }
    // a file still open in some program keeps the mount busy: detach it anyway, or the folder stays broken
    if (dir && await infoMontagem(dir)) await desmontarForcado(dir);
    await this._trancar(dir);
  }
}

module.exports = { Mounter, winfspInstalled, freeLetters, driveExists, limparCacheAntigo, localizarRclone, fuseStatus, pontoPadrao, expandir, infoMontagem, IS_WIN, IS_MAC, IS_LINUX };
