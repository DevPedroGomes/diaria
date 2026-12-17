/**
 * Sessão de pagamento da assinatura no Stripe Checkout. Quem decide SE a pousada
 * pode assinar é routes/billing.ts; aqui fica só o que se manda ao Stripe.
 */
import { createHash } from 'node:crypto';
import type Stripe from 'stripe';
import type { Ciclo, CodigoPlano } from '../config/planos.js';
import AssinaturaModel from '../models/Assinatura.js';
import type { DocumentoFiscal } from '../utils/documentoFiscal.js';
import { urlDoApp } from '../utils/origens.js';
import { stripe } from './stripe.js';

/**
 * A conta Stripe é dividida com outros produtos. É por esta chave, na sessão e
 * na assinatura, que se sabe de quem é a venda.
 */
export const PRODUTO = 'diaria';

/** Metadata da assinatura. O `pousada_id` é por onde o webhook acha o tenant. */
export function metadataDaAssinatura(pousadaId: number, plano: CodigoPlano, ciclo: Ciclo): Record<string, string> {
  return { produto: PRODUTO, pousada_id: String(pousadaId), plano, ciclo };
}

/**
 * Customer da pousada. Reaproveita o que existe: um novo a cada checkout
 * espalharia o histórico de cobrança do mesmo cliente por vários registros.
 */
export async function customerDaPousada(
  pousada: { id: number; nome: string; stripeCustomerId: string | null },
  email: string,
): Promise<string> {
  if (pousada.stripeCustomerId) return pousada.stripeCustomerId;
  const customer = await stripe().customers.create({
    email,
    name: pousada.nome,
    // Liga o registro do Stripe ao nosso tenant. É por aqui que o webhook
    // reencontra a pousada quando o Stripe avisa de uma cobrança.
    metadata: { pousada_id: String(pousada.id) },
  }, {
    // Dois cliques simultâneos geram a MESMA requisição: o Stripe devolve
    // o mesmo customer em vez de criar dois.
    idempotencyKey: `customer-pousada-${pousada.id}`,
  });
  await AssinaturaModel.vincularCustomer(pousada.id, customer.id);
  // Relê: se outra requisição venceu a corrida, vale o customer dela.
  return (await AssinaturaModel.buscarPorPousada(pousada.id))?.stripeCustomerId ?? customer.id;
}

export interface PedidoDeCheckout {
  pousadaId: number;
  customerId: string;
  priceId: string;
  plano: CodigoPlano;
  ciclo: Ciclo;
  documento: DocumentoFiscal;
  /** Compras anteriores que não foram pagas: encerradas antes de abrir outra. */
  naoPagas?: string[];
}

/**
 * O pagamento desta compra está sendo confirmado agora? Encerrá-la neste momento
 * deixaria a pessoa cobrada e sem assinatura, ou pagando duas.
 */
export async function pagamentoEmConfirmacao(sub: Stripe.Subscription): Promise<boolean> {
  const fatura = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id;
  if (!fatura) return false;
  const pagamentos = await stripe().invoicePayments.list({ invoice: fatura, limit: 10, expand: ['data.payment.payment_intent'] });
  return pagamentos.data.some((p) => {
    const intent = p.payment?.payment_intent;
    return p.status === 'paid' || (typeof intent === 'object' && intent !== null && ['processing', 'succeeded'].includes(intent.status));
  });
}

/** Encerra a compra não paga, para o cartão recusado ontem não virar a segunda assinatura amanhã. */
async function encerrarCompraNaoPaga(id: string): Promise<void> {
  try {
    await stripe().subscriptions.cancel(id);
  } catch (err) {
    // Expirar a sessão de pagamento pode já ter encerrado a assinatura dela.
    const atual = await stripe().subscriptions.retrieve(id);
    if (atual.status !== 'canceled' && atual.status !== 'incomplete_expired') throw err;
  }
}

/** URL de pagamento. Devolve a sessão já aberta quando é o mesmo pedido. */
export async function abrirCheckout(p: PedidoDeCheckout): Promise<string | null> {
  // Mesma pousada + plano + ciclo + documento no mesmo minuto = a mesma sessão.
  // Impede que um duplo clique abra duas sessões que, pagas, virariam duas
  // assinaturas. O documento entra porque a chave também é a de idempotência, e
  // o Stripe recusa a mesma chave com parâmetros diferentes; resumido, porque
  // chave de idempotência fica em log.
  const janela = Math.floor(Date.now() / 60_000);
  const resumo = createHash('sha256').update(`${p.pousadaId}:${p.documento.numero}`).digest('hex').slice(0, 12);
  const chave = `checkout-${p.pousadaId}-${p.plano}-${p.ciclo}-${resumo}-${janela}`;

  // Sessão de checkout fica aberta por até 24h, e cada uma paga vira uma
  // assinatura. Só pode existir uma. A chave preserva o duplo clique: expirar a
  // sessão da mesma chave faria o Stripe repetir a resposta com a sessão morta.
  const abertas = await stripe().checkout.sessions.list({ customer: p.customerId, status: 'open', limit: 100 });
  const mesma = abertas.data.find((s) => s.metadata?.chave === chave);
  if (mesma?.url) return mesma.url;
  for (const aberta of abertas.data) {
    await stripe().checkout.sessions.expire(aberta.id);
  }
  for (const id of p.naoPagas ?? []) await encerrarCompraNaoPaga(id);

  // O documento vai na metadata, no mesmo lugar e nome dos outros produtos da
  // conta: a coleta do próprio Checkout (`tax_id_collection`) não atende o Brasil.
  const metadata = {
    ...metadataDaAssinatura(p.pousadaId, p.plano, p.ciclo),
    documento: p.documento.numero,
    documento_tipo: p.documento.tipo,
  };
  const sessao = await stripe().checkout.sessions.create({
    mode: 'subscription',
    customer: p.customerId,
    line_items: [{ price: p.priceId, quantity: 1 }],
    locale: 'pt-BR',
    ...enderecoParaNota(p.documento),
    // O trial de 14 dias é nosso, sem cartão: no checkout a cobrança começa
    // imediatamente. A tela avisa antes (components/billing/ConfirmarAssinatura).
    subscription_data: { metadata },
    metadata: { ...metadata, chave },
    success_url: `${urlDoApp()}/assinatura?status=sucesso`,
    cancel_url: `${urlDoApp()}/assinatura?status=cancelado`,
  }, {
    idempotencyKey: chave,
  });
  return sessao.url;
}

/**
 * A nota para empresa exige o endereço dela. O Checkout pede e, com
 * `customer_update`, grava no customer, onde fica para as próximas faturas.
 */
function enderecoParaNota(documento: DocumentoFiscal): Partial<Stripe.Checkout.SessionCreateParams> {
  return documento.tipo === 'cnpj'
    ? { billing_address_collection: 'required', customer_update: { address: 'auto' } }
    : {};
}
