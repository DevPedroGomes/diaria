/**
 * E-mails do teste de 14 dias: quem recebe, quando, e nunca em dobro.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { temBanco } from './helpers/banco.js';
import { subirApp, type AppDeTeste } from './helpers/app.js';

type Email = { para: string; assunto: string; html: string; chave?: string };

describe('avisos do teste de 14 dias', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let t: AppDeTeste;
  let avisosDoTrial: typeof import('../jobs/trial.js').avisosDoTrial;
  let caixa: Email[];
  let falhar = false;
  let seq = 0;

  before(async () => {
    Object.assign(process.env, { BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_nao_usada', FILA_HABILITADA: 'false', APP_URL: 'https://app.teste' });
    t = await subirApp('trial');
    const fila = await import('../lib/fila.js');
    fila.registrarTrabalhador(fila.FILAS.email, async (job) => {
      if (falhar) throw new Error('fila fora do ar');
      caixa.push(job as unknown as Email);
    });
    ({ avisosDoTrial } = await import('../jobs/trial.js'));
  });
  after(async () => { await t?.encerrar(); });
  beforeEach(async () => {
    caixa = [];
    falhar = false;
    await t.pool.query(`DELETE FROM assinaturas; DELETE FROM trial_avisos;`);
  });

  /** Dono com uma pousada cujo teste termina em `termina` (expressão SQL). */
  async function emTeste(termina: string, quartos = 8, extra = `status = 'trial'`): Promise<{ email: string; pousadaId: number; userId: string }> {
    const userId = `dono${++seq}`;
    const email = `${userId}@teste.com`;
    await t.pool.query(`INSERT INTO "user" (id, name, email, email_verified) VALUES ($1, 'Helena Prado', $2, true)`, [userId, email]);
    const { rows: [p] } = await t.pool.query(`INSERT INTO pousadas (nome, slug, num_quartos) VALUES ($1, $1, $2) RETURNING id`, [`Pousada ${userId}`, quartos]);
    await t.pool.query(`INSERT INTO user_pousadas (user_id, pousada_id, role, is_owner) VALUES ($1, $2, 'admin', true)`, [userId, p.id]);
    await t.pool.query(`INSERT INTO assinaturas (pousada_id, trial_termina_em) VALUES ($1, ${termina})`, [p.id]);
    await t.pool.query(`UPDATE assinaturas SET ${extra} WHERE pousada_id = $1`, [p.id]);
    return { email, pousadaId: p.id, userId };
  }

  it('criar a pousada manda as boas-vindas uma vez, com a data do fim', async () => {
    const dona = await t.usuario('dona@trial.com', 'Dona <b>Trial</b>');
    caixa = []; // o cadastro manda o de confirmação
    await t.pousada(dona, 'Pousada "Sol" & Mar');
    for (let i = 0; i < 50 && !caixa.length; i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(caixa.length, 1);
    assert.equal(caixa[0].para, 'dona@trial.com');
    const fim = new Date(Date.now() + 14 * 864e5).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    assert.ok(caixa[0].assunto.includes(fim), caixa[0].assunto);
    assert.ok(caixa[0].html.includes('Pousada &quot;Sol&quot; &amp; Mar') && !caixa[0].html.includes('<b>Trial'), 'texto da pessoa vai escapado');
    assert.equal((await avisosDoTrial()).enviados, 0, 'com 14 dias pela frente não há outro aviso');
  });

  it('faltam 3 dias: sai uma vez, com o plano que comporta a pousada e o aviso de cobrança', async () => {
    const pequena = await emTeste(`now() + interval '2 days 20 hours'`, 8);
    const grande = await emTeste(`now() + interval '1 day'`, 40);
    await emTeste(`now() + interval '4 days'`);
    assert.deepEqual(await avisosDoTrial(), { enviados: 2, falhas: 0 });
    const de = (email: string) => caixa.find((e) => e.para === email)!;
    assert.match(de(pequena.email).html, /Essencial[\s\S]*89,00/);
    assert.match(de(grande.email).html, /Rede[\s\S]*299,00/);
    assert.match(de(pequena.email).html, /cobrança é feita no dia em que você assina/);
    assert.ok(de(pequena.email).html.includes('https://app.teste/assinatura'));
    assert.deepEqual(await avisosDoTrial(), { enviados: 0, falhas: 0 });
  });

  it('fim do teste: avisa quem acabou de vencer, não quem venceu há meses', async () => {
    const agora = await emTeste(`now() - interval '2 hours'`);
    await emTeste(`now() - interval '60 days'`);
    assert.deepEqual(await avisosDoTrial(), { enviados: 1, falhas: 0 });
    assert.equal(caixa[0].para, agora.email);
    assert.match(caixa[0].assunto, /terminou/);
    assert.match(caixa[0].html, /baixar reservas, hóspedes e fichas/);
  });

  it('quem passou pelos dois momentos recebe os dois, um de cada', async () => {
    const { pousadaId } = await emTeste(`now() + interval '1 day'`);
    await avisosDoTrial();
    await t.pool.query(`UPDATE assinaturas SET trial_termina_em = now() - interval '1 minute' WHERE pousada_id = $1`, [pousadaId]);
    await avisosDoTrial();
    await avisosDoTrial();
    assert.deepEqual(caixa.map((e) => e.chave?.split('-')[1]), ['faltam_3_dias', 'fim']);
  });

  it('quem assinou, tem cortesia ou excluiu a pousada não recebe', async () => {
    await emTeste(`now() + interval '1 day'`, 8, `status = 'ativa', plano = 'essencial'`);
    await emTeste(`now() - interval '1 hour'`, 8, `status = 'cortesia'`);
    const { pousadaId } = await emTeste(`now() + interval '1 day'`);
    await t.pool.query(`UPDATE pousadas SET excluida_em = now() WHERE id = $1`, [pousadaId]);
    assert.deepEqual(await avisosDoTrial(), { enviados: 0, falhas: 0 });
  });

  it('CORRIDA: execuções simultâneas mandam um só', async () => {
    await emTeste(`now() + interval '1 day'`);
    const r = await Promise.all([avisosDoTrial(), avisosDoTrial(), avisosDoTrial()]);
    assert.equal(r.reduce((n, x) => n + x.enviados, 0), 1);
    assert.equal(caixa.length, 1);
  });

  it('se a fila recusar, a marca sai e a próxima rodada tenta de novo', async () => {
    await emTeste(`now() + interval '1 day'`);
    falhar = true;
    assert.deepEqual(await avisosDoTrial(), { enviados: 0, falhas: 1 });
    falhar = false;
    assert.deepEqual(await avisosDoTrial(), { enviados: 1, falhas: 0 });
  });

  it('o prazo é por pessoa: recriar a pousada não repete as boas-vindas', async () => {
    const { boasVindasDoTrial } = await import('../jobs/trial.js');
    const { pousadaId } = await emTeste(`now() + interval '10 days'`);
    assert.equal(await boasVindasDoTrial(pousadaId), true);
    assert.equal(await boasVindasDoTrial(pousadaId), false);
    const vencida = await emTeste(`now() - interval '1 hour'`);
    assert.equal(await boasVindasDoTrial(vencida.pousadaId), false, 'teste que já nasce vencido');
  });

  it('com a cobrança desligada não há teste a avisar', async () => {
    await emTeste(`now() + interval '1 day'`);
    process.env.BILLING_ENABLED = 'false';
    try {
      assert.deepEqual(await avisosDoTrial(), { enviados: 0, falhas: 0 });
    } finally {
      process.env.BILLING_ENABLED = 'true';
    }
  });
});
