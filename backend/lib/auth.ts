import { betterAuth } from 'better-auth';
import { getOAuthState } from 'better-auth/api';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { sendContaExistenteEmail, sendPasswordResetEmail, sendVerificationEmail as sendVerifEmail } from './email.js';
import { origensPermitidas, urlDoApp } from '../utils/origens.js';
import { sanearOrigem } from '../utils/origem.js';
import { contextoDosCabecalhos, registrarCadastro } from './conversoes.js';
import { avisarContaNova } from './avisosDoNegocio.js';
import { antesDeAutenticar, depoisDeAutenticar } from './protecaoLogin.js';

// Better Auth Secret (required)
const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) {
  console.error('ERRO CRÍTICO: BETTER_AUTH_SECRET não definido nas variáveis de ambiente');
  process.exit(1);
}

/** O frontend pergunta (GET /api/config) para só mostrar o botão quando funciona. */
export const googleConfigurado = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

// Base URL for Better Auth
const baseURL = process.env.BETTER_AUTH_URL || 'http://localhost:4000';

const HORAS_PARA_CONFIRMAR = 24;

export const auth = betterAuth({
  // Secret key for signing tokens
  secret,

  // Base URL for callbacks
  baseURL,

  // Database adapter using Drizzle
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),

  // Email and password authentication
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 100,
    // Login só depois de confirmar o e-mail.
    //
    // Sem isto, qualquer um cadastrava o e-mail de outra pessoa com uma senha
    // própria; quando a dona real entrava depois pelo Google, a conta podia
    // ser ligada à existente — e quem tinha a senha continuava dentro. Também
    // bloqueia a fábrica de contas com e-mail inventado.
    requireEmailVerification: true,
    // Quem redefine a senha pode estar justamente expulsando um invasor: toda
    // sessão aberta da conta cai junto.
    revokeSessionsOnPasswordReset: true,
    // Cadastro com um e-mail que já tem conta: a tela responde igual ao cadastro
    // novo (não revela que a conta existe), e quem decide o que chega é o
    // e-mail. Antes não saía nenhum, e a tela dizia "enviamos um link".
    onExistingUserSignUp: async ({ user }) => {
      if (user.emailVerified) {
        await sendContaExistenteEmail(user.email, user.name, urlDoApp());
        return;
      }
      await auth.api.sendVerificationEmail({
        body: { email: user.email, callbackURL: `${urlDoApp()}/onboarding` },
      });
    },
    sendResetPassword: async ({ user, url }) => {
      await sendPasswordResetEmail(user.email, user.name, url);
    },
  },

  // Email verification
  emailVerification: {
    // O padrão é 1 hora: quem se cadastrava à noite e abria o e-mail de manhã
    // já encontrava o link vencido. O prazo vai escrito no e-mail.
    expiresIn: HORAS_PARA_CONFIRMAR * 60 * 60,
    sendOnSignUp: true,
    // Quem tenta entrar sem ter confirmado recebe um link novo na hora, em vez
    // de ficar preso numa mensagem de erro.
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendVerifEmail(user.email, user.name, url, HORAS_PARA_CONFIRMAR);
    },
  },

  // Social providers
  // Só registra o Google quando há credencial: um provedor com id vazio
  // aparecia como opção e falhava no meio do fluxo.
  socialProviders: googleConfigurado ? {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
      // Sem `accessType: 'offline'`: o app só usa o Google para login, então
      // guardar refresh token (acesso permanente à conta Google do usuário)
      // seria dado pessoal coletado sem finalidade — o que a LGPD veda.
      prompt: 'select_account',
    },
  } : {},

  // Session configuration
  // expiresIn = 12h absolute idle cap; updateAge = sliding refresh every 1h
  session: {
    expiresIn: 43200, // 12 hours
    updateAge: 60 * 60, // Update session every 1 hour
    // Desligado: com o cache no cookie, uma sessão revogada (senha trocada,
    // membro removido) continuava valendo até o cookie vencer. Toda requisição
    // autenticada já consulta o banco para achar o vínculo com a pousada.
    cookieCache: {
      enabled: false,
    },
  },

  // User configuration with additional fields
  user: {
    additionalFields: {
      role: {
        type: 'string',
        required: false,
        defaultValue: 'recepcao',
        input: false,
      },
      pousadaId: {
        type: 'number',
        required: false,
        input: false,
      },
      isOwner: {
        type: 'boolean',
        required: false,
        defaultValue: false,
        input: false,
      },
      // Atribuição de marketing enviada no cadastro (saneada no hook abaixo).
      origem: {
        type: 'json',
        required: false,
        input: true,
      },
    },
    changeEmail: {
      enabled: true,
    },
  },

  // A origem vem do navegador: só chaves conhecidas e texto curto entram.
  databaseHooks: {
    user: {
      create: {
        before: async (dados) => {
          let bruto = (dados as { origem?: unknown }).origem;
          if (!bruto) {
            // Cadastro pelo Google: a origem viaja no state do OAuth
            // (additionalData do signIn.social). Fora de um fluxo OAuth não há
            // state, e a leitura pode falhar — aí fica sem origem.
            try {
              bruto = ((await getOAuthState()) as Record<string, unknown> | null)?.origem;
            } catch { /* cadastro por e-mail */ }
          }
          return { data: { ...dados, origem: sanearOrigem(bruto) } };
        },
        // Conversão de cadastro para a Meta (com consentimento). Pela fila e sem
        // await: falha de medição não pode atrapalhar o cadastro.
        after: async (usuario, ctx) => {
          avisarContaNova(usuario);
          const cabecalhos = (ctx as { request?: Request; headers?: Headers } | null | undefined);
          registrarCadastro(
            usuario as { id: string; email: string; origem?: unknown; createdAt?: Date },
            contextoDosCabecalhos(cabecalhos?.request?.headers ?? cabecalhos?.headers),
          ).catch((err) => console.error('[Conversões] cadastro:', err));
        },
      },
    },
  },

  // Advanced options
  advanced: {
    // Use secure cookies in production
    useSecureCookies: process.env.NODE_ENV === 'production',
    // Cross-site cookie settings
    crossSubDomainCookies: {
      enabled: false,
    },
  },

  // Trust host header for proper URL construction
  trustedOrigins: [...origensPermitidas(), baseURL],

  // Erro no retorno do Google (cancelou, link velho...) volta para a tela de
  // login do app com ?error=<código>, em vez da página crua da API.
  onAPIError: {
    errorURL: `${urlDoApp()}/entrar`,
  },

  // Rate limiting
  rateLimit: {
    enabled: true,
    window: 60, // 1 minute window
    max: 100, // Max 100 requests per window
  },

  // Endurecimento do login: trava de força bruta POR CONTA (não só por IP) e
  // política de senha no cadastro/redefinição/troca. Ver lib/protecaoLogin.ts.
  hooks: {
    before: antesDeAutenticar,
    after: depoisDeAutenticar,
  },
});

// Export auth type for client
export type Auth = typeof auth;
