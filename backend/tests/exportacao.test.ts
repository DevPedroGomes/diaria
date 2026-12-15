/**
 * Exportação dos dados da pousada: reservas, hóspedes e fichas.
 *
 * Os termos prometem os dados disponíveis depois do fim da assinatura, então a
 * exportação passa com a conta bloqueada e todo o resto da operação não.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { temBanco } from './helpers/banco.js';
import { esperar, subirApp, type AppDeTeste } from './helpers/app.js';
import type { Cliente } from './helpers/cliente.js';

const CPF = '52998224725';
const CPF_ACOMPANHANTE = '11144477735';
const d = (dias: number) => new Date(Date.now() + dias * 864e5).toISOString().slice(0, 10);
const linhas = (csv: unknown) => String(csv).replace(/^﻿/, '').split('\r\n');

describe('exportação dos dados da pousada', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let t: AppDeTeste;
  let dono: Cliente, recep: Cliente, aud: Cliente, outro: Cliente, admin: Cliente, balcao: Cliente;
  let pousada: number, reserva: number;

  before(async () => {
    Object.assign(process.env, { BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_nao_usada', FILA_HABILITADA: 'false' });
    t = await subirApp('exportacao');
    dono = await t.usuario('dono@exporta.com', 'Dona Exporta');
    pousada = await t.pousada(dono, 'Pousada Exporta');
    recep = await t.membro(dono, pousada, 'recep@exporta.com', 'recepcao');
    aud = await t.membro(dono, pousada, 'aud@exporta.com', 'auditoria');
    admin = await t.membro(dono, pousada, 'admin.trilha@exporta.com', 'admin');
    balcao = await t.membro(dono, pousada, 'recep.trilha@exporta.com', 'recepcao');
    outro = await t.usuario('dono@outra.com', 'Dono da Outra');
    await t.pousada(outro, 'Outra Pousada');

    const r = await dono.req('POST', '/api/reservas', {
      nome: 'Marina Albuquerque', cpf: CPF, telefone: '48999990000', quarto: 2, data_entrada: d(5), data_saida: d(7), valor: 600, adultos: 2,
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    reserva = r.json.reserva.id;
    const link = (await dono.req('POST', `/api/reservas/${reserva}/precheckin/link`)).json.url as string;
    const { enviarFicha } = await import('../models/Precheckin.js');
    await enviarFicha(link.split('/checkin/')[1], {
      aceite: true,
      titular: { nome: 'Marina Albuquerque', dataNascimento: '1990-05-10', tipoDocumento: 'cpf', documento: CPF, telefone: '+55 48 99999-0000', cidadeResidencia: 'Curitiba', profissao: '=HYPERLINK("http://mal")' },
      acompanhantes: [{ nome: 'Caio Albuquerque', dataNascimento: '1988-01-02', tipoDocumento: 'cpf', documento: CPF_ACOMPANHANTE, parentesco: 'cônjuge' }],
    }, null);
  });
  after(async () => { await t?.encerrar(); });

  const ROTAS = ['/api/reservas/export', '/api/exportacao/hospedes', '/api/exportacao/fichas'];
  const semLimite = () => t.pool.query(`DELETE FROM rate_limits WHERE chave LIKE '%export%'`);

  const ESTADOS: [string, string][] = [
    ['teste vencido', `status = 'trial', trial_termina_em = now() - interval '1 day'`],
    ['cancelada', `status = 'cancelada', plano = 'essencial', cancela_no_fim = false`],
    ['inadimplente depois da tolerância', `status = 'inadimplente', plano = 'essencial', inadimplente_desde = now() - interval '30 days'`],
  ];
  for (const [nome, sql] of ESTADOS) {
    it(`conta ${nome}: exporta tudo, e a operação segue bloqueada`, async () => {
      await semLimite();
      await t.pool.query(`UPDATE assinaturas SET ${sql} WHERE pousada_id = $1`, [pousada]);
      for (const rota of ROTAS) {
        const r = await dono.req('GET', rota);
        assert.equal(r.status, 200, `${rota}: ${JSON.stringify(r.json)}`);
        assert.ok(String(r.json).includes('Marina Albuquerque'), rota);
      }
      for (const rota of ['/api/reservas', `/api/reservas/${reserva}`, '/api/hospedes', `/api/reservas/${reserva}/precheckin`, '/api/relatorios']) {
        assert.equal((await dono.req('GET', rota)).status, 402, rota);
      }
      assert.equal((await dono.req('POST', '/api/reservas', { nome: 'Nova', cpf: CPF, quarto: 1, data_entrada: d(20), data_saida: d(21) })).status, 402);
    });
  }

  it('fichas: uma linha por pessoa, com os campos da FNRH', async () => {
    await semLimite();
    const [cabecalho, titular, acompanhante, ...resto] = linhas((await dono.req('GET', '/api/exportacao/fichas')).json);
    assert.equal(resto.length, 0);
    for (const col of ['reserva', 'pessoa', 'documento', 'dataNascimento', 'motivoViagem', 'parentesco']) assert.ok(cabecalho.includes(col), col);
    assert.ok(titular.includes('"titular"') && titular.includes(CPF) && titular.includes('Curitiba'));
    assert.ok(acompanhante.includes('"acompanhante"') && acompanhante.includes(CPF_ACOMPANHANTE) && acompanhante.includes('cônjuge'));
    assert.ok(titular.includes(`"'=HYPERLINK`), 'texto digitado pelo hóspede não vira fórmula na planilha');
  });

  it('permissões: documento completo só para dono e admin; auditoria não leva ficha', async () => {
    await semLimite();
    for (const c of [recep, aud]) {
      const h = await c.req('GET', '/api/exportacao/hospedes');
      assert.equal(h.status, 200);
      assert.ok(!String(h.json).includes(CPF), 'CPF mascarado');
      assert.ok(String(h.json).includes('***.***.***-25'));
    }
    const daRecepcao = await recep.req('GET', '/api/exportacao/fichas');
    assert.equal(daRecepcao.status, 200);
    assert.ok(!String(daRecepcao.json).includes(CPF) && !String(daRecepcao.json).includes(CPF_ACOMPANHANTE));
    assert.equal((await aud.req('GET', '/api/exportacao/fichas')).status, 403);
  });

  it('cada exportação fica registrada com quem fez, quantas linhas e se foi mascarada', async () => {
    // Pessoas só deste teste: o registro sai sem await, e o dos anteriores pode chegar agora.
    for (const rota of ROTAS) await admin.req('GET', rota);
    await balcao.req('GET', '/api/exportacao/hospedes');
    const rows = await esperar(async () => (await t.pool.query(
      `SELECT a.action, a.details, u.email FROM auditoria a JOIN "user" u ON u.id = a.user_id
        WHERE a.action LIKE 'export_%' AND u.email LIKE '%.trilha@exporta.com' ORDER BY u.email, a.action`)).rows, (r) => r.length >= 4);
    assert.deepEqual(rows.map((r) => [r.action, r.email, r.details.rowCount, r.details.masked, r.details.pousadaId]), [
      ['export_fichas', 'admin.trilha@exporta.com', 2, false, pousada],
      ['export_hospedes', 'admin.trilha@exporta.com', 1, false, pousada],
      ['export_reservas', 'admin.trilha@exporta.com', 1, false, pousada],
      ['export_hospedes', 'recep.trilha@exporta.com', 1, true, pousada],
    ]);
  });

  it('outra pousada não leva nada desta, e sem login não há exportação', async () => {
    for (const rota of ROTAS) {
      const r = await outro.req('GET', rota);
      assert.equal(r.status, 200);
      assert.equal(linhas(r.json).length, 1, `${rota}: só o cabeçalho`);
      assert.equal((await fetch(t.base + rota)).status, 401, rota);
    }
  });

  it('não corta a exportação em 5.000 reservas', async () => {
    await semLimite();
    await t.pool.query(
      `INSERT INTO reservas (pousada_id, nome, cpf, quarto, data_entrada, data_saida, status)
       SELECT $1, 'Antiga ' || g, 'anonimizado', 1, '2020-01-01', '2020-01-02', 'cancelada' FROM generate_series(1, 5200) g`, [pousada]);
    const csv = linhas((await dono.req('GET', '/api/reservas/export')).json).slice(1);
    assert.equal(csv.length, 5201);
    assert.equal(new Set(csv.map((l) => l.split(',')[0])).size, 5201, 'nenhuma repetida entre as páginas');
  });

  it('uma ficha ilegível não derruba as outras', async () => {
    await semLimite();
    const { rows: [r] } = await t.pool.query(
      `INSERT INTO reservas (pousada_id, nome, quarto, data_entrada, data_saida, status) VALUES ($1, 'Ilegível', 3, $2, $3, 'cancelada') RETURNING id`, [pousada, d(1), d(2)]);
    await t.pool.query(`INSERT INTO precheckins (reserva_id, pousada_id, dados_cifrados) VALUES ($1, $2, 'lixo')`, [r.id, pousada]);
    const csv = await dono.req('GET', '/api/exportacao/fichas');
    assert.equal(csv.status, 200);
    assert.ok(String(csv.json).includes('Caio Albuquerque'));
    assert.ok(String(csv.json).includes('ficha ilegível'));
  });
});
