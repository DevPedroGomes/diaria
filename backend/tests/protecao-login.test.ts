/**
 * Endurecimento do login: trava de força bruta POR CONTA (independente do IP),
 * política de senha e alerta ao dono quando chove falha de autenticação.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { subirApp, type AppDeTeste } from './helpers/app.js';
import { temBanco } from './helpers/banco.js';
import { Cliente } from './helpers/cliente.js';
import { ligarNtfy } from './helpers/ntfy.js';
import { esquecerAlertaDeAuth } from '../middleware/alertaDeAuth.js';
import { senhaFraca } from '../utils/senhaFraca.js';

const CERTA = 'senha-forte-123';

describe('endurecimento do login', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let app: AppDeTeste;

  before(async () => { app = await subirApp('protecao-login'); });
  after(async () => { await app.encerrar(); });

  it('trava a conta após muitas falhas, mesmo trocando de IP', async () => {
    const email = 'alvo@teste.com';
    await app.usuario(email, 'Alvo'); // cria, confirma e loga (zera a contagem)

    // 10 falhas, cada uma de um IP diferente: o limite por IP nunca dispara, só
    // o contador por conta é que sobe.
    for (let i = 0; i < 10; i++) {
      const atacante = new Cliente(app.base, `203.0.113.${i + 1}`);
      const r = await atacante.req('POST', '/api/auth/sign-in/email', { email, password: 'errada-999' });
      assert.equal(r.status, 401, `tentativa ${i + 1} devia dar 401: ${JSON.stringify(r.json)}`);
    }

    // 11ª tentativa, de um IP novo e COM A SENHA CERTA: barrada pela trava da conta.
    const legitimo = new Cliente(app.base, '203.0.113.200');
    const bloqueado = await legitimo.req('POST', '/api/auth/sign-in/email', { email, password: CERTA });
    assert.equal(bloqueado.status, 429, `a conta devia estar travada: ${JSON.stringify(bloqueado.json)}`);
  });

  it('zera a contagem após um login bem-sucedido', async () => {
    const email = 'zera@teste.com';
    const dono = await app.usuario(email, 'Zera');

    for (let i = 0; i < 9; i++) {
      const c = new Cliente(app.base, `203.0.114.${i + 1}`);
      const r = await c.req('POST', '/api/auth/sign-in/email', { email, password: 'errada-000' });
      assert.equal(r.status, 401);
    }

    const ok = await dono.req('POST', '/api/auth/sign-in/email', { email, password: CERTA });
    assert.equal(ok.status, 200, 'login certo deveria passar e zerar a contagem');

    const depois = new Cliente(app.base, '203.0.114.50');
    const r = await depois.req('POST', '/api/auth/sign-in/email', { email, password: 'errada-111' });
    assert.equal(r.status, 401, 'contagem foi zerada; não deveria travar na hora');
  });

  it('recusa senha fraca no cadastro e aceita senha forte', async () => {
    const curta = new Cliente(app.base, '203.0.115.1');
    const r0 = await curta.req('POST', '/api/auth/sign-up/email', { email: 'f0@teste.com', password: 'abc123', name: 'F0' });
    assert.equal(r0.status, 400, JSON.stringify(r0.json));

    const comum = new Cliente(app.base, '203.0.115.2');
    const r1 = await comum.req('POST', '/api/auth/sign-up/email', { email: 'f1@teste.com', password: 'password', name: 'F1' });
    assert.equal(r1.status, 400, JSON.stringify(r1.json));

    const sequencia = new Cliente(app.base, '203.0.115.3');
    const r2 = await sequencia.req('POST', '/api/auth/sign-up/email', { email: 'f2@teste.com', password: '12345678', name: 'F2' });
    assert.equal(r2.status, 400, JSON.stringify(r2.json));

    const forte = new Cliente(app.base, '203.0.115.4');
    const r3 = await forte.req('POST', '/api/auth/sign-up/email', { email: 'f3@teste.com', password: 'Roxo-Caqui-9271', name: 'F3' });
    assert.equal(r3.status, 200, JSON.stringify(r3.json));
  });

  it('avisa o dono quando chove falha de autenticação', async () => {
    const ntfy = ligarNtfy();
    await ntfy.zerar();
    esquecerAlertaDeAuth();
    try {
      for (let i = 0; i < 22; i++) {
        const c = new Cliente(app.base, `203.0.116.${i + 1}`);
        await c.req('POST', '/api/auth/sign-in/email', { email: `naoexiste${i}@teste.com`, password: 'x-errada-123' });
      }
      const avisos = await ntfy.esperar(1);
      assert.ok(
        avisos.some((a) => a.title.toLowerCase().includes('ataque de login')),
        `esperava aviso de ataque: ${JSON.stringify(avisos)}`,
      );
    } finally {
      ntfy.desligar();
    }
  });
});

describe('senhaFraca (unidade)', () => {
  it('recusa comuns, curtas, sequências e repetidas; aceita forte', () => {
    assert.ok(senhaFraca('123456'));
    assert.ok(senhaFraca('password'));
    assert.ok(senhaFraca('abcdefgh'));
    assert.ok(senhaFraca('aaaaaaaa'));
    assert.ok(senhaFraca('1234567890'));
    assert.equal(senhaFraca('senha-forte-123'), null);
    assert.equal(senhaFraca('Roxo-Caqui-9271'), null);
  });
});
