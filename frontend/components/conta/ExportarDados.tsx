"use client"

import { useState } from "react"
import { useApp } from "../app/ContextoApp"
import { Button } from "../ui/button"
import { baixarCsv } from "../../lib/baixar"

const ARQUIVOS = [
  { caminho: "/reservas/export", arquivo: "reservas.csv", rotulo: "Reservas" },
  { caminho: "/exportacao/hospedes", arquivo: "hospedes.csv", rotulo: "Hóspedes" },
  // Ficha completa é de quem atende: a auditoria não vê, nem aqui nem na reserva.
  { caminho: "/exportacao/fichas", arquivo: "fichas.csv", rotulo: "Fichas de hóspedes", foraDaAuditoria: true },
]

/**
 * Os dados da pousada em planilha. Funciona também com a assinatura encerrada:
 * aparece em Configurações e na tela de acesso pausado.
 */
export function ExportarDados() {
  const { auth } = useApp()
  const [baixando, setBaixando] = useState<string | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const completo = Boolean(auth.user?.is_owner) || auth.user?.role === "admin"
  const auditoria = !auth.user?.is_owner && auth.user?.role === "auditoria"

  async function baixar(a: (typeof ARQUIVOS)[number]) {
    setErro(null)
    setBaixando(a.arquivo)
    setErro(await baixarCsv(a.caminho, a.arquivo))
    setBaixando(null)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {ARQUIVOS.filter((a) => !(auditoria && a.foraDaAuditoria)).map((a) => (
          <Button key={a.arquivo} variant="outline" disabled={baixando !== null} onClick={() => void baixar(a)}>
            {baixando === a.arquivo ? "Baixando..." : a.rotulo}
          </Button>
        ))}
      </div>
      {erro && <p role="alert" className="text-sm text-destructive">{erro}</p>}
      <p className="text-xs text-muted-foreground">
        {completo
          ? "As planilhas levam o documento completo dos hóspedes. Guarde em lugar seguro. Cada exportação fica registrada."
          : "O documento dos hóspedes sai mascarado. Cada exportação fica registrada."}
      </p>
    </div>
  )
}
