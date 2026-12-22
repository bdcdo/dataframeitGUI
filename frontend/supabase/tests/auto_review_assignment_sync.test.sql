-- A fila de auto-revisão acompanha os campos sem veredito (PR #440, #416).
--
-- `reconcile_auto_review_cycles` cria os ciclos e abre a atribuição;
-- `submit_auto_review_verdicts` grava os vereditos e a fecha. As regras:
--   1. envio parcial não tira o documento da fila;
--   2. só o revisor do ciclo envia veredito por ele;
--   3. o último veredito fecha a fila;
--   4. reconciliar de novo, sem divergência nova, não a reabre;
--   5. divergência nova a reabre;
--   6. lote com um grupo inválido não grava nada, nem do grupo válido.
--
-- Rodar após `npx supabase db reset`:
--   npm run test:db -- auto_review_assignment_sync
-- Roda inteiro em BEGIN ... ROLLBACK.

BEGIN;

SET LOCAL request.jwt.claims = '{"role":"service_role"}';

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-0000-0000-000000000001', 'reviewer@example.test'),
  ('a0000000-0000-0000-0000-000000000002', 'other@example.test');

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::text, id, 1
FROM auth.users
WHERE id::text LIKE 'a0000000-0000-0000-0000-%';

INSERT INTO public.projects (id, name, created_by, pydantic_hash, pydantic_fields) VALUES
  ('b0000000-0000-0000-0000-000000000001', 'auto review sync',
   'a0000000-0000-0000-0000-000000000001', 'schema-hash',
   '[{"id":"00000000-0000-4000-8000-0000000000c1","name":"q1","type":"text","target":"all","hash":"h1"},
     {"id":"00000000-0000-4000-8000-0000000000c2","name":"q2","type":"text","target":"all","hash":"h2"},
     {"id":"00000000-0000-4000-8000-0000000000c3","name":"q3","type":"text","target":"all","hash":"h3"}]');

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001',
   'doc', 'texto', 'h-doc'),
  ('c0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001',
   'doc 2', 'texto', 'h-doc-2');

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'pesquisador'),
  ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000002', 'pesquisador');

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers)
VALUES
  ('d0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001',
   'humano', '{"q1":"x","q2":"y","q3":"z"}'),
  ('d0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001', NULL, 'llm', '{"q1":"a","q2":"b","q3":"c"}'),
  ('d0000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000002',
   'humano', '{"q1":"x"}'),
  ('d0000000-0000-0000-0000-000000000004', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000002', NULL, 'llm', '{"q1":"a"}');

-- Versões antigas do doc 2, para os lotes inválidos.
INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers, is_latest)
VALUES
  ('d0000000-0000-0000-0000-000000000005', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000002',
   'humano', '{"q1":"antes"}', false),
  ('d0000000-0000-0000-0000-000000000006', 'b0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000002', NULL, 'llm', '{"q1":"antes"}', false);

-- Um grupo do lote, com as versões correntes, como o worker monta.
CREATE FUNCTION pg_temp.grupo(p_human uuid, p_llm uuid, p_divergent jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT pg_catalog.jsonb_build_object(
    'human_response_id', human.id,
    'llm_response_id', llm.id,
    'field_names', '["q1","q2","q3"]'::jsonb,
    'divergent_field_names', p_divergent,
    'expected_human_updated_at', human.updated_at,
    'expected_llm_updated_at', llm.updated_at,
    'expected_project_pydantic_hash', project.pydantic_hash,
    'expected_equivalence_ids', '[]'::jsonb
  )
  FROM public.responses AS human
  JOIN public.responses AS llm ON llm.id = p_llm
  JOIN public.projects AS project ON project.id = human.project_id
  WHERE human.id = p_human
$$;

CREATE FUNCTION pg_temp.enviar(p_reviewer uuid, p_field text) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.submit_auto_review_verdicts(
    'b0000000-0000-0000-0000-000000000001',
    'c0000000-0000-0000-0000-000000000001',
    p_reviewer,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'field_review_id', review.id, 'field_name', p_field, 'verdict', 'admite_erro'))
  )
  FROM public.field_reviews AS review
  WHERE review.document_id = 'c0000000-0000-0000-0000-000000000001'
    AND review.field_name = p_field
$$;

CREATE FUNCTION pg_temp.fila() RETURNS text
LANGUAGE sql AS $$
  SELECT assignment.status || CASE WHEN assignment.completed_at IS NULL THEN '' ELSE ' com data' END
  FROM public.assignments AS assignment
  WHERE assignment.document_id = 'c0000000-0000-0000-0000-000000000001'
    AND assignment.user_id = 'a0000000-0000-0000-0000-000000000001'
    AND assignment.type = 'auto_revisao'
$$;

DO $$
DECLARE
  v_human CONSTANT uuid := 'd0000000-0000-0000-0000-000000000001';
  v_llm CONSTANT uuid := 'd0000000-0000-0000-0000-000000000002';
  v_reviewer CONSTANT uuid := 'a0000000-0000-0000-0000-000000000001';
  v_result jsonb;
BEGIN
  v_result := public.reconcile_auto_review_cycles(
    pg_catalog.jsonb_build_array(pg_temp.grupo(v_human, v_llm, '["q1","q2"]')));
  IF (v_result ->> 'created')::integer <> 2 OR pg_temp.fila() IS DISTINCT FROM 'pendente' THEN
    RAISE EXCEPTION 'FALHOU fixture: esperava 2 ciclos e fila pendente, veio % / %', v_result, pg_temp.fila();
  END IF;

  PERFORM pg_temp.enviar(v_reviewer, 'q1');
  IF pg_temp.fila() IS DISTINCT FROM 'pendente' THEN
    RAISE EXCEPTION 'FALHOU envio parcial: q2 sem veredito e a fila ficou %', pg_temp.fila();
  END IF;
  RAISE NOTICE 'OK 1: envio parcial mantém o documento na fila';

  BEGIN
    PERFORM pg_temp.enviar('a0000000-0000-0000-0000-000000000002', 'q2');
    RAISE EXCEPTION 'aceitou' USING ERRCODE = 'ZZ001';
  EXCEPTION
    WHEN SQLSTATE 'ZZ001' THEN
      RAISE EXCEPTION 'FALHOU autoria: outro membro enviou veredito no ciclo alheio';
    WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'review cycle is missing%' THEN
        RAISE;
      END IF;
  END;
  RAISE NOTICE 'OK 2: só o revisor do ciclo envia o veredito';

  PERFORM pg_temp.enviar(v_reviewer, 'q2');
  IF pg_temp.fila() IS DISTINCT FROM 'concluido com data' THEN
    RAISE EXCEPTION 'FALHOU fechamento: sem pendência e a fila ficou %', pg_temp.fila();
  END IF;
  RAISE NOTICE 'OK 3: o último veredito fecha a fila';

  v_result := public.reconcile_auto_review_cycles(
    pg_catalog.jsonb_build_array(pg_temp.grupo(v_human, v_llm, '["q1","q2"]')));
  IF (v_result ->> 'created')::integer <> 0 OR pg_temp.fila() IS DISTINCT FROM 'concluido com data' THEN
    RAISE EXCEPTION 'FALHOU idempotência: % / %', v_result, pg_temp.fila();
  END IF;
  RAISE NOTICE 'OK 4: reconciliar sem divergência nova não reabre a fila';

  v_result := public.reconcile_auto_review_cycles(
    pg_catalog.jsonb_build_array(pg_temp.grupo(v_human, v_llm, '["q1","q2","q3"]')));
  IF (v_result ->> 'created')::integer <> 1 OR pg_temp.fila() IS DISTINCT FROM 'pendente' THEN
    RAISE EXCEPTION 'FALHOU reabertura: q3 passou a divergir e veio % / %', v_result, pg_temp.fila();
  END IF;
  RAISE NOTICE 'OK 5: divergência nova reabre a fila concluída';
END;
$$;

-- A RPC percorre o lote por `human_response_id` e depois `llm_response_id`. O
-- grupo inválido vem sempre depois, então o válido já foi gravado quando o erro
-- acontece.
DO $$
DECLARE
  v_human CONSTANT uuid := 'd0000000-0000-0000-0000-000000000003';
  v_llm CONSTANT uuid := 'd0000000-0000-0000-0000-000000000004';
  v_valido CONSTANT jsonb := pg_temp.grupo(v_human, v_llm, '["q1"]');
  v_caso record;
BEGIN
  FOR v_caso IN
    SELECT * FROM (VALUES
      ('resposta humana inexistente', v_valido || '{"human_response_id":"d0000000-0000-0000-0000-0000000000ff"}'),
      ('resposta humana antiga', pg_temp.grupo('d0000000-0000-0000-0000-000000000005', v_llm, '["q1"]')),
      ('resposta do LLM antiga', pg_temp.grupo(v_human, 'd0000000-0000-0000-0000-000000000006', '["q1"]'))
    ) AS casos(nome, grupo)
  LOOP
    BEGIN
      PERFORM public.reconcile_auto_review_cycles(
        pg_catalog.jsonb_build_array(v_valido, v_caso.grupo));
      RAISE EXCEPTION 'aceitou' USING ERRCODE = 'ZZ001';
    EXCEPTION
      WHEN SQLSTATE 'ZZ001' THEN
        RAISE EXCEPTION 'FALHOU validação: lote com % passou', v_caso.nome;
      WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'auto-review responses must be current%' THEN
          RAISE;
        END IF;
    END;
  END LOOP;

  BEGIN
    PERFORM public.reconcile_auto_review_cycles(pg_catalog.jsonb_build_array(
      pg_temp.grupo(v_human, 'd0000000-0000-0000-0000-000000000002', '["q1"]')));
    RAISE EXCEPTION 'aceitou' USING ERRCODE = 'ZZ001';
  EXCEPTION
    WHEN SQLSTATE 'ZZ001' THEN
      RAISE EXCEPTION 'FALHOU validação: humano e LLM de documentos diferentes passaram';
    WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'auto-review responses must be current%' THEN
        RAISE;
      END IF;
  END;

  IF EXISTS (SELECT 1 FROM public.field_reviews
             WHERE document_id = 'c0000000-0000-0000-0000-000000000002')
     OR EXISTS (SELECT 1 FROM public.assignments
                WHERE document_id = 'c0000000-0000-0000-0000-000000000002') THEN
    RAISE EXCEPTION 'FALHOU atomicidade: lote inválido deixou escrita parcial';
  END IF;

  -- Controle: o mesmo grupo, sozinho, é aceito.
  PERFORM public.reconcile_auto_review_cycles(pg_catalog.jsonb_build_array(v_valido));
  IF NOT EXISTS (SELECT 1 FROM public.field_reviews
                 WHERE document_id = 'c0000000-0000-0000-0000-000000000002') THEN
    RAISE EXCEPTION 'FALHOU controle: o grupo válido não criou ciclo';
  END IF;
  RAISE NOTICE 'OK 6: grupo inválido desfaz o lote inteiro';
END;
$$;

ROLLBACK;
