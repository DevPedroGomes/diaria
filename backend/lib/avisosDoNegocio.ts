/**
 * O que o dono da Diária recebe sobre conta, teste, assinatura e integração:
 * quando avisar e com que texto. O envio e os tetos ficam em lib/avisoDoDono.ts.
 *
 * Os avisos de assinatura saem da comparação entre o estado gravado e o novo, e
 * não do tipo do evento: a mesma compra gera três ou quatro eventos no Stripe, em
 * qualquer ordem, e só um deles muda o estado.
 */
import type Stripe from 'stripe';
import { pool } from '../db/index.js';
import { PLANOS, type Ciclo, type CodigoPlano } from '../config/planos.js';
import StaffInviteModel from '../models/StaffInvite.js';
import type { StatusAssinatura } from '../utils/assinatura.js';
import { TIMEZONE } from '../utils/datas.js';
import { avisarDono, avisarErro, avisarUmaVez, configuracaoDoNtfy, emSegundoPlano, linhas, umaLinha, type Aviso } from './avisoDoDono.js';

const HORA_MS = 60 * 60_000;
const DIA_MS = 24 * HORA_MS;

/** Os campos da assinatura que, mudando, interessam ao dono. */
export interface EstadoParaAviso {
  status: StatusAssinatura;
  plano: CodigoPlano | null;
  ciclo: Ciclo | null;
  cancelaNoFim: boolean;
  periodoTerminaEm: Date | null;
  stripeSubscriptionId: string | null;
}

export interface MudancaDeAssinatura {
  pousadaId: number;
  antes: EstadoParaAviso;
  depois: EstadoParaAviso;
  statusNoStripe: Stripe.Subscription.Status;
  /** Já houve fatura paga: separa a recuperação da primeira compra. */
  jaPagou: boolean;
}

type TipoDeFato =
  | 'assinatura_ativa' | 'pagamento_recusado' | 'compra_recusada' | 'pagamento_recuperado'
  | 'cancelamento_agendado' | 'assinatura_cancelada' | 'estorno'
  | 'contestacao_aberta' | 'contestacao_ganha' | 'contestacao_perdida';

/** Um acontecimento a avisar. Juntado na transação e enviado só depois do commit. */
export interface Fato {
  tipo: TipoDeFato;
  pousadaId: number;
  plano?: CodigoPlano | null;
  ciclo?: Ciclo | null;
  valorCentavos?: number | null;
  /** Total já devolvido da cobrança, quando há mais de um estorno. */
  totalCentavos?: number | null;
  moeda?: string | null;
  ate?: Date | null;
  /** Só avisa de novo com a mesma chave depois de um dia. */
  chave?: string;
}

const TEXTOS: Record<TipoDeFato, { titulo: string; prioridade: Aviso['prioridade']; etiqueta: string; nota?: string }> = {
  assinatura_ativa: { titulo: 'assinatura ativa', prioridade: 4, etiqueta: 'moneybag' },
  pagamento_recusado: { titulo: 'pagamento recusado', prioridade: 4, etiqueta: 'warning', nota: 'renovação; o acesso segue durante a tolerância' },
  compra_recusada: { titulo: 'primeira compra recusada', prioridade: 4, etiqueta: 'warning', nota: 'a pessoa tentou assinar e o pagamento não passou' },
  pagamento_recuperado: { titulo: 'pagamento recuperado', prioridade: 4, etiqueta: 'white_check_mark' },
  cancelamento_agendado: { titulo: 'cancelamento agendado', prioridade: 4, etiqueta: 'hourglass' },
  assinatura_cancelada: { titulo: 'assinatura cancelada', prioridade: 4, etiqueta: 'x' },
  estorno: { titulo: 'estorno', prioridade: 4, etiqueta: 'money_with_wings' },
  contestacao_aberta: { titulo: 'contestação de pagamento', prioridade: 5, etiqueta: 'rotating_light', nota: 'há prazo para responder no painel do Stripe; o acesso fica bloqueado até o desfecho' },
  contestacao_ganha: { titulo: 'contestação ganha', prioridade: 4, etiqueta: 'white_check_mark' },
  contestacao_perdida: { titulo: 'contestação perdida', prioridade: 5, etiqueta: 'rotating_light' },
};

/** O que a mudança de estado significa. Sem mudança de estado, nada. */
export function fatosDaMudanca(m: MudancaDeAssinatura, valorCentavos?: number | null, moeda?: string | null): Fato[] {
  const { antes, depois } = m;
  const base = { pousadaId: m.pousadaId, plano: depois.plano, ciclo: depois.ciclo };

  if (depois.status !== antes.status) {
    if (depois.status === 'ativa') {
      const recuperou = antes.status === 'inadimplente' && m.jaPagou && antes.stripeSubscriptionId === depois.stripeSubscriptionId;
      return [{ ...base, tipo: recuperou ? 'pagamento_recuperado' : 'assinatura_ativa', valorCentavos, moeda }];
    }
    // `incomplete` também vira inadimplente, mas é a primeira compra no meio do
    // caminho: quem avisa dela é a fatura recusada.
    if (depois.status === 'inadimplente' && (m.statusNoStripe === 'past_due' || m.statusNoStripe === 'unpaid')) {
      return [{ ...base, tipo: 'pagamento_recusado', valorCentavos, moeda }];
    }
    // Compra que nunca foi paga e expirou não é cliente perdido.
    if (depois.status === 'cancelada' && m.statusNoStripe !== 'incomplete_expired') {
      return [{ ...base, tipo: 'assinatura_cancelada' }];
    }
    return [];
  }
  if (depois.status === 'ativa' && depois.cancelaNoFim && !antes.cancelaNoFim) {
    return [{ ...base, tipo: 'cancelamento_agendado', ate: depois.periodoTerminaEm }];
  }
  return [];
}

const dinheiro = (centavos: number, moeda?: string | null) =>
  (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: (moeda || 'brl').toUpperCase() });

const dia = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: TIMEZONE, day: '2-digit', month: '2-digit', year: 'numeric' });

const nomeDoPlano = (plano?: CodigoPlano | null, ciclo?: Ciclo | null) =>
  (plano ? `${PLANOS[plano].nome}${ciclo ? ` ${ciclo}` : ''}` : null);

interface Contato {
  pousada: string;
  nome: string | null;
  email: string | null;
}

async function contatoDaPousada(pousadaId: number): Promise<Contato> {
  const { rows: [c] } = await pool.query<Contato>(
    `SELECT p.nome AS pousada, u.name AS nome, u.email
       FROM pousadas p
       LEFT JOIN user_pousadas up ON up.pousada_id = p.id AND up.is_owner
       LEFT JOIN "user" u ON u.id = up.user_id
      WHERE p.id = $1 LIMIT 1`,
    [pousadaId],
  );
  return c ?? { pousada: `pousada ${pousadaId}`, nome: null, email: null };
}

const linhasDoContato = (c: Contato): Array<[string, string | null]> => [['Dono', c.nome], ['E-mail', c.email]];

export function avisoDoFato(f: Fato, c: Contato): Aviso {
  const t = TEXTOS[f.tipo];
  const temTotal = f.totalCentavos != null && f.totalCentavos !== f.valorCentavos;
  return {
    titulo: `${t.titulo}: ${umaLinha(c.pousada)}`,
    mensagem: linhas([
      ...linhasDoContato(c),
      ['Plano', nomeDoPlano(f.plano, f.ciclo)],
      ['Valor', f.valorCentavos ? dinheiro(f.valorCentavos, f.moeda) : null],
      ['Total devolvido', temTotal ? dinheiro(f.totalCentavos!, f.moeda) : null],
      ['Vale até', f.ate ? dia(f.ate) : null],
      ['Obs.', t.nota],
    ]),
    prioridade: t.prioridade,
    etiquetas: [t.etiqueta],
  };
}

/** Depois do commit, sem esperar. A busca do nome da pousada também é em segundo plano. */
export function avisarFatos(fatos: Fato[]): void {
  if (fatos.length === 0 || !configuracaoDoNtfy()) return;
  emSegundoPlano(async () => {
    for (const f of fatos) {
      const aviso = avisoDoFato(f, await contatoDaPousada(f.pousadaId));
      if (f.chave) avisarUmaVez(f.chave, DIA_MS, aviso);
      else avisarDono(aviso);
    }
  });
}

/** Conta nova. Quem foi convidado para uma equipe é funcionário, não cliente. */
export function avisarContaNova(usuario: { name?: string | null; email: string }): void {
  if (!configuracaoDoNtfy()) return;
  emSegundoPlano(async () => {
    if (await StaffInviteModel.temConvitePendente(usuario.email)) return;
    avisarDono({
      titulo: `conta nova: ${umaLinha(usuario.name || usuario.email)}`,
      mensagem: linhas([['E-mail', usuario.email]]),
      prioridade: 3,
      etiquetas: ['bust_in_silhouette'],
    });
  });
}

export function avisarTesteIniciado(pousadaId: number): void {
  if (!configuracaoDoNtfy()) return;
  emSegundoPlano(async () => {
    const c = await contatoDaPousada(pousadaId);
    const { rows: [a] } = await pool.query<{ ate: Date | null }>(`SELECT trial_termina_em AS ate FROM assinaturas WHERE pousada_id = $1`, [pousadaId]);
    avisarDono({
      titulo: `teste iniciado: ${umaLinha(c.pousada)}`,
      mensagem: linhas([...linhasDoContato(c), ['Plano', 'teste grátis'], ['Vale até', a?.ate ? dia(a.ate) : null]]),
      prioridade: 3,
      etiquetas: ['seedling'],
    });
  });
}

const ESTADOS: Record<StatusAssinatura, string> = {
  trial: 'teste', ativa: 'ativa', inadimplente: 'inadimplente', suspensa: 'suspensa', cancelada: 'cancelada', cortesia: 'cortesia',
};

/** O que a reconciliação acertou nesta assinatura; null se já estava certa. */
export function descreverCorrecao({ antes, depois }: MudancaDeAssinatura): string | null {
  const partes: string[] = [];
  if (antes.status !== depois.status) partes.push(`${ESTADOS[antes.status]} → ${ESTADOS[depois.status]}`);
  if (antes.plano !== depois.plano || antes.ciclo !== depois.ciclo) {
    partes.push(`plano ${nomeDoPlano(antes.plano, antes.ciclo) ?? 'nenhum'} → ${nomeDoPlano(depois.plano, depois.ciclo) ?? 'nenhum'}`);
  }
  if (antes.cancelaNoFim !== depois.cancelaNoFim) partes.push(depois.cancelaNoFim ? 'cancelamento agendado' : 'cancelamento desfeito');
  if (antes.periodoTerminaEm?.getTime() !== depois.periodoTerminaEm?.getTime()) {
    partes.push(`período até ${depois.periodoTerminaEm ? dia(depois.periodoTerminaEm) : 'sem data'}`);
  }
  return partes.length ? partes.join(', ') : null;
}

const NOMES_POR_AVISO = 5;

/** A reconciliação só corrige o que o webhook deixou passar: é sinal de defeito nele. */
export function avisarReconciliacao(correcoes: Array<{ pousadaId: number; texto: string }>): void {
  if (correcoes.length === 0 || !configuracaoDoNtfy()) return;
  emSegundoPlano(async () => {
    const itens: Array<[string, string]> = [];
    for (const c of correcoes.slice(0, NOMES_POR_AVISO)) itens.push([umaLinha((await contatoDaPousada(c.pousadaId)).pousada), c.texto]);
    const resto = correcoes.length - itens.length;
    avisarDono({
      titulo: `reconciliação corrigiu ${correcoes.length} ${correcoes.length === 1 ? 'assinatura' : 'assinaturas'}`,
      mensagem: linhas([
        ...itens,
        ['E mais', resto > 0 ? `${resto}` : null],
        ['O que fazer', 'o webhook do Stripe deixou isso passar; confira as entregas no painel do Stripe'],
      ]),
      prioridade: 4,
      etiquetas: ['wrench'],
    });
  });
}

/** Só com o cabeçalho presente: sem ele é varredura, não o Stripe. */
export function avisarWebhookRecusado(): void {
  avisarUmaVez('webhook-assinatura', HORA_MS, {
    titulo: 'webhook do Stripe recusado',
    mensagem: 'A assinatura do evento não confere. Se as entregas aparecem com falha no painel do Stripe, confira STRIPE_WEBHOOK_SECRET: sem o webhook, quem paga não é ativado.',
    prioridade: 4,
    etiquetas: ['warning'],
  });
}

/** Um por dia, somando todas as pousadas: o link quebrado continua quebrado a cada 30 minutos. */
export function avisarIcalComFalha(falhas: Array<{ pousadaId: number; canal: string }>): void {
  if (falhas.length === 0 || !configuracaoDoNtfy()) return;
  emSegundoPlano(async () => {
    const itens: Array<[string, string]> = [];
    for (const f of falhas.slice(0, NOMES_POR_AVISO)) itens.push([umaLinha((await contatoDaPousada(f.pousadaId)).pousada), f.canal]);
    avisarUmaVez('ical', DIA_MS, {
      titulo: `${falhas.length} ${falhas.length === 1 ? 'calendário iCal não sincronizou' : 'calendários iCal não sincronizaram'}`,
      mensagem: linhas([...itens, ['Risco', 'reserva feita na OTA pode não bloquear o quarto. Próximo aviso só daqui a um dia.']]),
      prioridade: 4,
      etiquetas: ['calendar'],
    });
  });
}

/**
 * O assunto pode levar o nome de um hóspede (pedido de reserva, conversa de
 * WhatsApp): no aviso vai só de que tipo de e-mail se trata.
 */
const TIPOS_DE_EMAIL: Array<[string, string]> = [
  ['Confirme seu e-mail', 'confirmação de cadastro'],
  ['Redefinir sua senha', 'redefinição de senha'],
  ['Você já tem uma conta', 'conta já existente'],
  ['Convite para a equipe', 'convite de equipe'],
  ['Pedido de reserva', 'pedido de reserva'],
  ['WhatsApp:', 'conversa para a equipe'],
  ['Pix alterado', 'alteração do Pix'],
  ['Seu teste do Diária', 'aviso do teste grátis'],
];

export function tipoDoEmail(assunto: unknown): string {
  return TIPOS_DE_EMAIL.find(([inicio]) => String(assunto ?? '').startsWith(inicio))?.[1] ?? 'outro';
}

/** E-mail que esgotou as tentativas e foi para a fila de mortos. */
export function avisarEmailQueDesistiu(erro: unknown, assunto: unknown): void {
  avisarErro({ titulo: 'e-mail não foi entregue', onde: `e-mail de ${tipoDoEmail(assunto)}, depois de todas as tentativas`, erro });
}
