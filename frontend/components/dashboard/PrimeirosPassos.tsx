import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card"

/**
 * O painel de quem ainda não tem nenhuma reserva. Cinco zeros e quatro listas
 * vazias não diziam o que fazer. Some com a primeira reserva.
 */
export function PrimeirosPassos({ podeImportar }: { podeImportar: boolean }) {
  const passos = [
    { href: "/quartos", titulo: "Confira os quartos e os preços", texto: "Com o preço cadastrado, a reserva já sugere o valor." },
    { href: "/reservas/nova", titulo: "Lance a primeira reserva", texto: "Bastam o nome, o WhatsApp, o quarto e as datas." },
    ...(podeImportar
      ? [{ href: "/reservas/importar", titulo: "Traga as reservas da planilha", texto: "Você confere uma prévia antes de gravar." }]
      : []),
  ]
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Por onde começar</CardTitle>
      </CardHeader>
      <CardContent>
        <ol className="grid gap-3 md:grid-cols-3">
          {passos.map((p, i) => (
            <li key={p.href}>
              <Link href={p.href} className="block h-full rounded-lg border border-border px-4 py-3 hover:bg-muted/50">
                <span className="text-sm font-medium">{i + 1}. {p.titulo}</span>
                <span className="mt-1 block text-sm text-muted-foreground">{p.texto}</span>
              </Link>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
