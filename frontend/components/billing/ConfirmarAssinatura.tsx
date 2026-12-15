"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { Label } from "../ui/label"
import { formatarPreco } from "../../hooks/useAssinatura"
import { formatarData } from "../../lib/formatters"
import type { Ciclo, PlanoDisponivel, SituacaoAssinatura } from "../../lib/types"

interface Props {
  plano: PlanoDisponivel
  ciclo: Ciclo
  situacao: SituacaoAssinatura | null
  enviando: boolean
  erro: string | null
  onConfirmar: (documento: string) => void
  onFechar: () => void
}

/**
 * Última parada antes do Stripe: diz que a cobrança é hoje, inclusive para quem
 * ainda tem dias de teste, e pede o CPF ou CNPJ da nota (o Checkout do Stripe não
 * coleta documento brasileiro). Quem confere o número é o servidor.
 */
export function ConfirmarAssinatura({ plano, ciclo, situacao, enviando, erro, onConfirmar, onFechar }: Props) {
  const dialogo = useRef<HTMLDialogElement>(null)
  const [documento, setDocumento] = useState("")
  const diasDeTeste = situacao?.status === "trial" && situacao.liberado ? situacao.diasRestantes ?? 0 : 0
  const anual = ciclo === "anual"

  // showModal prende o foco e fecha no Esc sem código nosso.
  useEffect(() => { dialogo.current?.showModal() }, [])

  return (
    <dialog
      ref={dialogo}
      onClose={onFechar}
      aria-labelledby="confirmar-titulo"
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-caixa border border-border bg-card p-6 text-foreground backdrop:bg-foreground/30 sm:p-7"
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          onConfirmar(documento)
        }}
      >
        <div className="space-y-1">
          <h2 id="confirmar-titulo" className="text-xl font-semibold tracking-tight">Assinar o plano {plano.nome}</h2>
          <p className="text-sm text-muted-foreground">
            <strong className="font-semibold text-foreground">{formatarPreco(plano.precoCentavos)}</strong>, cobrados hoje.
            Renova todo {anual ? "ano" : "mês"} nesta data, até você cancelar.
          </p>
        </div>

        {diasDeTeste > 0 && situacao?.trialTerminaEm && (
          <div className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning" data-testid="aviso-cobranca">
            Seu teste grátis ainda vai até {formatarData(situacao.trialTerminaEm)}. Assinando agora, a cobrança é feita hoje e{" "}
            {diasDeTeste === 1 ? "o dia que falta deixa" : `os ${diasDeTeste} dias que faltam deixam`} de valer. Para usar o
            teste até o fim, volte e assine depois.
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="documento">CPF ou CNPJ para a nota fiscal</Label>
          <Input
            id="documento"
            value={documento}
            onChange={(e) => setDocumento(e.target.value)}
            maxLength={20}
            autoComplete="off"
            autoCapitalize="characters"
            required
            aria-invalid={Boolean(erro)}
            aria-describedby="documento-ajuda"
          />
          <p id="documento-ajuda" className="text-xs text-muted-foreground">
            Com CNPJ, a próxima tela pede também o endereço da empresa. Os dados ficam na Stripe, que processa o pagamento.
          </p>
          {erro && <p role="alert" className="text-sm text-destructive">{erro}</p>}
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="ghost" onClick={() => dialogo.current?.close()}>Agora não</Button>
          <Button type="submit" disabled={enviando}>{enviando ? "Abrindo o pagamento..." : "Ir para o pagamento"}</Button>
        </div>
      </form>
    </dialog>
  )
}
