-- A auto-revisão passa a gravar só a decisão. A pendência é calculada na leitura
-- (`frontend/src/lib/auto-review-computed.ts`), então o envio não parte mais de
-- uma linha pendente de `field_reviews`: ele traz o que a pessoa viu na tela, e
-- o banco confere que é o que está gravado agora.
--
-- Esta migration só acrescenta, e por isso entra antes do app. O app anterior
-- continua enviando por `submit_auto_review_verdicts`, que sai junto com o
-- reconciliador.

-- O árbitro de um documento contestado: quem pode arbitrar e não é o autor da
-- resposta, de preferência alguém que não codificou o documento, com menos
-- arbitragens abertas, pesquisador antes de coordenador. Corpo do sorteio de
-- `submit_auto_review_verdicts`. Trava o documento, como o fecho da arbitragem
-- (`submit_final_review_verdicts`), e depois a linha do membro, para não
-- atribuir a quem está perdendo a permissão ao mesmo tempo.
CREATE FUNCTION public.assign_arbitrator(
  p_project_id UUID,
  p_document_id UUID,
  p_self_reviewer_id UUID,
  p_field_review_ids UUID[]
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_arbitrator_id UUID;
  v_assigned INTEGER;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_project_id::TEXT || ':' || p_document_id::TEXT, 0)
  );

  SELECT member.user_id INTO v_arbitrator_id
  FROM public.project_members AS member
  WHERE member.project_id = p_project_id
    AND member.can_arbitrate = true
    AND member.user_id <> p_self_reviewer_id
  ORDER BY
    EXISTS (
      SELECT 1 FROM public.responses AS coder
      WHERE coder.project_id = p_project_id
        AND coder.document_id = p_document_id
        AND coder.respondent_type = 'humano'
        AND coder.respondent_id = member.user_id
    ),
    (SELECT pg_catalog.count(*) FROM public.assignments AS open_assignment
     WHERE open_assignment.project_id = p_project_id
       AND open_assignment.user_id = member.user_id
       AND open_assignment.type = 'arbitragem'
       AND open_assignment.status <> 'concluido'),
    CASE WHEN member.role = 'pesquisador' THEN 0 ELSE 1 END,
    pg_catalog.random()
  LIMIT 1
  FOR UPDATE OF member;

  IF v_arbitrator_id IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE public.field_reviews
  SET arbitrator_id = v_arbitrator_id
  WHERE id = ANY(p_field_review_ids)
    AND project_id = p_project_id
    AND document_id = p_document_id
    AND self_reviewer_id = p_self_reviewer_id
    AND self_verdict = 'contesta_llm'
    AND arbitrator_id IS NULL;
  GET DIAGNOSTICS v_assigned = ROW_COUNT;

  IF v_assigned > 0 THEN
    INSERT INTO public.assignments (project_id, document_id, user_id, type, status)
    VALUES (p_project_id, p_document_id, v_arbitrator_id, 'arbitragem', 'pendente')
    ON CONFLICT (document_id, user_id, type, round_id) DO UPDATE
      SET status = 'pendente', completed_at = NULL
      WHERE assignments.status = 'concluido';
  END IF;
  RETURN v_assigned;
END;
$$;

REVOKE ALL ON FUNCTION public.assign_arbitrator(UUID, UUID, UUID, UUID[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assign_arbitrator(UUID, UUID, UUID, UUID[]) TO service_role;

-- Cada linha de `p_rows`:
--   field_name, verdict, justification, comment_body (nota do "ambíguo");
--   field_hash, human_answer, llm_answer: o que a pessoa viu ao decidir;
--   replaces: a decisão gravada que já não vale, ou NULL. Quem diz que ela não
--   vale é o servidor do app, que recalcula o documento a cada envio.
--
-- O que mudou desde a tela sai como 40001, e nada é gravado: a decisão sobre
-- outro valor, outra pergunta ou outra geração do LLM não pode valer para a
-- atual. Reenviar o mesmo lote é idempotente.
CREATE FUNCTION public.submit_auto_review(
  p_project_id UUID,
  p_document_id UUID,
  p_reviewer_id UUID,
  p_human_response_id UUID,
  p_llm_response_id UUID,
  p_rows JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_fields JSONB;
  v_human JSONB;
  v_llm JSONB;
  v_row RECORD;
  v_current public.field_reviews%ROWTYPE;
  v_id UUID;
  v_contested UUID[] := ARRAY[]::UUID[];
  v_arbitrated INTEGER := 0;
BEGIN
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array'
     OR pg_catalog.jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'p_rows must be a non-empty JSON array' USING ERRCODE = '22023';
  END IF;

  -- A ordem das travas é a de quem já escreve: o save do schema e o início de
  -- rodada vão do projeto ao documento; o save da codificação, da resposta da
  -- pessoa ao documento; a publicação do LLM, do documento à geração dele. A
  -- chave do documento, a do fecho da arbitragem, vem por último.
  SELECT pydantic_fields INTO v_fields
  FROM public.projects
  WHERE id = p_project_id AND automation_mode = 'auto_review_llm'
  FOR SHARE;

  SELECT COALESCE(answers, '{}'::JSONB) INTO v_human
  FROM public.responses
  WHERE id = p_human_response_id
    AND project_id = p_project_id
    AND document_id = p_document_id
    AND respondent_type = 'humano'
    AND respondent_id = p_reviewer_id
    AND is_latest AND NOT is_partial
  FOR SHARE;

  PERFORM 1 FROM public.documents
  WHERE id = p_document_id AND project_id = p_project_id
  FOR UPDATE;

  SELECT COALESCE(answers, '{}'::JSONB) INTO v_llm
  FROM public.responses
  WHERE id = p_llm_response_id
    AND project_id = p_project_id
    AND document_id = p_document_id
    AND respondent_type = 'llm'
    AND is_latest AND NOT is_partial
  FOR SHARE;

  IF v_fields IS NULL OR v_human IS NULL OR v_llm IS NULL THEN
    RAISE EXCEPTION 'auto-review responses or project mode changed' USING ERRCODE = '40001';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_project_id::TEXT || ':' || p_document_id::TEXT, 0)
  );

  FOR v_row IN
    SELECT * FROM pg_catalog.jsonb_to_recordset(p_rows) AS item(
      field_name TEXT, field_hash TEXT, human_answer JSONB, llm_answer JSONB,
      replaces UUID, verdict TEXT, justification TEXT, comment_body TEXT
    )
  LOOP
    IF v_row.verdict IS NULL
       OR v_row.verdict NOT IN ('admite_erro', 'contesta_llm', 'equivalente', 'ambiguo')
       OR (v_row.verdict IN ('contesta_llm', 'ambiguo') AND NULLIF(pg_catalog.btrim(v_row.justification), '') IS NULL)
       OR (v_row.verdict = 'ambiguo' AND NULLIF(v_row.comment_body, '') IS NULL) THEN
      RAISE EXCEPTION 'invalid self-review verdict' USING ERRCODE = '22023';
    END IF;

    -- Ausente e `null` são o mesmo valor, como na tela.
    IF v_row.field_hash IS NULL
       OR v_row.field_hash IS DISTINCT FROM
          public.pydantic_field_by_name(v_fields, v_row.field_name) ->> 'hash'
       OR COALESCE(v_row.human_answer, 'null') IS DISTINCT FROM COALESCE(v_human -> v_row.field_name, 'null')
       OR COALESCE(v_row.llm_answer, 'null') IS DISTINCT FROM COALESCE(v_llm -> v_row.field_name, 'null') THEN
      RAISE EXCEPTION 'answers or question changed for field %', v_row.field_name USING ERRCODE = '40001';
    END IF;

    SELECT * INTO v_current
    FROM public.field_reviews
    WHERE document_id = p_document_id AND field_name = v_row.field_name
    FOR UPDATE;

    IF v_current.self_verdict IS NOT NULL AND v_current.id IS DISTINCT FROM v_row.replaces THEN
      CONTINUE WHEN v_current.self_verdict = v_row.verdict
        AND v_current.self_reviewer_id = p_reviewer_id
        AND v_current.human_response_id = p_human_response_id
        AND v_current.llm_response_id = p_llm_response_id;
      RAISE EXCEPTION 'field % was already decided', v_row.field_name USING ERRCODE = '40001';
    END IF;

    -- O gatilho de DELETE guarda no histórico o que é substituído. Os de INSERT
    -- copiam os valores das respostas e o hash da pergunta, conferidos acima.
    DELETE FROM public.field_reviews WHERE id = v_current.id;
    INSERT INTO public.field_reviews (
      project_id, document_id, field_name, human_response_id, llm_response_id,
      self_reviewer_id, self_verdict, self_reviewed_at, self_justification
    ) VALUES (
      p_project_id, p_document_id, v_row.field_name, p_human_response_id, p_llm_response_id,
      p_reviewer_id, v_row.verdict, pg_catalog.now(),
      CASE WHEN v_row.verdict IN ('contesta_llm', 'ambiguo') THEN pg_catalog.btrim(v_row.justification) END
    ) RETURNING id INTO v_id;

    IF v_row.verdict = 'contesta_llm' THEN
      v_contested := pg_catalog.array_append(v_contested, v_id);
    ELSIF v_row.verdict = 'ambiguo' THEN
      INSERT INTO public.project_comments (
        project_id, document_id, field_name, field_review_id, author_id, body
      ) VALUES (
        p_project_id, p_document_id, v_row.field_name, v_id, p_reviewer_id, v_row.comment_body
      );
    ELSIF v_row.verdict = 'equivalente' THEN
      -- Equivalência de VALOR, que vale no projeto inteiro. Valor ausente (ou
      -- `null`) não é valor julgado, e valores idênticos não têm o que fundir.
      INSERT INTO public.value_equivalences (
        project_id, field_name, field_hash, value_a, value_b,
        reviewer_id, source, origin_document_id
      )
      SELECT p_project_id, v_row.field_name, v_row.field_hash,
        LEAST(pair.human, pair.llm), GREATEST(pair.human, pair.llm),
        p_reviewer_id, 'auto_revisao', p_document_id
      FROM (SELECT v_human -> v_row.field_name AS human, v_llm -> v_row.field_name AS llm) AS pair
      WHERE NULLIF(pair.human, 'null') <> NULLIF(pair.llm, 'null')
      ON CONFLICT (
        project_id, field_name, field_hash,
        (pg_catalog.md5(value_a::TEXT)), (pg_catalog.md5(value_b::TEXT))
      ) DO NOTHING;
    END IF;
  END LOOP;

  IF pg_catalog.cardinality(v_contested) > 0 THEN
    v_arbitrated := public.assign_arbitrator(p_project_id, p_document_id, p_reviewer_id, v_contested);
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'arbitrated', v_arbitrated,
    'no_pool', pg_catalog.cardinality(v_contested) > 0 AND v_arbitrated = 0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_auto_review(UUID, UUID, UUID, UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_auto_review(UUID, UUID, UUID, UUID, UUID, JSONB) TO service_role;

-- Contestação que sai (resposta mudou, "=" posterior, decisão substituída) leva
-- junto a tarefa do árbitro que ficou sem nada a julgar no documento.
CREATE FUNCTION public.release_arbitration_without_contest()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.assignments AS assignment
  USING removed
  WHERE removed.arbitrator_id IS NOT NULL
    AND assignment.project_id = removed.project_id
    AND assignment.document_id = removed.document_id
    AND assignment.user_id = removed.arbitrator_id
    AND assignment.type = 'arbitragem'
    AND assignment.status <> 'concluido'
    AND NOT EXISTS (
      SELECT 1 FROM public.field_reviews AS review
      WHERE review.document_id = assignment.document_id
        AND review.arbitrator_id = assignment.user_id
        AND review.superseded_at IS NULL
        AND review.final_verdict IS NULL
    );
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.release_arbitration_without_contest()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER release_arbitration_without_contest
  AFTER DELETE ON public.field_reviews
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.release_arbitration_without_contest();

-- Corpo de 20261112120000_value_equivalences.sql, mais o DELETE das decisões
-- "equivalente" do mesmo par: elas declaram a igualdade que está sendo desfeita,
-- e sem o DELETE o campo seguiria resolvido em vez de voltar à fila.
-- Quem marcou é a conta logada: sem vínculo em `member_email_links`, é o mesmo
-- que `auth_user_member_identity_ids` devolvia, e a conta-alias está saindo.
CREATE OR REPLACE FUNCTION public.remove_value_equivalence(
  p_project_id UUID,
  p_equivalence_id UUID
) RETURNS TABLE (field_name TEXT, field_hash TEXT, value_a JSONB, value_b JSONB)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
-- As colunas de saida tem os nomes das colunas da tabela.
#variable_conflict use_column
DECLARE
  v_removed public.value_equivalences%ROWTYPE;
BEGIN
  SELECT equivalence.*
  INTO v_removed
  FROM public.value_equivalences AS equivalence
  WHERE equivalence.id = p_equivalence_id
    AND equivalence.project_id = p_project_id
    AND (
      (
        equivalence.reviewer_id = public.clerk_uid()
        AND equivalence.project_id IN (SELECT public.auth_user_project_ids())
      )
      OR equivalence.project_id IN (
        SELECT public.auth_user_coordinator_or_creator_project_ids()
      )
      OR public.is_master()
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- O gatilho de historico grava 'manually_removed' quando o motivo nao vem.
  DELETE FROM public.value_equivalences AS equivalence
  WHERE equivalence.id = p_equivalence_id;

  DELETE FROM public.field_reviews AS review
  WHERE review.project_id = p_project_id
    AND review.field_name = v_removed.field_name
    AND review.field_hash = v_removed.field_hash
    AND review.self_verdict = 'equivalente'
    AND LEAST(review.human_answer_snapshot, review.llm_answer_snapshot) = v_removed.value_a
    AND GREATEST(review.human_answer_snapshot, review.llm_answer_snapshot) = v_removed.value_b;

  RETURN QUERY SELECT v_removed.field_name, v_removed.field_hash, v_removed.value_a, v_removed.value_b;
END;
$$;
