'use strict';
// Linux/macOS pieces, WITHOUT Telegram:
//  1) macOS junk files (.DS_Store, ._name) stay in memory and never reach the storage (runs everywhere);
//  2) real mount: refuses a non-empty folder, recovers a stale mount left by a crash (Linux/macOS only).
// Usage: node test/test-posix.js
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const assert = require('assert');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Mounter, localizarRclone, infoMontagem, fuseStatus, expandir, IS_WIN } = require('../src/mount');

class FakeStorage {
  constructor() { this.n = 1; this.dados = new Map(); this.uploads = 0; }
  novoEnvio() { const ch = []; return { escrever: async (b) => { ch.push(Buffer.from(b)); }, concluir: async () => { const id = this.n++; const d = Buffer.concat(ch); this.dados.set(id, d); this.uploads++; return { msgId: id, size: d.length }; }, cancelar() {} }; }
  async deleteMessages(ids) { for (const id of ids) this.dados.delete(id); }
  async *readRange(pt, s, e) { const id = typeof pt === 'object' ? pt.msgId : pt; yield this.dados.get(id).subarray(s, e + 1); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tele2drive-posix-'));
  const index = new IndexStore(path.join(base, 'indice.json'));
  const storage = new FakeStorage();
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, token, log: () => {}, lixoApple: true });
  const port = await server.listen(0);
  const H = { Authorization: `Bearer ${token}` };
  const u = (p) => `http://127.0.0.1:${port}${p}`;

  // ---------- 1) junk
  let r = await fetch(u('/Docs'), { method: 'MKCOL', headers: H });
  assert.strictEqual(r.status, 201);
  r = await fetch(u('/Docs/.DS_Store'), { method: 'PUT', headers: H, body: Buffer.from('finder-data') });
  assert.strictEqual(r.status, 201);
  r = await fetch(u('/Docs/._foto.jpg'), { method: 'PUT', headers: H, body: Buffer.alloc(4096, 7) });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(storage.uploads, 0, 'junk must not be uploaded');
  assert.ok(!index.get('/Docs/.DS_Store') && !index.get('/Docs/._foto.jpg'), 'junk must not be in the index');
  r = await fetch(u('/Docs/.DS_Store'), { method: 'PROPFIND', headers: { ...H, Depth: '0' } });
  assert.strictEqual(r.status, 207);
  assert.ok((await r.text()).includes('<D:getcontentlength>11</D:getcontentlength>'));
  r = await fetch(u('/Docs/.DS_Store'), { headers: H });
  assert.strictEqual(await r.text(), 'finder-data');
  r = await fetch(u('/Docs/._foto.jpg'), { headers: { ...H, Range: 'bytes=10-19' } });
  assert.strictEqual(r.status, 206);
  assert.strictEqual((await r.arrayBuffer()).byteLength, 10);
  r = await fetch(u('/Docs/'), { method: 'PROPFIND', headers: { ...H, Depth: '1' } });
  assert.ok((await r.text()).includes('.DS_Store'), 'junk is listed so the client finds what it wrote');
  r = await fetch(u('/Docs/._foto.jpg'), { method: 'MOVE', headers: { ...H, Destination: u('/Docs/._outra.jpg') } });
  assert.strictEqual(r.status, 201);
  r = await fetch(u('/Docs/._foto.jpg'), { headers: H });
  assert.strictEqual(r.status, 404);
  r = await fetch(u('/.Trashes'), { method: 'MKCOL', headers: H });
  assert.strictEqual(r.status, 403);
  r = await fetch(u('/Docs/.DS_Store'), { method: 'DELETE', headers: H });
  assert.strictEqual(r.status, 204);
  r = await fetch(u('/Docs/.DS_Store'), { headers: H });
  assert.strictEqual(r.status, 404);
  // a normal dot-file is a normal file
  r = await fetch(u('/Docs/.gitignore'), { method: 'PUT', headers: H, body: 'node_modules' });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(storage.uploads, 1);
  assert.ok(index.get('/Docs/.gitignore'));
  // and with the option off (Windows/Linux default) nothing changes
  const s2 = new DriveServer({ index, storage, token, log: () => {}, lixoApple: false });
  const port2 = await s2.listen(0);
  r = await fetch(`http://127.0.0.1:${port2}/Docs/.DS_Store`, { method: 'PUT', headers: H, body: 'x' });
  assert.strictEqual(r.status, 201);
  assert.ok(index.get('/Docs/.DS_Store'), 'with the option off the file is stored like any other');
  await s2.close();
  console.log('OK: macOS junk files stay in memory');

  assert.strictEqual(expandir('~/x'), path.join(os.homedir(), 'x'));

  // ---------- 2) real mount
  if (IS_WIN) { console.log('(Windows: mount part skipped, see test-drive.js)'); await server.close(); console.log('\nALL TESTS PASSED'); process.exit(0); }
  const f = fuseStatus();
  assert.ok(f.ok, f.dica);
  const rclonePath = localizarRclone(path.join(__dirname, '..', 'vendor'));
  const novo = () => new Mounter({ rclonePath, cacheDir: path.join(base, 'cache'), log: (...a) => console.log('  ', ...a) });
  const opts = { port, token, label: 'Teste', cacheSizeGB: 1 };

  const cheia = path.join(base, 'cheia');
  fs.mkdirSync(cheia); fs.writeFileSync(path.join(cheia, 'meu-arquivo.txt'), 'x');
  await assert.rejects(novo().mount({ letter: cheia, ...opts }), /not empty/);
  assert.strictEqual(await infoMontagem(cheia), null);
  console.log('OK: refuses a folder with files in it');

  const dir = path.join(base, 'unidade');
  const m1 = novo();
  let avisou = false;
  m1.onUnexpectedExit = () => { avisou = true; };
  await m1.mount({ letter: dir, ...opts });
  assert.ok((await fsp.readdir(dir)).includes('Docs'));
  // simulate a crash: rclone dies without unmounting
  process.kill(m1.proc.pid, 'SIGKILL');
  for (let i = 0; i < 20 && !avisou; i++) await sleep(250);
  assert.ok(avisou, 'the app must be told that the drive went away');
  assert.strictEqual(m1.letter, null);
  for (let i = 0; i < 20 && await infoMontagem(dir); i++) await sleep(250);
  assert.strictEqual(await infoMontagem(dir), null, 'dead mount must be detached');
  console.log('OK: rclone dying is noticed and the folder is released');

  // a mount left behind by ANOTHER run (this one does not know about it): the next mount cleans it up
  const orfao = novo();
  await orfao.mount({ letter: dir, ...opts });
  const pidOrfao = orfao.proc.pid;
  orfao.proc.removeAllListeners('exit'); orfao.proc = null; orfao.letter = null;
  const m2 = novo();
  const r2 = await m2.mount({ letter: dir, ...opts });
  assert.strictEqual(r2.path, dir);
  assert.ok((await fsp.readdir(dir)).includes('Docs'));
  await fsp.writeFile(path.join(dir, 'Docs', 'novo.txt'), 'oi');
  for (let i = 0; i < 40 && !index.get('/Docs/novo.txt'); i++) await sleep(250);
  assert.ok(index.get('/Docs/novo.txt'));
  await m2.unmount();
  assert.strictEqual(await infoMontagem(dir), null);
  try { process.kill(pidOrfao, 'SIGKILL'); } catch {}
  await assert.rejects(fsp.writeFile(path.join(dir, 'fora.txt'), 'x'), /EACCES|EPERM/, 'unmounted folder must refuse writes');
  await m2.mount({ letter: dir, ...opts }); // and it still mounts again afterwards
  await fsp.writeFile(path.join(dir, 'Docs', 'de-novo.txt'), 'oi');
  await m2.unmount();
  console.log('OK: stale mount from a previous run is replaced');
  console.log('OK: the folder is read-only while nothing is mounted');

  await server.close();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('\nALL TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
