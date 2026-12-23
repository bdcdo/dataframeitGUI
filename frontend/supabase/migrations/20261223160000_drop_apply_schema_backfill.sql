-- Remove a RPC da ação "Reconstruir histórico", que saiu do app.
--
-- Ela recontava a versão de todo o histórico e regravava a versão das respostas.
-- Recontar dá uma escala diferente da que o save grava (0.38.0 contra 0.20.0, no
-- caso medido), e por isso rodá-la hoje tiraria respostas da rodada corrente. A
-- versão que falta não aparece mais: toda resposta vigente nasce com ela
-- (`responses_latest_has_schema_version_check`).
--
-- Aplicar depois do deploy do app que não a chama. Sem IF EXISTS: assinatura
-- divergente faz o DROP falhar.

DROP FUNCTION public.apply_schema_backfill(
  uuid, bigint, integer, integer, integer, jsonb, jsonb
);
