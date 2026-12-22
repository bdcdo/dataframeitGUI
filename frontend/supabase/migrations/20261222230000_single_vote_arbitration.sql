-- Arbitragem em voto único: o árbitro vê as duas respostas e as duas
-- justificativas, sem saber quem é quem, e decide uma vez.
--
-- Esta migration só afrouxa, e por isso entra antes do app: o voto final deixa
-- de exigir o cego e a sugestão de melhoria deixa de ser obrigatória quando o
-- LLM ganha (exigi-la só de um lado revelaria quem ele é). O app de duas fases
-- continua funcionando sobre ela. `blind_verdict` e `blind_decided_at` ficam: os
-- vereditos anteriores guardam os dois votos, e o voto único tem o cego nulo.
ALTER TABLE public.field_reviews
  DROP CONSTRAINT field_reviews_arbitration_phase_check,
  ADD CONSTRAINT field_reviews_arbitration_phase_check CHECK (
    (arbitrator_id IS NULL AND blind_verdict IS NULL AND final_verdict IS NULL)
    OR (arbitrator_id IS NOT NULL AND self_verdict IS NOT DISTINCT FROM 'contesta_llm')
  );

-- Corpo de 20260724110000_reopen_arbitration_on_new_contest.sql com três
-- diferenças: não exige o voto cego; a nota de discussão nasce da sugestão
-- (`comment_body`), seja quem for o vencedor; e o reenvio do mesmo voto não muda
-- nada, nem a nota nem a data de um assignment já concluído.
CREATE OR REPLACE FUNCTION public.submit_final_review_verdicts(
  p_project_id UUID,
  p_document_id UUID,
  p_arbitrator_id UUID,
  p_rows JSONB
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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

  -- O fecho lê "não resta contestação pendente" e conclui o assignment, então
  -- toma as duas chaves dos dois criadores de contestação, nesta ordem:
  -- submit_auto_review_verdicts ('project:document') e
  -- assign_arbitration_cycles_if_eligible (lock_arbitration_assignment). Cada
  -- criador toma só a sua, então não há ciclo de espera (#582).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_project_id::TEXT || ':' || p_document_id::TEXT, 0)
  );
  PERFORM public.lock_arbitration_assignment(p_project_id, p_document_id, p_arbitrator_id);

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
$$;
