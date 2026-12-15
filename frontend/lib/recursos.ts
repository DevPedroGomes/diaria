import { API_URL } from "./api"

/**
 * O que esta instalação tem ligado (GET /api/config). Sem as chaves da Meta e do
 * modelo, o menu do WhatsApp não aparece e a página pública não promete o
 * atendente virtual.
 */
export interface Recursos {
  whatsapp: boolean
  atendenteVirtual: boolean
}

const NENHUM: Recursos = { whatsapp: false, atendenteVirtual: false }

/** Falha ao consultar vale como desligado: melhor calar que prometer o que não há. */
export async function lerRecursos(init?: RequestInit): Promise<Recursos> {
  try {
    const r = await fetch(`${API_URL}/config`, { signal: AbortSignal.timeout(5000), ...init })
    if (!r.ok) return NENHUM
    const d = await r.json()
    return { whatsapp: d?.whatsapp === true, atendenteVirtual: d?.atendenteVirtual === true }
  } catch {
    return NENHUM
  }
}
