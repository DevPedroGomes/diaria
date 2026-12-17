/**
 * Toda resposta 5xx avisa o dono, venha do errorHandler ou de um
 * `res.status(500)` direto na rota. Um lugar só, no fim da resposta: avisar em cada
 * rota seria esquecer a próxima. 4xx é erro de quem chamou e nunca avisa.
 */
import type { NextFunction, Request, Response } from 'express';
import { avisarErro } from '../lib/avisoDoDono.js';
import { rotaSegura } from '../utils/rotaSegura.js';

/** Guarda o erro para o aviso dizer o que foi; sem isto ele leva só a rota. */
export function anotarErro(res: Response, erro: unknown, onde?: string): void {
  (res.locals ??= {}).erroDoAviso = { erro, onde };
}

/** Resposta 5xx que não é defeito nosso e já tem aviso próprio. */
export function semAviso(res: Response): void {
  (res.locals ??= {}).semAviso = true;
}

export function avisarErros5xx(req: Request, res: Response, next: NextFunction): void {
  res.on('finish', () => {
    if (res.statusCode < 500 || res.locals.semAviso) return;
    const anotado = res.locals.erroDoAviso as { erro: unknown; onde?: string } | undefined;
    // Só o template da rota: o caminho real pode ser a própria credencial.
    avisarErro({
      onde: anotado?.onde ?? `${req.method} ${rotaSegura(req)} (${res.statusCode})`,
      erro: anotado?.erro,
      requestId: req.id,
    });
  });
  next();
}
