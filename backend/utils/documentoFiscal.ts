/**
 * CPF ou CNPJ de quem assina, para a nota fiscal. Conferido pelo dígito
 * verificador antes de abrir o pagamento.
 *
 * CNPJ alfanumérico (Receita Federal, desde julho de 2026): as 12 primeiras
 * posições podem ter letra, os dois dígitos verificadores continuam numéricos e
 * cada caractere vale o código ASCII menos 48. Para algarismo é ele mesmo, então
 * a conta serve para os dois formatos.
 */
import { validarCPF } from './validation.js';

export interface DocumentoFiscal {
  tipo: 'cpf' | 'cnpj';
  /** Sem pontuação; letras em maiúsculas. */
  numero: string;
}

const PESOS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

function digitoCnpj(base: string): string {
  const pesos = PESOS.slice(PESOS.length - base.length);
  const soma = pesos.reduce((total, peso, i) => total + (base.charCodeAt(i) - 48) * peso, 0);
  const resto = soma % 11;
  return resto < 2 ? '0' : String(11 - resto);
}

export function validarCNPJ(cnpj: string): boolean {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(cnpj) || /^(.)\1{13}$/.test(cnpj)) return false;
  const primeiro = digitoCnpj(cnpj.slice(0, 12));
  return cnpj.slice(12) === primeiro + digitoCnpj(cnpj.slice(0, 12) + primeiro);
}

/** Lê o que a pessoa digitou. null = não é um CPF nem um CNPJ válido. */
export function lerDocumentoFiscal(valor: unknown): DocumentoFiscal | null {
  if (typeof valor !== 'string' || valor.length > 30) return null;
  const numero = valor.replace(/[\s./-]/g, '').toUpperCase();
  if (/^\d{11}$/.test(numero) && validarCPF(numero)) return { tipo: 'cpf', numero };
  if (validarCNPJ(numero)) return { tipo: 'cnpj', numero };
  return null;
}
