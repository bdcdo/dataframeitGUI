-- Remove o que nada usa: 12 funções e 2 tabelas.
--
-- Em 2026-12-22, nenhuma delas tinha chamador no app, no CLI, em gatilho,
-- policy, CHECK, view ou outra função viva. Só as suítes SQL as chamavam.
--
-- - Auto-revisão e arbitragem: a versão por ciclos (20260717120000) assumiu a
--   criação, o fechamento e a reabertura das filas dentro de
--   `reconcile_auto_review_cycles`, `submit_auto_review_verdicts` e
--   `submit_final_review_verdicts`. `lock_auto_review_assignment` só servia às
--   três primeiras.
-- - Backfill: regras que uma migration já aplicou e ninguém volta a rodar.
-- - Limite de execuções do LLM: era da API publicada, que saiu com o CLI local.
-- - `question_meta`: da migration 001, vazia e sem leitor.
--
-- `pydantic_fields_shape_valid` parece estar no mesmo caso, mas o CHECK
-- `projects_pydantic_fields_shape` a chama. As funções de
-- `response_equivalences` saem junto com a tabela, em outra migration.
--
-- Sem IF EXISTS nem CASCADE: nome divergente ou dependência esquecida tem de
-- falhar aqui.

BEGIN;

SET LOCAL lock_timeout = '10s';

DROP FUNCTION public.assign_auto_reviews_if_eligible(jsonb);
DROP FUNCTION public.reconcile_auto_review_assignments_with_pending(uuid);
DROP FUNCTION public.sync_auto_review_assignment_status(uuid, uuid, uuid);
DROP FUNCTION public.lock_auto_review_assignment(uuid, uuid, uuid);
DROP FUNCTION public.assign_arbitration_if_eligible(uuid, uuid, uuid, text[]);
DROP FUNCTION public.sync_arbitration_assignment_status(uuid, uuid, uuid);
DROP FUNCTION public.auto_review_reconciliation_capability();

DROP FUNCTION public.backfill_error_resolution_cell_answers_hash();
DROP FUNCTION public.error_resolution_diverges_from_verdict(jsonb);
DROP FUNCTION public.pydantic_code_visibility_renamed(text);
DROP FUNCTION public.review_inferred_field_hash(uuid);

DROP FUNCTION public.consume_llm_rate_limit(uuid, uuid, integer, integer);
DROP TABLE public.llm_rate_limit_buckets;

DROP TABLE public.question_meta;

COMMIT;
