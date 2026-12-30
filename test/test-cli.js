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

  // put: stdin straight to the drive, new top-level folder included
  const fluxo = require('crypto').randomBytes(3 * 1024 * 1024 + 7);
  let rp = spawnSync(process.execPath, [CLI, 'put', 'Fluxo/dump.bin', '--data', d3], { input: fluxo, encoding: 'buffer' });
  assert.strictEqual(rp.status, 0, String(rp.stderr) + String(rp.stdout));
  assert.ok(/\/Fluxo\/dump\.bin: 3145735 bytes/.test(String(rp.stdout)));
  let lido = null; // the mounted folder caches listings for 10 s
  for (let i = 0; i < 40 && !lido; i++) { lido = await fsp.readFile(path.join(mnt, 'Fluxo', 'dump.bin')).catch(() => null); if (!lido) await sleep(500); }
  assert.ok(lido && lido.equals(fluxo), 'what was piped in is what the drive holds');
  assert.strictEqual(fs.statSync(path.join(d3, 'server.json')).mode & 0o077, 0, 'the server token file is private');
  rp = spawnSync(process.execPath, [CLI, 'put', '/x.bin', '--data', d2], { input: 'x', encoding: 'utf8' });
  assert.strictEqual(rp.status, 1); assert.ok(/not running/.test(rp.stderr));
  console.log('OK: put streams standard input into the drive');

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

  // ---------- server only (no rclone, no FUSE): what a container needs
  {
    const d5 = path.join(base, 'd5');
    new ConfigStore(d5).save({ apiId: '1234567', apiHash: 'c'.repeat(32), session: 'SESSAO-FALSA' });
    let o5 = '';
    const q = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--no-mount', '--data', d5], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: '/nonexistent' } });
    q.stdout.on('data', (d) => { o5 += d; }); q.stderr.on('data', (d) => { o5 += d; });
    const f5 = new Promise((res) => q.on('exit', (code) => res(code)));
    for (let i = 0; i < 60 && !fs.existsSync(path.join(d5, 'server.json')) && q.exitCode === null; i++) await sleep(250);
    for (let i = 0; i < 40; i++) { try { s = JSON.parse(cli(d5, 'status', '--json').out); } catch { s = null; } if (s && s.status === 'conectado') break; await sleep(250); }
    assert.ok(s && s.running && s.status === 'conectado' && !s.mounted, 'server-only run:\n' + o5);
    const rp5 = spawnSync(process.execPath, [CLI, 'put', '/Remoto/a.bin', '--data', d5], { input: Buffer.alloc(700000, 3), encoding: 'buffer' });
    assert.strictEqual(rp5.status, 0, String(rp5.stderr));
    for (let i = 0; i < 20; i++) { s = JSON.parse(cli(d5, 'status', '--json').out); if (s.stats.files === 1) break; await sleep(250); }
    assert.strictEqual(s.stats.files, 1);
    const antes5 = JSON.parse(fs.readFileSync(path.join(d5, 'server.json'), 'utf8'));
    q.kill('SIGTERM'); assert.strictEqual(await f5, 0);
    console.log('OK: run --no-mount serves "put" without rclone or FUSE');
    // a restart keeps the port and the token: a client in the middle of a long job carries on
    const q2 = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--no-mount', '--data', d5], { stdio: 'ignore', env: { ...process.env, PATH: '/nonexistent' } });
    const f6 = new Promise((res) => q2.on('exit', (code) => res(code)));
    for (let i = 0; i < 60 && !fs.existsSync(path.join(d5, 'server.json')) && q2.exitCode === null; i++) await sleep(250);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d5, 'server.json'), 'utf8')), antes5, 'same port and token after a restart');
    assert.strictEqual(fs.statSync(path.join(d5, 'server-keep.json')).mode & 0o077, 0, 'kept port/token file is private');
    q2.kill('SIGTERM'); assert.strictEqual(await f6, 0);
    console.log('OK: the local server keeps its port and token across restarts');
  }

  // ---------- encryption password
  const cliFake = (dir, ...args) => { const r = spawnSync(process.execPath, ['-r', FAKE, CLI, ...args, '--data', dir], { encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
  const arqSenha = path.join(base, 'senha.txt'), arqNova = path.join(base, 'nova.txt');
  fs.writeFileSync(arqSenha, 'correct horse battery\n'); fs.writeFileSync(arqNova, 'another long password\n');
  r = cliFake(d3, 'encrypt', 'status');
  assert.ok(/Encryption is OFF/.test(r.out), r.out);
  r = cliFake(d3, 'encrypt', 'on', '--password-file', arqSenha);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/Encryption is ON/.test(r.out) && /cannot be recovered/.test(r.out));
  assert.deepStrictEqual(JSON.parse(cliFake(d3, 'encrypt', 'status', '--json').out), { ligado: true, existe: true, desbloqueada: true, precisaSenha: false, bloqueado: false });
  const cfgBruto = fs.readFileSync(path.join(d3, 'config.json'), 'utf8');
  assert.ok(!cfgBruto.includes('correct horse') && JSON.parse(cfgBruto).chaveCifraEnc.startsWith('l1:'), 'neither the password nor the key is stored in plain text');
  assert.ok(!fs.readFileSync(path.join(d3, 'indice.json'), 'utf8').includes('correct horse'));

  // files written now are stored encrypted, and read back in clear
  saida = '';
  const p2 = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--data', d3], { stdio: ['ignore', 'pipe', 'pipe'] });
  p2.stdout.on('data', (d) => { saida += d; }); p2.stderr.on('data', (d) => { saida += d; });
  const fim2 = new Promise((res) => p2.on('exit', (code) => res(code)));
  for (let i = 0; i < 120; i++) { try { s = JSON.parse(cli(d3, 'status', '--json').out); } catch { s = null; } if ((s && s.mounted) || p2.exitCode !== null) break; await sleep(500); }
  assert.ok(s && s.mounted, 'second run did not mount:\n' + saida);
  assert.strictEqual(s.cifra.ligado, true);
  await fsp.writeFile(path.join(mnt, 'segredo.txt'), 'top secret contents');
  assert.strictEqual(await fsp.readFile(path.join(mnt, 'segredo.txt'), 'utf8'), 'top secret contents');
  await fsp.writeFile(path.join(mnt, 'dump.bin'), 'x');
  r = cli(d3, 'encrypt', 'off');
  assert.strictEqual(r.code, 1, 'encryption cannot be changed under a running drive');
  for (let i = 0; i < 20 && !/encrypted\)/.test(saida); i++) await sleep(250);
  assert.ok(/segredo\.txt .*encrypted\)/.test(saida), 'the upload is reported as encrypted:\n' + saida);
  p2.kill('SIGTERM');
  assert.strictEqual(await fim2, 0);
  const nos = JSON.parse(fs.readFileSync(path.join(d3, 'indice.json'), 'utf8'));
  const txt = JSON.stringify(nos);
  assert.ok(/"cx":/.test(txt), 'encrypted parts carry their IV in the index');

  r = cliFake(d3, 'encrypt', 'change', '--password-file', arqNova, '--new-password-file', arqSenha);
  assert.strictEqual(r.code, 1); assert.ok(/Wrong encryption password/.test(r.out), r.out);
  r = cliFake(d3, 'encrypt', 'change', '--password-file', arqSenha, '--new-password-file', arqNova);
  assert.strictEqual(r.code, 0, r.out);
  r = cliFake(d3, 'encrypt', 'off');
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(JSON.parse(cliFake(d3, 'encrypt', 'status', '--json').out).ligado, false);
  // "another computer": the key is gone locally, the vault is in the index -> unlock with the NEW password
  const st3 = new ConfigStore(d3); const c3 = st3.load(); c3.chaveCifra = ''; c3.cifrar = false; st3.save(c3);
  assert.strictEqual(JSON.parse(cliFake(d3, 'encrypt', 'status', '--json').out).precisaSenha, true);
  r = cliFake(d3, 'unlock', '--password-file', arqSenha);
  assert.ok(r.code !== 0 && /Wrong encryption password/.test(r.out), r.out);
  r = cliFake(d3, 'unlock', '--password-file', arqNova);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(JSON.parse(cliFake(d3, 'encrypt', 'status', '--json').out).desbloqueada, true);
  console.log('OK: encryption password (on, status, encrypted upload, change, off, unlock elsewhere)');

  r = cliFake(d3, 'speedtest', '--size', '3');
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/Upload:   3 MB in .* MB\/s/.test(r.out) && /Download: 3 MB in/.test(r.out), r.out);
  console.log('OK: speedtest sends, reads back and cleans up');

  // ---------- the switch belongs to the account: another computer must not upload in clear
  r = cliFake(d3, 'encrypt', 'on');                      // key already unlocked here: no password asked
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d3, 'indice.json'), 'utf8')).meta.cifra.ativa, true, 'the switch is saved in the index');
  const st4 = new ConfigStore(d3); const c4 = st4.load(); c4.chaveCifra = ''; c4.cifrar = false; st4.save(c4); // = a computer that never saw the password
  assert.deepStrictEqual(JSON.parse(cliFake(d3, 'encrypt', 'status', '--json').out), { ligado: false, existe: true, desbloqueada: false, precisaSenha: true, bloqueado: true });
  const rodar = async () => {
    saida = '';
    const q = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--data', d3], { stdio: ['ignore', 'pipe', 'pipe'] });
    q.stdout.on('data', (d) => { saida += d; }); q.stderr.on('data', (d) => { saida += d; });
    const f = new Promise((res) => q.on('exit', (code) => res(code)));
    for (let i = 0; i < 120; i++) { try { s = JSON.parse(cli(d3, 'status', '--json').out); } catch { s = null; } if ((s && s.mounted) || q.exitCode !== null) break; await sleep(500); }
    assert.ok(s && s.mounted, 'run did not mount:\n' + saida);
    return { q, f };
  };
  let x = await rodar();
  await fsp.writeFile(path.join(mnt, 'em-claro.txt'), 'must not leave this computer unencrypted').catch(() => {});
  for (let i = 0; i < 40 && !/Upload refused/.test(saida); i++) await sleep(250);
  assert.ok(/Upload refused: \/em-claro\.txt/.test(saida), 'locked computer must refuse the upload:\n' + saida);
  assert.ok(!/Sent to Telegram: \/em-claro/.test(saida));
  assert.ok(/ON but locked here/.test(cli(d3, 'status').out));
  x.q.kill('SIGTERM'); assert.strictEqual(await x.f, 0);
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(d3, 'indice.json'), 'utf8')).nodes).includes('em-claro'), 'nothing was stored');
  r = cliFake(d3, 'unlock', '--password-file', arqNova);
  assert.strictEqual(r.code, 0, r.out); assert.ok(/New uploads from here are encrypted/.test(r.out), r.out);
  x = await rodar();                                      // no "encrypt on" on this computer: the account setting is enough
  await fsp.writeFile(path.join(mnt, 'agora-sim.txt'), 'encrypted by account policy');
  for (let i = 0; i < 40 && !/agora-sim\.txt .*encrypted\)/.test(saida); i++) await sleep(250);
  assert.ok(/agora-sim\.txt .*encrypted\)/.test(saida), saida);
  x.q.kill('SIGTERM'); assert.strictEqual(await x.f, 0);
  console.log('OK: encryption is an account setting (locked computers cannot upload in clear; unlocked ones encrypt)');

  // an upload that makes no progress at all: the drive leaves with an error, so the service manager restarts it
  {
    let saida2 = '';
    const q = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--no-mount', '--data', d3], { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { FAKE_HANG: 'travado', TELE2DRIVE_STALL_MS: '3000' }) });
    q.stdout.on('data', (d) => { saida2 += d; }); q.stderr.on('data', (d) => { saida2 += d; });
    const f = new Promise((res) => q.on('exit', (code) => res(code)));
    for (let i = 0; i < 80 && !fs.existsSync(path.join(d3, 'server.json')); i++) await sleep(250);
    const up = spawn(process.execPath, [CLI, 'put', 'Fluxo/travado.bin', '--data', d3], { stdio: ['pipe', 'ignore', 'ignore'] });
    up.stdin.end(Buffer.alloc(5000, 7));
    const code = await Promise.race([f, sleep(30000).then(() => 'still running')]);
    try { up.kill(); q.kill('SIGKILL'); } catch {}
    assert.strictEqual(code, 1, 'a stalled upload must end the drive with an error:\n' + saida2);
    assert.ok(/no progress for/.test(saida2), saida2);
    console.log('OK: a stalled upload restarts the drive');
  }

  // Telegram stops answering without an error: the drive leaves with an error too
  {
    let saida3 = '';
    const q = spawn(process.execPath, ['-r', FAKE, CLI, 'run', '--no-mount', '--data', d3], { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { FAKE_SILENT: '1', TELE2DRIVE_PULSE_MS: '1000' }) });
    q.stdout.on('data', (d) => { saida3 += d; }); q.stderr.on('data', (d) => { saida3 += d; });
    const code = await Promise.race([new Promise((res) => q.on('exit', (c) => res(c))), sleep(40000).then(() => 'still running')]);
    try { q.kill('SIGKILL'); } catch {}
    assert.strictEqual(code, 1, 'a silent Telegram must end the drive with an error:\n' + saida3);
    assert.ok(/has not answered/.test(saida3), saida3);
    console.log('OK: a silent connection restarts the drive');
  }

  fs.rmSync(base, { recursive: true, force: true });
  console.log('\nALL TESTS PASSED');
})().then(() => process.exit(0), (e) => { console.error('FAILED:', e); process.exit(1); });
