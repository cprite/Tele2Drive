'use strict';
// Headless mode (cli.js): config file compatible with the desktop app, command guards, and a real
// "run" (server + mount + status + clean stop) against an in-memory Telegram.
// Usage: node test/test-cli.js
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { ConfigStore } = require('../src/config-store');
const { infoMontagem, IS_WIN } = require('../src/mount');

const CLI = path.join(__dirname, '..', 'cli.js');
const FAKE = path.join(__dirname, 'fake-telegram-preload.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (dir, ...args) => { const r = spawnSync(process.execPath, [CLI, ...args, '--data', dir], { encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tele2drive-cli-'));

  // ---------- config store
  const d1 = path.join(base, 'd1');
  const st = new ConfigStore(d1);
  st.save({ apiId: '1234567', apiHash: 'a'.repeat(32), session: 'SEGREDO', letter: 'T' });
  const bruto = fs.readFileSync(path.join(d1, 'config.json'), 'utf8');
  assert.ok(!bruto.includes('SEGREDO') && !bruto.includes('a'.repeat(32)), 'secrets are never written in plain text');
  assert.ok(JSON.parse(bruto).sessionEnc.startsWith('l1:'));
  assert.deepStrictEqual(new ConfigStore(d1).load(), { apiId: '1234567', apiHash: 'a'.repeat(32), session: 'SEGREDO', letter: 'T' });
  if (!IS_WIN) assert.strictEqual(fs.statSync(path.join(d1, 'config.json')).mode & 0o077, 0, 'config.json is private to the user');
  // a value the desktop app stored in the system keyring: unreadable here, but must survive a save
  const j = JSON.parse(bruto); j.sessionEnc = 'djEwQUJDREVGR0g=';
  fs.writeFileSync(path.join(d1, 'config.json'), JSON.stringify(j));
  const st2 = new ConfigStore(d1); const c2 = st2.load();
  assert.strictEqual(c2.session, '');
  assert.deepStrictEqual(Object.keys(st2.ilegiveis), ['session']);
  st2.save({ ...c2, letter: 'U' });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d1, 'config.json'), 'utf8')).sessionEnc, 'djEwQUJDREVGR0g=', 'keyring value kept as it was');
  console.log('OK: config file (encrypted secrets, private, keyring values preserved)');

  // ---------- guards
  const d2 = path.join(base, 'd2');
  let r = cli(d2, 'status');
  assert.strictEqual(r.code, 3); assert.ok(/Not running/.test(r.out));
  r = cli(d2, 'run');
  assert.strictEqual(r.code, 1); assert.ok(/No Telegram app key/.test(r.out));
  r = cli(d2, 'key', '12', 'nope', '--no-check');
  assert.strictEqual(r.code, 1);
  r = cli(d2, 'key', '1234567', 'b'.repeat(32), '--no-check');
  assert.strictEqual(r.code, 0, r.out);
  r = cli(d2, 'run');
  assert.strictEqual(r.code, 1); assert.ok(/Not signed in/.test(r.out));
  r = cli(d2, 'status', '--json');
  assert.deepStrictEqual({ ...JSON.parse(r.out), mountPoint: 0, dataDir: 0 }, { running: false, signedIn: false, appKey: true, mountPoint: 0, dataDir: 0 });
  r = cli(d2, 'nonsense');
  assert.strictEqual(r.code, 1);
  console.log('OK: commands refuse to run without key/login and explain the next step');

  if (IS_WIN) { console.log('(Windows: the real "run" part is skipped)'); console.log('\nALL TESTS PASSED'); return; }

  // ---------- real run
  const d3 = path.join(base, 'd3'), mnt = path.join(base, 'unidade');
  new ConfigStore(d3).save({ apiId: '1234567', apiHash: 'c'.repeat(32), session: 'SESSAO-FALSA' });
  let saida = '';
  const p = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--data', d3, '--mount-point', mnt], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => { saida += d; }); p.stderr.on('data', (d) => { saida += d; });
  const fim = new Promise((res) => p.on('exit', (code, sig) => res({ code, sig })));
  let s = null;
  for (let i = 0; i < 120; i++) {
    r = cli(d3, 'status', '--json');
    try { s = JSON.parse(r.out); } catch { s = null; }
    if (s && s.running && s.mounted) break;
    if (p.exitCode !== null) break;
    await sleep(500);
  }
  assert.ok(s && s.running && s.mounted, 'run did not mount:\n' + saida);
  assert.strictEqual(s.mounted.path, mnt);
  assert.strictEqual(s.status, 'montado');
  assert.strictEqual(s.user.name, 'Fake User');
  assert.ok(await infoMontagem(mnt));
  r = cli(d3, 'status');
  assert.ok(/Running \(pid \d+\) — mounted/.test(r.out) && r.out.includes(mnt), r.out);
  console.log('OK: run signs in with the saved login, mounts and reports status');

  await fsp.mkdir(path.join(mnt, 'Pasta'));
  await fsp.writeFile(path.join(mnt, 'Pasta', 'oi.txt'), 'headless');
  assert.strictEqual(await fsp.readFile(path.join(mnt, 'Pasta', 'oi.txt'), 'utf8'), 'headless');
  for (let i = 0; i < 20; i++) { s = JSON.parse(cli(d3, 'status', '--json').out); if (s.stats.files === 1) break; await sleep(500); }
  assert.strictEqual(s.stats.files, 1);
  console.log('OK: files written to the mounted folder are stored');

  r = cli(d3, 'run');
  assert.strictEqual(r.code, 1); assert.ok(/is running \(pid/.test(r.out), 'second run on the same data folder is refused');
  r = cli(d3, 'logout');
  assert.strictEqual(r.code, 1, 'logout refused while running');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d3, 'config.json'), 'utf8')).mountPoint, mnt, '--mount-point is remembered');
  console.log('OK: one instance per data folder; options are remembered');

  p.kill('SIGTERM');
  const f = await fim;
  assert.strictEqual(f.code, 0, 'clean exit on SIGTERM:\n' + saida);
  assert.strictEqual(await infoMontagem(mnt), null, 'unmounted on exit');
  assert.ok(!fs.existsSync(path.join(d3, 'headless.pid')) && !fs.existsSync(path.join(d3, 'status.json')));
  assert.strictEqual(cli(d3, 'status').code, 3);
  console.log('OK: SIGTERM unmounts and exits cleanly');

  fs.rmSync(base, { recursive: true, force: true });
  console.log('\nALL TESTS PASSED');
})().then(() => process.exit(0), (e) => { console.error('FAILED:', e); process.exit(1); });
