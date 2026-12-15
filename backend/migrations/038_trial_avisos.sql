-- 038: avisos do teste de 14 dias já enviados a cada dono
--
-- A chave primária é a garantia contra envio em dobro: só quem consegue inserir
-- a linha enfileira o e-mail. É por pessoa, e não por pousada, porque o teste é
-- um só por pessoa: excluir a pousada e criar outra não repete os avisos.
CREATE TABLE IF NOT EXISTS trial_avisos (
  user_id    TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  tipo       TEXT NOT NULL CHECK (tipo IN ('boas_vindas', 'faltam_3_dias', 'fim')),
  enviado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tipo)
);
