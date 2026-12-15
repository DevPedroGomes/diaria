import { API_URL, authenticatedFetch } from "./api"

/**
 * Baixa um CSV da API. Devolve a mensagem de erro, ou null quando baixou.
 *
 * Sem olhar o status, um 429 (limite de 5 exportações por hora) fazia o
 * navegador baixar o JSON de erro com nome de planilha.
 */
export async function baixarCsv(caminho: string, arquivo: string): Promise<string | null> {
  try {
    const r = await authenticatedFetch(`${API_URL}${caminho}`)
    if (!r.ok) {
      const corpo = await r.json().catch(() => null)
      return corpo?.mensagem || `Não foi possível exportar (erro ${r.status}).`
    }
    const link = document.createElement("a")
    link.href = URL.createObjectURL(new Blob([await r.text()], { type: "text/csv;charset=utf-8;" }))
    link.download = arquivo
    link.click()
    URL.revokeObjectURL(link.href)
    return null
  } catch {
    return "Não foi possível conectar ao servidor."
  }
}
