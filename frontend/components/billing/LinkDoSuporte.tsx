/** O mesmo contato do rodapé da página inicial. Sem ele configurado, fica só o texto. */
const CONTATO = process.env.NEXT_PUBLIC_CONTATO_EMAIL || ""

export function LinkDoSuporte({ children }: { children: string }) {
  if (!CONTATO) return <>{children}</>
  return (
    <a href={`mailto:${CONTATO}`} className="font-medium underline underline-offset-2">
      {children}
    </a>
  )
}
