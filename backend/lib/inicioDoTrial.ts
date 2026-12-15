/** O que acontece quando um dono cria a pousada e o teste começa a contar. */
import { boasVindasDoTrial } from '../jobs/trial.js';
import { registrarInicioDoTrial, type ContextoWeb } from './conversoes.js';

/** Sem await: medição e e-mail não atrasam nem derrubam a criação da pousada. */
export function aoIniciarTrial(userId: string, pousadaId: number, contexto: ContextoWeb): void {
  registrarInicioDoTrial(userId, pousadaId, contexto).catch((err) => console.error('[Conversões] trial:', err));
  boasVindasDoTrial(pousadaId).catch((err) => console.error('[Trial] boas-vindas:', err));
}
