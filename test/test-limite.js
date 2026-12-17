'use strict';
// Telegram's upload speed limit (FLOOD_PREMIUM_WAIT_X, seen by the library as a flood wait with .seconds):
// the upload must wait and repeat the piece, say so once, slow its parallelism down and still finish intact.
const assert = require('assert');
const crypto = require('crypto');
const { TelegramStorage } = require('../src/telegram');

(async () => {
  const linhas = [];
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '', log: (...a) => linhas.push(a.join(' ')) });
  tg.peer = {};
  const partes = new Map();
  let simult = 0, maxDepois = 0, recusas = 0, limitadoVisto = false;
  const sender = { async send(req) {
    simult++;
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (limitadoVisto) maxDepois = Math.max(maxDepois, simult);
      // the first 4 pieces are refused once each, like the real thing
      if (req.filePart < 4 && !partes.has('r' + req.filePart)) { partes.set('r' + req.filePart, 1); recusas++; limitadoVisto = true; throw Object.assign(new Error('A wait of 1 seconds is required'), { seconds: 1 }); }
      partes.set(req.filePart, Buffer.from(req.bytes));
      return true;
    } finally { simult--; }
  } };
  tg.client.getSender = async () => sender;
  let enviado = null;
  tg.client.sendFile = async (peer, o) => { enviado = o.file; return { id: 7 }; };

  const dados = crypto.randomBytes(12 * 512 * 1024 + 123);
  const envio = tg.novoEnvio({ nome: 'grande.bin', tamanho: dados.length });
  for (let o = 0; o < dados.length; o += 300000) await envio.escrever(dados.subarray(o, o + 300000));
  const r = await envio.concluir('x');
  assert.strictEqual(r.size, dados.length);
  assert.strictEqual(enviado.parts, 13);
  assert.ok(Buffer.concat([...Array(13).keys()].map((i) => partes.get(i))).equals(dados), 'file arrives intact after the refused pieces are repeated');
  assert.strictEqual(recusas, 4);
  assert.ok(tg.limite && tg.limite.esperas === 4 && tg.limitado(), 'the limit is recorded');
  assert.strictEqual(linhas.filter((l) => /limiting this account's upload speed/.test(l)).length, 1, 'said once per file, not per piece');
  assert.ok(maxDepois <= 2 + 4, 'parallelism drops while limited (pieces already in flight may finish)');
  console.log('OK: Telegram speed limit — waits, repeats, reports and still delivers the file');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
