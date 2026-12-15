/**
 * A aplicação de verdade numa porta qualquer, contra um banco descartável, com
 * os atalhos que os testes de rota repetem: conta confirmada, pousada e equipe.
 *
 * Chame `subirApp()` num `before` e `encerrar()` no `after`. As variáveis de
 * ambiente precisam estar definidas antes, porque a aplicação as lê no import.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { prepararBanco } from './banco.js';
import { Cliente } from './cliente.js';

const SENHA = 'senha-forte-123';

/**
 * Repete a leitura até a condição valer, por até 5 s, e devolve a última. Para o
 * que a rota grava depois de responder (auditoria, e-mail): consultar logo em
 * seguida passa na máquina rápida e falha no CI.
 */
export async function esperar<T>(ler: () => Promise<T>, pronto: (v: T) => boolean): Promise<T> {
  const limite = Date.now() + 5000;
  let valor = await ler();
  while (!pronto(valor) && Date.now() < limite) {
    await new Promise((ok) => setTimeout(ok, 25));
    valor = await ler();
  }
  return valor;
}

export interface AppDeTeste {
  base: string;
  pool: Pool;
  usuario(email: string, nome?: string): Promise<Cliente>;
  pousada(dono: Cliente, nome: string, quartos?: number): Promise<number>;
  membro(dono: Cliente, pousadaId: number, email: string, papel: string): Promise<Cliente>;
  encerrar(): Promise<void>;
}

export async function subirApp(sufixo: string): Promise<AppDeTeste> {
  const { descartar } = await prepararBanco(sufixo);
  const { pool, closeConnection } = await import('../../db/index.js');
  await (await import('../../db/migrate.js')).runMigrations();
  const { app } = await import('../../app.js');
  const servidor = await new Promise<Server>((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  let ip = 10;

  async function usuario(email: string, nome = 'Pessoa Teste'): Promise<Cliente> {
    const c = new Cliente(base, `198.51.100.${ip++}`);
    const cad = await c.req('POST', '/api/auth/sign-up/email', { email, password: SENHA, name: nome });
    assert.equal(cad.status, 200, JSON.stringify(cad.json));
    await pool.query(`UPDATE "user" SET email_verified = true WHERE email = $1`, [email]);
    const login = await c.req('POST', '/api/auth/sign-in/email', { email, password: SENHA });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    return c;
  }

  return {
    base,
    pool,
    usuario,
    async pousada(dono, nome, quartos = 5) {
      const r = await dono.req('POST', '/api/pousadas', { nome, num_quartos: quartos });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      dono.pousada = r.json.pousada.id;
      return r.json.pousada.id;
    },
    async membro(dono, pousadaId, email, papel) {
      const convite = await dono.req('POST', `/api/pousadas/${pousadaId}/convites`, { email, role: papel });
      assert.equal(convite.status, 201, JSON.stringify(convite.json));
      const { rows: [{ token }] } = await pool.query(`SELECT token FROM staff_invites WHERE email = $1 AND status = 'pending'`, [email]);
      const c = await usuario(email);
      const aceite = await c.req('POST', `/api/convites/${token}/aceitar`);
      assert.equal(aceite.status, 200, JSON.stringify(aceite.json));
      c.pousada = pousadaId;
      return c;
    },
    async encerrar() {
      servidor.close();
      await closeConnection();
      await descartar();
    },
  };
}
