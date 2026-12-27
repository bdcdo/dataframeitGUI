-- O status da tarefa reflete o que está gravado, também fora do clique de quem a
-- faz. A 20261226230000 fechou o envio e o voto; aqui entram os outros dois
-- caminhos em que o app calcula o status e o banco grava:
--   * a ressincronização da comparação (schema salvo, equivalência propagada,
--     script) grava pela mesma função do voto. O status sai dos vereditos lidos
--     com a tarefa travada, e a recusa esperada volta como dado, não como erro;
--   * a atribuição de codificação, manual ou por sorteio, só nasce se a resposta
--     de que o status inicial saiu ainda é a vigente.
--
-- SECURITY INVOKER, como na 20261226230000: a RLS e os gatilhos valem.
--
-- Ordem: aplicar ANTES do deploy do app. O app anterior segue funcionando: as
-- assinaturas que ele usa ficam, e o sorteio sem `response_id` não é conferido.

BEGIN;

-- A recusa do gatilho ganha nome: o 23514 sem nome serviria a qualquer gatilho
-- futuro de `assignments`. Só isso muda, a partir da definição viva, e a mensagem
-- fica (o app anterior e `comparisonRefusal` a reconhecem pelo texto).
DO $$
DECLARE
  v_definition text := pg_catalog.pg_get_functiondef(
    'public.enforce_comparison_assignment_actor()'::regprocedure);
  v_patched text := pg_catalog.replace(v_definition,
    'USING ERRCODE = ''23514'',',
    'USING ERRCODE = ''23514'', CONSTRAINT = ''comparison_assignment_actor'',');
BEGIN
  IF v_patched = v_definition THEN
    RAISE EXCEPTION 'definicao inesperada de enforce_comparison_assignment_actor';
  END IF;
  EXECUTE v_patched;
END $$;

-- ── Comparação ───────────────────────────────────────────────────────────────
-- Status de uma tarefa de comparação da rodada corrente. `p_comparison` é o que o
-- app leu e calculou (`readComparisonOf`, em lib/server/compare-assignment-sync.ts):
--   {"fields_to_resolve": [nome], "schema_revision": n, "responses": {id: updated_at}}
-- NULL: não há o que decidir, e o status fica. P0R02: o schema ou as respostas do
-- documento mudaram depois da leitura.
--
-- O banco pode recusar a mudança: já há outra comparação ativa no documento
-- (#497), ou quem compara codificou o documento depois de concluir. A concluída
-- fica como está, e o retorno descreve a recusa para o log.
CREATE FUNCTION public.sync_compare_assignment(
  p_assignment_id uuid,
  p_comparison jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_assignment record;
  v_reviewed text[];
  v_next text;
  v_constraint text;
  v_code text;
BEGIN
  IF p_comparison IS NULL THEN
    RETURN NULL;
  END IF;

  -- O lock vem antes da leitura dos vereditos: quem chega depois de um voto em
  -- andamento espera aqui e o enxerga.
  SELECT assignment.id, assignment.status, assignment.user_id,
         assignment.project_id, assignment.document_id
  INTO v_assignment
  FROM public.assignments AS assignment
  WHERE assignment.id = p_assignment_id
    AND assignment.type = 'comparacao'
    AND assignment.round_id = (
      SELECT project.current_round_id FROM public.projects AS project
      WHERE project.id = assignment.project_id)
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF (p_comparison ->> 'schema_revision')::bigint IS DISTINCT FROM (
       SELECT project.schema_revision FROM public.projects AS project
       WHERE project.id = v_assignment.project_id)
     OR p_comparison -> 'responses' IS DISTINCT FROM (
       SELECT COALESCE(pg_catalog.jsonb_object_agg(response.id, response.updated_at), '{}')
       FROM public.responses AS response
       WHERE response.project_id = v_assignment.project_id
         AND response.document_id = v_assignment.document_id) THEN
    RAISE EXCEPTION 'o documento mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(review.field_name), '{}') INTO v_reviewed
  FROM public.projects AS project
  CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(project.pydantic_fields) AS field
  JOIN public.reviews AS review ON review.field_name = field ->> 'name'
  WHERE project.id = v_assignment.project_id
    AND review.project_id = v_assignment.project_id
    AND review.document_id = v_assignment.document_id
    AND review.reviewer_id = v_assignment.user_id
    AND public.review_verdict_valid(
      review.verdict, review.field_hash, review.chosen_response_id IS NOT NULL, field);

  v_next := CASE
    WHEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(p_comparison -> 'fields_to_resolve')) <@ v_reviewed THEN 'concluido'
    WHEN pg_catalog.cardinality(v_reviewed) = 0 THEN 'pendente'
    ELSE 'em_andamento'
  END;
  IF v_next = v_assignment.status THEN
    RETURN NULL;
  END IF;

  BEGIN
    UPDATE public.assignments AS assignment
    SET status = v_next,
        completed_at = CASE WHEN v_next = 'concluido' THEN pg_catalog.now() END
    WHERE assignment.id = v_assignment.id;
  EXCEPTION WHEN unique_violation OR check_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME, v_code = RETURNED_SQLSTATE;
    IF v_constraint IN (
      'assignments_one_active_comparacao_per_doc_round', 'comparison_assignment_actor'
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'assignmentId', v_assignment.id,
        'previousStatus', v_assignment.status,
        'intendedStatus', v_next,
        'errorCode', v_code);
    END IF;
    RAISE;
  END;
  RETURN NULL;
END;
$$;

-- A de quem chama, no documento: o que o voto e o desfazer usam.
CREATE OR REPLACE FUNCTION public.sync_own_compare_assignment(
  p_project_id uuid,
  p_document_id uuid,
  p_comparison jsonb
) RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT public.sync_compare_assignment(assignment.id, p_comparison)
  FROM public.assignments AS assignment
  JOIN public.projects AS project
    ON project.id = assignment.project_id AND project.current_round_id = assignment.round_id
  WHERE assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = public.clerk_uid()
    AND assignment.type = 'comparacao';
$$;

-- ── Atribuição de codificação ────────────────────────────────────────────────
-- O status inicial é calculado no TypeScript (lib/coding-initial-status.ts) sobre
-- a resposta vigente do par, que vem junto em `response_id` e
-- `response_updated_at` (nulos, se não havia). P0R02: ela mudou.
--
-- Quem chama já travou a linha do projeto. O gatilho de rodada de `responses` pega
-- FOR SHARE nela até o COMMIT: o envio em andamento termina antes desta leitura,
-- ou espera a tarefa existir e a atualiza. O reenvio de respostas idênticas não
-- pega o lock; ele só mudaria o status de um rascunho anterior ao #608.
--
-- A revisão do schema não é conferida: o schema que muda logo depois da
-- atribuição também não recalcula a codificação.
CREATE FUNCTION public.assert_coding_reads_current(
  p_project_id uuid,
  p_round_id uuid,
  p_assignments jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_assignments) AS proposed(entry)
    LEFT JOIN public.responses AS response
      ON response.project_id = p_project_id
     AND response.document_id = (proposed.entry ->> 'document_id')::uuid
     AND response.respondent_id = (proposed.entry ->> 'user_id')::uuid
     AND response.respondent_type = 'humano'
     AND response.round_id = p_round_id
     AND response.is_latest
    WHERE proposed.entry ? 'response_id'
      AND ((proposed.entry ->> 'response_id')::uuid IS DISTINCT FROM response.id
        OR (proposed.entry ->> 'response_updated_at')::timestamptz IS DISTINCT FROM response.updated_at)
  ) THEN
    RAISE EXCEPTION 'a codificacao mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;
END;
$$;

-- `p_assignment`: {document_id, user_id, status, completed_at, response_id,
-- response_updated_at}, a mesma linha que o sorteio manda.
CREATE FUNCTION public.create_coding_assignment(
  p_project_id uuid,
  p_round_id uuid,
  p_assignment jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.projects AS project
  WHERE project.id = p_project_id AND project.current_round_id = p_round_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a rodada atual mudou, ou o projeto esta inacessivel' USING ERRCODE = 'P0R02';
  END IF;
  PERFORM public.assert_coding_reads_current(p_project_id, p_round_id, pg_catalog.jsonb_build_array(p_assignment));

  INSERT INTO public.assignments (
    project_id, round_id, document_id, user_id, type, status, completed_at
  ) VALUES (
    p_project_id, p_round_id,
    (p_assignment ->> 'document_id')::uuid, (p_assignment ->> 'user_id')::uuid,
    'codificacao', p_assignment ->> 'status', (p_assignment ->> 'completed_at')::timestamptz
  );
END;
$$;

-- O sorteio confere a mesma leitura antes de gravar as linhas. Parte da definição
-- viva, como a 20261226200000: só a chamada entra.
DO $$
DECLARE
  v_definition text := pg_catalog.pg_get_functiondef(
    'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)'::regprocedure);
  v_patched text := pg_catalog.replace(v_definition,
    '  INSERT INTO public.assignments (',
    '  -- O status de cada linha saiu desta leitura; o projeto ja esta travado.' || E'\n' ||
    '  PERFORM public.assert_coding_reads_current(p_project_id, v_target_round_id, p_assignments);' || E'\n\n' ||
    '  INSERT INTO public.assignments (');
BEGIN
  IF pg_catalog.length(v_definition) - pg_catalog.length(
       pg_catalog.replace(v_definition, 'INSERT INTO public.assignments (', ''))
     <> pg_catalog.length('INSERT INTO public.assignments (') OR v_patched = v_definition THEN
    RAISE EXCEPTION 'definicao inesperada de apply_lottery_assignments';
  END IF;
  EXECUTE v_patched;
END $$;

-- A ressincronização também roda pela service key (equivalência propagada e
-- script), que passa pela RLS e não tem clerk_uid().
DO $$
DECLARE
  v_function regprocedure;
BEGIN
  FOREACH v_function IN ARRAY ARRAY[
    'public.sync_compare_assignment(uuid,jsonb)',
    'public.assert_coding_reads_current(uuid,uuid,jsonb)',
    'public.create_coding_assignment(uuid,uuid,jsonb)'
  ]::regprocedure[] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', v_function);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_function);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.sync_compare_assignment(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.review_verdict_in_domain(text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.review_verdict_valid(text, text, boolean, jsonb) TO service_role;

COMMIT;
