import type Stripe from 'stripe';
import { Router, Request, Response } from 'express';
import { criarLimitador } from '../utils/limitadores.js';
import AssinaturaModel from '../models/Assinatura.js';
import PousadaModel from '../models/Pousada.js';
import AuditoriaModel from '../models/Auditoria.js';
import { requireOwner } from '../middleware/auth.js';
import { billingHabilitado, stripe } from '../lib/stripe.js';
import { PLANOS, ehCiclo, ehCodigoPlano, planosVendaveis, stripePriceId, type CodigoPlano } from '../config/planos.js';
import { limitesVigentes, motivosParaNaoCaber, temAssinaturaViva, type UsoAtual } from '../utils/assinatura.js';
import { lerDocumentoFiscal } from '../utils/documentoFiscal.js';
import { abrirCheckout, customerDaPousada, metadataDaAssinatura, pagamentoEmConfirmacao } from '../lib/checkout.js';
import { aplicarAssinaturaAgora } from './stripe-webhook.js';
import { urlDoApp } from '../utils/origens.js';
import { chaveDeRateLimit } from '../utils/rede.js';
import { contextoDaRequisicao, guardarContextoDoCheckout } from '../lib/conversoes.js';

const router = Router();

// Criar sessão no Stripe custa uma chamada externa. Limite estreito para que um
// clique repetido não vire dezenas de sessões abertas nem uma conta inflada.
const limiteDeSessao = criarLimitador('checkout', {
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req: any) => req.user?.id || chaveDeRateLimit(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { sucesso: false, mensagem: 'Muitas tentativas. Tente novamente em alguns minutos.' },
});

function exigirBilling(res: Response): boolean {
  if (billingHabilitado()) return true;
  res.status(503).json({
    sucesso: false,
    codigo: 'BILLING_OFF',
    mensagem: 'Cobrança ainda não está ativa neste ambiente.',
  });
  return false;
}


/** Pousada coberta pelo Rede de outra não tem assinatura própria para mexer. */
function recusarSeCoberta(row: { cobertaPorPousadaId: number | null } | null, res: Response): boolean {
  if (!row?.cobertaPorPousadaId) return false;
  res.status(409).json({
    sucesso: false,
    codigo: 'BILLING_COBERTA',
    mensagem: 'Esta pousada está incluída no plano Rede de outra pousada sua. Gerencie a assinatura por lá.',
  });
  return true;
}

/**
 * Status do Stripe em que a assinatura ainda cobra ou pode voltar a cobrar.
 * `incomplete` fica fora: é compra que não foi paga, e trava a nova tentativa por
 * até 23 h se contar como assinatura.
 */
const STATUS_VIVOS_NO_STRIPE: string[] = ['active', 'trialing', 'past_due', 'unpaid', 'paused'];

function recusarJaAssina(res: Response, status: string) {
  return res.status(409).json({
    sucesso: false,
    codigo: 'BILLING_JA_ASSINA',
    mensagem: status === 'ativa'
      ? 'Você já tem uma assinatura. Use "Mudar para este plano" para trocar.'
      : 'Sua assinatura tem um pagamento pendente. Regularize em "Gerenciar assinatura".',
    usarTrocaDePlano: status === 'ativa',
  });
}

/** Compra anterior com o pagamento a caminho: outra agora cobraria duas vezes. */
async function recusarSeEmConfirmacao(naoPagas: Stripe.Subscription[], res: Response): Promise<boolean> {
  for (const compra of naoPagas) {
    if (!(await pagamentoEmConfirmacao(compra))) continue;
    res.status(409).json({
      sucesso: false,
      codigo: 'BILLING_EM_CONFIRMACAO',
      mensagem: 'Seu pagamento anterior ainda está sendo confirmado. Aguarde alguns minutos antes de tentar de novo.',
    });
    return true;
  }
  return false;
}

/** O que a pessoa quer comprar. null = pedido recusado, resposta já enviada. */
function lerPedidoDeCompra(req: Request, res: Response) {
  const { plano, ciclo } = req.body ?? {};
  if (!ehCodigoPlano(plano) || !ehCiclo(ciclo)) {
    res.status(400).json({ sucesso: false, mensagem: 'Plano ou ciclo inválido' });
    return null;
  }

  const priceId = stripePriceId(plano, ciclo);
  if (!priceId) {
    res.status(503).json({
      sucesso: false,
      mensagem: 'Este plano ainda não está disponível para contratação.',
    });
    return null;
  }
  const documento = lerDocumentoFiscal(req.body.documento);
  if (!documento) {
    res.status(400).json({
      sucesso: false, codigo: 'BILLING_DOCUMENTO', mensagem: 'Informe um CPF ou CNPJ válido para a nota fiscal.',
    });
    return null;
  }
  return { plano, ciclo, priceId, documento };
}

/** O uso de hoje estoura os limites do plano escolhido? Responde 409 com o motivo. */
function recusarSeNaoCabe(uso: UsoAtual, plano: CodigoPlano, res: Response): boolean {
  const motivos = motivosParaNaoCaber(uso, limitesVigentes({ status: 'ativa', plano }));
  if (motivos.length === 0) return false;
  res.status(409).json({
    sucesso: false,
    codigo: 'BILLING_NAO_CABE',
    mensagem: `O plano ${PLANOS[plano].nome} não comporta o uso atual: ${motivos.join('; ')}.`,
  });
  return true;
}

/**
 * GET /api/billing/situacao
 * Estado da assinatura do tenant ativo. Base do banner de trial e da tela de
 * planos. Qualquer membro pode ler — quem não é dono precisa entender por que a
 * tela está bloqueada, mesmo sem poder resolver.
 */
router.get('/situacao', async (req: Request, res: Response) => {
  const pousadaId = req.user?.pousadaId;
  if (!pousadaId) {
    return res.status(403).json({ sucesso: false, mensagem: 'Pousada não configurada', needsOnboarding: true });
  }

  const situacao = await AssinaturaModel.situacao(pousadaId);
  if (!situacao) {
    return res.json({ sucesso: true, billingHabilitado: billingHabilitado(), assinatura: null });
  }

  // Pousada coberta pelo Rede de outra: a tela mostra de quem é a assinatura,
  // em vez de oferecer planos para algo que já está pago.
  const pagadora = situacao.cobertaPor ? await PousadaModel.buscarPorId(situacao.cobertaPor) : null;

  res.json({
    sucesso: true,
    billingHabilitado: billingHabilitado(),
    cobertaPor: pagadora ? { pousadaId: pagadora.id, nome: pagadora.nome } : null,
    assinatura: {
      status: situacao.estado.status,
      plano: situacao.estado.plano,
      planoNome: situacao.estado.plano ? PLANOS[situacao.estado.plano].nome : null,
      ciclo: situacao.ciclo,
      assinaturaViva: situacao.assinaturaViva,
      cancelaNoFim: situacao.cancelaNoFim,
      trialTerminaEm: situacao.estado.trialTerminaEm,
      periodoTerminaEm: situacao.estado.periodoTerminaEm,
      liberado: situacao.veredito.liberado,
      motivo: situacao.veredito.motivo,
      diasRestantes: situacao.veredito.liberado ? situacao.veredito.diasRestantes ?? null : 0,
    },
    limites: situacao.limites,
    uso: { quartos: situacao.quartos, usuarios: situacao.usuarios, pousadas: situacao.pousadasDoDono },
  });
});

/**
 * GET /api/billing/planos
 * Só os planos com Price configurado no ambiente — um plano sem Price não é
 * vendável, e mostrá-lo levaria o usuário a um checkout que falha.
 */
router.get('/planos', async (req: Request, res: Response) => {
  const ciclo = req.query.ciclo === 'anual' ? 'anual' : 'mensal';
  res.json({
    sucesso: true,
    ciclo,
    planos: planosVendaveis(ciclo).map((p) => ({
      codigo: p.codigo,
      nome: p.nome,
      precoCentavos: ciclo === 'anual' ? p.precoAnualCentavos : p.precoMensalCentavos,
      maxQuartos: p.maxQuartos,
      maxUsuarios: p.maxUsuarios,
      maxPousadas: p.maxPousadas,
      destaques: p.destaques,
    })),
  });
});

/**
 * POST /api/billing/checkout
 * Abre uma sessão de checkout do Stripe. Só o dono — é quem tem a relação
 * comercial e o cartão.
 */
router.post('/checkout', requireOwner, limiteDeSessao, async (req: Request, res: Response) => {
  if (!exigirBilling(res)) return;

  const pousadaId = req.user!.pousadaId;
  if (!pousadaId) {
    return res.status(403).json({ sucesso: false, mensagem: 'Pousada não configurada' });
  }

  const pedido = lerPedidoDeCompra(req, res);
  if (!pedido) return;
  const { plano, ciclo, priceId, documento } = pedido;

  try {
    const [pousada, assinatura, uso] = await Promise.all([
      PousadaModel.buscarPorId(pousadaId),
      AssinaturaModel.buscarPorPousada(pousadaId),
      AssinaturaModel.usoDaPousada(pousadaId, pousadaId),
    ]);
    if (!pousada) {
      return res.status(404).json({ sucesso: false, mensagem: 'Pousada não encontrada' });
    }

    if (recusarSeCoberta(assinatura, res)) return;

    if (assinatura?.status === 'cortesia') {
      return res.status(409).json({ sucesso: false, mensagem: 'Esta conta é cortesia e não precisa de assinatura.' });
    }

    // Quem já assina troca de plano na assinatura existente. Um segundo
    // checkout criaria uma segunda assinatura: cobrança em dobro.
    if (assinatura && temAssinaturaViva(assinatura)) {
      return recusarJaAssina(res, assinatura.status);
    }

    // O teste aceita mais quartos que o Essencial e o Pousada. Sem esta conta, a
    // pessoa pagaria um plano em que não cabe e seria bloqueada logo depois.
    if (recusarSeNaoCabe(uso, plano, res)) return;

    const customerId = await customerDaPousada(
      { id: pousadaId, nome: pousada.nome, stripeCustomerId: assinatura?.stripeCustomerId ?? null }, req.user!.email,
    );

    // O banco pode estar atrás do Stripe (webhook atrasado ou perdido). Quem
    // manda em "já assina" é o Stripe, e aproveita para acertar o estado local.
    const assinaturasDoCliente = await stripe().subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
    const viva = assinaturasDoCliente.data.find((s) => STATUS_VIVOS_NO_STRIPE.includes(s.status));
    if (viva) {
      await aplicarAssinaturaAgora(viva);
      const local = await AssinaturaModel.buscarPorPousada(pousadaId);
      return recusarJaAssina(res, local?.status ?? 'ativa');
    }

    const naoPagas = assinaturasDoCliente.data.filter((s) => s.status === 'incomplete');
    if (await recusarSeEmConfirmacao(naoPagas, res)) return;

    const url = await abrirCheckout({ pousadaId, customerId, priceId, plano, ciclo, documento, naoPagas: naoPagas.map((s) => s.id) });

    // IP e user agent para o evento de assinatura, que sai do webhook sem navegador.
    guardarContextoDoCheckout(pousadaId, contextoDaRequisicao(req))
      .catch((e) => console.error('[Conversões] contexto do checkout:', e.message));

    AuditoriaModel.log(req.user!.id, 'checkout_iniciado', 'pousada', pousadaId, { plano, ciclo }, req.ip || null)
      .catch((e) => console.error('[Auditoria] checkout:', e.message));

    res.json({ sucesso: true, url });
  } catch (err) {
    console.error('[Billing] falha ao criar checkout:', err);
    res.status(502).json({ sucesso: false, mensagem: 'Não foi possível iniciar o pagamento. Tente novamente.' });
  }
});

/**
 * POST /api/billing/trocar-plano
 * Troca o plano (ou o ciclo) da assinatura existente, com pró-rata do Stripe.
 * Só o dono. Downgrade que deixaria a conta acima dos limites é recusado com
 * o motivo — melhor que aceitar e bloquear a operação no dia seguinte.
 */
router.post('/trocar-plano', requireOwner, limiteDeSessao, async (req: Request, res: Response) => {
  if (!exigirBilling(res)) return;

  const pousadaId = req.user!.pousadaId;
  if (!pousadaId) {
    return res.status(403).json({ sucesso: false, mensagem: 'Pousada não configurada' });
  }

  const { plano, ciclo } = req.body ?? {};
  if (!ehCodigoPlano(plano) || !ehCiclo(ciclo)) {
    return res.status(400).json({ sucesso: false, mensagem: 'Plano ou ciclo inválido' });
  }
  const priceId = stripePriceId(plano, ciclo);
  if (!priceId) {
    return res.status(503).json({ sucesso: false, mensagem: 'Este plano ainda não está disponível para contratação.' });
  }

  const [assinatura, pousada, situacao] = await Promise.all([
    AssinaturaModel.buscarPorPousada(pousadaId),
    PousadaModel.buscarPorId(pousadaId),
    AssinaturaModel.situacao(pousadaId),
  ]);
  if (recusarSeCoberta(assinatura, res)) return;
  if (!assinatura?.stripeSubscriptionId || assinatura.status !== 'ativa') {
    return res.status(409).json({
      sucesso: false,
      mensagem: assinatura?.status === 'inadimplente'
        ? 'Regularize o pagamento em "Gerenciar assinatura" antes de trocar de plano.'
        : 'Não há assinatura ativa para trocar. Escolha um plano para assinar.',
    });
  }
  if (assinatura.plano === plano && assinatura.ciclo === ciclo) {
    return res.status(400).json({ sucesso: false, mensagem: 'Este já é o seu plano atual.' });
  }

  const uso = { quartos: pousada?.numQuartos ?? 0, usuarios: situacao?.usuarios ?? 0, pousadas: situacao?.pousadasDoDono || 1 };
  if (recusarSeNaoCabe(uso, plano, res)) return;

  try {
    const atual = await stripe().subscriptions.retrieve(assinatura.stripeSubscriptionId);
    const item = atual.items.data[0];
    if (!item) throw new Error(`assinatura ${atual.id} sem item`);

    const atualizada = await stripe().subscriptions.update(atual.id, {
      items: [{ id: item.id, price: priceId }],
      // Cobra/credita a diferença proporcional. Trocar mensal<->anual faz o
      // Stripe faturar na hora, como esperado.
      proration_behavior: 'create_prorations',
      metadata: metadataDaAssinatura(pousadaId, plano, ciclo),
    });

    // A tela reflete na hora; o webhook que chegar depois reaplica o mesmo.
    await aplicarAssinaturaAgora(atualizada);

    AuditoriaModel.log(req.user!.id, 'plano_trocado', 'pousada', pousadaId, {
      de: { plano: assinatura.plano, ciclo: assinatura.ciclo }, para: { plano, ciclo },
    }, req.ip || null).catch((e) => console.error('[Auditoria] troca de plano:', e.message));

    res.json({ sucesso: true, mensagem: `Plano alterado para ${PLANOS[plano].nome}.` });
  } catch (err) {
    console.error('[Billing] falha ao trocar plano:', err);
    res.status(502).json({ sucesso: false, mensagem: 'Não foi possível trocar o plano agora. Tente novamente.' });
  }
});

/**
 * POST /api/billing/portal
 * Portal do Stripe: trocar cartão, ver faturas, cancelar. Existe para que o
 * dono resolva sozinho o que senão viraria suporte manual.
 */
router.post('/portal', requireOwner, limiteDeSessao, async (req: Request, res: Response) => {
  if (!exigirBilling(res)) return;

  const pousadaId = req.user!.pousadaId;
  const assinatura = pousadaId ? await AssinaturaModel.buscarPorPousada(pousadaId) : null;
  if (recusarSeCoberta(assinatura, res)) return;
  if (!assinatura?.stripeCustomerId) {
    return res.status(409).json({
      sucesso: false,
      mensagem: 'Nenhuma assinatura encontrada para gerenciar.',
    });
  }

  try {
    // A conta Stripe é compartilhada com outros produtos, e a configuração
    // padrão do portal é a de outro deles. STRIPE_PORTAL_CONFIGURATION (bpc_…)
    // aponta a do Diária: os seis preços, cartão, faturas e cancelamento.
    const configuracao = process.env.STRIPE_PORTAL_CONFIGURATION?.trim();
    const sessao = await stripe().billingPortal.sessions.create({
      customer: assinatura.stripeCustomerId,
      return_url: `${urlDoApp()}/assinatura`,
      ...(configuracao ? { configuration: configuracao } : {}),
    });
    res.json({ sucesso: true, url: sessao.url });
  } catch (err) {
    console.error('[Billing] falha ao abrir portal:', err);
    res.status(502).json({ sucesso: false, mensagem: 'Não foi possível abrir o portal de assinatura.' });
  }
});

export default router;
