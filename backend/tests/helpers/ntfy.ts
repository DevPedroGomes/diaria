/**
 * ntfy falso: troca o `fetch` global, guarda o que iria para o celular e deixa
 * passar o resto (os testes de rota falam com a aplicação por fetch).
 */
import { aguardarAvisos, esquecerAvisados } from '../../lib/avisoDoDono.js';

export interface Recebido {
  topic: string;
  title: string;
  message: string;
  priority: number;
  tags: string[];
}

export const NTFY = { NTFY_URL: 'https://ntfy.teste', NTFY_TOPICO: 'avisos', NTFY_TOKEN: 'tk_segredo_de_teste' };

export function ligarNtfy() {
  const original = globalThis.fetch;
  const recebidos: Recebido[] = [];
  const pedidos: Array<{ url: string; init: RequestInit }> = [];
  let responder: () => Promise<Response> = async () => new Response('{}');
  Object.assign(process.env, NTFY);
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url instanceof Request ? url.url : url);
    if (!u.startsWith(NTFY.NTFY_URL)) return original(url as never, init);
    pedidos.push({ url: u, init: init! });
    recebidos.push(JSON.parse(String(init?.body)));
    return responder();
  }) as typeof fetch;

  return {
    pedidos,
    responderCom(fn: () => Promise<Response>) { responder = fn; },
    /**
     * Espera chegarem `quantos` avisos e então lê. Para o que nasce de trabalho sem
     * await (o teste grátis avisa depois das boas-vindas): tempo fixo falha em máquina lenta.
     */
    async esperar(quantos: number): Promise<Recebido[]> {
      const limite = Date.now() + 5000;
      while (recebidos.length < quantos && Date.now() < limite) await new Promise((ok) => setTimeout(ok, 10));
      return this.ler();
    },
    /** Espera o que está a caminho e devolve os avisos desde a última leitura. */
    async ler(): Promise<Recebido[]> {
      // O `finish` da resposta e os hooks de cadastro rodam logo depois de o cliente receber.
      await new Promise((ok) => setTimeout(ok, 40));
      await aguardarAvisos(5000);
      return recebidos.splice(0);
    },
    /** Começa um caso do zero: sem avisos guardados nem contagem de repetidos. */
    async zerar() {
      await this.ler();
      pedidos.length = 0;
      responder = async () => new Response('{}');
      esquecerAvisados();
    },
    desligar() {
      globalThis.fetch = original;
      for (const nome of Object.keys(NTFY)) delete process.env[nome];
    },
  };
}
