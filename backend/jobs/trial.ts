/**
 * E-mails do teste de 14 dias: boas-vindas na criação da pousada, aviso quando
 * faltam 3 dias e aviso do fim.
 *
 * Só para o dono de pousada ainda em teste: quem assinou, tem cortesia ou é
 * coberta pelo plano Rede de outra não recebe.
 *
 * Não é importado por lib/fila.ts no topo: passa por lib/email.ts, que registra
 * trabalhador na fila. Ver a nota em jobs/reconciliacaoStripe.ts.
 */
import { pool } from '../db/index.js';
import { CODIGOS_PLANO, PLANOS, type Plano } from '../config/planos.js';
import { enviarAvisoDoTrial, type TipoDeAvisoDoTrial } from '../lib/email.js';
import { billingHabilitado } from '../lib/stripe.js';
import AssinaturaModel from '../models/Assinatura.js';
import { limitesVigentes, motivosParaNaoCaber } from '../utils/assinatura.js';

/**
 * Teste vencido há mais tempo que isso não gera aviso. Cobre um dia de serviço
 * parado e impede que a primeira execução escreva para quem testou há meses.
 */
const DIAS_PARA_AVISAR_O_FIM = 2;

interface Alvo {
  pousadaId: number;
  pousada: string;
  userId: string;
  nome: string;
  email: string;
  terminaEm: Date;
}

const ALVOS = `
  SELECT a.pousada_id AS "pousadaId", p.nome AS pousada, u.id AS "userId", u.name AS nome, u.email, a.trial_termina_em AS "terminaEm"
    FROM assinaturas a
    JOIN pousadas p ON p.id = a.pousada_id AND p.excluida_em IS NULL
    JOIN user_pousadas up ON up.pousada_id = a.pousada_id AND up.is_owner
    JOIN "user" u ON u.id = up.user_id
   WHERE a.status = 'trial' AND a.trial_termina_em IS NOT NULL`;

/** O plano mais barato em que a pousada cabe hoje. */
async function planoIndicado(pousadaId: number): Promise<Plano> {
  const uso = await AssinaturaModel.usoDaPousada(pousadaId, pousadaId);
  const codigo = CODIGOS_PLANO.find((c) => motivosParaNaoCaber(uso, limitesVigentes({ status: 'ativa', plano: c })).length === 0);
  return PLANOS[codigo ?? 'rede'];
}

/**
 * Marca antes de enfileirar, e desfaz se a fila recusar: duas execuções ao mesmo
 * tempo não mandam em dobro. Depois de enfileirado, as retentativas são da fila,
 * com a chave de idempotência do Resend.
 */
async function avisar(tipo: TipoDeAvisoDoTrial, alvo: Alvo): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO trial_avisos (user_id, tipo) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [alvo.userId, tipo],
  );
  if (!rowCount) return false;
  try {
    const plano = await planoIndicado(alvo.pousadaId);
    await enviarAvisoDoTrial(tipo, alvo.email, {
      chave: `trial-${tipo}-${alvo.userId}`,
      nome: alvo.nome,
      pousada: alvo.pousada,
      terminaEm: alvo.terminaEm,
      plano: { nome: plano.nome, precoMensalCentavos: plano.precoMensalCentavos },
    });
    return true;
  } catch (err) {
    await pool.query(`DELETE FROM trial_avisos WHERE user_id = $1 AND tipo = $2`, [alvo.userId, tipo]);
    throw err;
  }
}

/** Na criação da pousada. Teste que já nasce vencido (o prazo é por pessoa) não ganha boas-vindas. */
export async function boasVindasDoTrial(pousadaId: number): Promise<boolean> {
  if (!billingHabilitado()) return false;
  const { rows: [alvo] } = await pool.query<Alvo>(`${ALVOS} AND a.pousada_id = $1 AND a.trial_termina_em > now() LIMIT 1`, [pousadaId]);
  return alvo ? avisar('boas_vindas', alvo) : false;
}

/** De hora em hora, no horário comercial. */
export async function avisosDoTrial(): Promise<{ enviados: number; falhas: number }> {
  if (!billingHabilitado()) return { enviados: 0, falhas: 0 };
  const { rows } = await pool.query<Alvo & { tipo: TipoDeAvisoDoTrial }>(
    `SELECT * FROM (
       SELECT alvo.*, CASE WHEN "terminaEm" <= now() THEN 'fim' ELSE 'faltam_3_dias' END AS tipo FROM (${ALVOS}) alvo
     ) c
     WHERE "terminaEm" > now() - make_interval(days => $1) AND "terminaEm" <= now() + interval '3 days'
       AND NOT EXISTS (SELECT 1 FROM trial_avisos t WHERE t.user_id = c."userId" AND t.tipo = c.tipo)
     ORDER BY "terminaEm" LIMIT 500`,
    [DIAS_PARA_AVISAR_O_FIM],
  );
  let enviados = 0;
  let falhas = 0;
  for (const { tipo, ...alvo } of rows) {
    try {
      if (await avisar(tipo, alvo)) enviados++;
    } catch (err) {
      falhas++;
      console.error(`[Trial] aviso ${tipo} da pousada ${alvo.pousadaId} falhou:`, err instanceof Error ? err.message : err);
    }
  }
  return { enviados, falhas };
}
