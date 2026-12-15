/** O que a instalação oferece, pela rota pública que o menu e a landing consultam. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { temBanco } from './helpers/banco.js';
import { subirApp, type AppDeTeste } from './helpers/app.js';

const CHAVES = ['META_APP_ID', 'META_APP_SECRET', 'META_CONFIG_ID', 'AGENTE_API_KEY', 'ANTHROPIC_API_KEY', 'AGENTE_PROVEDOR', 'AGENTE_BASE_URL'];

describe('recursos da instalação', { skip: !temBanco && 'DATABASE_URL não definida' }, () => {
  let t: AppDeTeste;
  before(async () => { t = await subirApp('recursos'); });
  after(async () => { await t?.encerrar(); });

  const ler = async (env: Record<string, string>) => {
    for (const k of CHAVES) delete process.env[k];
    Object.assign(process.env, env);
    const { whatsapp, atendenteVirtual } = await (await fetch(`${t.base}/api/config`)).json() as Record<string, unknown>;
    return { whatsapp, atendenteVirtual };
  };
  const META = { META_APP_ID: '1', META_APP_SECRET: 'segredo-da-meta', META_CONFIG_ID: '2' };

  it('sem chaves nada é oferecido', async () => {
    assert.deepEqual(await ler({}), { whatsapp: false, atendenteVirtual: false });
  });

  it('o atendente precisa das duas: só o modelo, sem a Meta, não atende ninguém', async () => {
    assert.deepEqual(await ler({ AGENTE_API_KEY: 'k' }), { whatsapp: false, atendenteVirtual: false });
    assert.deepEqual(await ler(META), { whatsapp: true, atendenteVirtual: false });
    assert.deepEqual(await ler({ ...META, AGENTE_API_KEY: 'k' }), { whatsapp: true, atendenteVirtual: true });
  });

  it('a resposta pública não leva segredo', async () => {
    Object.assign(process.env, META);
    assert.ok(!(await (await fetch(`${t.base}/api/config`)).text()).includes('segredo-da-meta'));
  });
});
