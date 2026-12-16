/**
 * Erros do login e do cadastro em português. O texto da biblioteca vem em
 * inglês ("Invalid email or password") e chegava assim à tela.
 */
interface ErroDeAcesso { code?: string; status?: number }

const POR_CODIGO: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "E-mail ou senha incorretos.",
  INVALID_EMAIL: "Confira o e-mail: ele não parece válido.",
  PASSWORD_TOO_SHORT: "A senha deve ter pelo menos 8 caracteres.",
  PASSWORD_TOO_LONG: "A senha pode ter no máximo 100 caracteres.",
  USER_ALREADY_EXISTS: "Este e-mail já tem uma conta. Entre com ele.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "Este e-mail já tem uma conta. Entre com ele.",
}

export function textoDoErroDeAcesso(erro: ErroDeAcesso, padrao: string): string {
  if (erro.status === 429) return "Muitas tentativas seguidas. Espere um pouco e tente de novo."
  return (erro.code && POR_CODIGO[erro.code]) || padrao
}

/** Código que o retorno do Google ou o link de confirmação traz em ?error=. */
export function textoDoRetorno(codigo: string | null): string | null {
  if (!codigo) return null
  if (codigo === "TOKEN_EXPIRED") return "O link de confirmação venceu. Entre com seu e-mail e senha que enviamos outro."
  if (codigo === "INVALID_TOKEN") return "Este link de confirmação não vale mais. Entre com seu e-mail e senha: se faltar confirmar, enviamos outro."
  if (codigo === "access_denied") return "Login com o Google cancelado."
  if (codigo === "email_not_verified" || codigo === "email_not_found") return "O Google não confirmou o e-mail desta conta. Use outra conta ou entre com e-mail e senha."
  if (codigo === "unable_to_link_account" || codigo === "account_already_linked_to_different_user") {
    return "Este e-mail já tem uma conta. Entre com e-mail e senha."
  }
  return "Não foi possível concluir o login. Tente de novo."
}
