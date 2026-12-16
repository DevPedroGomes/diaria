/**
 * O que a página pública promete e mostra. O frontend não tem suíte própria: os
 * módulos sem React são importados daqui, e o resto é conferido pelo texto que
 * vai ao ar (como em legal.test.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLANOS, DIAS_DE_TRIAL } from '../config/planos.js';

const FRONTEND = new URL('../../frontend/', import.meta.url);
const ler = (caminho: string) => readFileSync(new URL(caminho, FRONTEND), 'utf8');
// Caminho em variável: o tsc do backend não deve compilar o frontend.
const importar = (caminho: string) => import(new URL(caminho, FRONTEND).href);

describe('landing', () => {
  it('a abertura diz o que é, para quem e o preço', () => {
    const cena = ler('components/landing/CenaDaPorta.tsx');
    assert.match(cena, /sistema de reservas da sua pousada/);
    assert.match(cena, /A partir de R\$ \{PLANOS_PUBLICOS\[0\]\.mensal\}/);
  });

  it('erro de acesso sai em português, e o vencido diz o que fazer', async () => {
    const { textoDoErroDeAcesso, textoDoRetorno } = await importar('lib/erros-de-acesso.ts');
    assert.equal(textoDoErroDeAcesso({ code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 }, 'x'), 'E-mail ou senha incorretos.');
    assert.equal(textoDoErroDeAcesso({ code: 'DESCONHECIDO' }, 'padrão'), 'padrão');
    assert.match(textoDoErroDeAcesso({ status: 429 }, 'x'), /Espere um pouco/);
    assert.match(textoDoRetorno('TOKEN_EXPIRED'), /venceu/);
    assert.equal(textoDoRetorno(null), null);
  });

  it('o mapa de exemplo anda com o dia, inclusive na virada do ano', async () => {
    const { cenaDeExemplo } = await importar('lib/cenaDeExemplo.ts');
    for (const [hoje, inicio] of [['2026-12-16', '2026-12-14'], ['2027-01-01', '2026-12-30'], ['2028-03-01', '2028-02-28']]) {
      const cena = cenaDeExemplo(hoje);
      assert.equal(cena.inicio, inicio);
      for (const r of cena.reservas) {
        assert.ok(r.data_entrada < r.data_saida, r.nome);
        // Coerente com o estado: quem está hospedado já entrou, quem vai chegar não.
        if (r.status === 'hospedada') assert.ok(r.data_entrada <= hoje && r.data_saida >= hoje, r.nome);
        else assert.ok(r.data_entrada >= hoje, r.nome);
      }
    }
    assert.deepEqual(
      cenaDeExemplo('2026-12-16').reservas.slice(0, 2).map((r: any) => [r.nome, r.data_entrada, r.data_saida]),
      [['Helena Prado', '2026-12-13', '2026-12-17'], ['Otávio e Rita', '2026-12-17', '2026-12-21']],
    );
  });

  it('não há data fixa na cena, e a página é refeita para acompanhar o dia', () => {
    for (const arquivo of ['components/landing/CenaDaPorta.tsx', 'lib/cenaDeExemplo.ts']) assert.doesNotMatch(ler(arquivo), /["']20\d\d-\d\d-\d\d["']/, arquivo);
    assert.match(ler('app/page.tsx'), /export const revalidate = \d+/);
  });

  it('o atendente virtual só é prometido com a integração ligada', async () => {
    const pagina = ler('app/page.tsx');
    assert.equal(pagina.match(/atendente virtual responde/g)?.length, 1);
    assert.match(pagina, /atendenteVirtual \? ATENDENTE_VIRTUAL : ""/);

    const { lerRecursos } = await importar('lib/recursos.ts');
    const original = globalThis.fetch;
    const com = async (resposta: () => Promise<Response>) => {
      globalThis.fetch = resposta as typeof fetch;
      try { return await lerRecursos(); } finally { globalThis.fetch = original; }
    };
    const desligado = { whatsapp: false, atendenteVirtual: false };
    assert.deepEqual(await com(async () => { throw new Error('API fora do ar'); }), desligado);
    assert.deepEqual(await com(async () => new Response('{}', { status: 502 })), desligado);
    assert.deepEqual(await com(async () => Response.json({ sucesso: true, google: true })), desligado, 'backend antigo, sem os campos');
    assert.deepEqual(await com(async () => Response.json({ whatsapp: true, atendenteVirtual: true })), { whatsapp: true, atendenteVirtual: true });
  });

  it('preço, limite e prazo exibidos são os do backend', async () => {
    const { PLANOS_PUBLICOS, DIAS_DE_TRIAL: diasNaPagina } = await importar('lib/planos-publicos.ts');
    assert.equal(diasNaPagina, DIAS_DE_TRIAL);
    for (const p of PLANOS_PUBLICOS) {
      const plano = PLANOS[p.codigo as keyof typeof PLANOS];
      assert.equal(p.mensal * 100, plano.precoMensalCentavos, p.codigo);
      assert.ok(p.itens.includes(`Até ${plano.maxQuartos} quartos`), p.codigo);
    }
  });

  it('a cobrança imediata é avisada antes do pagamento', () => {
    const tela = ler('components/billing/ConfirmarAssinatura.tsx');
    assert.match(tela, /cobrados hoje/);
    assert.match(tela, /a cobrança é feita hoje/);
    assert.match(ler('app/assinatura/page.tsx'), /<ConfirmarAssinatura/);
  });
});
