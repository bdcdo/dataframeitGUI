-- O histórico de ciclos não dá dono permanente ao (documento, campo) (#708).
--
-- `reconcile_auto_review_cycles` recusava ciclo novo a quem divergia do LLM
-- se outro revisor já tivesse tido ciclo naquele campo, mesmo com o ciclo dele
-- encerrado e só no histórico. O codificador que seguia divergindo ficava sem
-- auto-revisão, e `final_answers` exportava a resposta do LLM como consenso.
--
-- Cenário: A diverge e ganha o ciclo; uma geração nova do LLM passa a
-- concordar com A, e o ciclo dele vai ao histórico; B diverge da mesma geração
-- e precisa ganhar o ciclo. Depois, com o ciclo de B vivo, A voltar a divergir
-- não abre um segundo ciclo: continua valendo um ciclo por (documento, campo).
--
-- Rodar após `npx supabase db reset`:
--   npm run test:db -- auto_review_cycle_history_owner

BEGIN;

SET LOCAL request.jwt.claims = '{"role":"service_role"}';

INSERT INTO auth.users (id, email) VALUES
  ('a1000000-0000-0000-0000-000000000001', 'owner-a@example.test'),
  ('a1000000-0000-0000-0000-000000000002', 'coder-b@example.test');

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::TEXT, id, 1
FROM auth.users
WHERE id::TEXT LIKE 'a1000000-0000-0000-0000-%';

INSERT INTO public.projects (
  id, name, created_by, pydantic_hash, pydantic_fields,
  schema_version_major, schema_version_minor, schema_version_patch
) VALUES (
  'b1000000-0000-0000-0000-000000000001', 'history owner test',
  'a1000000-0000-0000-0000-000000000001', 'schema-hash',
  '[{"id":"00000000-0000-4000-8000-0000000000a1","name":"q1","type":"text","target":"all","hash":"q1-hash"}]',
  1, 0, 0
);

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES (
  'c1000000-0000-0000-0000-000000000001',
  'b1000000-0000-0000-0000-000000000001', 'doc', 'text', 'history-owner-doc'
);

INSERT INTO public.project_members (project_id, user_id, role, can_arbitrate)
VALUES
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-000000000001', 'pesquisador', false),
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-000000000002', 'pesquisador', false);

INSERT INTO public.responses (
  id, project_id, document_id, respondent_id, respondent_type, answers,
  justifications, is_latest, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch,
  version_inferred_from
) VALUES
  ('d1000000-0000-0000-0000-00000000000a',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-000000000001', 'humano', '{"q1":"sim"}',
   NULL, true, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0, 'live_save'),
  ('d1000000-0000-0000-0000-00000000000b',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-000000000002', 'humano', '{"q1":"nao"}',
   NULL, true, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0, 'live_save'),
  ('d1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', NULL, 'llm', '{"q1":"nao"}',
   '{"q1":"porque"}', true, 'schema-hash', '{"q1":"q1-hash"}',
   1, 0, 0, 'live_save');

-- Mesma montagem do worker: versões esperadas lidas na hora.
CREATE FUNCTION pg_temp.reconcile_q1(
  p_human_response_id UUID,
  p_llm_response_id UUID,
  p_divergent_field_names JSONB
) RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_human_updated_at TIMESTAMPTZ;
  v_llm_updated_at TIMESTAMPTZ;
  v_pydantic_hash TEXT;
BEGIN
  SELECT updated_at INTO STRICT v_human_updated_at
  FROM public.responses WHERE id = p_human_response_id;
  SELECT response.updated_at, project.pydantic_hash
  INTO STRICT v_llm_updated_at, v_pydantic_hash
  FROM public.responses AS response
  JOIN public.projects AS project ON project.id = response.project_id
  WHERE response.id = p_llm_response_id;

  RETURN public.reconcile_auto_review_cycles(pg_catalog.jsonb_build_array(
    pg_catalog.jsonb_build_object(
      'human_response_id', p_human_response_id,
      'llm_response_id', p_llm_response_id,
      'field_names', '["q1"]'::JSONB,
      'divergent_field_names', p_divergent_field_names,
      'expected_human_updated_at', v_human_updated_at,
      'expected_llm_updated_at', v_llm_updated_at,
      'expected_project_pydantic_hash', v_pydantic_hash,
      'expected_equivalence_ids', '[]'::JSONB
    )
  ));
END;
$$;

-- 1. A diverge da primeira geração ("sim" contra "nao") e ganha o ciclo.
DO $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := pg_temp.reconcile_q1(
    'd1000000-0000-0000-0000-00000000000a',
    'd1000000-0000-0000-0000-000000000001',
    '["q1"]'::JSONB
  );
  IF (v_result->>'created')::INTEGER <> 1
     OR NOT EXISTS (
       SELECT 1 FROM public.field_reviews
       WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
         AND field_name = 'q1'
         AND self_reviewer_id = 'a1000000-0000-0000-0000-000000000001'
         AND superseded_at IS NULL
     ) THEN
    RAISE EXCEPTION 'FALHOU: A não ganhou o primeiro ciclo: %', v_result;
  END IF;
END;
$$;

-- 2. Geração nova do LLM concorda com A ("sim"): o ciclo dele sai de
--    field_reviews e fica só no histórico. B ("nao") agora diverge.
UPDATE public.responses SET is_latest = false
WHERE id = 'd1000000-0000-0000-0000-000000000001';
INSERT INTO public.responses (
  id, project_id, document_id, respondent_type, answers, justifications,
  is_latest, is_partial, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch
) VALUES (
  'd1000000-0000-0000-0000-000000000002',
  'b1000000-0000-0000-0000-000000000001',
  'c1000000-0000-0000-0000-000000000001', 'llm', '{"q1":"sim"}',
  '{"q1":"agora sim"}', true, false, 'schema-hash', '{"q1":"q1-hash"}',
  1, 0, 0
);

DO $$
BEGIN
  PERFORM pg_temp.reconcile_q1(
    'd1000000-0000-0000-0000-00000000000a',
    'd1000000-0000-0000-0000-000000000002',
    '[]'::JSONB
  );
  IF EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.field_review_cycle_history_entries
    WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
      AND field_name = 'q1'
      AND self_reviewer_id = 'a1000000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU: o ciclo de A devia estar só no histórico';
  END IF;
END;
$$;

-- 3. O caso do #708: B diverge e ganha o ciclo, numerado depois do de A.
DO $$
DECLARE
  v_result JSONB;
  v_review public.field_reviews%ROWTYPE;
BEGIN
  v_result := pg_temp.reconcile_q1(
    'd1000000-0000-0000-0000-00000000000b',
    'd1000000-0000-0000-0000-000000000002',
    '["q1"]'::JSONB
  );
  IF (v_result->>'created')::INTEGER <> 1 THEN
    RAISE EXCEPTION
      'FALHOU: ciclo encerrado de outro revisor no histórico impediu o ciclo de B: %',
      v_result;
  END IF;

  SELECT * INTO STRICT v_review
  FROM public.field_reviews
  WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
    AND field_name = 'q1';
  IF v_review.self_reviewer_id <> 'a1000000-0000-0000-0000-000000000002'
     OR v_review.superseded_at IS NOT NULL
     OR v_review.cycle_no <> 2
     OR v_review.human_answer_snapshot <> '"nao"'::JSONB
     OR v_review.llm_answer_snapshot <> '"sim"'::JSONB THEN
    RAISE EXCEPTION 'FALHOU: ciclo de B errado: %', row_to_json(v_review);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.assignments
    WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
      AND user_id = 'a1000000-0000-0000-0000-000000000002'
      AND type = 'auto_revisao'
      AND status = 'pendente'
  ) THEN
    RAISE EXCEPTION 'FALHOU: B ficou sem a atribuição de auto-revisão';
  END IF;
END;
$$;

-- 4. Com o ciclo de B vivo, A voltar a divergir não abre um segundo ciclo.
UPDATE public.responses SET answers = '{"q1":"talvez"}'
WHERE id = 'd1000000-0000-0000-0000-00000000000a';

DO $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := pg_temp.reconcile_q1(
    'd1000000-0000-0000-0000-00000000000a',
    'd1000000-0000-0000-0000-000000000002',
    '["q1"]'::JSONB
  );
  IF (v_result->>'created')::INTEGER <> 0
     OR (
       SELECT count(*) FROM public.field_reviews
       WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
         AND field_name = 'q1'
     ) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM public.field_reviews
       WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
         AND field_name = 'q1'
         AND self_reviewer_id = 'a1000000-0000-0000-0000-000000000002'
         AND superseded_at IS NULL
     ) THEN
    RAISE EXCEPTION 'FALHOU: A abriu um segundo ciclo sobre o de B: %', v_result;
  END IF;
END;
$$;

ROLLBACK;
