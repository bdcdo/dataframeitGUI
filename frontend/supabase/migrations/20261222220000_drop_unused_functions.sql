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
-- Sem IF EXISTS nem CASCADE: nome divergente, policy, CHECK ou view esquecida
-- faz o DROP falhar. O Postgres não registra o que o corpo de uma função usa,
-- então o bloco abaixo procura os nomes removidos nos corpos que ficaram. As
-- tabelas saem por último: o DROP de `llm_rate_limit_buckets` trava `projects` e
-- `profiles` até o COMMIT.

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

DO $$
DECLARE
  v_callers text;
BEGIN
  SELECT string_agg(DISTINCT procedure.proname, ', ') INTO v_callers
  FROM pg_catalog.pg_proc AS procedure
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND procedure.prosrc ~ ('\m((assign_auto_reviews_if_eligible'
      || '|reconcile_auto_review_assignments_with_pending'
      || '|sync_auto_review_assignment_status|lock_auto_review_assignment'
      || '|assign_arbitration_if_eligible|sync_arbitration_assignment_status'
      || '|auto_review_reconciliation_capability'
      || '|backfill_error_resolution_cell_answers_hash'
      || '|error_resolution_diverges_from_verdict'
      || '|pydantic_code_visibility_renamed|review_inferred_field_hash'
      || '|consume_llm_rate_limit)\s*\('
      || '|(llm_rate_limit_buckets|question_meta)\M)');
  IF v_callers IS NOT NULL THEN
    RAISE EXCEPTION 'função ou tabela removida ainda é usada por: %', v_callers;
  END IF;
END;
$$;

LOCK TABLE public.question_meta IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.question_meta) THEN
    RAISE EXCEPTION 'question_meta tem linhas; confira o conteúdo antes de remover';
  END IF;
END;
$$;
DROP TABLE public.question_meta;
DROP TABLE public.llm_rate_limit_buckets;

COMMIT;
