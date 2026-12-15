import type { ReservaDoMapa } from "../components/mapa/MapaOcupacao"
import { somarDias } from "./datas"

/**
 * Reservas de exemplo do mapa na página pública, contadas a partir de hoje: com
 * datas fixas, a página envelhecia e mostrava um mapa do mês passado.
 */
export interface CenaDeExemplo {
  /** Primeiro dia da grade no computador; no celular ela começa em `hoje`. */
  inicio: string
  hoje: string
  reservas: ReservaDoMapa[]
}

/** [id, quarto, nome, entrada, saída, status, pago], com as datas em dias a partir de hoje. */
type Linha = [number, number, string, number, number, string, boolean?]

const LINHAS: Linha[] = [
  [1, 1, "Helena Prado", -3, 1, "hospedada"],
  [2, 1, "Otávio e Rita", 1, 5, "confirmada"],
  [3, 2, "Família Nogueira", -1, 3, "hospedada"],
  [4, 3, "Cauã Medeiros", 0, 4, "confirmada"],
  [5, 5, "Iara Fontes", -2, 0, "hospedada"],
  [6, 5, "Bruno Tavares", 2, 7, "confirmada", false],
  [7, 6, "Lívia e Tomás", 0, 2, "confirmada"],
  // Chega durante a rolagem
  [20, 4, "Marina Albuquerque", 1, 4, "pre_reserva", false],
  [21, 4, "Marina Albuquerque", 1, 4, "confirmada"],
  [22, 4, "Quarto ocupado", 2, 5, "cancelada"],
  [23, 2, "Booking: Rafael S.", 4, 8, "confirmada"],
  [24, 6, "Airbnb: Ana C.", 3, 6, "confirmada"],
]

export function cenaDeExemplo(hoje: string): CenaDeExemplo {
  return {
    inicio: somarDias(hoje, -2),
    hoje,
    reservas: LINHAS.map(([id, quarto, nome, entrada, saida, status, pago = true]) => ({
      id, quarto, nome, data_entrada: somarDias(hoje, entrada), data_saida: somarDias(hoje, saida),
      status, pago, adultos: 2, criancas: 0, canal: "direto",
    })),
  }
}
