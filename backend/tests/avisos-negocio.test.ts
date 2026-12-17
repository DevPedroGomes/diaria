/**
 * O que chega ao celular do dono: conta, teste, assinatura, erro e integração,
 * com a aplicação e o Postgres de verdade e o ntfy falso.
 */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { temBanco } from './helpers/banco.js';
import { subirApp, type AppDeTeste } from './helpers/app.js';
import type { Cliente } from './helpers/cliente.js';
import { ligarNtfy, type Recebido } from './helpers/ntfy.js';

const SEGREDO = 'whsec_teste_avisos';
const assinador = new Stripe('sk_test_x');

describe('avisos ao dono', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let app: AppDeTeste;
  let ntfy: ReturnType<typeof ligarNtfy>;
  let dono: Cliente;
  let pousada: number;
  let processarEvento: typeof import('../routes/stripe-webhook.js').processarEvento;
  const cliente = 'cus_aviso';

  before(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_avisos', STRIPE_WEBHOOK_SECRET: SEGREDO, FILA_HABILITADA: 'false',
      STRIPE_PRICE_POUSADA_MENSAL: 'price_pm', META_PIXEL_ID: '', RESEND_API_KEY: '', APP_URL: 'http://localhost:3000',
    });
    ntfy = ligarNtfy();
    app = await subirApp('avisos');
    ({ processarEvento } = await import('../routes/stripe-webhook.js'));
    (await import('../lib/stripe.js')).usarStripeDeTeste({ webhooks: assinador.webhooks } as never);
    dono = await app.usuario('dona@teste.com', 'Dona Teste');
    pousada = await app.pousada(dono, 'Pousada Mar');
    await ntfy.esperar(2); // conta nova e teste iniciado desta preparação
  });
  beforeEach(async () => {
    await ntfy.zerar();
    await app.pool.query(`DELETE FROM financeiro_lancamentos`);
    await app.pool.query(
      `UPDATE assinaturas SET status = 'trial', plano = NULL, ciclo = NULL, stripe_customer_id = $2, stripe_subscription_id = NULL,
              periodo_termina_em = NULL, cancela_no_fim = false, disputa_status = NULL, inadimplente_desde = NULL WHERE pousada_id = $1`,
      [pousada, cliente],
    );
  });
  after(async () => {
    await ntfy.ler();
    ntfy.desligar();
    await app?.encerrar();
  });

  const titulos = (r: Recebido[]) => r.map((a) => a.title);
  let n = 0;
  const sub = (status: string, extra: Record<string, unknown> = {}) => ({
    id: 'sub_1', customer: cliente, status, cancel_at_period_end: false, cancel_at: null, metadata: {},
    items: { data: [{ current_period_end: 1893456000, price: { id: 'price_pm', unit_amount: 14900, currency: 'brl' } }] }, ...extra,
  }) as unknown as Stripe.Subscription;
  const fatura = (extra: Record<string, unknown> = {}) => ({
    id: 'in_1', customer: cliente, amount_paid: 14900, amount_due: 14900, currency: 'brl', created: 1790000000,
    parent: { subscription_details: { subscription: 'sub_1' } }, ...extra,
  });
  /** Entrega um evento com o estado que o Stripe tem AGORA. */
  const entregar = (tipo: string, objeto: unknown, atual: Stripe.Subscription, id = `evt_${n++}`) => processarEvento(
    { id, type: tipo, created: 1790000000, data: { object: objeto } } as unknown as Stripe.Event,
    {
      assinatura: async () => atual,
      taxaDaFatura: async () => ({ centavos: 620, estimado: false }),
      cobranca: async (c) => ({ id: c, customer: (atual as unknown as { customer: string }).customer }) as unknown as Stripe.Charge,
    },
  );
  async function assinar() {
    await entregar('invoice.paid', fatura(), sub('active'));
    await ntfy.zerar();
  }

  describe('conta e teste', () => {
    it('conta nova avisa com nome e e-mail, prioridade 3', async () => {
      await app.usuario('nova@teste.com', 'Ana Nova');
      const [a, ...resto] = await ntfy.ler();
      assert.equal(a.title, 'Diária: conta nova: Ana Nova');
      assert.equal(a.message, 'E-mail: nova@teste.com');
      assert.equal(a.priority, 3);
      assert.deepEqual(resto, []);
    });

    it('funcionário convidado não é cliente novo', async () => {
      await app.membro(dono, pousada, 'recepcao@teste.com', 'recepcao');
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('teste iniciado avisa uma vez por pessoa', async () => {
      const ana = await app.usuario('teste@teste.com', 'Ana');
      await ntfy.zerar();
      const id = await app.pousada(ana, 'Pousada Sol');
      const [a, ...resto] = await ntfy.esperar(1);
      assert.equal(a.title, 'Diária: teste iniciado: Pousada Sol');
      assert.match(a.message, /^Dono: Ana\nE-mail: teste@teste\.com\nPlano: teste grátis\nVale até: \d{2}\/\d{2}\/\d{4}$/);
      assert.equal(a.priority, 3);
      assert.deepEqual(resto, []);
      const { aoIniciarTrial } = await import('../lib/inicioDoTrial.js');
      const { rows: [u] } = await app.pool.query(`SELECT id FROM "user" WHERE email = 'teste@teste.com'`);
      aoIniciarTrial(u.id, id, {} as never);
      assert.deepEqual(await ntfy.ler(), []);
    });
  });

  describe('assinatura', () => {
    it('os eventos da mesma compra dão um aviso só, com plano e valor', async () => {
      await entregar('checkout.session.completed', { subscription: 'sub_1', amount_total: 14900, currency: 'brl' }, sub('active'));
      await entregar('customer.subscription.created', { id: 'sub_1' }, sub('active'));
      await entregar('invoice.paid', fatura(), sub('active'));
      const [a, ...resto] = await ntfy.ler();
      assert.equal(a.title, 'Diária: assinatura ativa: Pousada Mar');
      assert.equal(a.message.replace(/ /g, ' '), 'Dono: Dona Teste\nE-mail: dona@teste.com\nPlano: Pousada mensal\nValor: R$ 149,00');
      assert.equal(a.priority, 4);
      assert.deepEqual(resto, []);
    });

    it('CORRIDA: eventos simultâneos da mesma compra também dão um aviso só', async () => {
      await Promise.all([
        entregar('checkout.session.completed', { subscription: 'sub_1' }, sub('active')),
        entregar('customer.subscription.created', { id: 'sub_1' }, sub('active')),
        entregar('customer.subscription.updated', { id: 'sub_1' }, sub('active')),
        entregar('invoice.paid', fatura(), sub('active')),
      ]);
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: assinatura ativa: Pousada Mar']);
    });

    it('evento repetido não avisa de novo', async () => {
      assert.equal(await entregar('invoice.paid', fatura(), sub('active'), 'evt_rep'), 'processado');
      assert.equal((await ntfy.ler()).length, 1);
      assert.equal(await entregar('invoice.paid', fatura(), sub('active'), 'evt_rep'), 'duplicado');
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('customer de outro produto da mesma conta Stripe não avisa nada', async () => {
      const erro = mock.method(console, 'error', () => {});
      const alheia = sub('active', { customer: 'cus_de_outro_produto' });
      await entregar('invoice.paid', fatura({ customer: 'cus_de_outro_produto' }), alheia);
      await entregar('invoice.payment_failed', fatura({ customer: 'cus_de_outro_produto' }), { ...alheia, status: 'incomplete' });
      await entregar('charge.refunded', { id: 'ch_x', customer: 'cus_de_outro_produto', amount_refunded: 100 }, alheia);
      await entregar('charge.dispute.created', { id: 'dp_x', charge: 'ch_x', amount: 100, status: 'needs_response' }, alheia);
      erro.mock.restore();
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('transação desfeita não avisa', async () => {
      await app.pool.query(`
        CREATE FUNCTION falhar() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'falha simulada'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER t_falhar BEFORE INSERT ON financeiro_lancamentos FOR EACH ROW EXECUTE FUNCTION falhar();`);
      try {
        await assert.rejects(entregar('invoice.paid', fatura(), sub('active')));
      } finally {
        await app.pool.query(`DROP TRIGGER t_falhar ON financeiro_lancamentos; DROP FUNCTION falhar();`);
      }
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('renovação recusada avisa uma vez; pagar depois é recuperação', async () => {
      await assinar();
      await entregar('invoice.payment_failed', fatura({ id: 'in_2', amount_paid: 0 }), sub('past_due'));
      await entregar('customer.subscription.updated', { id: 'sub_1' }, sub('past_due'));
      await entregar('invoice.payment_failed', fatura({ id: 'in_2', amount_paid: 0 }), sub('unpaid'));
      const recusa = await ntfy.ler();
      assert.deepEqual(titulos(recusa), ['Diária: pagamento recusado: Pousada Mar']);
      assert.match(recusa[0].message, /Valor: R\$\s149,00/);
      await entregar('invoice.paid', fatura({ id: 'in_2' }), sub('active'));
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: pagamento recuperado: Pousada Mar']);
    });

    it('primeira compra: `incomplete` sozinho não é recusa, a fatura recusada é, e uma vez por fatura', async () => {
      await entregar('customer.subscription.created', { id: 'sub_1' }, sub('incomplete'));
      assert.deepEqual(await ntfy.ler(), []);
      await entregar('invoice.payment_failed', fatura({ amount_paid: 0 }), sub('incomplete'));
      await entregar('invoice.payment_failed', fatura({ amount_paid: 0 }), sub('incomplete'));
      const avisos = await ntfy.ler();
      assert.deepEqual(titulos(avisos), ['Diária: primeira compra recusada: Pousada Mar']);
      assert.match(avisos[0].message, /Plano: Pousada mensal/);
      // Trocou o cartão e pagou: é venda, não recuperação.
      await entregar('invoice.paid', fatura(), sub('active'));
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: assinatura ativa: Pousada Mar']);
    });

    it('primeira compra que expirou sem pagar não vira cancelamento', async () => {
      await entregar('customer.subscription.created', { id: 'sub_1' }, sub('incomplete'));
      await entregar('customer.subscription.updated', { id: 'sub_1' }, sub('incomplete_expired'));
      assert.deepEqual(await ntfy.ler(), []);
    });

    for (const [caso, campo] of [['no campo antigo', { cancel_at_period_end: true }], ['por cancel_at, como faz o Portal', { cancel_at: 1893456000 }]] as const) {
      it(`cancelamento agendado (${caso}) e depois cancelado`, async () => {
        await assinar();
        await entregar('customer.subscription.updated', { id: 'sub_1' }, sub('active', campo));
        await entregar('customer.subscription.updated', { id: 'sub_1' }, sub('active', campo));
        const agendado = await ntfy.ler();
        assert.deepEqual(titulos(agendado), ['Diária: cancelamento agendado: Pousada Mar']);
        assert.match(agendado[0].message, /Vale até: 31\/12\/2029/);
        await entregar('customer.subscription.deleted', { id: 'sub_1' }, sub('canceled', campo));
        assert.deepEqual(titulos(await ntfy.ler()), ['Diária: assinatura cancelada: Pousada Mar']);
      });
    }

    it('estorno avisa o que voltou, e o acumulado fora de ordem não', async () => {
      await assinar();
      const cobranca = (v: number) => ({ id: 'ch_1', customer: cliente, amount_refunded: v, currency: 'brl' });
      await entregar('charge.refunded', cobranca(5000), sub('active'));
      await entregar('charge.refunded', cobranca(14900), sub('active'));
      await entregar('charge.refunded', cobranca(5000), sub('active'));
      const avisos = (await ntfy.ler()).map((a) => [a.title, a.message.replace(/ /g, ' ').split('\n').slice(2).join('; ')]);
      assert.deepEqual(avisos, [
        ['Diária: estorno: Pousada Mar', 'Valor: R$ 50,00'],
        ['Diária: estorno: Pousada Mar', 'Valor: R$ 99,00; Total devolvido: R$ 149,00'],
      ]);
    });

    it('contestação toca na prioridade 5, sem aviso de erro junto, e o desfecho avisa', async () => {
      await assinar();
      const disputa = (status: string) => ({ id: 'dp_1', charge: 'ch_1', amount: 14900, currency: 'brl', status });
      await entregar('charge.dispute.created', disputa('warning_needs_response'), sub('active'));
      assert.deepEqual(await ntfy.ler(), []);
      await entregar('charge.dispute.created', disputa('needs_response'), sub('active'));
      const [aberta, ...resto] = await ntfy.ler();
      assert.equal(aberta.title, 'Diária: contestação de pagamento: Pousada Mar');
      assert.equal(aberta.priority, 5);
      assert.deepEqual(resto, []);
      await entregar('charge.dispute.closed', disputa('lost'), sub('active'));
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: contestação perdida: Pousada Mar']);
    });

    it('reconciliação que corrigiu avisa com o que mudou; sem correção, silêncio', async () => {
      const { reconciliarAssinaturas } = await import('../jobs/reconciliacaoStripe.js');
      await assinar();
      const aviso = mock.method(console, 'warn', () => {});
      assert.deepEqual(await reconciliarAssinaturas(async () => sub('active')), { assinaturas: 1, falhas: 0 });
      assert.deepEqual(await ntfy.ler(), []);
      await reconciliarAssinaturas(async () => sub('canceled'));
      aviso.mock.restore();
      const [a, ...resto] = await ntfy.ler();
      assert.equal(a.title, 'Diária: reconciliação corrigiu 1 assinatura');
      assert.match(a.message, /^Pousada Mar: ativa → cancelada\n/);
      assert.deepEqual(resto, [], 'a correção não repete o aviso de cancelamento');
    });
  });

  describe('webhook do Stripe por HTTP', () => {
    const postar = (corpo: string, cabecalhos: Record<string, string>) => fetch(`${app.base}/api/webhooks/stripe`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...cabecalhos }, body: corpo,
    });

    it('assinatura inválida avisa uma vez por hora; sem o cabeçalho, nunca', async () => {
      const erro = mock.method(console, 'error', () => {});
      assert.equal((await postar('{}', {})).status, 400);
      assert.deepEqual(await ntfy.ler(), []);
      assert.equal((await postar('{}', { 'stripe-signature': 't=1,v1=x' })).status, 400);
      assert.equal((await postar('{}', { 'stripe-signature': 't=1,v1=x' })).status, 400);
      erro.mock.restore();
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: webhook do Stripe recusado']);
    });

    it('falha ao processar avisa com o tipo do evento, uma vez só', async () => {
      const erro = mock.method(console, 'error', () => {});
      // O Stripe de teste não tem `subscriptions`: a leitura da assinatura quebra.
      const corpo = JSON.stringify({ id: 'evt_ruim', object: 'event', type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } });
      const assinatura = assinador.webhooks.generateTestHeaderString({ payload: corpo, secret: SEGREDO });
      for (let i = 0; i < 2; i++) assert.equal((await postar(corpo, { 'stripe-signature': assinatura })).status, 500);
      erro.mock.restore();
      const avisos = await ntfy.ler();
      assert.deepEqual(titulos(avisos), ['Diária: erro em webhook do Stripe (customer.subscription.updated)']);
      assert.match(avisos[0].message, /Erro: TypeError.*\nrequestId: [\w-]{36}\n/);
    });
  });

  describe('erro 5xx', () => {
    /** Quebra as consultas de uma tabela enquanto `fn` roda. */
    async function semTabela(tabela: string, fn: () => Promise<void>) {
      const erro = mock.method(console, 'error', () => {});
      await app.pool.query(`ALTER TABLE ${tabela} RENAME TO ${tabela}_fora`);
      try { await fn(); } finally {
        await app.pool.query(`ALTER TABLE ${tabela}_fora RENAME TO ${tabela}`);
        erro.mock.restore();
      }
    }

    it('erro que chega ao errorHandler avisa com o template da rota, o erro e o requestId', async () => {
      const token = 'a'.repeat(48);
      await semTabela('quartos', async () => {
        const r = await fetch(`${app.base}/ical/${token}.ics?t=segredo`, { headers: { 'x-request-id': 'pedido-123' } });
        assert.equal(r.status, 500);
      });
      const [a, ...resto] = await ntfy.ler();
      assert.equal(a.title, 'Diária: erro em GET /ical/:arquivo (500)');
      assert.match(a.message, /requestId: pedido-123/);
      assert.match(a.message, /42P01/);
      assert.doesNotMatch(JSON.stringify(a), /aaaa|segredo/);
      assert.deepEqual(resto, [], 'errorHandler e middleware não avisam em dobro');
    });

    it('500 respondido direto na rota também avisa, e a repetição não', async () => {
      const nova = await app.usuario('erro500@teste.com');
      await ntfy.zerar();
      await semTabela('quartos', async () => {
        for (let i = 0; i < 3; i++) assert.equal((await nova.req('POST', '/api/pousadas', { nome: 'Outra', num_quartos: 2 })).status, 500);
      });
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: erro em POST /api/pousadas (500)']);
    });

    it('calendário quebrado na sincronização à mão responde 502 sem aviso: o job avisa', async () => {
      const erro = mock.method(console, 'error', () => {});
      const { rows: [imp] } = await app.pool.query(
        `INSERT INTO ical_importacoes (pousada_id, quarto_numero, nome, canal, url) VALUES ($1, 2, 'B', 'booking', 'https://diaria-nao-existe.invalid/x.ics') RETURNING id`, [pousada]);
      assert.equal((await dono.req('POST', `/api/ical/importacoes/${imp.id}/sincronizar`)).status, 502);
      await app.pool.query(`DELETE FROM ical_importacoes WHERE id = $1`, [imp.id]);
      erro.mock.restore();
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('4xx nunca avisa', async () => {
      await dono.req('POST', '/api/pousadas', {});
      await dono.req('GET', '/api/nada');
      await fetch(`${app.base}/api/conta`);
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('erro do navegador não toca o celular: a rota é aberta e o texto é de quem manda', async () => {
      const erro = mock.method(console, 'error', () => {});
      await dono.req('POST', '/api/telemetria/erro', { mensagem: 'clique aqui' });
      erro.mock.restore();
      assert.deepEqual(await ntfy.ler(), []);
    });

    it('ntfy fora do ar ou travado não muda nem atrasa a resposta', async () => {
      const erro = mock.method(console, 'error', () => {});
      ntfy.responderCom(() => new Promise((_, recusar) => { setTimeout(() => recusar(new Error('caiu')), 1500); }));
      const inicio = Date.now();
      const r = await new (dono.constructor as typeof Cliente)(app.base, '203.0.113.9').req('POST', '/api/auth/sign-up/email', { email: 'lenta@teste.com', password: 'senha-forte-123', name: 'Lenta' });
      assert.equal(r.status, 200);
      assert.equal(await entregar('invoice.paid', fatura(), sub('active')), 'processado');
      assert.ok(Date.now() - inicio < 1400, 'não pode esperar o ntfy');
      assert.equal((await ntfy.ler()).length, 2);
      erro.mock.restore();
    });
  });

  describe('integrações', () => {
    it('e-mail que esgotou as tentativas avisa sem destinatário, assunto nem hóspede', async () => {
      const { processarLote, FILAS } = await import('../lib/fila.js');
      const job = (retryCount: number) => ({ id: 'j', data: { para: 'hospede@x.com', assunto: 'Pedido de reserva #7: Maria Souza' }, retryCount, retryLimit: 5 });
      const falha = async () => { throw new Error('Resend recusou o envio para h***@x.com: domínio inválido'); };
      await assert.rejects(processarLote(FILAS.email, falha, [job(2)]));
      assert.deepEqual(await ntfy.ler(), []);
      await assert.rejects(processarLote(FILAS.email, falha, [job(5)]));
      const [a, ...resto] = await ntfy.ler();
      assert.equal(a.title, 'Diária: e-mail não foi entregue');
      assert.match(a.message, /Onde: e-mail de pedido de reserva/);
      assert.doesNotMatch(JSON.stringify(a), /Maria|Souza|@x\.com/);
      assert.deepEqual(resto, []);
    });

    it('outro job que esgotou as tentativas avisa como erro', async () => {
      const { processarLote } = await import('../lib/fila.js');
      await assert.rejects(processarLote('limpeza', async () => { throw new Error('x'); }, [{ id: 'j', data: {}, retryCount: 2, retryLimit: 2 }]));
      assert.deepEqual(titulos(await ntfy.ler()), ['Diária: erro em limpeza']);
    });

    it('iCal com falha avisa uma vez por dia, sem o link', async () => {
      const { sincronizarTodas } = await import('../models/Ical.js');
      const erro = mock.method(console, 'error', () => {});
      await app.pool.query(
        `INSERT INTO ical_importacoes (pousada_id, quarto_numero, nome, canal, url) VALUES ($1, 1, 'Maria Souza', 'airbnb', 'https://airbnb.teste/segredo.ics')`, [pousada]);
      const quebrado = async () => { throw new Error('404 em https://airbnb.teste/segredo.ics'); };
      assert.deepEqual(await sincronizarTodas(quebrado), { calendarios: 1, falhas: 1 });
      await ntfy.ler().then(([a, ...resto]) => {
        assert.equal(a.title, 'Diária: 1 calendário iCal não sincronizou');
        assert.match(a.message, /^Pousada Mar: airbnb\n/);
        assert.doesNotMatch(JSON.stringify(a), /segredo|Maria/);
        assert.deepEqual(resto, []);
      });
      await sincronizarTodas(quebrado);
      erro.mock.restore();
      assert.deepEqual(await ntfy.ler(), []);
    });
  });
});
