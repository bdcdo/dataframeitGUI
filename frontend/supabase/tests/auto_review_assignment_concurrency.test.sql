-- Concorrência entre reconciliar e enviar vereditos da auto-revisão (PR #440).
--
-- `reconcile_auto_review_cycles` e `submit_auto_review_verdicts` tomam o mesmo
-- advisory lock por documento. Sem ele, o envio poderia ler "nada pendente"
-- enquanto a reconciliação abre um campo, e fechar a fila com trabalho dentro.
--
-- Rodar: npm run test:db -- auto_review_assignment_concurrency
--
-- As fixtures ficam commitadas para as duas conexões dblink enxergarem o mesmo
-- estado. O arquivo usa UUIDs reservados e remove tudo ao final.

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

DELETE FROM public.projects WHERE id = '7b000000-0000-0000-0000-000000000001';
DELETE FROM auth.users WHERE id IN (
  '7a000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000002');

INSERT INTO auth.users (id, email) VALUES
  ('7a000000-0000-0000-0000-000000000001', 'auto-concurrency-a@example.test'),
  ('7a000000-0000-0000-0000-000000000002', 'auto-concurrency-b@example.test');

INSERT INTO public.projects (id, name, created_by, pydantic_hash, pydantic_fields) VALUES
  ('7b000000-0000-0000-0000-000000000001', 'auto review concurrency',
   '7a000000-0000-0000-0000-000000000001', 'schema-hash',
   '[{"id":"00000000-0000-4000-8000-0000000000b1","name":"q1","type":"text","target":"all","hash":"h1"},
     {"id":"00000000-0000-4000-8000-0000000000b2","name":"q2","type":"text","target":"all","hash":"h2"},
     {"id":"00000000-0000-4000-8000-0000000000b3","name":"q3","type":"text","target":"all","hash":"h3"}]');

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  ('7c000000-0000-0000-0000-000000000001',
   '7b000000-0000-0000-0000-000000000001', 'doc a', 'texto a', 'h-concurrent-a'),
  ('7c000000-0000-0000-0000-000000000002',
   '7b000000-0000-0000-0000-000000000001', 'doc b', 'texto b', 'h-concurrent-b');

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('7b000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000001', 'pesquisador'),
  ('7b000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000002', 'pesquisador');

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch)
VALUES
  ('7d000000-0000-0000-0000-000000000001', '7b000000-0000-0000-0000-000000000001',
   '7c000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000001',
   'humano', '{"q1":"a","q2":"a","q3":"a"}', 0, 1, 0),
  ('7d000000-0000-0000-0000-000000000002', '7b000000-0000-0000-0000-000000000001',
   '7c000000-0000-0000-0000-000000000001', NULL, 'llm', '{"q1":"b","q2":"b","q3":"b"}', 0, 1, 0),
  ('7d000000-0000-0000-0000-000000000003', '7b000000-0000-0000-0000-000000000001',
   '7c000000-0000-0000-0000-000000000002', '7a000000-0000-0000-0000-000000000002',
   'humano', '{"q1":"a"}', 0, 1, 0),
  ('7d000000-0000-0000-0000-000000000004', '7b000000-0000-0000-0000-000000000001',
   '7c000000-0000-0000-0000-000000000002', NULL, 'llm', '{"q1":"b"}', 0, 1, 0);

-- As chamadas viram texto aqui, com as versões e os ids correntes, e rodam nas
-- conexões dblink.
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

CREATE FUNCTION pg_temp.sql_reconciliar(VARIADIC p_grupos jsonb[]) RETURNS text
LANGUAGE sql AS $$
  SELECT pg_catalog.format(
    'SELECT public.reconcile_auto_review_cycles(%L::jsonb)::text', pg_catalog.to_jsonb(p_grupos))
$$;

CREATE FUNCTION pg_temp.sql_enviar(p_field text) RETURNS text
LANGUAGE sql AS $$
  SELECT pg_catalog.format(
    'SELECT public.submit_auto_review_verdicts(%L, %L, %L, %L::jsonb)::text',
    review.project_id, review.document_id, review.self_reviewer_id,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'field_review_id', review.id, 'field_name', p_field, 'verdict', 'admite_erro')))
  FROM public.field_reviews AS review
  WHERE review.document_id = '7c000000-0000-0000-0000-000000000001'
    AND review.field_name = p_field
$$;

-- `p_advisory`: B tem de estar parada no advisory lock do documento. Parar na
-- linha de `assignments` também é esperar, mas depois de já ter lido os campos
-- pendentes. O filtro é o pid de B, para que outra sessão no container
-- compartilhado não satisfaça a asserção.
CREATE FUNCTION pg_temp.exigir_espera(p_caso text, p_advisory boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_deadline CONSTANT timestamptz := pg_catalog.clock_timestamp() + interval '5 seconds';
BEGIN
  LOOP
    EXIT WHEN EXISTS (
      SELECT 1
      FROM pg_catalog.pg_stat_activity AS activity
      JOIN pg_temp.conexao_b ON conexao_b.pid = activity.pid
      WHERE activity.wait_event_type = 'Lock'
        AND (NOT p_advisory OR activity.wait_event = 'advisory')
    );
    IF pg_catalog.clock_timestamp() > v_deadline THEN
      RAISE EXCEPTION 'FALHOU %: a segunda conexão não esperou o lock', p_caso;
    END IF;
    PERFORM pg_catalog.pg_sleep(0.01);
    PERFORM pg_catalog.pg_stat_clear_snapshot();
  END LOOP;
END;
$$;

-- Consome o resultado de B; um erro remoto (deadlock, versão velha) aborta aqui.
CREATE FUNCTION pg_temp.concluir() RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_result text;
BEGIN
  PERFORM extensions.dblink_exec('auto_review_a', 'COMMIT');
  SELECT result.value INTO v_result
  FROM extensions.dblink_get_result('auto_review_b') AS result(value text);
  PERFORM * FROM extensions.dblink_get_result('auto_review_b') AS result(value text);
  RETURN v_result;
END;
$$;

CREATE FUNCTION pg_temp.exigir_fila_aberta(p_caso text, p_field text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE document_id = '7c000000-0000-0000-0000-000000000001'
      AND field_name = p_field AND self_verdict IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.assignments
    WHERE document_id = '7c000000-0000-0000-0000-000000000001'
      AND type = 'auto_revisao' AND status = 'pendente' AND completed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU %: % ficou sem veredito e fora da fila', p_caso, p_field;
  END IF;
END;
$$;

SELECT extensions.dblink_connect('auto_review_a', pg_temp.self_dblink_connstr());
SELECT extensions.dblink_connect('auto_review_b', pg_temp.self_dblink_connstr());
CREATE TEMP TABLE conexao_b AS
SELECT pid FROM extensions.dblink('auto_review_b', 'SELECT pg_backend_pid()') AS result(pid integer);

-- Estado de partida: só q1 diverge.
SELECT public.reconcile_auto_review_cycles(pg_catalog.jsonb_build_array(pg_temp.grupo(
  '7d000000-0000-0000-0000-000000000001', '7d000000-0000-0000-0000-000000000002', '["q1"]')));

-- ========== envio primeiro, reconciliação depois ==========
-- A dá o último veredito e fecha a fila, sem commitar. B abre q2.
SELECT extensions.dblink_exec('auto_review_a', 'BEGIN');
SELECT * FROM extensions.dblink('auto_review_a', pg_temp.sql_enviar('q1')) AS result(value text);
SELECT extensions.dblink_send_query('auto_review_b', pg_temp.sql_reconciliar(pg_temp.grupo(
  '7d000000-0000-0000-0000-000000000001', '7d000000-0000-0000-0000-000000000002', '["q1","q2"]')));
SELECT pg_temp.exigir_espera('envio e reconciliação', true);
SELECT pg_temp.concluir();
SELECT pg_temp.exigir_fila_aberta('envio e reconciliação', 'q2');

-- ========== reconciliação primeiro, envio depois ==========
-- A abre q3, sem commitar. B dá o veredito de q2, o único pendente que enxerga.
SELECT extensions.dblink_exec('auto_review_a', 'BEGIN');
SELECT * FROM extensions.dblink('auto_review_a', pg_temp.sql_reconciliar(pg_temp.grupo(
  '7d000000-0000-0000-0000-000000000001', '7d000000-0000-0000-0000-000000000002',
  '["q1","q2","q3"]'))) AS result(value text);
SELECT extensions.dblink_send_query('auto_review_b', pg_temp.sql_enviar('q2'));
SELECT pg_temp.exigir_espera('reconciliação e envio', true);
SELECT pg_temp.concluir();
SELECT pg_temp.exigir_fila_aberta('reconciliação e envio', 'q3');

-- ========== dois lotes em ordem oposta ==========
-- A trava o doc a; B pede doc b e doc a; A pede o doc b. A RPC ordena os
-- grupos, então B espera pelo doc a sem ter travado o doc b. Sem a ordem, cada
-- uma seguraria o que a outra quer.
SELECT extensions.dblink_exec('auto_review_a', 'BEGIN');
SELECT * FROM extensions.dblink('auto_review_a', pg_temp.sql_reconciliar(
  pg_temp.grupo('7d000000-0000-0000-0000-000000000001',
    '7d000000-0000-0000-0000-000000000002', '["q1","q2","q3"]'))) AS result(value text);
SELECT extensions.dblink_send_query('auto_review_b', pg_temp.sql_reconciliar(
  pg_temp.grupo('7d000000-0000-0000-0000-000000000003',
    '7d000000-0000-0000-0000-000000000004', '["q1"]'),
  pg_temp.grupo('7d000000-0000-0000-0000-000000000001',
    '7d000000-0000-0000-0000-000000000002', '["q1","q2","q3"]')));
SELECT pg_temp.exigir_espera('lotes opostos', false);
SELECT * FROM extensions.dblink('auto_review_a', pg_temp.sql_reconciliar(
  pg_temp.grupo('7d000000-0000-0000-0000-000000000003',
    '7d000000-0000-0000-0000-000000000004', '["q1"]'))) AS result(value text);

DO $$
DECLARE
  v_result jsonb := pg_temp.concluir()::jsonb;
BEGIN
  IF (v_result ->> 'created')::integer <> 0 OR (
    SELECT pg_catalog.count(*) FROM public.field_reviews
    WHERE project_id = '7b000000-0000-0000-0000-000000000001'
  ) <> 4 THEN
    RAISE EXCEPTION 'FALHOU lotes opostos: ciclo repetido ou perdido (%)', v_result;
  END IF;
  RAISE NOTICE 'OK: envio, reconciliação e lotes opostos se serializam sem perder trabalho';
END;
$$;

SELECT extensions.dblink_disconnect('auto_review_a');
SELECT extensions.dblink_disconnect('auto_review_b');

DELETE FROM public.projects WHERE id = '7b000000-0000-0000-0000-000000000001';
DELETE FROM auth.users WHERE id IN (
  '7a000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000002');
