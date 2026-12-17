'use strict';
// Downloads the official rclone binary into vendor/, where the app and electron-builder look for it:
//   Windows       vendor/rclone.exe
//   Linux/macOS   vendor/<linux|mac>-<x64|arm64>/rclone
// Usage: node build/fetch-rclone.js [--platform=linux|darwin|win32] [--arch=x64|arm64] [--version=v1.70.0]
// The zip is checked against the SHA256SUMS file published next to it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const plat = arg('platform', process.platform);
const arch = arg('arch', process.arch);
const SO = { linux: 'linux', darwin: 'osx', win32: 'windows' }[plat];
const ARQ = { x64: 'amd64', arm64: 'arm64', arm: 'arm-v7', ia32: '386' }[arch];
if (!SO || !ARQ) { console.error(`Unsupported target: ${plat}/${arch}`); process.exit(1); }

const BASE = 'https://downloads.rclone.org';
const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };

function extrair(zip, dir) {
  const tentativas = [['unzip', ['-o', '-q', zip, '-d', dir]], ['tar', ['-xf', zip, '-C', dir]], ['python3', ['-m', 'zipfile', '-e', zip, dir]]];
  for (const [cmd, args] of tentativas) { try { execFileSync(cmd, args, { stdio: 'ignore' }); return; } catch {} }
  throw new Error('Could not unpack the zip: install unzip (or tar/python3).');
}

(async () => {
  let versao = arg('version', '');
  if (!versao) versao = (await get(`${BASE}/version.txt`)).toString().trim().replace(/^rclone\s+/, '');
  if (!/^v\d+\.\d+\.\d+$/.test(versao)) throw new Error(`Unexpected rclone version: ${versao}`);
  const nome = `rclone-${versao}-${SO}-${ARQ}`;
  console.log(`Downloading ${nome}.zip ...`);
  const zip = await get(`${BASE}/${versao}/${nome}.zip`);
  const somas = (await get(`${BASE}/${versao}/SHA256SUMS`)).toString();
  const esperado = (somas.split('\n').find((l) => l.trim().endsWith(`${nome}.zip`)) || '').split(/\s+/)[0];
  const obtido = crypto.createHash('sha256').update(zip).digest('hex');
  if (!esperado || esperado !== obtido) throw new Error(`Checksum mismatch for ${nome}.zip (expected ${esperado || '?'}, got ${obtido})`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rclone-'));
  try {
    const arqZip = path.join(tmp, 'rclone.zip');
    fs.writeFileSync(arqZip, zip);
    extrair(arqZip, tmp);
    const bin = plat === 'win32' ? 'rclone.exe' : 'rclone';
    const vendor = path.join(__dirname, '..', 'vendor');
    const destino = plat === 'win32' ? path.join(vendor, bin) : path.join(vendor, `${plat === 'darwin' ? 'mac' : 'linux'}-${arch}`, bin);
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    fs.copyFileSync(path.join(tmp, nome, bin), destino);
    if (plat !== 'win32') fs.chmodSync(destino, 0o755);
    console.log(`rclone ${versao} -> ${path.relative(process.cwd(), destino)}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
