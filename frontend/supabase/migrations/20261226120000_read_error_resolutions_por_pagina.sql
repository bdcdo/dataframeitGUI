-- Leitura das decisoes sobre erros do LLM (`read_error_resolutions`) sem
-- reavaliar o projeto inteiro a cada pagina.
--
-- O app le a RPC em paginas de 1000 (`fetchAllAfterId`), e cada linha recalcula
-- o contexto atual da celula em `llm_error_context`. Com `SET search_path`, o
-- Postgres nao embute a funcao na consulta: toda pagina calculava o contexto de
-- TODAS as decisoes e so depois aplicava cursor e LIMIT. Com 10 mil decisoes a
-- primeira pagina passava do `statement_timeout` de 8 s, e Gabarito, LLM Insights
-- e exportacao falhavam.
--
-- Tres mudancas, com o mesmo resultado linha a linha:
--   1. `read_error_resolutions` perde o `SET search_path` e passa a ser embutida:
--      cursor e LIMIT chegam a tabela antes do calculo. Ela e SECURITY INVOKER e
--      qualifica todo nome, entao o search_path de quem chama nao muda nada e a
--      RLS de `error_resolutions` segue valendo. NAO recolocar o SET: a suite
--      `llm_error_decisions` confere que ela e embutida.
--   2. `llm_error_context` confere o acesso por consulta direta, com plano em
--      cache, em vez de tres helpers replanejados por linha. A regra e a mesma.
--   3. `error_resolution_cell_answers_hash` vira plpgsql, pelo mesmo motivo.
--
-- So troca corpo de funcao: nao trava tabela nem reescreve dado. As permissoes de
-- EXECUTE sao mantidas pelo CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION public.read_error_resolutions(p_project_id uuid) RETURNS TABLE(id uuid, project_id uuid, document_id uuid, field_name text, decision text, context jsonb, current_context jsonb, resolved_at timestamp with time zone, resolved_by uuid, note text, approved_value jsonb)
    LANGUAGE sql STABLE
    AS $$
  SELECT r.id, r.project_id, r.document_id, r.field_name, r.decision, r.context,
    CASE WHEN r.context IS NOT NULL THEN public.llm_error_context(
      r.project_id, r.document_id, r.field_name,
      (r.context->>'llm_response_id')::UUID, (r.context->>'human_response_id')::UUID,
      r.context->'source'->>'kind', (r.context->'source'->>'id')::UUID,
      r.decision IS DISTINCT FROM 'llm_correct'
        AND r.decision IS DISTINCT FROM 'researchers_correct'
        AND r.decision IS DISTINCT FROM 'all_wrong'
        AND NOT COALESCE(r.decision = 'both_correct' AND r.approved_value IS NOT NULL, false)) END,
    r.resolved_at, r.resolved_by, r.note, r.approved_value
  FROM public.error_resolutions r WHERE r.project_id = p_project_id
$$;

CREATE OR REPLACE FUNCTION public.error_resolution_cell_answers_hash(p_project_id uuid, p_document_id uuid, p_field_name text) RETURNS text
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
BEGIN
  RETURN (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', human.id,
      'value', human.answers -> p_field_name,
      'field_hash', human.answer_field_hashes -> p_field_name
    ) ORDER BY human.id), '[]'::JSONB)::TEXT,
    'UTF8')), 'hex')
  FROM public.responses AS human
  WHERE human.project_id = p_project_id
    AND human.document_id = p_document_id
    AND human.respondent_type = 'humano'
    AND human.is_latest
    AND human.is_partial = false
    AND human.answers ? p_field_name);
END;
$$;

CREATE OR REPLACE FUNCTION public.llm_error_context(p_project_id uuid, p_document_id uuid, p_field_name text, p_llm_response_id uuid, p_human_response_id uuid, p_source_kind text, p_source_id uuid, p_require_valid_source boolean DEFAULT true) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_uid UUID;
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
  -- Membro, criador ou master: a mesma regra de auth_user_project_ids(),
  -- auth_user_coordinator_or_creator_project_ids() e is_master(). Consulta
  -- direta porque a funcao roda uma vez por decisao lida, e cada helper e
  -- replanejado a cada chamada.
  v_uid := public.clerk_uid();
  IF v_uid IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.project_members WHERE project_id = p_project_id AND user_id = v_uid)
    OR EXISTS (SELECT 1 FROM public.projects WHERE id = p_project_id AND created_by = v_uid)
    OR EXISTS (SELECT 1 FROM public.master_users WHERE user_id = v_uid)
  ) THEN RETURN NULL; END IF;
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
END $$;
