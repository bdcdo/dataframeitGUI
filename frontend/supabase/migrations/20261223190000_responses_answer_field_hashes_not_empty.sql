-- `responses.answer_field_hashes` é NULL ou um objeto com ao menos uma pergunta
-- (#648).
--
-- NULL quer dizer "sem proveniência por campo". `{}` não acrescenta nada a isso:
-- era um segundo jeito de escrever o mesmo estado, e quem comparasse só com NULL
-- lia "nenhuma pergunta existia" (#575). Valor que não é objeto (inclusive o
-- `null` do JSON) nenhum leitor sabe interpretar.
--
-- Escritores: `saveResponse` omite a coluna quando não há hash, e o runner do
-- LLM manda NULL desde o #1039. O CLI roda na máquina das pessoas, e a versão
-- anterior manda `{}` em projeto sem perguntas. Por isso a RPC de publicação
-- passa a gravar NULL nesse caso: recusar faria a execução inteira falhar por
-- uma diferença que não muda o significado da resposta. É a única mudança em
-- relação à definição de 20260827160000.
--
-- Em 22/12/2026 nenhuma das 3.860 respostas de produção tinha `{}`. A migration
-- não converte linhas: se aparecer alguma, ela falha inteira e nada muda. A
-- tabela é pequena, então o CHECK já nasce validado; NOT VALID seguido de
-- VALIDATE na mesma transação seguraria a trava pelo mesmo tempo.
--
-- Reverter: ALTER TABLE public.responses
--   DROP CONSTRAINT responses_answer_field_hashes_not_empty_check;

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.publish_latest_llm_response(
  p_response jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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

  DELETE FROM public.auto_review_reconciliation_requests AS request
  WHERE request.document_id = v_document_id;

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
    -- `{}` e NULL dizem o mesmo; o CLI anterior ao #1039 manda `{}` quando o
    -- projeto nao tem perguntas.
    NULLIF(NULLIF(p_response->'answer_field_hashes', 'null'::jsonb), '{}'::jsonb),
    NULLIF(p_response->>'llm_job_id', '')::uuid, p_response->>'llm_error',
    COALESCE((p_response->>'schema_version_major')::integer, 0),
    COALESCE((p_response->>'schema_version_minor')::integer, 1),
    COALESCE((p_response->>'schema_version_patch')::integer, 0),
    p_response->>'version_inferred_from', v_round_id
  )
  RETURNING id INTO v_response_id;

  RETURN v_response_id;
END;
$$;

REVOKE ALL ON FUNCTION public.publish_latest_llm_response(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_latest_llm_response(jsonb)
  TO service_role;

ALTER TABLE public.responses
  ADD CONSTRAINT responses_answer_field_hashes_not_empty_check CHECK (
    answer_field_hashes IS NULL
    OR (
      jsonb_typeof(answer_field_hashes) = 'object'
      AND answer_field_hashes <> '{}'::jsonb
    )
  );

COMMIT;
