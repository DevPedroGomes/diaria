/**
 * Primeira compra que não foi paga: cartão recusado, checkout abandonado ou
 * assinatura apagada no Stripe. Não é assinatura, e não pode mexer no teste grátis.
 */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { temBanco } from './helpers/banco.js';
import { subirApp, type AppDeTeste } from './helpers/app.js';
import type { Cliente } from './helpers/cliente.js';

describe('primeira compra não paga', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let t: AppDeTeste;
  let dona: Cliente;
  let processarEvento: typeof import('../routes/stripe-webhook.js').processarEvento;
  /** O que existe no Stripe: o checkout, o webhook e a reconciliação leem daqui. */
  let noStripe: Map<string, Stripe.Subscription>;
  let canceladas: string[];
  let sessoes: number;
  let intent: string;
  let cancelarFalha: boolean;

  const sub = (id: string, status: string) => ({
    id, customer: 'cus_c', status, cancel_at_period_end: false, cancel_at: null, metadata: {}, latest_invoice: `in_${id}`,
    items: { data: [{ current_period_end: 4102444800, price: { id: 'price_pm', unit_amount: 14900, currency: 'brl' } }] },
  }) as unknown as Stripe.Subscription;

  before(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_nao_usada', FILA_HABILITADA: 'false', APP_URL: 'http://localhost:3000',
      STRIPE_PRICE_POUSADA_MENSAL: 'price_pm',
    });
    t = await subirApp('naopaga');
    ({ processarEvento } = await import('../routes/stripe-webhook.js'));
    (await import('../lib/stripe.js')).usarStripeDeTeste({
      customers: { create: async () => ({ id: 'cus_c' }) },
      subscriptions: {
        list: async () => ({ data: [...noStripe.values()] }),
        retrieve: async (id: string) => noStripe.get(id),
        cancel: async (id: string) => {
          if (cancelarFalha) throw new Error('já encerrada');
          canceladas.push(id);
          noStripe.set(id, sub(id, 'incomplete_expired'));
          return noStripe.get(id);
        },
      },
      invoicePayments: { list: async () => ({ data: [{ status: 'open', payment: { payment_intent: { id: 'pi_1', status: intent } } }] }) },
      checkout: { sessions: {
        list: async () => ({ data: [] }),
        expire: async () => ({}),
        create: async () => ({ id: 'cs', url: `https://checkout.stripe.com/${++sessoes}` }),
      } },
    } as never);
    dona = await t.usuario('dona@naopaga.com');
    await t.pousada(dona, 'Pousada Teste', 8);
  });
  after(async () => {
    (await import('../lib/stripe.js')).usarStripeDeTeste(null);
    await t?.encerrar();
  });
  beforeEach(async () => {
    noStripe = new Map();
    canceladas = [];
    sessoes = 0;
    intent = 'requires_payment_method';
    cancelarFalha = false;
    await t.pool.query(`DELETE FROM financeiro_lancamentos`);
    await comTeste('5 days');
  });

  /** Teste que acaba daqui a `prazo` (negativo = já acabou). */
  const comTeste = (prazo: string) => t.pool.query(
    `UPDATE assinaturas SET status = 'trial', plano = NULL, ciclo = NULL, stripe_customer_id = 'cus_c', stripe_subscription_id = NULL,
            periodo_termina_em = NULL, inadimplente_desde = NULL, cancela_no_fim = false, trial_termina_em = date_trunc('second', now()) + $1::interval`, [prazo]);
  const linha = async () => (await t.pool.query(`SELECT status, plano, trial_termina_em, inadimplente_desde, stripe_subscription_id FROM assinaturas`)).rows[0];
  const operar = async () => (await dona.req('GET', '/api/reservas')).status;
  const comprar = () => dona.req('POST', '/api/billing/checkout', { plano: 'pousada', ciclo: 'mensal', documento: '529.982.247-25' });

  let n = 0;
  /** O estado passa a valer no Stripe e o evento chega. */
  async function entregar(tipo: string, id: string, status: string, objeto: Record<string, unknown> = { id }) {
    noStripe.set(id, sub(id, status));
    await processarEvento({ id: `evt_${n++}`, type: tipo, created: 1790000000, data: { object: objeto } } as unknown as Stripe.Event, {
      assinatura: async (s) => noStripe.get(s)!,
      taxaDaFatura: async () => ({ centavos: 620, estimado: false }),
      cobranca: async () => ({}) as never,
    });
  }
  const fatura = (id: string, pago: number) => ({
    id: `in_${id}`, customer: 'cus_c', amount_paid: pago, amount_due: 14900, currency: 'brl', created: 1790000000,
    parent: { subscription_details: { subscription: id } },
  });
  async function cartaoRecusado(id = 'sub_1') {
    await entregar('customer.subscription.created', id, 'incomplete');
    await entregar('invoice.payment_failed', id, 'incomplete', fatura(id, 0));
  }
  async function reconciliar() {
    const { reconciliarAssinaturas } = await import('../jobs/reconciliacaoStripe.js');
    return reconciliarAssinaturas(async (id) => noStripe.get(id)!, () => {});
  }

  it('cartão recusado: continua em teste até a data original, com acesso', async () => {
    const antes = await linha();
    await cartaoRecusado();
    const depois = await linha();
    assert.equal(depois.status, 'trial');
    assert.equal(depois.trial_termina_em.getTime(), antes.trial_termina_em.getTime());
    assert.equal(depois.inadimplente_desde, null);
    assert.equal(depois.plano, null);
    assert.equal(await operar(), 200);
  });

  for (const [caso, tipo, fim] of [
    ['expirou', 'customer.subscription.updated', 'incomplete_expired'],
    ['foi apagada', 'customer.subscription.deleted', 'canceled'],
  ] as const) {
    it(`a compra não paga ${caso}: continua em teste, com acesso`, async () => {
      const antes = await linha();
      await cartaoRecusado();
      await entregar(tipo, 'sub_1', fim);
      const depois = await linha();
      assert.deepEqual([depois.status, depois.trial_termina_em.getTime(), depois.stripe_subscription_id], ['trial', antes.trial_termina_em.getTime(), null]);
      assert.equal(await operar(), 200);
    });
  }

  it('com o teste já vencido, a recusa não dá tolerância nem renova o prazo', async () => {
    await comTeste('-1 day');
    const antes = await linha();
    assert.equal(await operar(), 402);
    await cartaoRecusado();
    assert.equal(await operar(), 402, 'virar inadimplente daria dias de graça');
    await entregar('customer.subscription.updated', 'sub_1', 'incomplete_expired');
    const depois = await linha();
    assert.deepEqual([depois.status, depois.trial_termina_em.getTime()], ['trial', antes.trial_termina_em.getTime()]);
    assert.equal(await operar(), 402);
  });

  it('o teste que vence com a compra parada no meio também bloqueia', async () => {
    await cartaoRecusado();
    await t.pool.query(`UPDATE assinaturas SET trial_termina_em = now() - interval '1 minute'`);
    assert.equal(await operar(), 402);
  });

  it('a reconciliação diária não refaz o bloqueio, e ativa a compra cujo webhook se perdeu', async () => {
    await cartaoRecusado();
    await reconciliar();
    assert.equal((await linha()).status, 'trial');
    noStripe.set('sub_1', sub('sub_1', 'active'));
    await reconciliar();
    assert.equal((await linha()).status, 'ativa');

    await comTeste('5 days');
    await cartaoRecusado('sub_2');
    noStripe.set('sub_2', sub('sub_2', 'incomplete_expired'));
    assert.equal((await reconciliar()).assinaturas, 1);
    assert.equal((await linha()).status, 'trial');
    assert.equal((await reconciliar()).assinaturas, 0, 'compra encerrada não é consultada para sempre');
    assert.equal(await operar(), 200);
  });

  describe('nova tentativa', () => {
    it('depois da recusa abre outro pagamento e encerra a compra anterior', async () => {
      await cartaoRecusado();
      const r = await comprar();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.match(r.json.url, /checkout\.stripe\.com/);
      assert.deepEqual(canceladas, ['sub_1']);

      await entregar('customer.subscription.created', 'sub_2', 'incomplete');
      await entregar('invoice.paid', 'sub_2', 'active', fatura('sub_2', 14900));
      // O fim da primeira chega atrasado e não derruba a que foi paga.
      await entregar('customer.subscription.deleted', 'sub_1', 'incomplete_expired');
      const l = await linha();
      assert.deepEqual([l.status, l.plano, l.stripe_subscription_id], ['ativa', 'pousada', 'sub_2']);
      assert.equal(await operar(), 200);
    });

    it('a compra anterior já encerrada pelo Stripe não impede a nova', async () => {
      await cartaoRecusado();
      cancelarFalha = true;
      const listada = [sub('sub_1', 'incomplete')];
      noStripe.set('sub_1', sub('sub_1', 'incomplete_expired'));
      const { abrirCheckout } = await import('../lib/checkout.js');
      const pedido = {
        pousadaId: dona.pousada!, customerId: 'cus_c', priceId: 'price_pm', plano: 'pousada', ciclo: 'mensal',
        documento: { tipo: 'cpf', numero: '52998224725' }, naoPagas: listada.map((s) => s.id),
      } as const;
      assert.ok(await abrirCheckout({ ...pedido, naoPagas: [...pedido.naoPagas] }));
      // Se ela segue viva, a falha aparece: abrir outra arriscaria cobrar em dobro.
      noStripe.set('sub_1', sub('sub_1', 'active'));
      await assert.rejects(abrirCheckout({ ...pedido, naoPagas: [...pedido.naoPagas] }), /já encerrada/);
    });

    it('com o pagamento anterior sendo confirmado, espera em vez de cobrar duas vezes', async () => {
      await cartaoRecusado();
      intent = 'processing';
      const r = await comprar();
      assert.equal(r.status, 409);
      assert.equal(r.json.codigo, 'BILLING_EM_CONFIRMACAO');
      assert.deepEqual([canceladas.length, sessoes], [0, 0]);
    });
  });

  it('quem já pagou segue as regras de inadimplência e cancelamento', async () => {
    await entregar('invoice.paid', 'sub_1', 'active', fatura('sub_1', 14900));
    assert.equal((await linha()).status, 'ativa');
    await entregar('invoice.payment_failed', 'sub_1', 'past_due', fatura('sub_1', 0));
    const atrasada = await linha();
    assert.equal(atrasada.status, 'inadimplente');
    assert.ok(atrasada.inadimplente_desde);
    await entregar('customer.subscription.deleted', 'sub_1', 'canceled');
    assert.equal((await linha()).status, 'cancelada', 'os dias que sobraram do teste não voltam');
    assert.equal(await operar(), 402);
  });

  it('pagou e cancelou antes de o primeiro evento chegar: a fatura paga decide', async () => {
    const aviso = mock.method(console, 'warn', () => {});
    await entregar('invoice.paid', 'sub_1', 'canceled', fatura('sub_1', 14900));
    aviso.mock.restore();
    assert.equal((await linha()).status, 'cancelada');
  });
});
