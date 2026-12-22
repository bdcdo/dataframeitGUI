-- Ordem das travas de `submit_auto_review`, que é a de quem já escreve:
-- projeto, resposta da pessoa, documento. O save do schema e o início de rodada
-- seguram o projeto e depois pedem o documento; o save da codificação segura a
-- resposta e depois pede o documento. Um envio que segurasse o documento
-- enquanto espera por eles fecharia o ciclo (40P01).
--
-- Em cada caso, A segura uma linha, B envia e para nela, e A ainda consegue o
-- documento.
--
-- Rodar: npm run test:db -- auto_review_submit_concurrency
--
-- As fixtures ficam commitadas para as conexões dblink as enxergarem. O arquivo
-- usa UUIDs reservados e remove tudo ao final.

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

DELETE FROM public.projects WHERE id = '8b000000-0000-0000-0000-000000000001';
DELETE FROM auth.users WHERE id = '8a000000-0000-0000-0000-000000000001';

INSERT INTO auth.users (id, email) VALUES
  ('8a000000-0000-0000-0000-000000000001', 'submit-concurrency@example.test');
INSERT INTO public.projects (id, name, created_by, automation_mode, pydantic_hash, pydantic_fields) VALUES
  ('8b000000-0000-0000-0000-000000000001', 'submit concurrency',
   '8a000000-0000-0000-0000-000000000001', 'auto_review_llm', 'schema-hash',
   '[{"id":"00000000-0000-4000-8000-0000000008b1","name":"q1","type":"text","target":"all","hash":"h1"}]');
INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  ('8c000000-0000-0000-0000-000000000001', '8b000000-0000-0000-0000-000000000001', 'doc', 'texto', 'h-submit');
INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('8b000000-0000-0000-0000-000000000001', '8a000000-0000-0000-0000-000000000001', 'pesquisador');
INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, is_partial, answers,
   schema_version_major, schema_version_minor, schema_version_patch)
VALUES
  ('8d000000-0000-0000-0000-000000000001', '8b000000-0000-0000-0000-000000000001',
   '8c000000-0000-0000-0000-000000000001', '8a000000-0000-0000-0000-000000000001', 'humano', false, '{"q1":"a"}', 1, 0, 0),
  ('8d000000-0000-0000-0000-000000000002', '8b000000-0000-0000-0000-000000000001',
   '8c000000-0000-0000-0000-000000000001', NULL, 'llm', false, '{"q1":"b"}', 1, 0, 0);

SELECT extensions.dblink_connect('submit_a', pg_temp.self_dblink_connstr());
SELECT extensions.dblink_connect('submit_b', pg_temp.self_dblink_connstr());
CREATE TEMP TABLE conexao_b AS
SELECT pid FROM extensions.dblink('submit_b', 'SELECT pg_backend_pid()') AS result(pid integer);

CREATE PROCEDURE pg_temp.conferir(p_caso text, p_trava text) LANGUAGE plpgsql AS $$
DECLARE
  v_deadline CONSTANT timestamptz := pg_catalog.clock_timestamp() + interval '5 seconds';
  v_result text;
BEGIN
  PERFORM extensions.dblink_exec('submit_a', 'BEGIN');
  PERFORM * FROM extensions.dblink('submit_a', p_trava) AS result(value text);
  PERFORM extensions.dblink_send_query('submit_b', $q$
    SELECT public.submit_auto_review(
      '8b000000-0000-0000-0000-000000000001', '8c000000-0000-0000-0000-000000000001',
      '8a000000-0000-0000-0000-000000000001', '8d000000-0000-0000-0000-000000000001',
      '8d000000-0000-0000-0000-000000000002',
      '[{"field_name":"q1","field_hash":"h1","human_answer":"a","llm_answer":"b","verdict":"admite_erro"}]')::text $q$);
  -- O filtro é o pid de B, para que outra sessão no container não satisfaça.
  LOOP
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_stat_activity AS activity
      JOIN pg_temp.conexao_b ON conexao_b.pid = activity.pid
      WHERE activity.wait_event_type = 'Lock');
    IF pg_catalog.clock_timestamp() > v_deadline THEN
      RAISE EXCEPTION 'FALHOU %: o envio não esperou', p_caso;
    END IF;
    PERFORM pg_catalog.pg_sleep(0.01);
  END LOOP;
  -- NOWAIT: se B já segurasse o documento, isto falharia com 55P03.
  PERFORM * FROM extensions.dblink('submit_a',
    'SELECT id::text FROM public.documents WHERE id = ''8c000000-0000-0000-0000-000000000001'' FOR UPDATE NOWAIT'
  ) AS result(value text);
  PERFORM extensions.dblink_exec('submit_a', 'COMMIT');
  SELECT result.value INTO v_result FROM extensions.dblink_get_result('submit_b') AS result(value text);
  PERFORM * FROM extensions.dblink_get_result('submit_b') AS result(value text);
  IF v_result IS NULL THEN
    RAISE EXCEPTION 'FALHOU %: o envio não terminou', p_caso;
  END IF;
  RAISE NOTICE 'OK: % não forma ciclo com o envio', p_caso;
END;
$$;

CALL pg_temp.conferir('save do schema',
  'SELECT id::text FROM public.projects WHERE id = ''8b000000-0000-0000-0000-000000000001'' FOR UPDATE');
CALL pg_temp.conferir('save da codificação',
  'SELECT id::text FROM public.responses WHERE id = ''8d000000-0000-0000-0000-000000000001'' FOR UPDATE');

SELECT extensions.dblink_disconnect('submit_a');
SELECT extensions.dblink_disconnect('submit_b');

DELETE FROM public.projects WHERE id = '8b000000-0000-0000-0000-000000000001';
DELETE FROM auth.users WHERE id = '8a000000-0000-0000-0000-000000000001';
