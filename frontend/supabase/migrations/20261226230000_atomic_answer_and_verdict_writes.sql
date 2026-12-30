-- A resposta e o status da tarefa gravam juntos, ou nada grava.
--
-- O app fazia um pedido por tabela: a codificação gravava `responses` e depois
-- `assignments`; o veredito, `reviews`, `project_comments` e `assignments`. A
-- falha no meio deixava os dois em desacordo. Aqui há uma função por ação do
-- usuário, e a transação dela é a garantia.
--
-- Todas são SECURITY INVOKER: a RLS e os gatilhos valem como valiam nos pedidos
-- avulsos, e a pessoa vem de clerk_uid(), nunca de parâmetro.
--
-- O que depende do schema é calculado no TypeScript, que é onde a regra mora
-- (lib/coding-completeness.ts, lib/comparison-set.ts), e chega pronto:
--   * codificação: `p_is_partial` e `p_completes_assignment`. O banco confere que
--     a resposta e o schema lidos para o cálculo ainda são os que estão gravados,
--     e recusa com P0R02 quando não são; o app relê e recalcula;
--   * comparação: os campos a resolver, com a revisão do schema e as respostas de
--     que saíram, conferidas do mesmo jeito. O status sai daqui, dos vereditos
--     gravados, para que dois votos simultâneos não se ignorem.
-- Quem chamar uma delas por fora do app só alcança as linhas que a RLS já lhe
-- deixava gravar direto nas tabelas.
--
-- Ordem: aplicar ANTES do deploy do app que chama estas funções. Só acrescenta
-- funções e GRANTs, e o app anterior segue funcionando; o app novo sem elas não
-- grava resposta nem veredito.

BEGIN;

-- ── Codificação ──────────────────────────────────────────────────────────────
CREATE FUNCTION public.save_coding_response(
  p_project_id uuid,
  p_document_id uuid,
  p_round_id uuid,
  -- O que o app leu para calcular o resto: a resposta vigente (NULL, se não
  -- havia) e a revisão do schema.
  p_expected_response_id uuid,
  p_expected_updated_at timestamptz,
  p_expected_schema_revision bigint,
  p_answers jsonb,
  p_justifications jsonb,
  -- NULL: sem proveniência por campo; a coluna fica como está.
  p_answer_field_hashes jsonb,
  -- Falso: a resposta existente mantém a versão do schema em que foi dada.
  p_stamps_schema_version boolean,
  p_is_partial boolean,
  -- NULL: projeto sem perguntas, sem status a atualizar.
  p_completes_assignment boolean,
  -- NULL: perfil sem nome; a autoria já gravada não muda.
  p_respondent_name text,
  p_fallback_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := public.clerk_uid();
  v_response_id uuid;
  v_updated_at timestamptz;
  v_project record;
  -- Um instante só para as duas linhas: `updated_at > completed_at` significa
  -- reenvio depois da conclusão (lib/concluded-coding-draft.ts).
  v_saved_at timestamptz;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sessao sem usuario' USING ERRCODE = '42501';
  END IF;

  SELECT response.id, response.updated_at INTO v_response_id, v_updated_at
  FROM public.responses AS response
  WHERE response.project_id = p_project_id
    AND response.document_id = p_document_id
    AND response.respondent_id = v_user_id
    AND response.respondent_type = 'humano'
    AND response.round_id = p_round_id
    AND response.is_latest
  FOR UPDATE;

  IF v_response_id IS DISTINCT FROM p_expected_response_id
     OR v_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'a resposta mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  v_saved_at := pg_catalog.clock_timestamp();
  SELECT project.schema_version_major AS major,
         project.schema_version_minor AS minor,
         project.schema_version_patch AS patch
  INTO v_project
  FROM public.projects AS project
  WHERE project.id = p_project_id;

  IF v_response_id IS NULL THEN
    INSERT INTO public.responses (
      project_id, document_id, respondent_id, respondent_type, respondent_name,
      is_latest, answers, justifications, answer_field_hashes, is_partial,
      schema_version_major, schema_version_minor, schema_version_patch,
      version_inferred_from, round_id, updated_at
    ) VALUES (
      p_project_id, p_document_id, v_user_id, 'humano',
      COALESCE(p_respondent_name, p_fallback_name),
      true, p_answers, p_justifications, p_answer_field_hashes, p_is_partial,
      v_project.major, v_project.minor, v_project.patch,
      'live_save', p_round_id, v_saved_at
    )
    -- Outra sessão criou a vigente depois da leitura acima.
    ON CONFLICT (project_id, round_id, document_id, respondent_id)
      WHERE respondent_type = 'humano' AND is_latest
      DO NOTHING
    RETURNING id INTO v_response_id;
    IF v_response_id IS NULL THEN
      RAISE EXCEPTION 'a resposta mudou depois da leitura' USING ERRCODE = 'P0R02';
    END IF;
  ELSE
    UPDATE public.responses AS response
    SET respondent_name = COALESCE(p_respondent_name, response.respondent_name),
        answers = p_answers,
        justifications = p_justifications,
        answer_field_hashes = COALESCE(p_answer_field_hashes, response.answer_field_hashes),
        is_partial = p_is_partial,
        schema_version_major = CASE WHEN p_stamps_schema_version
          THEN v_project.major ELSE response.schema_version_major END,
        schema_version_minor = CASE WHEN p_stamps_schema_version
          THEN v_project.minor ELSE response.schema_version_minor END,
        schema_version_patch = CASE WHEN p_stamps_schema_version
          THEN v_project.patch ELSE response.schema_version_patch END,
        version_inferred_from = CASE WHEN p_stamps_schema_version
          THEN 'live_save' ELSE response.version_inferred_from END,
        updated_at = v_saved_at
    WHERE response.id = v_response_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sem permissao para gravar a resposta' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Depois da escrita, e não antes: quando a resposta muda, o gatilho de rodada de
  -- `responses` segura a linha do projeto até o COMMIT, e schema e rodada já não
  -- mudam. Reenvio sem mudança nenhuma não a segura.
  SELECT project.current_round_id, project.schema_revision INTO v_project
  FROM public.projects AS project
  WHERE project.id = p_project_id;
  IF v_project.current_round_id IS DISTINCT FROM p_round_id THEN
    RAISE EXCEPTION 'a rodada atual mudou; recarregue o formulario' USING ERRCODE = 'P0R01';
  END IF;
  IF v_project.schema_revision IS DISTINCT FROM p_expected_schema_revision THEN
    RAISE EXCEPTION 'o formulario mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  -- Envio incompleto não desfaz conclusão: ela foi um ato do pesquisador. Sem
  -- atribuição (codificação pelo Explorar), não há linha a atualizar.
  UPDATE public.assignments AS assignment
  SET status = CASE WHEN p_completes_assignment THEN 'concluido' ELSE 'em_andamento' END,
      completed_at = CASE WHEN p_completes_assignment THEN v_saved_at END
  WHERE p_completes_assignment IS NOT NULL
    AND assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = v_user_id
    AND assignment.type = 'codificacao'
    AND assignment.round_id = p_round_id
    AND (p_completes_assignment OR assignment.status <> 'concluido');
END;
$$;

-- ── Comparação ───────────────────────────────────────────────────────────────
-- A regra de validade do veredito já tinha cópia SQL. As duas são puras: não leem
-- tabela, e as funções abaixo rodam como quem chama.
GRANT EXECUTE ON FUNCTION public.review_verdict_in_domain(text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_verdict_valid(text, text, boolean, jsonb) TO authenticated;

-- Status da comparação de quem chama, no documento e na rodada corrente.
-- `p_comparison` é o que o app leu e calculou (`readComparison`, em
-- lib/server/compare-sync.ts):
--   {"fields_to_resolve": [nome], "schema_revision": n, "responses": {id: updated_at}}
-- NULL: não há o que decidir, e o status fica. P0R02: o schema ou as respostas do
-- documento mudaram depois da leitura. Mesma decisão de
-- `resolveCompareStatus` (lib/compare-assignment-status.ts), que a
-- ressincronização do projeto usa.
--
-- O banco pode recusar a mudança: já há outra comparação ativa no documento
-- (#497), ou quem compara codificou o documento depois de concluir. A concluída
-- fica como está, o veredito vale, e o retorno descreve a recusa para o log.
CREATE FUNCTION public.sync_own_compare_assignment(
  p_project_id uuid,
  p_document_id uuid,
  p_comparison jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := public.clerk_uid();
  v_assignment record;
  v_reviewed text[];
  v_next text;
  v_constraint text;
  v_code text;
BEGIN
  IF p_comparison IS NULL THEN
    RETURN NULL;
  END IF;

  -- O lock vem antes da leitura dos vereditos: o segundo de dois votos
  -- simultâneos espera aqui e enxerga o primeiro.
  SELECT assignment.id, assignment.status INTO v_assignment
  FROM public.assignments AS assignment
  WHERE assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = v_user_id
    AND assignment.type = 'comparacao'
    AND assignment.round_id = (
      SELECT project.current_round_id FROM public.projects AS project
      WHERE project.id = p_project_id)
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF (p_comparison ->> 'schema_revision')::bigint IS DISTINCT FROM (
       SELECT project.schema_revision FROM public.projects AS project
       WHERE project.id = p_project_id)
     OR p_comparison -> 'responses' IS DISTINCT FROM (
       SELECT COALESCE(pg_catalog.jsonb_object_agg(response.id, response.updated_at), '{}')
       FROM public.responses AS response
       WHERE response.project_id = p_project_id
         AND response.document_id = p_document_id) THEN
    RAISE EXCEPTION 'o documento mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(review.field_name), '{}') INTO v_reviewed
  FROM public.projects AS project
  CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(project.pydantic_fields) AS field
  JOIN public.reviews AS review ON review.field_name = field ->> 'name'
  WHERE project.id = p_project_id
    AND review.project_id = p_project_id
    AND review.document_id = p_document_id
    AND review.reviewer_id = v_user_id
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
    -- Sem nome de constraint, o 23514 é o de enforce_comparison_assignment_actor.
    IF v_constraint = 'assignments_one_active_comparacao_per_doc_round'
       OR (v_code = '23514' AND v_constraint = '') THEN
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

-- `p_equivalences` são as linhas de record_value_equivalences, quando o voto
-- funde respostas. Devolve o que foi fundido, para a propagação aos outros
-- documentos, e a recusa de sync_own_compare_assignment, se houve.
CREATE FUNCTION public.submit_compare_verdict(
  p_project_id uuid,
  p_document_id uuid,
  p_field_name text,
  p_verdict text,
  p_chosen_response_id uuid,
  p_comment text,
  p_response_snapshot jsonb,
  p_ambiguity_body text,
  p_equivalences jsonb,
  p_comparison jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := public.clerk_uid();
  v_recorded jsonb := '[]'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sessao sem usuario' USING ERRCODE = '42501';
  END IF;

  IF p_equivalences IS NOT NULL THEN
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(recorded)), '[]'::jsonb)
    INTO v_recorded
    FROM public.record_value_equivalences(p_equivalences) AS recorded;
  END IF;

  -- O comentário de ambiguidade é um por célula, de todos os revisores: sem o
  -- lock, um apagaria o comentário que o outro acabou de precisar.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'compare_verdict:' || p_document_id || ':' || p_field_name, 0));

  INSERT INTO public.reviews AS review (
    project_id, document_id, field_name, reviewer_id, verdict,
    chosen_response_id, comment, response_snapshot
  ) VALUES (
    p_project_id, p_document_id, p_field_name, v_user_id, p_verdict,
    p_chosen_response_id, p_comment, p_response_snapshot
  )
  ON CONFLICT (project_id, document_id, field_name, reviewer_id) DO UPDATE
  SET verdict = EXCLUDED.verdict,
      chosen_response_id = EXCLUDED.chosen_response_id,
      comment = EXCLUDED.comment,
      response_snapshot = EXCLUDED.response_snapshot;

  -- Existe comentário de ambiguidade se, e só se, algum veredito "ambiguo" ainda
  -- vale na célula.
  IF p_verdict = 'ambiguo' THEN
    INSERT INTO public.project_comments (
      project_id, document_id, field_name, author_id, body, kind
    ) VALUES (
      p_project_id, p_document_id, p_field_name, v_user_id, p_ambiguity_body, 'ambiguity'
    )
    ON CONFLICT (project_id, document_id, field_name) WHERE kind = 'ambiguity' DO NOTHING;
  ELSE
    DELETE FROM public.project_comments AS comment
    WHERE comment.project_id = p_project_id
      AND comment.document_id = p_document_id
      AND comment.field_name = p_field_name
      AND comment.kind = 'ambiguity'
      AND NOT EXISTS (
        SELECT 1
        FROM public.reviews AS review
        JOIN public.projects AS project ON project.id = review.project_id
        WHERE review.project_id = p_project_id
          AND review.document_id = p_document_id
          AND review.field_name = p_field_name
          AND review.verdict = 'ambiguo'
          AND public.review_verdict_valid(
            review.verdict, review.field_hash, review.chosen_response_id IS NOT NULL,
            public.pydantic_field_by_name(project.pydantic_fields, review.field_name)));
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'equivalences', v_recorded,
    'blocked', public.sync_own_compare_assignment(p_project_id, p_document_id, p_comparison));
END;
$$;

-- Desfazer a equivalência a partir de um documento. `removed` vem NULL quando a
-- linha não existe ou a autoridade não bate, como em remove_value_equivalence.
CREATE FUNCTION public.unmark_value_equivalence(
  p_project_id uuid,
  p_equivalence_id uuid,
  p_document_id uuid,
  p_comparison jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_removed jsonb;
BEGIN
  SELECT pg_catalog.to_jsonb(removed) INTO v_removed
  FROM public.remove_value_equivalence(p_project_id, p_equivalence_id) AS removed;
  RETURN pg_catalog.jsonb_build_object(
    'removed', v_removed,
    'blocked', CASE WHEN v_removed IS NOT NULL THEN
      public.sync_own_compare_assignment(p_project_id, p_document_id, p_comparison) END);
END;
$$;

-- ── Comentário da revisão ────────────────────────────────────────────────────
-- Resolver ou reabrir o card da revisão "Ambíguo" leva junto o comentário da
-- célula que ele esconde, reconhecido pelo texto. Um já resolvido mantém quem o
-- resolveu. Devolve se a revisão existe e quem chama pode alterá-la.
CREATE FUNCTION public.set_review_comment_resolution(
  p_review_id uuid,
  p_resolved boolean,
  p_ambiguity_body text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_resolved_at timestamptz := CASE WHEN p_resolved THEN pg_catalog.now() END;
  v_resolved_by uuid := CASE WHEN p_resolved THEN public.clerk_uid() END;
  v_review record;
BEGIN
  UPDATE public.reviews AS review
  SET resolved_at = v_resolved_at, resolved_by = v_resolved_by
  WHERE review.id = p_review_id
  RETURNING review.project_id, review.document_id, review.field_name, review.verdict
  INTO v_review;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.project_comments AS comment
  SET resolved_at = v_resolved_at, resolved_by = v_resolved_by
  WHERE v_review.verdict = 'ambiguo'
    AND comment.project_id = v_review.project_id
    AND comment.document_id = v_review.document_id
    AND comment.field_name = v_review.field_name
    AND comment.kind = 'ambiguity'
    AND comment.body = p_ambiguity_body
    AND (NOT p_resolved OR comment.resolved_at IS NULL);
  RETURN true;
END;
$$;

DO $$
DECLARE
  v_function regprocedure;
BEGIN
  FOREACH v_function IN ARRAY ARRAY[
    'public.save_coding_response(uuid,uuid,uuid,uuid,timestamptz,bigint,jsonb,jsonb,jsonb,boolean,boolean,boolean,text,text)',
    'public.sync_own_compare_assignment(uuid,uuid,jsonb)',
    'public.submit_compare_verdict(uuid,uuid,text,text,uuid,text,jsonb,text,jsonb,jsonb)',
    'public.unmark_value_equivalence(uuid,uuid,uuid,jsonb)',
    'public.set_review_comment_resolution(uuid,boolean,text)'
  ]::regprocedure[] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', v_function);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_function);
  END LOOP;
END $$;

COMMIT;
