-- Remove o modelo anterior da auto-revisão: a fila gravada em linhas pendentes
-- e o reconciliador que as sincronizava. A fila é calculada na leitura
-- (`lib/auto-review-queue.ts`), e `field_reviews` guarda só decisão.
--
-- Aplicar depois do deploy que passou a gravar por `submit_auto_review`
-- (20261223110000). O app antes e depois do PR que traz este arquivo lê o banco
-- do mesmo jeito.

BEGIN;

SET LOCAL lock_timeout = '10s';

-- Tudo de uma vez, na ordem em que os escritores tomam as tabelas (projeto,
-- documento, resposta, decisão, tarefa). O DROP TABLE da outbox também trava
-- projects e documents, por causa das FKs: pedi-los só lá, já com responses na
-- mão, terminaria em deadlock com uma publicação simultânea.
LOCK TABLE public.projects, public.documents, public.responses,
  public.field_reviews, public.assignments
  IN ACCESS EXCLUSIVE MODE;

-- A outbox e quem escrevia nela.
DROP TRIGGER enqueue_auto_review_reconciliation ON public.responses;
DROP FUNCTION public.enqueue_auto_review_reconciliation();
DROP FUNCTION public.enqueue_auto_review_reconciliation_for_documents(UUID, UUID[]);
DROP FUNCTION public.enqueue_auto_review_reconciliation_for_project(UUID);
DROP FUNCTION public.record_auto_review_reconciliation_failure(UUID, UUID, TEXT);

CREATE OR REPLACE FUNCTION public.publish_latest_llm_response(p_response jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_project_id uuid;
  v_document_id uuid;
  v_round_id uuid;
  v_current_round_id uuid;
  v_document_project_id uuid;
  v_response_id uuid;
  v_is_partial boolean;
BEGIN
  IF p_response IS NULL OR pg_catalog.jsonb_typeof(p_response) <> 'object' THEN
    RAISE EXCEPTION 'p_response must be a JSON object';
  END IF;
  IF pg_catalog.jsonb_typeof(p_response->'answers') <> 'object'
     OR (
       p_response->'justifications' IS NOT NULL
       AND p_response->'justifications' <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(p_response->'justifications') <> 'object'
     )
     OR (
       p_response->'answer_field_hashes' IS NOT NULL
       AND p_response->'answer_field_hashes' <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(p_response->'answer_field_hashes') <> 'object'
     ) THEN
    RAISE EXCEPTION 'LLM response answers, justifications, and field hashes must be JSON objects';
  END IF;

  v_project_id := (p_response->>'project_id')::uuid;
  v_document_id := (p_response->>'document_id')::uuid;
  v_round_id := NULLIF(p_response->>'round_id', '')::uuid;
  v_is_partial := COALESCE((p_response->>'is_partial')::boolean, false);

  IF v_round_id IS NULL THEN
    RAISE EXCEPTION 'LLM response round_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT project.current_round_id INTO v_current_round_id
  FROM public.projects AS project
  WHERE project.id = v_project_id
  FOR SHARE;

  IF NOT FOUND OR v_current_round_id IS DISTINCT FROM v_round_id THEN
    -- Mesma razao do P0R01 no trigger: a rodada da resposta nao volta a ser
    -- a corrente sozinha, entao 40001 so servia para o publicador retentar em
    -- laco. O llm_runner e justamente quem chama esta RPC em loop por linha.
    RAISE EXCEPTION 'LLM response round is no longer current'
      USING ERRCODE = 'P0R01';
  END IF;

  SELECT document.project_id INTO v_document_project_id
  FROM public.documents AS document
  WHERE document.id = v_document_id
  FOR UPDATE;

  IF v_document_project_id IS NULL
     OR v_document_project_id IS DISTINCT FROM v_project_id THEN
    RAISE EXCEPTION 'LLM response document does not belong to project';
  END IF;

  -- Sem `round_id` no predicado: o alvo é o que o índice proíbe, que é mais de
  -- uma resposta LLM viva no par (project_id, document_id), de qualquer rodada.
  UPDATE public.responses AS response
  SET is_latest = false
  WHERE response.project_id = v_project_id
    AND response.document_id = v_document_id
    AND response.respondent_type = 'llm'
    AND response.is_latest = true;

  INSERT INTO public.responses (
    project_id, document_id, respondent_id, respondent_type, respondent_name,
    answers, justifications, is_latest, is_partial, pydantic_hash,
    answer_field_hashes, llm_job_id, llm_error, schema_version_major,
    schema_version_minor, schema_version_patch, version_inferred_from, round_id
  ) VALUES (
    v_project_id, v_document_id, NULL, 'llm', p_response->>'respondent_name',
    COALESCE(p_response->'answers', '{}'::jsonb),
    NULLIF(p_response->'justifications', 'null'::jsonb),
    NOT v_is_partial, v_is_partial, p_response->>'pydantic_hash',
    NULLIF(p_response->'answer_field_hashes', 'null'::jsonb),
    NULLIF(p_response->>'llm_job_id', '')::uuid, p_response->>'llm_error',
    COALESCE((p_response->>'schema_version_major')::integer, 0),
    COALESCE((p_response->>'schema_version_minor')::integer, 1),
    COALESCE((p_response->>'schema_version_patch')::integer, 0),
    p_response->>'version_inferred_from', v_round_id
  )
  RETURNING id INTO v_response_id;

  RETURN v_response_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.llm_error_context(p_project_id uuid, p_document_id uuid, p_field_name text, p_llm_response_id uuid, p_human_response_id uuid, p_source_kind text, p_source_id uuid, p_require_valid_source boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_project public.projects%ROWTYPE;
  v_llm public.responses%ROWTYPE;
  v_human public.responses%ROWTYPE;
  v_review public.reviews%ROWTYPE;
  v_self public.field_reviews%ROWTYPE;
  v_field JSONB;
  v_source JSONB;
  v_llm_value JSONB;
  v_human_value JSONB;
BEGIN
  IF public.clerk_uid() IS NULL OR NOT COALESCE((
    p_project_id IN (SELECT public.auth_user_project_ids())
    OR p_project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids()) OR public.is_master()
  ), false) THEN RETURN NULL; END IF;
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.documents WHERE id = p_document_id AND project_id = p_project_id
      AND excluded_at IS NULL AND exclusion_pending_at IS NULL
  ) THEN RETURN NULL; END IF;
  SELECT field INTO v_field FROM pg_catalog.jsonb_array_elements(v_project.pydantic_fields) AS field
    WHERE field->>'name' = p_field_name;
  IF v_field IS NULL OR COALESCE(v_field->>'target', 'all') <> 'all' THEN RETURN NULL; END IF;

  SELECT * INTO v_llm FROM public.responses WHERE id = p_llm_response_id
    AND project_id = p_project_id AND document_id = p_document_id
    AND respondent_type = 'llm' AND is_latest
    AND round_id IS NOT DISTINCT FROM v_project.current_round_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_human FROM public.responses WHERE id = p_human_response_id
    AND project_id = p_project_id AND document_id = p_document_id
    AND respondent_type = 'humano' AND is_latest
    AND round_id IS NOT DISTINCT FROM v_project.current_round_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_llm_value := v_llm.answers->p_field_name;
  v_human_value := v_human.answers->p_field_name;

  IF p_source_kind = 'comparacao' THEN
    SELECT * INTO v_review FROM public.reviews WHERE id = p_source_id
      AND project_id = p_project_id AND document_id = p_document_id AND field_name = p_field_name;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Veredito dado sobre outra versao da pergunta, ou fora do dominio atual.
    IF p_require_valid_source AND NOT public.review_is_valid(v_review.id) THEN RETURN NULL; END IF;
    v_source := pg_catalog.jsonb_build_object('kind', p_source_kind, 'id', v_review.id,
      'verdict', v_review.verdict, 'chosen_response_id', v_review.chosen_response_id,
      'response_snapshot', v_review.response_snapshot, 'comment', v_review.comment);
  ELSIF p_source_kind = 'auto_revisao' AND v_project.automation_mode = 'auto_review_llm' THEN
    SELECT * INTO v_self FROM public.field_reviews WHERE id = p_source_id
      AND project_id = p_project_id AND document_id = p_document_id AND field_name = p_field_name
      AND human_response_id = v_human.id AND llm_response_id = v_llm.id AND superseded_at IS NULL;
    IF NOT FOUND OR v_self.final_verdict IS NULL OR
      v_self.llm_answer_snapshot IS DISTINCT FROM v_llm_value
      OR v_self.human_answer_snapshot IS DISTINCT FROM v_human_value
      -- Auto-revisao aberta sobre outra versao da pergunta nao e fonte.
      OR NOT public.field_review_question_current(v_self.field_hash, v_field)
    THEN RETURN NULL; END IF;
    v_llm_value := v_self.llm_answer_snapshot;
    v_human_value := v_self.human_answer_snapshot;
    v_source := pg_catalog.jsonb_build_object('kind', p_source_kind, 'id', v_self.id,
      'cycle_no', v_self.cycle_no, 'self_verdict', v_self.self_verdict,
      'final_verdict', v_self.final_verdict, 'final_decided_at', v_self.final_decided_at,
      'arbitrator_comment', v_self.arbitrator_comment);
  ELSE RETURN NULL;
  END IF;

  -- O hash cobre condicionantes sem repetir a resposta inteira em cada decisão de campo.
  v_source := v_source || pg_catalog.jsonb_build_object(
    'responses_hash', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.jsonb_build_object('llm', v_llm.answers, 'human', v_human.answers,
        'llm_field_hashes', v_llm.answer_field_hashes, 'human_field_hashes', v_human.answer_field_hashes,
        'llm_justifications', v_llm.justifications, 'human_justifications', v_human.justifications)::TEXT,
      'UTF8')), 'hex'),
    'reviews', (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', r.id, 'verdict', r.verdict, 'chosen_response_id', r.chosen_response_id,
      'comment', r.comment, 'response_snapshot', r.response_snapshot) ORDER BY r.id), '[]'::JSONB)
      FROM public.reviews r WHERE r.project_id = p_project_id AND r.document_id = p_document_id AND r.field_name = p_field_name),
    'auto_reviews', (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', fr.id, 'cycle_no', fr.cycle_no, 'final_verdict', fr.final_verdict,
      'final_decided_at', fr.final_decided_at) ORDER BY fr.id), '[]'::JSONB)
      FROM public.field_reviews fr WHERE fr.project_id = p_project_id AND fr.document_id = p_document_id
        AND fr.field_name = p_field_name AND fr.superseded_at IS NULL),
    -- Toda codificacao humana da celula, e nao so a do contexto: editar a
    -- resposta de outro codificador tambem muda a celula que a decisao julgou.
    'cell_answers_hash', public.error_resolution_cell_answers_hash(p_project_id, p_document_id, p_field_name));
  RETURN pg_catalog.jsonb_build_object(
    'project_id', p_project_id, 'document_id', p_document_id, 'field_name', p_field_name,
    'round_id', v_project.current_round_id, 'automation_mode', v_project.automation_mode,
    'field_definition', v_field, 'llm_response_id', v_llm.id, 'human_response_id', v_human.id,
    'llm_value', pg_catalog.jsonb_build_object('present', v_llm.answers ? p_field_name, 'value', v_llm_value),
    'human_value', pg_catalog.jsonb_build_object('present', v_human.answers ? p_field_name, 'value', v_human_value),
    'source', v_source);
END $function$;

-- O gabarito da view saía das linhas pendentes; export e LLM Insights calculam
-- em `lib/auto-review-computed.ts`.
DROP VIEW public.final_answers;
DROP FUNCTION public.is_auto_review_reconciliation_pending(UUID, UUID, UUID);
-- Leva junto o gatilho de validação.
DROP TABLE public.auto_review_reconciliation_requests;
DROP FUNCTION public.validate_auto_review_reconciliation_request();

-- Quem criava e julgava as linhas pendentes.
DROP FUNCTION public.reconcile_auto_review_cycles(JSONB);
DROP FUNCTION public.submit_auto_review_verdicts(UUID, UUID, UUID, JSONB);
DROP FUNCTION public.assign_arbitration_cycles_if_eligible(UUID, UUID, UUID, UUID[]);

CREATE OR REPLACE FUNCTION public.submit_final_review_verdicts(p_project_id uuid, p_document_id uuid, p_arbitrator_id uuid, p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_row JSONB;
  v_review public.field_reviews%ROWTYPE;
  v_verdict TEXT;
  v_count INTEGER := 0;
BEGIN
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array'
     OR pg_catalog.jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'p_rows must be a non-empty JSON array';
  END IF;

  -- O fecho lê "não resta contestação pendente" e conclui a tarefa, então toma
  -- a chave de assign_arbitrator, a única que cria contestação com árbitro (#582).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_project_id::TEXT || ':' || p_document_id::TEXT, 0)
  );

  FOR v_row IN SELECT row FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
  LOOP
    SELECT * INTO v_review
    FROM public.field_reviews AS review
    WHERE review.id = (v_row->>'field_review_id')::UUID
      AND review.project_id = p_project_id
      AND review.document_id = p_document_id
      AND review.field_name = v_row->>'field_name'
      AND review.arbitrator_id = p_arbitrator_id
      AND review.superseded_at IS NULL
    FOR UPDATE;

    v_verdict := v_row->>'verdict';
    IF v_review.id IS NULL
       OR v_verdict IS NULL
       OR v_verdict NOT IN ('humano', 'llm')
       OR v_review.final_verdict <> v_verdict THEN
      RAISE EXCEPTION 'invalid or conflicting final review verdict';
    END IF;

    IF v_review.final_verdict IS NULL THEN
      UPDATE public.field_reviews
      SET final_verdict = v_verdict,
          final_decided_at = pg_catalog.now(),
          question_improvement_suggestion =
            NULLIF(pg_catalog.btrim(v_row->>'question_improvement_suggestion'), ''),
          arbitrator_comment = NULLIF(pg_catalog.btrim(v_row->>'arbitrator_comment'), '')
      WHERE id = v_review.id;
      v_count := v_count + 1;

      IF NULLIF(v_row->>'comment_body', '') IS NOT NULL THEN
        INSERT INTO public.project_comments (
          project_id, document_id, field_name, field_review_id, author_id, body
        ) VALUES (
          p_project_id, p_document_id, v_review.field_name, v_review.id,
          p_arbitrator_id, v_row->>'comment_body'
        ) ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  END LOOP;

  UPDATE public.assignments AS assignment
  SET status = 'concluido', completed_at = pg_catalog.now()
  WHERE assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = p_arbitrator_id
    AND assignment.type = 'arbitragem'
    AND assignment.status <> 'concluido'
    AND NOT EXISTS (
      SELECT 1 FROM public.field_reviews AS review
      WHERE review.project_id = p_project_id
        AND review.document_id = p_document_id
        AND review.arbitrator_id = p_arbitrator_id
        AND review.final_verdict IS NULL
    );

  RETURN v_count;
END;
$function$;
DROP FUNCTION public.lock_arbitration_assignment(UUID, UUID, UUID);

-- Mudança da pergunta ou da resposta só arquiva o julgamento. A tarefa do
-- árbitro sai com a contestação, pelo gatilho `release_arbitration_without_contest`.
CREATE OR REPLACE FUNCTION public.archive_judgments_on_question_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  DELETE FROM public.field_reviews AS review
  WHERE review.project_id = NEW.id
    AND NOT public.field_review_question_current(
      review.field_hash,
      public.pydantic_field_by_name(NEW.pydantic_fields, review.field_name));

  -- O motivo vai antes do DELETE porque é o gatilho dele que copia a linha
  -- para o histórico.
  UPDATE public.value_equivalences AS equivalence
  SET superseded_at = pg_catalog.now(),
      superseded_reason = CASE
        WHEN public.pydantic_field_by_name(NEW.pydantic_fields, equivalence.field_name) IS NULL
        THEN 'field_removed'
        ELSE 'question_changed'
      END
  WHERE equivalence.project_id = NEW.id
    AND (public.pydantic_field_by_name(NEW.pydantic_fields, equivalence.field_name) ->> 'hash')
        IS DISTINCT FROM equivalence.field_hash;

  DELETE FROM public.value_equivalences AS equivalence
  WHERE equivalence.project_id = NEW.id
    AND equivalence.superseded_at IS NOT NULL;

  RETURN NULL;
END;
$function$;
DROP FUNCTION public.archive_question_changed_field_reviews(UUID, JSONB);

CREATE OR REPLACE FUNCTION public.archive_review_dependencies_on_response_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  DELETE FROM public.field_reviews AS review
  WHERE (
    review.human_response_id = NEW.id
    AND (
      OLD.is_latest = true AND NEW.is_latest = false
      OR review.human_answer_snapshot IS DISTINCT FROM
         NEW.answers -> review.field_name
    )
  ) OR (
    review.llm_response_id = NEW.id
    AND (
      OLD.is_latest = true AND NEW.is_latest = false
      OR review.llm_answer_snapshot IS DISTINCT FROM
         NEW.answers -> review.field_name
      OR review.llm_justification_snapshot IS DISTINCT FROM
         NEW.justifications -> review.field_name
    )
  );

  -- A resolução julgou o texto que estava em `_notes`; outro texto, ou a
  -- anotação apagada, é outra anotação e volta aberta ao coordenador.
  IF OLD.justifications -> '_notes' IS DISTINCT FROM
     NEW.justifications -> '_notes' THEN
    DELETE FROM public.note_resolutions AS resolution
    WHERE resolution.response_id = NEW.id;
  END IF;

  RETURN NEW;
END;
$function$;

-- As linhas pendentes que sobraram não são decisão de ninguém: quem ainda
-- diverge aparece na fila calculada. O histórico é de julgamentos, e por isso o
-- gatilho que o alimenta fica fora deste DELETE.
ALTER TABLE public.field_reviews DISABLE TRIGGER archive_field_review_before_delete;
DELETE FROM public.field_reviews WHERE self_verdict IS NULL;
ALTER TABLE public.field_reviews ENABLE TRIGGER archive_field_review_before_delete;

ALTER TABLE public.field_reviews
  DROP CONSTRAINT field_reviews_self_phase_timestamp_check,
  ALTER COLUMN self_verdict SET NOT NULL,
  ALTER COLUMN self_reviewed_at SET NOT NULL;
DROP INDEX public.idx_field_reviews_current_self_queue;

-- A tarefa de auto-revisão era uma cópia da fila que divergia dela (#720). O
-- registro de quem revisou e quando é o de `field_reviews`.
DELETE FROM public.assignments WHERE type = 'auto_revisao';
ALTER TABLE public.assignments
  DROP CONSTRAINT assignments_type_check,
  ADD CONSTRAINT assignments_type_check CHECK (type IN ('codificacao', 'comparacao', 'arbitragem'));

COMMIT;
