/**
 * CSV para planilha, com as duas proteções que toda exportação precisa.
 */

/**
 * Apóstrofo na frente do texto que o Excel, o LibreOffice ou o Google Sheets
 * avaliariam como fórmula. Nome, observação e ficha são digitados pelo hóspede.
 */
function semFormula(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

function celula(valor: unknown): string {
  if (valor === undefined || valor === null) return '""';
  if (valor instanceof Date) return `"${valor.toISOString()}"`;
  return typeof valor === 'string' ? `"${semFormula(valor).replace(/"/g, '""')}"` : `"${valor}"`;
}

/**
 * CRLF é o que o Excel espera. O BOM UTF-8 na frente também é por ele: sem isso
 * o Excel em pt-BR abre o arquivo em latin-1 e todo acento vira mojibake.
 */
export function montarCsv(colunas: readonly string[], linhas: object[]): string {
  const corpo = linhas.map((l) => colunas.map((c) => celula((l as Record<string, unknown>)[c])).join(','));
  return '﻿' + [colunas.join(','), ...corpo].join('\r\n');
}
