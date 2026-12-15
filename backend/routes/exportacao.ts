/**
 * Exportação dos dados da pousada em CSV: reservas, hóspedes e fichas (FNRH).
 *
 * Montada SEM requerAssinaturaAtiva, ao contrário do resto da operação: os
 * termos prometem os dados disponíveis para exportação depois do fim da
 * assinatura. Só a leitura em planilha passa; consultar e editar seguem
 * bloqueados.
 *
 * Leva documento de muita gente de uma vez, então vale em todas: documento
 * completo só para dono e admin, limite por hora e registro na auditoria.
 */
import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { authorize } from '../middleware/auth.js';
import { AppError } from '../middleware/errorHandler.js';
import AuditoriaModel from '../models/Auditoria.js';
import HospedeModel from '../models/Hospede.js';
import { fichasParaExportar } from '../models/Precheckin.js';
import ReservaModel from '../models/Reserva.js';
import { montarCsv } from '../utils/csv.js';
import { criarLimitador } from '../utils/limitadores.js';
import { chaveDeRateLimit } from '../utils/rede.js';

const COLUNAS_RESERVA = [
  'id', 'nome', 'tipoDocumento', 'documento', 'telefone', 'email', 'nacionalidade', 'quarto', 'dataEntrada', 'dataSaida',
  'adultos', 'criancas', 'canal', 'valor', 'pago', 'status', 'observacoes',
];
const COLUNAS_HOSPEDE = [
  'id', 'nome', 'tipoDocumento', 'documento', 'nacionalidade', 'dataNascimento', 'telefone', 'email', 'observacoes', 'createdAt',
];
const COLUNAS_FICHA = [
  'reserva', 'quarto', 'dataEntrada', 'dataSaida', 'pessoa', 'nome', 'dataNascimento', 'genero', 'nacionalidade',
  'tipoDocumento', 'documento', 'orgaoEmissor', 'email', 'telefone', 'profissao', 'cidadeResidencia', 'estadoResidencia',
  'paisResidencia', 'motivoViagem', 'meioTransporte', 'procedencia', 'proximoDestino', 'parentesco', 'enviadoEm',
];

interface Exportacao {
  /** Nome do arquivo e da ação na auditoria (`export_<nome>`). */
  nome: 'reservas' | 'hospedes' | 'fichas';
  entidade: string;
  papeis: string[];
  colunas: string[];
  erro: string;
  linhas(req: Request, documentoCompleto: boolean): Promise<object[]>;
}

/** Cadeia de handlers de uma exportação: papel, limite de 5 por hora e o CSV. */
function exportar(e: Exportacao): RequestHandler[] {
  // Um limitador por arquivo: levar os três não pode gastar o limite de um só.
  const limite = criarLimitador(e.nome === 'reservas' ? 'export' : `export-${e.nome}`, {
    windowMs: 60 * 60 * 1000,
    max: 5,
    keyGenerator: (req: Request) => req.user?.id || chaveDeRateLimit(req.ip),
    standardHeaders: true,
    legacyHeaders: false,
    message: { sucesso: false, mensagem: 'Limite de exportações excedido. Tente novamente em 1 hora.' },
  });

  return [authorize(e.papeis), limite, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const completo = req.user!.role === 'admin' || req.user!.isOwner === true;
      const linhas = await e.linhas(req, completo);
      AuditoriaModel.log(req.user!.id, `export_${e.nome}`, e.entidade, 0, {
        rowCount: linhas.length, masked: !completo, pousadaId: req.user!.pousadaId,
      }, req.ip || null).catch((err) => console.error('[Auditoria] Erro ao registrar export:', err.message));

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${e.nome}.csv"`);
      // Documento de hóspede não fica guardado em cache nenhum.
      res.setHeader('Cache-Control', 'no-store');
      res.send(montarCsv(e.colunas, linhas));
    } catch (err) {
      console.error(`[Exportação] ${e.nome} (pousada ${req.user?.pousadaId}):`, err instanceof Error ? err.message : err);
      next(new AppError(`Erro ao exportar ${e.nome}`, 500, e.erro));
    }
  }];
}

const texto = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** Servida também em /api/reservas/export, o endereço de sempre (ver app.ts). */
export const exportarReservas = exportar({
  nome: 'reservas',
  entidade: 'reserva',
  papeis: ['admin', 'recepcao', 'auditoria'],
  colunas: COLUNAS_RESERVA,
  erro: 'RES_006',
  linhas: (req, completo) => ReservaModel.exportar({
    cpfCompleto: completo,
    search: texto(req.query.search),
    status: texto(req.query.status),
    pago: req.query.pago === 'true' ? true : req.query.pago === 'false' ? false : undefined,
    data_inicio: texto(req.query.data_inicio),
    data_fim: texto(req.query.data_fim),
    pousada_id: req.user!.pousadaId!,
  }),
});

const router = Router();

router.get('/reservas', ...exportarReservas);

router.get('/hospedes', ...exportar({
  nome: 'hospedes',
  entidade: 'hospede',
  papeis: ['admin', 'recepcao', 'auditoria'],
  colunas: COLUNAS_HOSPEDE,
  erro: 'HSP_009',
  linhas: (req, completo) => HospedeModel.exportar(req.user!.pousadaId!, !completo),
}));

// Auditoria fica de fora, como na tela da ficha.
router.get('/fichas', ...exportar({
  nome: 'fichas',
  entidade: 'reserva',
  papeis: ['admin', 'recepcao'],
  colunas: COLUNAS_FICHA,
  erro: 'PCI_003',
  linhas: (req, completo) => fichasParaExportar(req.user!.pousadaId!, !completo),
}));

export default router;
