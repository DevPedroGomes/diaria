/** Envio ao ntfy: o que liga, o que nunca sai no texto e os tetos. Sem banco. */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  avisarDono, avisarErro, avisarUmaVez, configuracaoDoNtfy, limparErro, TETO_DE_ERROS_POR_HORA, type Aviso,
} from '../lib/avisoDoDono.js';
import { descarregarErros, reportarErro } from '../lib/observabilidade.js';
import { modoDaChave } from '../lib/stripe.js';
import { ligarNtfy, NTFY } from './helpers/ntfy.js';

const AVISO: Aviso = { titulo: 'venda', mensagem: 'Plano: Pousada', prioridade: 4, etiquetas: ['moneybag'] };

describe('configuração do ntfy', () => {
  it('liga com URL https e token; o tópico tem padrão', () => {
    assert.deepEqual(configuracaoDoNtfy({ ...NTFY, NTFY_TOPICO: '' }), { url: 'https://ntfy.teste', topico: 'avisos', token: NTFY.NTFY_TOKEN });
    assert.equal(configuracaoDoNtfy({ ...NTFY, NTFY_TOPICO: 'diaria' })?.topico, 'diaria');
  });

  it('faltando ou errada, fica desligado', () => {
    for (const env of [{}, { ...NTFY, NTFY_URL: '' }, { ...NTFY, NTFY_TOKEN: '' }, { ...NTFY, NTFY_TOKEN: 'senha' },
      { ...NTFY, NTFY_URL: 'http://ntfy.teste' }, { ...NTFY, NTFY_URL: 'http://localhost' }, { ...NTFY, NTFY_URL: 'ntfy.teste' }, { ...NTFY, NTFY_TOPICO: 'com espaço' }]) {
      assert.equal(configuracaoDoNtfy(env), null, JSON.stringify(env));
    }
  });
});

describe('limparErro', () => {
  it('tira e-mail, número longo, chave, endereço, id e o valor entre aspas', () => {
    const limpo = limparErro(new Error('falha de maria@x.com, CPF 123.456.789-09, tel +55 (71) 99999-8888, sk_live_abc123, https://ical.ota/x?t=segredo, 0123456789abcdef0123456789abcdef e "João da Silva"'));
    assert.doesNotMatch(limpo, /maria|123\.456|99999|sk_live|segredo|abcdef|João/);
    assert.match(limpo, /^Error: falha de \[e-mail\], CPF \[número\], tel \[número\], \[chave\], \[endereço\]/);
  });

  it('do JSON inválido não sobra o texto recebido', () => {
    let erro: unknown;
    try { JSON.parse('Maria Souza'); } catch (e) { erro = e; }
    assert.doesNotMatch(limparErro(erro), /Maria|Souza/);
  });

  it('no erro do Drizzle vale o do Postgres, sem consulta nem parâmetros', () => {
    const pg = Object.assign(new Error('duplicate key value violates unique constraint "hospedes_cpf"'), { code: '23505' });
    const limpo = limparErro(new Error('Failed query: insert into hospedes values ($1)\nparams: Maria Souza', { cause: pg }));
    assert.equal(limpo, 'Error (23505): duplicate key value violates unique constraint [valor]');
    assert.doesNotMatch(limparErro(new Error('Failed query: select 1\nparams: Maria')), /select|Maria/);
  });

  it('aguenta o que não é Error', () => {
    assert.equal(limparErro(undefined), 'erro sem mensagem');
    assert.equal(limparErro({ cpf: '1' }), 'erro sem mensagem');
    assert.equal(limparErro('caiu'), 'caiu');
  });
});

describe('envio', () => {
  let ntfy: ReturnType<typeof ligarNtfy>;
  before(() => { ntfy = ligarNtfy(); });
  beforeEach(async () => { await ntfy.zerar(); });
  after(() => { ntfy.desligar(); });

  it('publica em JSON, com o token só no cabeçalho e prazo', async () => {
    avisarDono(AVISO);
    assert.deepEqual(await ntfy.ler(), [{ topic: 'avisos', title: 'Diária: venda', message: 'Plano: Pousada', priority: 4, tags: ['moneybag'] }]);
    const [{ url, init }] = ntfy.pedidos;
    assert.equal(url, 'https://ntfy.teste/');
    assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${NTFY.NTFY_TOKEN}`);
    assert.ok(init.signal, 'sem prazo, um ntfy travado segura a conexão');
    assert.doesNotMatch(String(init.body), /tk_/);
  });

  it('sem configuração não chama a rede', async () => {
    const { NTFY_TOKEN } = process.env;
    delete process.env.NTFY_TOKEN;
    avisarDono(AVISO);
    assert.equal(avisarErro({ onde: 'x', erro: new Error('y') }), false);
    assert.equal(avisarUmaVez('c', 1000, AVISO), false);
    process.env.NTFY_TOKEN = NTFY_TOKEN;
    assert.deepEqual(await ntfy.ler(), []);
  });

  it('ntfy fora do ar ou recusando não lança, e o log não leva token nem conteúdo', async () => {
    const log = mock.method(console, 'error', () => {});
    ntfy.responderCom(async () => { throw new TypeError(`fetch failed https://ntfy.teste ${NTFY.NTFY_TOKEN}`); });
    avisarDono({ ...AVISO, mensagem: 'E-mail: dona@x.com' });
    await ntfy.ler();
    ntfy.responderCom(async () => new Response('negado', { status: 403 }));
    avisarDono(AVISO);
    await ntfy.ler();
    const texto = log.mock.calls.map((c) => c.arguments.join(' '));
    log.mock.restore();
    assert.deepEqual(texto, ['[Aviso] ntfy não respondeu: TypeError', '[Aviso] ntfy respondeu 403']);
  });

  it('avisarUmaVez só repete a chave depois da janela', async () => {
    assert.equal(avisarUmaVez('a', 1000, AVISO, 0), true);
    assert.equal(avisarUmaVez('a', 1000, AVISO, 999), false);
    assert.equal(avisarUmaVez('b', 1000, AVISO, 999), true);
    assert.equal(avisarUmaVez('a', 1000, AVISO, 1000), true);
    assert.equal((await ntfy.ler()).length, 3);
  });

  it('o mesmo erro avisa uma vez por hora', async () => {
    const erro = new Error('banco caiu');
    assert.equal(avisarErro({ onde: 'GET /api/x (500)', erro, requestId: 'req-1' }, 0), true);
    assert.equal(avisarErro({ onde: 'GET /api/x (500)', erro, requestId: 'req-2' }, 59 * 60_000), false);
    assert.equal(avisarErro({ onde: 'GET /api/x (500)', erro, requestId: 'req-3' }, 60 * 60_000), true);
    const [primeiro] = await ntfy.ler();
    assert.equal(primeiro.title, 'Diária: erro em GET /api/x (500)');
    assert.equal(primeiro.priority, 4);
    assert.match(primeiro.message, /^Erro: Error: banco caiu\nrequestId: req-1\n/);
  });

  it('no máximo oito erros diferentes por hora', async () => {
    const enviados = Array.from({ length: 30 }, (_, i) => avisarErro({ onde: `rota-${i}`, erro: new Error('x') }, i)).filter(Boolean);
    assert.equal(enviados.length, TETO_DE_ERROS_POR_HORA);
    assert.equal((await ntfy.ler()).length, 8);
    assert.equal(avisarErro({ onde: 'rota-99', erro: new Error('x') }, 60 * 60_000), true, 'a hora seguinte abre vaga');
  });

  it('reportarErro avisa sem Sentry e diz de onde veio; com avisar: false, não', async () => {
    reportarErro(new Error('a'), { fila: 'limpeza', jobId: 'j1' });
    reportarErro(new Error('b'), { origem: 'uncaughtException' });
    reportarErro(new Error('c'), { fila: 'email' }, { avisar: false });
    assert.deepEqual((await ntfy.ler()).map((r) => r.title), ['Diária: erro em limpeza', 'Diária: erro em uncaughtException']);
  });

  it('antes de encerrar o processo, espera o aviso sair', async () => {
    let chegou = false;
    ntfy.responderCom(async () => { await new Promise((ok) => setTimeout(ok, 100)); chegou = true; return new Response('{}'); });
    reportarErro(new Error('encerrando'), { origem: 'uncaughtException' });
    await descarregarErros();
    assert.equal(chegou, true);
  });
});

describe('modo da chave do Stripe', () => {
  it('chave restrita de produção é produção', () => {
    assert.equal(modoDaChave('rk_live_x'), 'PRODUÇÃO');
    assert.equal(modoDaChave(' sk_live_x'), 'PRODUÇÃO');
    for (const c of ['sk_test_x', 'rk_test_x', '', undefined]) assert.equal(modoDaChave(c), 'teste');
  });
});
