'use strict';
// A connection that crawls while pieces are queued is replaced (once per pause), the file still arrives intact;
// a slow source, an explicit Telegram limit or a healthy connection never trigger it.
const assert = require('assert');
const crypto = require('crypto');
const { TelegramStorage } = require('../src/telegram');

function novo() {
  const linhas = [];
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '', log: (...a) => linhas.push(a.join(' ')) });
  tg.peer = {};
  tg.client.sendFile = async () => ({ id: 7 });
  return { tg, linhas };
}

(async () => {
  // 1) crawling connection: slow until reconnect() is called, fast after
  {
    const { tg, linhas } = novo();
    tg.lentoJanela = 150; tg.lentoPausa = 100000; tg.lentoSeguidas = 1; tg.lentoTaxa = 100 * 1024 * 1024; // the fake "crawl" is 60 ms a piece
    const partes = new Map(); let lento = true, trocas = 0;
    const sender = { reconnect() { trocas++; lento = false; }, async send(req) { await new Promise((r) => setTimeout(r, lento ? 60 : 1)); partes.set(req.filePart, Buffer.from(req.bytes)); return true; } };
    tg.client.getSender = async () => sender;
    const dados = crypto.randomBytes(40 * 512 * 1024 + 77);
    const envio = tg.novoEnvio({ nome: 'a.bin', tamanho: dados.length });
    for (let o = 0; o < dados.length; o += 400000) await envio.escrever(dados.subarray(o, o + 400000));
    await envio.concluir('x');
    assert.strictEqual(trocas, 1, 'reconnected exactly once');
    assert.ok(Buffer.concat([...Array(41).keys()].map((i) => partes.get(i))).equals(dados), 'file intact');
    assert.strictEqual(linhas.filter((l) => /crawling/.test(l)).length, 1);
  }
  // 2) healthy connection: never
  {
    const { tg } = novo();
    tg.lentoJanela = 30;
    let trocas = 0;
    const sender = { reconnect() { trocas++; }, async send() { await new Promise((r) => setTimeout(r, 2)); return true; } };
    tg.client.getSender = async () => sender;
    const dados = crypto.randomBytes(60 * 512 * 1024);
    const envio = tg.novoEnvio({ nome: 'b.bin', tamanho: dados.length });
    for (let o = 0; o < dados.length; o += 400000) await envio.escrever(dados.subarray(o, o + 400000));
    await envio.concluir('x');
    assert.strictEqual(trocas, 0, 'fast connection is left alone');
  }
  // 3) slow source (connection idle between pieces): never
  {
    const { tg } = novo();
    tg.lentoJanela = 60;
    let trocas = 0;
    const sender = { reconnect() { trocas++; }, async send() { return true; } };
    tg.client.getSender = async () => sender;
    const envio = tg.novoEnvio({ nome: 'c.bin', tamanho: 6 * 512 * 1024 });
    for (let i = 0; i < 6; i++) { await envio.escrever(crypto.randomBytes(512 * 1024)); await new Promise((r) => setTimeout(r, 40)); }
    await envio.concluir('x');
    assert.strictEqual(trocas, 0, 'a slow source is not a slow connection');
  }
  // 4) explicit Telegram limit: never
  {
    const { tg } = novo();
    tg.lentoJanela = 100;
    let trocas = 0; const visto = new Set();
    const sender = { reconnect() { trocas++; }, async send(req) {
      await new Promise((r) => setTimeout(r, 40));
      if (!visto.has(req.filePart)) { visto.add(req.filePart); throw Object.assign(new Error('wait'), { seconds: 0.05 }); }
      return true; } };
    tg.client.getSender = async () => sender;
    const dados = crypto.randomBytes(10 * 512 * 1024);
    const envio = tg.novoEnvio({ nome: 'd.bin', tamanho: dados.length });
    await envio.escrever(dados); await envio.concluir('x');
    assert.strictEqual(trocas, 0, 'no reconnect while Telegram is explicitly limiting');
  }
  // dead connection (a laptop that slept): pieces get no answer and reconnect() does nothing -> a new connection
  for (const pecas of [1, 12]) {
    const { tg, linhas } = novo();
    tg.pecaPrazo = 80; tg.travaIntervalo = 40; tg.lentoJanela = 100000;
    const partes = new Map(); let trocas = 0, largado = 0;
    const boa = { reconnect() {}, async send(req) { partes.set(req.filePart, Buffer.from(req.bytes)); return true; } };
    const morta = { reconnect() { trocas++; }, send() { return new Promise(() => {}); }, async disconnect() { largado++; atual = boa; } };
    let atual = morta;
    tg.client.getSender = async () => atual;
    const dados = crypto.randomBytes(pecas === 1 ? 300 : pecas * 512 * 1024 - 5);
    const envio = tg.novoEnvio({ nome: 'd.bin', tamanho: dados.length });
    await envio.escrever(dados);
    const t0 = Date.now();
    await envio.concluir('x');
    assert.strictEqual(trocas, 1, 'reconnect tried once');
    assert.strictEqual(largado, 1, 'dead connection dropped once');
    assert.ok(Buffer.concat([...Array(pecas).keys()].map((i) => partes.get(i))).equals(dados), 'file intact after a dead connection');
    assert.strictEqual(linhas.filter((l) => /no answer/.test(l)).length, 2);
  }
  // the library never hands out a connection (it waits for ever on one that cannot connect): the clock covers that too
  {
    const { tg, linhas } = novo();
    tg.pecaPrazo = 80; tg.travaIntervalo = 40; tg.lentoJanela = 100000;
    const partes = new Map(); let pedidos = 0;
    const boa = { reconnect() {}, async send(req) { partes.set(req.filePart, Buffer.from(req.bytes)); return true; } };
    tg.client._exportedSenderPromises = new Map([[tg.client.session.dcId, 'stuck']]);
    tg.client.getSender = () => { pedidos++; return tg.client._exportedSenderPromises.has(tg.client.session.dcId) ? new Promise(() => {}) : Promise.resolve(boa); };
    const dados = crypto.randomBytes(300);
    const envio = tg.novoEnvio({ nome: 'e.bin', tamanho: dados.length });
    await envio.escrever(dados);
    await envio.concluir('x');
    assert.ok(partes.get(0).equals(dados), 'file intact after a connection that never came');
    assert.ok(pedidos >= 2 && !tg.client._exportedSenderPromises.size, 'stuck connection dropped');
  }
  // posting the finished file gets no answer: the upload fails instead of hanging
  {
    const { tg } = novo();
    tg.postarPrazo = 80;
    tg.client.getSender = async () => ({ reconnect() {}, async send() { return true; } });
    tg.client.sendFile = () => new Promise(() => {});
    const envio = tg.novoEnvio({ nome: 'f.bin', tamanho: 10 });
    await envio.escrever(crypto.randomBytes(10));
    await assert.rejects(envio.concluir('x'), /posting the file/);
  }
  console.log('OK: crawling connection — detected, replaced once, file intact; no false alarms');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
