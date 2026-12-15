/**
 * Contratação: documento para a nota, marca do produto no Stripe e o caminho da
 * pousada com mais de 25 quartos, que é o público do plano Rede.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { temBanco } from './helpers/banco.js';
import { esperar, subirApp, type AppDeTeste } from './helpers/app.js';
import type { Cliente } from './helpers/cliente.js';

const CPF = '529.982.247-25';
const CNPJ = '11.222.333/0001-81';

describe('contratação', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let t: AppDeTeste;
  let dona: Cliente, grande: Cliente;
  let criadas: { params: Record<string, any>; chave: string }[];
  let atualizadas: Record<string, any>[];

  before(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_nao_usada', FILA_HABILITADA: 'false', APP_URL: 'http://localhost:3000',
      STRIPE_PRICE_ESSENCIAL_MENSAL: 'price_em', STRIPE_PRICE_POUSADA_MENSAL: 'price_pm', STRIPE_PRICE_REDE_MENSAL: 'price_rm',
    });
    t = await subirApp('checkout');
    let clientes = 0;
    (await import('../lib/stripe.js')).usarStripeDeTeste({
      customers: { create: async () => ({ id: `cus_${++clientes}` }) },
      subscriptions: {
        list: async () => ({ data: [] }),
        retrieve: async () => ({ id: 'sub_1', items: { data: [{ id: 'si_1' }] } }),
        update: async (_id: string, params: Record<string, any>) => {
          atualizadas.push(params);
          return { id: 'sub_1', status: 'active', customer: 'cus_1', metadata: params.metadata, items: { data: [{ price: { id: params.items[0].price } }] } };
        },
      },
      checkout: { sessions: {
        list: async () => ({ data: [] }),
        expire: async () => ({}),
        create: async (params: Record<string, any>, opcoes: { idempotencyKey: string }) => {
          criadas.push({ params, chave: opcoes.idempotencyKey });
          return { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' };
        },
      } },
    } as never);
    dona = await t.usuario('dona@checkout.com');
    await t.pousada(dona, 'Pousada Oito', 8);
  });
  after(async () => {
    (await import('../lib/stripe.js')).usarStripeDeTeste(null);
    await t?.encerrar();
  });
  beforeEach(() => { criadas = []; atualizadas = []; });

  const assinar = (c: Cliente, corpo: Record<string, unknown>) => c.req('POST', '/api/billing/checkout', { ciclo: 'mensal', ...corpo });

  it('sem CPF ou CNPJ válido não abre pagamento', async () => {
    for (const documento of [undefined, '', '111.111.111-11', '11.222.333/0001-80']) {
      const r = await assinar(dona, { plano: 'essencial', documento });
      assert.equal(r.status, 400, String(documento));
      assert.equal(r.json.codigo, 'BILLING_DOCUMENTO');
    }
    assert.equal(criadas.length, 0);
  });

  it('CPF: documento e produto na sessão e na assinatura, sem pedir endereço', async () => {
    const r = await assinar(dona, { plano: 'essencial', documento: CPF });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [{ params, chave }] = criadas;
    for (const metadata of [params.metadata, params.subscription_data.metadata]) {
      assert.equal(metadata.produto, 'diaria');
      assert.equal(metadata.documento, '52998224725');
      assert.equal(metadata.documento_tipo, 'cpf');
      assert.equal(metadata.pousada_id, String(dona.pousada));
    }
    assert.equal(params.billing_address_collection, undefined);
    assert.ok(!chave.includes('52998224725'), 'a chave de idempotência não leva o documento');
  });

  it('CNPJ: o Stripe pede o endereço e guarda no cliente', async () => {
    await assinar(dona, { plano: 'essencial', documento: CNPJ });
    const [{ params }] = criadas;
    assert.equal(params.metadata.documento, '11222333000181');
    assert.equal(params.billing_address_collection, 'required');
    assert.deepEqual(params.customer_update, { address: 'auto' });
  });

  it('o documento não fica no nosso banco nem na auditoria', async () => {
    await assinar(dona, { plano: 'essencial', documento: CPF });
    const tudo = await esperar(async () => String((await t.pool.query(
      `SELECT (SELECT json_agg(a) FROM auditoria a)::text || (SELECT json_agg(s) FROM assinaturas s)::text AS tudo`)).rows[0].tudo),
    (v) => v.includes('checkout_iniciado'));
    assert.ok(tudo.includes('checkout_iniciado'));
    assert.ok(!tudo.includes('52998224725'));
  });

  it('pousada de 40 quartos cria, testa e assina o Rede; os planos menores são recusados antes de cobrar', async () => {
    grande = await t.usuario('dono@grande.com');
    await t.pousada(grande, 'Pousada Quarenta', 40);
    const situacao = (await grande.req('GET', '/api/billing/situacao')).json;
    assert.equal(situacao.assinatura.status, 'trial');
    assert.equal(situacao.assinatura.liberado, true);
    assert.equal(situacao.uso.quartos, 40);
    assert.equal((await grande.req('GET', '/api/reservas')).status, 200);

    for (const plano of ['essencial', 'pousada']) {
      const r = await assinar(grande, { plano, documento: CNPJ });
      assert.equal(r.status, 409, plano);
      assert.equal(r.json.codigo, 'BILLING_NAO_CABE');
      assert.match(r.json.mensagem, /40 quartos/);
    }
    assert.equal(criadas.length, 0);

    const r = await assinar(grande, { plano: 'rede', documento: CNPJ });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(criadas[0].params.line_items[0].price, 'price_rm');
  });

  it('com o teste vencido a pousada de 40 quartos ainda consegue assinar', async () => {
    await t.pool.query(`UPDATE assinaturas SET trial_termina_em = now() - interval '1 day' WHERE pousada_id = $1`, [grande.pousada]);
    assert.equal((await grande.req('GET', '/api/reservas')).status, 402);
    assert.equal((await assinar(grande, { plano: 'rede', documento: CNPJ })).status, 200);
  });

  it('o teste continua valendo para uma pousada só', async () => {
    const r = await dona.req('POST', '/api/pousadas', { nome: 'Segunda', num_quartos: 30 });
    assert.equal(r.status, 402);
    assert.equal(r.json.codigo, 'BILLING_004');
  });

  it('troca de plano também leva a marca do produto', async () => {
    await t.pool.query(`UPDATE assinaturas SET status = 'ativa', plano = 'essencial', ciclo = 'mensal', stripe_subscription_id = 'sub_1' WHERE pousada_id = $1`, [dona.pousada]);
    const r = await dona.req('POST', '/api/billing/trocar-plano', { plano: 'pousada', ciclo: 'mensal' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(atualizadas[0].metadata.produto, 'diaria');
  });
});
