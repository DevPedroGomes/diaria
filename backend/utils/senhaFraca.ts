/**
 * Senha fraca: barra as mais arriscadas sem impor composição rígida. O NIST
 * recomenda bloquear senhas comuns/vazadas em vez de exigir símbolos, que só
 * levam a "Senha1!". O teto mínimo de 8 do better-auth continua valendo; aqui
 * some a recusa de senha comum e de padrão previsível.
 *
 * Checagem de vazamento (HIBP por k-anonymity) fica como próximo passo — é uma
 * chamada de rede no cadastro, com modo de falha próprio.
 */

// Minúsculas. As mais tentadas em dicionário + comuns no Brasil.
const COMUNS = new Set([
  '12345678', '123456789', '1234567890', '123456789', '1234567', '0123456789',
  'senha123', 'senha1234', 'password', 'password1', 'password123', 'passw0rd',
  'qwertyui', 'qwerty123', 'abc12345', 'iloveyou', 'admin123', 'administrador',
  'mudar123', 'trocar123', 'diaria123', 'pousada123', 'brasil123', 'flamengo',
  'corinthians', '11111111', '00000000', 'aaaaaaaa', 'gomio123', 'teste123',
  'zxcvbnm1', 'asdfghjk', '1q2w3e4r', '1qaz2wsx', 'senhasenha', 'minhasenha',
]);

const SEQUENCIAS = ['0123456789', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

function ehSequencia(base: string): boolean {
  return SEQUENCIAS.some((seq) => {
    const invertida = [...seq].reverse().join('');
    return seq.includes(base) || invertida.includes(base);
  });
}

/** Devolve o motivo se a senha for fraca, ou null se estiver ok. */
export function senhaFraca(senha: unknown): string | null {
  if (typeof senha !== 'string' || senha.length < 8) {
    return 'A senha precisa de pelo menos 8 caracteres.';
  }
  const base = senha.trim().toLowerCase();
  if (COMUNS.has(base)) return 'Essa senha é muito comum. Escolha uma mais difícil de adivinhar.';
  if (/^(.)\1+$/.test(senha)) return 'A senha não pode ser um único caractere repetido.';
  if (ehSequencia(base)) return 'A senha não pode ser uma sequência do teclado ou de números.';
  if (new Set(base).size < 4) return 'A senha é previsível demais. Use mais variação de caracteres.';
  return null;
}
