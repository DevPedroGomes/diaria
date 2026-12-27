/**
 * Alerta ao dono quando chove falha de login (401/429) em /api/auth — sinal de
 * força bruta / credential stuffing em andamento. O `avisarErros5xx` só olha
 * 5xx, e /api/auth nem passa pelo activityLogger; sem isto, um ataque é
 * invisível. Contagem por janela, em memória: reiniciar o processo pode repetir
 * um aviso, nunca perder. O `avisarUmaVez` segura para não tocar em loop.
 */
import type { NextFunction, Request, Response } from 'express';
import { avisarUmaVez } from '../lib/avisoDoDono.js';

const JANELA_MS = 5 * 60 * 1000;   // janela da contagem
const TETO = 20;                   // falhas de auth na janela antes de avisar

let janelaAte = 0;
let contagem = 0;

/** Só para os testes: recomeça a contagem. */
export function esquecerAlertaDeAuth(): void {
  janelaAte = 0;
  contagem = 0;
}

export function alertaDeAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.path.startsWith('/api/auth')) return next();
  res.on('finish', () => {
    if (res.statusCode !== 401 && res.statusCode !== 429) return;
    const agora = Date.now();
    if (agora >= janelaAte) { janelaAte = agora + JANELA_MS; contagem = 0; }
    contagem += 1;
    if (contagem !== TETO) return; // avisa uma vez, exatamente ao cruzar o teto
    avisarUmaVez('ataque-de-login', JANELA_MS, {
      titulo: 'possível ataque de login',
      mensagem: `${TETO}+ falhas de autenticação (401/429) em /api/auth nos últimos ${JANELA_MS / 60000} min. Pode ser força bruta ou credential stuffing contra uma conta.`,
      prioridade: 5,
      etiquetas: ['rotating_light', 'lock'],
    }, agora);
  });
  next();
}
