-- O envio da auto-revisão grava a decisão sem linha pendente (migration
-- 20261223110000). As regras:
--   1. o que mudou desde a tela recusa o lote inteiro com 40001: valor da
--      pessoa, valor ou geração do LLM, pergunta, dono da resposta, modo;
--   2. cada veredito grava a decisão e o seu efeito;
--   3. reenviar o mesmo lote não muda nada, e outro veredito é recusado;
--   4. decisão que já não vale (`replaces`) é substituída e vai ao histórico;
--   5. contestação que sai leva junto a tarefa do árbitro;
--   6. desfazer o "=" devolve o campo decidido como "equivalente";
--   7. cada substituição do mesmo campo numera um ciclo novo;
--   8. geração do LLM que deixa de valer leva as decisões ao histórico.
--
-- Rodar após `npx supabase db reset`:
--   npm run test:db -- auto_review_decision
-- Roda inteiro em BEGIN ... ROLLBACK.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a5000000-0000-0000-0000-000000000001', 'ana-decisao@example.test'),
  ('a5000000-0000-0000-0000-000000000002', 'bia-decisao@example.test');
INSERT INTO public.clerk_user_mapping (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::TEXT, id, 1 FROM auth.users WHERE id::TEXT LIKE 'a5000000-%';

INSERT INTO public.projects (id, name, created_by, automation_mode, pydantic_hash, pydantic_fields) VALUES
  ('b5000000-0000-0000-0000-000000000001', 'decisão', 'a5000000-0000-0000-0000-000000000001',
   'auto_review_llm', 'schema-hash',
   '[{"id":"00000000-0000-4000-8000-0000000005c1","name":"q1","type":"text","target":"all","hash":"h1"},
     {"id":"00000000-0000-4000-8000-0000000005c2","name":"q2","type":"text","target":"all","hash":"h2"},
     {"id":"00000000-0000-4000-8000-0000000005c3","name":"q3","type":"text","target":"all","hash":"h3"},
     {"id":"00000000-0000-4000-8000-0000000005c4","name":"q4","type":"text","target":"all","hash":"h4"}]');
INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  ('c5000000-0000-0000-0000-000000000001', 'b5000000-0000-0000-0000-000000000001', 'doc', 'texto', 'h-decisao');
INSERT INTO public.project_members (project_id, user_id, role, can_arbitrate) VALUES
  ('b5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'coordenador', false),
  ('b5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000002', 'pesquisador', true);
-- q4 nulo na resposta da pessoa: na tela, ausente e `null` são o mesmo.
INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, is_partial, answers,
   schema_version_major, schema_version_minor, schema_version_patch)
VALUES
  ('d5000000-0000-0000-0000-000000000001', 'b5000000-0000-0000-0000-000000000001',
   'c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001',
   'humano', false, '{"q1":"x","q2":"y","q3":"z","q4":null}', 1, 0, 0),
  ('d5000000-0000-0000-0000-000000000002', 'b5000000-0000-0000-0000-000000000001',
   'c5000000-0000-0000-0000-000000000001', NULL, 'llm', false, '{"q1":"a","q2":"b","q3":"c","q4":"d"}', 1, 0, 0);
CREATE FUNCTION pg_temp.submit(
  p_rows JSONB,
  p_reviewer UUID DEFAULT 'a5000000-0000-0000-0000-000000000001',
  p_llm UUID DEFAULT 'd5000000-0000-0000-0000-000000000002'
) RETURNS JSONB LANGUAGE sql AS $$
  SELECT public.submit_auto_review(
    'b5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-000000000001',
    p_reviewer, 'd5000000-0000-0000-0000-000000000001', p_llm, p_rows);
$$;
CREATE FUNCTION pg_temp.refused(p_label TEXT, p_rows JSONB, p_reviewer UUID, p_llm UUID)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  v_before TEXT := (SELECT pg_catalog.string_agg(review::TEXT, '|' ORDER BY review.id) FROM public.field_reviews AS review);
BEGIN
  BEGIN
    PERFORM pg_temp.submit(p_rows, p_reviewer, p_llm);
  EXCEPTION WHEN serialization_failure THEN
    IF v_before IS DISTINCT FROM
       (SELECT pg_catalog.string_agg(review::TEXT, '|' ORDER BY review.id) FROM public.field_reviews AS review) THEN
      RAISE EXCEPTION 'FALHOU: % recusado, mas gravou', p_label;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'FALHOU: % foi aceito', p_label;
END;
$$;

-- ========== 1. O que mudou desde a tela recusa o lote ==========
DO $$
DECLARE
  v_ana CONSTANT UUID := 'a5000000-0000-0000-0000-000000000001';
  v_llm CONSTANT UUID := 'd5000000-0000-0000-0000-000000000002';
  v_ok CONSTANT JSONB := '{"field_name":"q1","field_hash":"h1","human_answer":"x","llm_answer":"a","verdict":"admite_erro"}';
  v_q2 CONSTANT JSONB := '{"field_name":"q2","field_hash":"h2","human_answer":"y","llm_answer":"b","verdict":"admite_erro"}';
BEGIN
  PERFORM pg_temp.refused('valor da pessoa mudou', jsonb_build_array(v_ok, v_q2 || '{"human_answer":"antes"}'), v_ana, v_llm);
  PERFORM pg_temp.refused('valor do LLM mudou', jsonb_build_array(v_ok, v_q2 || '{"llm_answer":"antes"}'), v_ana, v_llm);
  PERFORM pg_temp.refused('pergunta mudou', jsonb_build_array(v_ok, v_q2 || '{"field_hash":"antes"}'), v_ana, v_llm);
  PERFORM pg_temp.refused('campo sem hash', jsonb_build_array(v_ok || '{"field_hash":null}'), v_ana, v_llm);
  PERFORM pg_temp.refused('campo removido', jsonb_build_array(v_ok || '{"field_name":"q9"}'), v_ana, v_llm);
  PERFORM pg_temp.refused('resposta de outra pessoa', jsonb_build_array(v_ok), 'a5000000-0000-0000-0000-000000000002', v_llm);
  PERFORM pg_temp.refused('outra geração do LLM', jsonb_build_array(v_ok), v_ana, 'd5000000-0000-0000-0000-000000000009');

  UPDATE public.projects SET automation_mode = 'compare_llm' WHERE id = 'b5000000-0000-0000-0000-000000000001';
  PERFORM pg_temp.refused('projeto fora da auto-revisão', jsonb_build_array(v_ok), v_ana, v_llm);
  UPDATE public.projects SET automation_mode = 'auto_review_llm' WHERE id = 'b5000000-0000-0000-0000-000000000001';
  RAISE NOTICE 'OK 1: envio defasado é recusado inteiro';
END;
$$;

-- ========== 2 e 3. Vereditos, efeitos e reenvio ==========
DO $$
DECLARE
  v_rows CONSTANT JSONB := '[
    {"field_name":"q1","field_hash":"h1","human_answer":"x","llm_answer":"a","verdict":"admite_erro"},
    {"field_name":"q2","field_hash":"h2","human_answer":"y","llm_answer":"b","verdict":"contesta_llm","justification":" difere "},
    {"field_name":"q3","field_hash":"h3","human_answer":"z","llm_answer":"c","verdict":"equivalente"},
    {"field_name":"q4","field_hash":"h4","human_answer":null,"llm_answer":"d","verdict":"ambiguo","justification":"dúbio","comment_body":"nota"}]';
  v_result JSONB;
  v_state TEXT;
BEGIN
  v_result := pg_temp.submit(v_rows);
  IF v_result <> '{"arbitrated":1,"no_pool":false}' THEN
    RAISE EXCEPTION 'FALHOU: retorno %', v_result;
  END IF;
  IF (SELECT pg_catalog.string_agg(field_name || ':' || self_verdict || ':' || field_hash, ',' ORDER BY field_name) FROM public.field_reviews
      WHERE document_id = 'c5000000-0000-0000-0000-000000000001' AND superseded_at IS NULL)
     <> 'q1:admite_erro:h1,q2:contesta_llm:h2,q3:equivalente:h3,q4:ambiguo:h4' THEN
    RAISE EXCEPTION 'FALHOU: decisões gravadas';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.field_reviews WHERE field_name = 'q2'
      AND document_id = 'c5000000-0000-0000-0000-000000000001'
      AND self_justification = 'difere' AND human_answer_snapshot = '"y"' AND llm_answer_snapshot = '"b"'
      AND arbitrator_id = 'a5000000-0000-0000-0000-000000000002'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.assignments WHERE type = 'arbitragem' AND status = 'pendente'
      AND document_id = 'c5000000-0000-0000-0000-000000000001'
      AND user_id = 'a5000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU: contestação sem árbitro ou sem tarefa';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.value_equivalences WHERE project_id = 'b5000000-0000-0000-0000-000000000001'
      AND field_name = 'q3' AND field_hash = 'h3' AND value_a = '"c"' AND value_b = '"z"'
      AND source = 'auto_revisao' AND reviewer_id = 'a5000000-0000-0000-0000-000000000001'
      AND origin_document_id = 'c5000000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU: "equivalente" não gravou o "="';
  END IF;
  IF (SELECT count(*) FROM public.project_comments WHERE body = 'nota' AND field_name = 'q4') <> 1 THEN
    RAISE EXCEPTION 'FALHOU: "ambíguo" sem a nota de discussão';
  END IF;

  SELECT pg_catalog.string_agg(review::TEXT, '|' ORDER BY review.id) INTO v_state FROM public.field_reviews AS review;
  PERFORM pg_temp.submit(v_rows);
  IF v_state IS DISTINCT FROM
     (SELECT pg_catalog.string_agg(review::TEXT, '|' ORDER BY review.id) FROM public.field_reviews AS review) THEN
    RAISE EXCEPTION 'FALHOU: o reenvio mudou as decisões';
  END IF;
  PERFORM pg_temp.refused('outro veredito para campo decidido',
    '[{"field_name":"q1","field_hash":"h1","human_answer":"x","llm_answer":"a","verdict":"equivalente"}]',
    'a5000000-0000-0000-0000-000000000001', 'd5000000-0000-0000-0000-000000000002');
  RAISE NOTICE 'OK 2 e 3: vereditos, efeitos e reenvio';
END;
$$;

-- ========== 4 e 5. Substituição e tarefa do árbitro ==========
DO $$
DECLARE
  v_old UUID := (SELECT id FROM public.field_reviews
    WHERE field_name = 'q2' AND document_id = 'c5000000-0000-0000-0000-000000000001');
BEGIN
  PERFORM pg_temp.submit(jsonb_build_array(jsonb_build_object(
    'field_name', 'q2', 'field_hash', 'h2', 'human_answer', 'y', 'llm_answer', 'b',
    'verdict', 'admite_erro', 'replaces', v_old)));
  IF NOT EXISTS (
    SELECT 1 FROM public.field_reviews WHERE field_name = 'q2' AND self_verdict = 'admite_erro'
      AND document_id = 'c5000000-0000-0000-0000-000000000001' AND id <> v_old
  ) OR NOT EXISTS (
    SELECT 1 FROM public.field_review_cycle_history_entries WHERE id = v_old AND self_verdict = 'contesta_llm'
  ) THEN
    RAISE EXCEPTION 'FALHOU: a decisão anterior não foi substituída e guardada';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.assignments WHERE type = 'arbitragem'
      AND document_id = 'c5000000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU: a tarefa do árbitro ficou sem contestação';
  END IF;

  -- `null` explícito é ausência: a decisão vale, mas não vira "=" no projeto.
  PERFORM pg_temp.submit(jsonb_build_array(jsonb_build_object(
    'field_name', 'q4', 'field_hash', 'h4', 'human_answer', NULL, 'llm_answer', 'd', 'verdict', 'equivalente',
    'replaces', (SELECT id FROM public.field_reviews
      WHERE field_name = 'q4' AND document_id = 'c5000000-0000-0000-0000-000000000001'))));
  IF EXISTS (
    SELECT 1 FROM public.value_equivalences
    WHERE project_id = 'b5000000-0000-0000-0000-000000000001' AND field_name = 'q4'
  ) THEN
    RAISE EXCEPTION 'FALHOU: valor null virou equivalência';
  END IF;
  RAISE NOTICE 'OK 4 e 5: substituição e tarefa do árbitro';
END;
$$;

-- ========== 6. Desfazer o "=" devolve o campo ==========
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a5000000-0000-0000-0000-000000000001","supabase_uid":"a5000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT public.remove_value_equivalence('b5000000-0000-0000-0000-000000000001', equivalence.id)
FROM public.value_equivalences AS equivalence
WHERE equivalence.project_id = 'b5000000-0000-0000-0000-000000000001';
RESET ROLE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.value_equivalences WHERE project_id = 'b5000000-0000-0000-0000-000000000001') THEN
    RAISE EXCEPTION 'FALHOU: o "=" não foi desfeito';
  END IF;
  IF (SELECT pg_catalog.string_agg(field_name, ',' ORDER BY field_name) FROM public.field_reviews
      WHERE document_id = 'c5000000-0000-0000-0000-000000000001') <> 'q1,q2,q4' THEN
    RAISE EXCEPTION 'FALHOU: desfazer o "=" devolve só a decisão "equivalente" do par';
  END IF;
  RAISE NOTICE 'OK 6: desfazer o "=" devolve o campo';
END;
$$;

-- ========== 7. Segunda substituição do mesmo campo ==========
DO $$
DECLARE
  v_doc CONSTANT UUID := 'c5000000-0000-0000-0000-000000000001';
BEGIN
  PERFORM pg_temp.submit(jsonb_build_array(jsonb_build_object(
    'field_name', 'q2', 'field_hash', 'h2', 'human_answer', 'y', 'llm_answer', 'b',
    'verdict', 'ambiguo', 'justification', 'dúbio', 'comment_body', 'nota 2',
    'replaces', (SELECT id FROM public.field_reviews WHERE field_name = 'q2' AND document_id = v_doc))));
  IF (SELECT pg_catalog.string_agg(cycle_no || ':' || self_verdict, ',' ORDER BY cycle_no)
      FROM public.field_review_cycle_history_entries WHERE field_name = 'q2' AND document_id = v_doc)
       IS DISTINCT FROM '1:contesta_llm,2:admite_erro'
     OR (SELECT cycle_no FROM public.field_reviews WHERE field_name = 'q2' AND document_id = v_doc)
       IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'FALHOU: a segunda substituição não numerou um ciclo novo';
  END IF;
  RAISE NOTICE 'OK 7: ciclos numerados';
END;
$$;

-- ========== 8. Geração do LLM que deixa de valer ==========
DO $$
DECLARE
  v_doc CONSTANT UUID := 'c5000000-0000-0000-0000-000000000001';
  v_ids UUID[] := (SELECT pg_catalog.array_agg(id) FROM public.field_reviews WHERE document_id = v_doc);
BEGIN
  IF pg_catalog.cardinality(v_ids) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'FALHOU: preparação do caso 8';
  END IF;
  UPDATE public.responses SET is_latest = false WHERE id = 'd5000000-0000-0000-0000-000000000002';
  IF EXISTS (SELECT 1 FROM public.field_reviews WHERE document_id = v_doc)
     OR (SELECT count(*) FROM public.field_review_cycle_history_entries WHERE id = ANY (v_ids)) <> 3 THEN
    RAISE EXCEPTION 'FALHOU: decisão sobre geração antiga do LLM ficou na operacional ou se perdeu';
  END IF;
  RAISE NOTICE 'OK 8: geração antiga leva as decisões ao histórico';
END;
$$;

-- ========== Só a service key envia ==========
DO $$
DECLARE
  v_fn TEXT;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.submit_final_review_verdicts(uuid,uuid,uuid,jsonb)',
    'public.publish_latest_llm_response(jsonb)'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'FALHOU: % deixou de ser só da service key', v_fn;
    END IF;
  END LOOP;
  IF has_function_privilege('authenticated', 'public.submit_auto_review(uuid,uuid,uuid,uuid,uuid,jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.submit_auto_review(uuid,uuid,uuid,uuid,uuid,jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.assign_arbitrator(uuid,uuid,uuid,uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHOU: o envio recebe o revisor por parâmetro e não pode ser público';
  END IF;
  RAISE NOTICE 'OK 9: privilégios';
END;
$$;

-- ========== A fila da auto-revisão não é tarefa gravada ==========
DO $$
BEGIN
  INSERT INTO public.assignments (project_id, document_id, user_id, type, status) VALUES
    ('b5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-000000000001',
     'a5000000-0000-0000-0000-000000000001', 'auto_revisao', 'pendente');
  RAISE EXCEPTION 'FALHOU: a fila da auto-revisão voltou a ser tarefa gravada';
EXCEPTION WHEN check_violation THEN
  RAISE NOTICE 'OK 10: a fila é calculada, não gravada';
END;
$$;

ROLLBACK;
