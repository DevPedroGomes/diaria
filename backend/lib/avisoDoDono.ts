/**
 * Aviso no celular do dono da Diária, pelo ntfy próprio. Venda, recusa,
 * contestação e erro só iam para o log, e ninguém lê log de madrugada.
 *
 * - Sem NTFY_URL e NTFY_TOKEN nada sai (desenvolvimento, testes).
 * - Nunca lança e nunca segura quem chamou: a resposta ao cliente e a transação
 *   não dependem do ntfy.
 * - Nenhum dado de hóspede. Mensagem de erro pode repetir dado de gente, por isso
 *   passa por `limparErro`.
 *
 * Aqui fica só o envio e os tetos, sem banco: o erro avisado pode ser o próprio
 * banco. O texto dos avisos de venda está em lib/avisosDoNegocio.ts.
 */

/** Prioridades do ntfy: 3 é o padrão; 4 e 5 tocam mais alto. */
export type Prioridade = 3 | 4 | 5;

export interface Aviso {
  /** Sem o prefixo "Diária:", que entra no envio. */
  titulo: string;
  mensagem: string;
  prioridade: Prioridade;
  etiquetas: string[];
}

export interface ConfiguracaoDoNtfy {
  url: string;
  topico: string;
  token: string;
}

const PRAZO_MS = 5000;
const HORA_MS = 60 * 60_000;
export const TETO_DE_ERROS_POR_HORA = 8;

/** Liga só com URL https, tópico válido e token de acesso do ntfy. */
export function configuracaoDoNtfy(env: NodeJS.ProcessEnv = process.env): ConfiguracaoDoNtfy | null {
  const token = env.NTFY_TOKEN?.trim() ?? '';
  const topico = env.NTFY_TOPICO?.trim() || 'avisos';
  if (!token.startsWith('tk_') || !/^[A-Za-z0-9_-]{1,64}$/.test(topico)) return null;
  try {
    const url = new URL(env.NTFY_URL?.trim() ?? '');
    return url.protocol === 'https:' ? { url: url.origin, topico, token } : null;
  } catch {
    return null;
  }
}

/** No boot: configuração pela metade não pode parecer aviso ligado. */
export function registrarEstadoDosAvisos(): void {
  if (configuracaoDoNtfy()) console.log('[Aviso] avisos ao dono ligados (ntfy)');
  else if (process.env.NTFY_URL?.trim() || process.env.NTFY_TOKEN?.trim()) {
    console.warn('[Aviso] avisos ao dono DESLIGADOS: confira NTFY_URL (https), NTFY_TOPICO e NTFY_TOKEN (tk_...)');
  } else console.log('[Aviso] avisos ao dono desligados (sem NTFY_URL)');
}

const emVoo = new Set<Promise<unknown>>();

/** Roda sem segurar quem chamou. A falha fica no log. */
export function emSegundoPlano(tarefa: () => Promise<unknown>): void {
  const p = Promise.resolve()
    .then(tarefa)
    .catch((err) => console.error('[Aviso] falha ao montar o aviso:', limparErro(err)))
    .finally(() => emVoo.delete(p));
  emVoo.add(p);
}

/** Antes de o processo sair: espera os avisos que ainda estão indo, com prazo. */
export async function aguardarAvisos(prazoMs = 2000): Promise<void> {
  let prazo: NodeJS.Timeout | undefined;
  const limite = new Promise<void>((ok) => { prazo = setTimeout(ok, prazoMs); });
  const todos = async () => { while (emVoo.size > 0) await Promise.all(emVoo); };
  await Promise.race([todos(), limite]);
  clearTimeout(prazo);
}

async function enviar(aviso: Aviso): Promise<void> {
  const ntfy = configuracaoDoNtfy();
  if (!ntfy) return;
  try {
    const r = await fetch(`${ntfy.url}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ntfy.token}` },
      body: JSON.stringify({
        topic: ntfy.topico,
        title: umaLinha(`Diária: ${aviso.titulo}`, 140),
        message: aviso.mensagem.slice(0, 1500),
        priority: aviso.prioridade,
        tags: aviso.etiquetas,
      }),
      signal: AbortSignal.timeout(PRAZO_MS),
    });
    // fetch só rejeita em falha de rede: 401 ou 500 do ntfy chegam aqui.
    if (!r.ok) console.error(`[Aviso] ntfy respondeu ${r.status}`);
  } catch (err) {
    // Só o nome: a mensagem do fetch pode trazer o endereço.
    console.error('[Aviso] ntfy não respondeu:', err instanceof Error ? err.name : 'erro');
  }
}

/** Manda o aviso sem esperar. */
export function avisarDono(aviso: Aviso): void {
  if (!configuracaoDoNtfy()) return;
  emSegundoPlano(() => enviar(aviso));
}

const jaAvisados = new Map<string, number>();

/**
 * Como `avisarDono`, mas a mesma chave só toca de novo depois da janela. Contagem
 * em memória: reiniciar o processo pode repetir um aviso, nunca perder.
 */
export function avisarUmaVez(chave: string, janelaMs: number, aviso: Aviso, agora = Date.now()): boolean {
  if (!configuracaoDoNtfy()) return false;
  for (const [c, ate] of jaAvisados) if (ate <= agora) jaAvisados.delete(c);
  if (jaAvisados.has(chave)) return false;
  jaAvisados.set(chave, agora + janelaMs);
  avisarDono(aviso);
  return true;
}

const errosAvisados = new Map<string, number>();

export interface ErroParaAvisar {
  /** Onde quebrou: rota já como template, job ou serviço. */
  onde: string;
  erro?: unknown;
  requestId?: string;
  /** Padrão: "erro em <onde>". */
  titulo?: string;
}

/**
 * O mesmo erro avisa uma vez por hora, e no máximo TETO_DE_ERROS_POR_HORA
 * diferentes: uma queda geral não vira cem toques. O log continua com todos.
 */
export function avisarErro({ onde, erro, requestId, titulo }: ErroParaAvisar, agora = Date.now()): boolean {
  if (!configuracaoDoNtfy()) return false;
  for (const [chave, quando] of errosAvisados) if (agora - quando >= HORA_MS) errosAvisados.delete(chave);
  const detalhe = erro === undefined ? '' : limparErro(erro);
  const chave = `${onde}|${detalhe}`;
  if (errosAvisados.has(chave) || errosAvisados.size >= TETO_DE_ERROS_POR_HORA) return false;
  errosAvisados.set(chave, agora);
  avisarDono({
    titulo: titulo ?? `erro em ${onde}`,
    mensagem: linhas([
      ['Erro', detalhe],
      ['Onde', titulo ? onde : null],
      ['requestId', requestId],
      ['Detalhe', 'no log do backend. O mesmo erro só avisa de novo em 1 hora.'],
    ]),
    prioridade: 4,
    etiquetas: ['rotating_light'],
  });
  return true;
}

/** Para os testes: zera as contagens de "uma vez só". */
export function esquecerAvisados(): void {
  jaAvisados.clear();
  errosAvisados.clear();
}

/** Texto que veio de fora (nome, pousada) em uma linha e com tamanho contido. */
export function umaLinha(texto: string, max = 80): string {
  const t = texto.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** "Rótulo: valor", uma linha para cada valor preenchido. */
export function linhas(pares: Array<[string, string | null | undefined]>): string {
  return pares.flatMap(([rotulo, v]) => (v ? [`${rotulo}: ${umaLinha(v, 300)}`] : [])).join('\n');
}

/**
 * Nome do erro e primeira linha da mensagem, sem o que possa ser dado de alguém.
 * O Drizzle põe a consulta e os parâmetros na mensagem: vale o erro do Postgres,
 * que está em `cause`. Aspas duplas saem inteiras porque é nelas que o Postgres e
 * o JSON.parse citam o valor recebido.
 */
export function limparErro(erro: unknown): string {
  let e = erro;
  for (let i = 0; i < 5 && e instanceof Error && e.message.startsWith('Failed query') && e.cause; i++) e = e.cause;
  if (!(e instanceof Error)) return typeof e === 'string' ? limparTexto(e) : 'erro sem mensagem';
  if (e.message.startsWith('Failed query')) return limparTexto(`${e.name}: consulta ao banco falhou`);
  const codigo = (e as { code?: unknown }).code;
  return limparTexto(`${e.name}${typeof codigo === 'string' ? ` (${codigo})` : ''}: ${e.message}`);
}

function limparTexto(texto: string): string {
  return texto
    .split('\n')[0]
    .replace(/"[^"]*"?/g, '[valor]')
    .replace(/https?:\/\/\S+/gi, '[endereço]')
    .replace(/[^\s@'<>]+@[^\s@'<>,;]+/g, '[e-mail]')
    .replace(/\b(?:sk|rk|pk|whsec|tk|re)_\w+/g, '[chave]')
    .replace(/\b(?=[\w-]*\d)[\w-]{20,}/g, '[id]')
    .replace(/\+?\(?\d[\d\s().\-/]{5,}\d/g, '[número]')
    .slice(0, 200);
}
