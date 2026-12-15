/** Data YYYY-MM-DD + n dias (aritmética em UTC, sem fuso no meio). */
export function somarDias(data: string, n: number): string {
  return new Date(Date.parse(`${data}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10)
}
