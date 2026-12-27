/**
 * Endurecimento do login, fora de lib/auth.ts para não inchar a configuração do
 * better-auth.
 *
 * TRAVA POR CONTA (não só por IP): o authLimiter (app.ts) conta por IP, então
 * quem troca de IP tenta senha à vontade contra UMA conta. Aqui conta as falhas
 * por e-mail — independente do IP — no mesmo store do rate limit (Postgres,
 * compartilhado entre réplicas) e bloqueia a conta por um tempo ao estourar o
 * teto. O e-mail entra como hash, nunca em claro no banco de contadores.
 *
 * POLÍTICA DE SENHA: recusa senha fraca no cadastro, na redefinição e na troca.
 */
import { createHash } from 'node:crypto';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import { pool } from '../db/index.js';
import { StorePostgres } from '../utils/rateLimitStore.js';
import { senhaFraca } from '../utils/senhaFraca.js';

const JANELA_MS = 15 * 60 * 1000;    // janela da contagem por conta
const MAX_FALHAS_POR_CONTA = 10;     // falhas por conta na janela antes de travar

// Contador por conta no mesmo store do rate limit, com prefixo próprio: nunca
// soma com os limitadores por IP.
const porConta = new StorePostgres(pool, 'login-conta');
porConta.init({ windowMs: JANELA_MS } as never);

const chaveDaConta = (email: string) =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

function emailDoCorpo(corpo: unknown): string | null {
  const email = (corpo as { email?: unknown } | null)?.email;
  return typeof email === 'string' && email.includes('@') ? email : null;
}

// O contador fala com o Postgres direto. Como os limitadores do app
// (passOnStoreError), uma oscilação do banco não pode virar 500 no login: a
// falha aqui apenas deixa a tentativa seguir (o IP ainda é limitado em app.ts).
async function semQuebrarLogin<T>(op: () => Promise<T>): Promise<T | undefined> {
  try {
    return await op();
  } catch (err) {
    console.error('[protecaoLogin] contador indisponível:', err instanceof Error ? err.name : 'erro');
    return undefined;
  }
}

// Campo do corpo com a senha nova, por rota do better-auth.
const CAMPO_DA_SENHA: Record<string, string> = {
  '/sign-up/email': 'password',
  '/reset-password': 'newPassword',
  '/change-password': 'newPassword',
};

/**
 * Antes do endpoint: recusa senha fraca e barra a conta já travada por falhas.
 * A tentativa é contada aqui (o `after` zera no sucesso), então a trava vale
 * mesmo que o better-auth encerre a falha sem rodar o `after`.
 */
export const antesDeAutenticar = createAuthMiddleware(async (ctx) => {
  const campo = CAMPO_DA_SENHA[ctx.path];
  if (campo) {
    const motivo = senhaFraca((ctx.body as Record<string, unknown> | null)?.[campo]);
    if (motivo) throw new APIError('BAD_REQUEST', { message: motivo });
  }

  if (ctx.path === '/sign-in/email') {
    const email = emailDoCorpo(ctx.body);
    if (!email) return;
    const chave = chaveDaConta(email);
    const atual = await semQuebrarLogin(() => porConta.get(chave));
    if (atual && atual.totalHits >= MAX_FALHAS_POR_CONTA) {
      throw new APIError('TOO_MANY_REQUESTS', {
        message: 'Muitas tentativas de login nesta conta. Aguarde alguns minutos e tente de novo.',
      });
    }
    await semQuebrarLogin(() => porConta.increment(chave));
  }
});

/** Depois do login bem-sucedido: zera a contagem de falhas daquela conta. */
export const depoisDeAutenticar = createAuthMiddleware(async (ctx) => {
  const sucesso = Boolean((ctx.context as { newSession?: unknown }).newSession);
  if (ctx.path !== '/sign-in/email' || !sucesso) return;
  const email = emailDoCorpo(ctx.body);
  if (email) await semQuebrarLogin(() => porConta.resetKey(chaveDaConta(email)));
});
