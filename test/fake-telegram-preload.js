'use strict';
// Loaded with `node -r` by test-cli.js: replaces the Telegram client of the engine with an in-memory one,
// so the headless mode can be run for real (server + mount) without an account.
const { Engine } = require('../src/engine');
const { novoCifrador, aplicarCTR } = require('../src/cifra');

Engine.prototype._newClient = function () {
  const dados = new Map(); let n = 1;
  const base = {
    previas: null, chave: null, peer: { fake: true },
    connect: async () => {}, disconnect: () => {}, sessaoValida: () => (process.env.FAKE_SILENT && base._perguntas++ > 0 ? new Promise(() => {}) : Promise.resolve(true)), _perguntas: 0,
    sessionString: () => 'SESSAO-FALSA', me: async () => ({ name: 'Fake User', phone: '000' }),
    ensureChannel: async () => ({ id: '1', hash: '1', title: 'Tele2Drive', created: true }),
    findLatestIndex: async () => null, backupIndex: async () => ({ msgId: n++ }),
    // login: code 12345 then two-step password "pw"; the QR is "scanned" after a moment
    sendCode: async () => ({ viaApp: true }),
    signIn: async (code) => { if (code !== '12345') { const e = new Error('PHONE_CODE_INVALID'); e.errorMessage = 'PHONE_CODE_INVALID'; throw e; } return { needPassword: true }; },
    checkPassword: async (pw) => { if (pw !== 'pw') { const e = new Error('PASSWORD_HASH_INVALID'); e.errorMessage = 'PASSWORD_HASH_INVALID'; throw e; } },
    qrLogin: async (mostrar) => { await mostrar('tg://login?token=QUFBQUFBQUFBQUFBQUFBQQ', Date.now() + 30000); await new Promise((r) => setTimeout(r, 400)); return {}; },
    preaquecer: () => {}, meusCanais: async () => [], listarConversas: async () => [],
    // like the real client: encrypts when asked (AES-256-CTR) and hands back the IV; stores what "Telegram" would see
    novoEnvio: (o) => { if (process.env.FAKE_HANG) return { escrever: async () => {}, concluir: () => new Promise(() => {}), cancelar() {}, recebido: 0 }; const cif = o && o.cifrar ? novoCifrador(o.cifrar) : null; const ch = []; return { escrever: async (b) => { ch.push(cif ? cif.cifrar(Buffer.from(b)) : Buffer.from(b)); }, concluir: async () => { const id = n++; const d = Buffer.concat(ch); dados.set(id, d); return cif ? { msgId: id, size: d.length, cx: cif.iv } : { msgId: id, size: d.length }; }, cancelar() {} }; },
    deleteMessages: async (ids) => { for (const id of ids) dados.delete(id); },
    async *readRange(pt, s, e) { const b = dados.get(typeof pt === 'object' ? pt.msgId : pt).subarray(s, e + 1); yield pt && pt.cx ? aplicarCTR(this.chave, pt.cx, s, b) : b; },
  };
  // anything else the timers may call: answer "nothing"
  this.tg = new Proxy(base, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && k !== 'then' ? async () => null : undefined)) });
};
