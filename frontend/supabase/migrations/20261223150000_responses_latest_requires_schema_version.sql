-- Toda resposta vigente diz contra qual versão do schema foi dada (#657).
--
-- `answer_field_hashes` data cada resposta por campo, e `schema_version_*` data
-- a linha inteira. Sem a segunda, a Comparação não sabe se a resposta é da
-- rodada corrente. O app adivinhava pelo hash do texto do código, que muda sem o
-- schema mudar; a leitura por hash saiu, e aqui o estado deixa de poder existir.
--
-- Recusa também a versão pela metade, em qualquer linha. Resposta que não é
-- mais a vigente pode seguir sem versão: há 310 assim, anteriores ao
-- versionamento, e nada as lê por versão.
--
-- Todos os escritores já gravam as três colunas: `saveResponse`, o runner do
-- LLM e as RPCs `publish_latest_llm_response` e `apply_schema_backfill`. Em
-- 22/12/2026 nenhuma linha de produção violava a regra.
--
-- Reverter: ALTER TABLE public.responses
--   DROP CONSTRAINT responses_latest_has_schema_version_check;

ALTER TABLE public.responses
  ADD CONSTRAINT responses_latest_has_schema_version_check CHECK (
    num_nonnulls(schema_version_major, schema_version_minor, schema_version_patch)
      = 3
    OR (
      NOT is_latest
      AND num_nonnulls(schema_version_major, schema_version_minor, schema_version_patch)
        = 0
    )
  );
