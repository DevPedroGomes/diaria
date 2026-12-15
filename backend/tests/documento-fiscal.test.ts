import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lerDocumentoFiscal } from '../utils/documentoFiscal.js';

describe('CPF ou CNPJ para a nota', () => {
  it('aceita com e sem pontuação', () => {
    assert.deepEqual(lerDocumentoFiscal('529.982.247-25'), { tipo: 'cpf', numero: '52998224725' });
    assert.deepEqual(lerDocumentoFiscal(' 11222333000181 '), { tipo: 'cnpj', numero: '11222333000181' });
    assert.deepEqual(lerDocumentoFiscal('11.222.333/0001-81'), { tipo: 'cnpj', numero: '11222333000181' });
  });

  it('aceita o CNPJ alfanumérico (exemplo publicado pela Receita)', () => {
    assert.deepEqual(lerDocumentoFiscal('12.abc.345/01DE-35'), { tipo: 'cnpj', numero: '12ABC34501DE35' });
  });

  it('recusa dígito errado, repetido, incompleto e o que não é texto', () => {
    for (const v of ['529.982.247-24', '111.111.111-11', '11.222.333/0001-80', '00000000000000', '12ABC34501DE36', '123', '', null, undefined, 52998224725, { $ne: '' }]) {
      assert.equal(lerDocumentoFiscal(v), null, String(v));
    }
  });
});
