/** O que acontece quando um dono cria a pousada e o teste começa a contar. */
import { boasVindasDoTrial } from '../jobs/trial.js';
import { avisarTesteIniciado } from './avisosDoNegocio.js';
import { registrarInicioDoTrial, type ContextoWeb } from './conversoes.js';

/**
 * Sem await: medição, e-mail e aviso não atrasam nem derrubam a criação da pousada.
 *
 * As boas-vindas dizem se o teste é novo (uma vez por pessoa, e nunca na pousada
 * coberta pelo Rede). Se elas falharem no envio, o teste começou do mesmo jeito.
 */
export function aoIniciarTrial(userId: string, pousadaId: number, contexto: ContextoWeb): void {
  registrarInicioDoTrial(userId, pousadaId, contexto).catch((err) => console.error('[Conversões] trial:', err));
  boasVindasDoTrial(pousadaId)
    .catch((err) => {
      console.error('[Trial] boas-vindas:', err);
      return true;
    })
    .then((novo) => { if (novo) avisarTesteIniciado(pousadaId); });
}
