-- O histórico de ciclos não dá dono permanente ao (documento, campo) (#708).
--
-- `reconcile_auto_review_cycles` recusava ciclo novo a quem divergia do LLM
-- se outro revisor já tivesse tido ciclo naquele campo, mesmo com o ciclo dele
-- encerrado e só no histórico. O codificador que seguia divergindo ficava sem
-- auto-revisão, e `final_answers` exportava a resposta do LLM como consenso.
-- A regra agora: o histórico só dá preferência ao último dono, e só bloqueia
-- os outros quando ele está no mesmo lote divergindo naquele campo (e abre o
-- ciclo na mesma chamada).
--
-- Cada chamada manda o lote como o worker: todo humano corrente do documento,
-- com os campos em que diverge. A RPC percorre o lote em ordem de
-- `human_response_id`, e por isso a resposta de B tem o id menor: B vem
-- primeiro e é quem tomaria o campo se a ordem do lote decidisse.
--
-- Rodar após `npx supabase db reset`:
--   npm run test:db -- auto_review_cycle_history_owner

BEGIN;

SET LOCAL request.jwt.claims = '{"role":"service_role"}';

INSERT INTO auth.users (id, email) VALUES
  ('a1000000-0000-0000-0000-00000000000a', 'owner-a@example.test'),
  ('a1000000-0000-0000-0000-00000000000b', 'coder-b@example.test'),
  ('a1000000-0000-0000-0000-00000000000c', 'owner-a-other@example.test');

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
  'a1000000-0000-0000-0000-00000000000a', 'schema-hash',
  '[{"id":"00000000-0000-4000-8000-0000000000a1","name":"q1","type":"text","target":"all","hash":"q1-hash"}]',
  1, 0, 0
);

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES (
  'c1000000-0000-0000-0000-000000000001',
  'b1000000-0000-0000-0000-000000000001', 'doc', 'text', 'history-owner-doc'
);

-- A e B são membros. A conta ...000c é ligada a A por e-mail (a mesma pessoa)
-- e, como conta vinculada, não tem membership própria.
INSERT INTO public.project_members (project_id, user_id, role, can_arbitrate)
VALUES
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000a', 'pesquisador', false),
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000b', 'pesquisador', false);

INSERT INTO public.member_email_links
  (project_id, member_user_id, email, linked_user_id, created_by)
VALUES
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000a', 'owner-a-other@example.test',
   'a1000000-0000-0000-0000-00000000000c',
   'a1000000-0000-0000-0000-00000000000a');

-- Resposta de A: ...0002; de B: ...0001 (vem antes no lote). LLM: ...0101.
INSERT INTO public.responses (
  id, project_id, document_id, respondent_id, respondent_type, answers,
  justifications, is_latest, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch,
  version_inferred_from
) VALUES
  ('d1000000-0000-0000-0000-000000000002',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000a', 'humano', '{"q1":"sim"}',
   NULL, true, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0, 'live_save'),
  ('d1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000b', 'humano', '{"q1":"nao"}',
   NULL, true, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0, 'live_save'),
  ('d1000000-0000-0000-0000-000000000101',
   'b1000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', NULL, 'llm', '{"q1":"nao"}',
   '{"q1":"porque"}', true, 'schema-hash', '{"q1":"q1-hash"}',
   1, 0, 0, 'live_save');

-- Lote como o do worker: p_divergent mapeia o id da resposta humana para os
-- campos em que ela diverge; versões esperadas lidas na hora.
CREATE FUNCTION pg_temp.reconcile(p_llm_response_id UUID, p_divergent JSONB)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_groups JSONB;
BEGIN
  SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'human_response_id', human.id,
    'llm_response_id', llm.id,
    'field_names', '["q1"]'::JSONB,
    'divergent_field_names', entry.value,
    'expected_human_updated_at', human.updated_at,
    'expected_llm_updated_at', llm.updated_at,
    'expected_project_pydantic_hash', project.pydantic_hash,
    'expected_equivalence_ids', '[]'::JSONB
  ))
  INTO v_groups
  FROM pg_catalog.jsonb_each(p_divergent) AS entry
  JOIN public.responses AS human ON human.id = entry.key::UUID
  JOIN public.responses AS llm ON llm.id = p_llm_response_id
  JOIN public.projects AS project ON project.id = llm.project_id;

  RETURN public.reconcile_auto_review_cycles(v_groups);
END;
$$;

-- Quem é dono do ciclo vivo de q1 (NULL se não há ciclo vivo).
CREATE FUNCTION pg_temp.live_owner() RETURNS UUID
LANGUAGE sql
AS $$
  SELECT self_reviewer_id FROM public.field_reviews
  WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
    AND field_name = 'q1'
    AND superseded_at IS NULL;
$$;

-- 1. Só A diverge ("sim" contra "nao") e ganha o primeiro ciclo.
DO $$
BEGIN
  PERFORM pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
    "d1000000-0000-0000-0000-000000000002": ["q1"],
    "d1000000-0000-0000-0000-000000000001": []
  }');
  IF pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000a' THEN
    RAISE EXCEPTION 'FALHOU: A não ganhou o primeiro ciclo';
  END IF;
END;
$$;

-- 2. B passa a divergir ("outro") e A edita a resposta ("talvez"), ainda
--    divergente. A edição de A arquiva o ciclo dele (gatilho), e o lote traz
--    os dois divergindo, B primeiro. O campo continua com A.
UPDATE public.responses SET answers = '{"q1":"outro"}'
WHERE id = 'd1000000-0000-0000-0000-000000000001';
UPDATE public.responses SET answers = '{"q1":"talvez"}'
WHERE id = 'd1000000-0000-0000-0000-000000000002';

DO $$
BEGIN
  IF pg_temp.live_owner() IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU: a edição de A devia ter arquivado o ciclo dele';
  END IF;

  PERFORM pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
    "d1000000-0000-0000-0000-000000000002": ["q1"],
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000a' THEN
    RAISE EXCEPTION
      'FALHOU: dono que editou e segue divergindo perdeu o ciclo para quem vem antes no lote (dono: %)',
      pg_temp.live_owner();
  END IF;
END;
$$;

-- 2a. Alias na direção da unificação: o histórico guarda a conta ligada
--     (...000c) e a resposta corrente é da conta canônica de A. Monta-se o
--     histórico com o último ciclo na conta ligada; depois A volta a divergir
--     por uma resposta nova (...0004, depois de B no lote). O campo fica com A.
SAVEPOINT owner_alias;
UPDATE public.responses SET is_latest = false
WHERE id = 'd1000000-0000-0000-0000-000000000002';
INSERT INTO public.responses (
  id, project_id, document_id, respondent_id, respondent_type, answers,
  is_latest, is_partial, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch
) VALUES (
  'd1000000-0000-0000-0000-000000000003',
  'b1000000-0000-0000-0000-000000000001',
  'c1000000-0000-0000-0000-000000000001',
  'a1000000-0000-0000-0000-00000000000c', 'humano', '{"q1":"talvez"}',
  true, false, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0
);
SELECT pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
  "d1000000-0000-0000-0000-000000000003": ["q1"]
}');
UPDATE public.responses SET is_latest = false
WHERE id = 'd1000000-0000-0000-0000-000000000003';
INSERT INTO public.responses (
  id, project_id, document_id, respondent_id, respondent_type, answers,
  is_latest, is_partial, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch
) VALUES (
  'd1000000-0000-0000-0000-000000000004',
  'b1000000-0000-0000-0000-000000000001',
  'c1000000-0000-0000-0000-000000000001',
  'a1000000-0000-0000-0000-00000000000a', 'humano', '{"q1":"talvez"}',
  true, false, 'schema-hash', '{"q1":"q1-hash"}', 1, 0, 0
);

DO $$
BEGIN
  IF (
    SELECT self_reviewer_id FROM public.field_review_cycle_history_entries
    WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
      AND field_name = 'q1'
    ORDER BY cycle_no DESC LIMIT 1
  ) IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000c' THEN
    RAISE EXCEPTION 'FALHOU: o último ciclo do histórico devia ser da conta ligada';
  END IF;

  PERFORM pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
    "d1000000-0000-0000-0000-000000000004": ["q1"],
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000a' THEN
    RAISE EXCEPTION
      'FALHOU: dono cujo histórico está na conta ligada perdeu o ciclo para B (dono: %)',
      pg_temp.live_owner();
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT owner_alias;


-- 2b. Resposta parcial do dono fica fora do lote e não segura o campo: o
--     histórico nunca bloqueia sem que o preferido abra o ciclo, senão o campo
--     ficaria sem revisão enquanto a codificação dele seguir incompleta.
SAVEPOINT owner_partial;
UPDATE public.responses SET answers = '{"q1":"de novo"}', is_partial = true
WHERE id = 'd1000000-0000-0000-0000-000000000002';

DO $$
BEGIN
  IF pg_temp.live_owner() IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU: o save parcial de A devia ter arquivado o ciclo dele';
  END IF;

  PERFORM pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000b' THEN
    RAISE EXCEPTION
      'FALHOU: resposta parcial do dono deixou o campo sem ciclo (dono: %)',
      pg_temp.live_owner();
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT owner_partial;

-- 2c. Dono com e-mail ligado ainda pendente (linked_user_id NULL) mantém a
--     preferência: o NULL não pode anular a comparação de identidade.
SAVEPOINT owner_pending_alias;
INSERT INTO public.member_email_links
  (project_id, member_user_id, email, linked_user_id, created_by)
VALUES
  ('b1000000-0000-0000-0000-000000000001',
   'a1000000-0000-0000-0000-00000000000a', 'owner-a-pending@example.test',
   NULL, 'a1000000-0000-0000-0000-00000000000a');
UPDATE public.responses SET answers = '{"q1":"de novo"}'
WHERE id = 'd1000000-0000-0000-0000-000000000002';

DO $$
BEGIN
  PERFORM pg_temp.reconcile('d1000000-0000-0000-0000-000000000101', '{
    "d1000000-0000-0000-0000-000000000002": ["q1"],
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000a' THEN
    RAISE EXCEPTION
      'FALHOU: alias pendente do dono fez B tomar o campo (dono: %)',
      pg_temp.live_owner();
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT owner_pending_alias;


-- 3. Geração nova do LLM concorda com A ("talvez"); trocar a geração corrente
--    arquiva o ciclo de A (gatilho). B ("outro") segue divergindo.
UPDATE public.responses SET is_latest = false
WHERE id = 'd1000000-0000-0000-0000-000000000101';
INSERT INTO public.responses (
  id, project_id, document_id, respondent_type, answers, justifications,
  is_latest, is_partial, pydantic_hash, answer_field_hashes,
  schema_version_major, schema_version_minor, schema_version_patch
) VALUES (
  'd1000000-0000-0000-0000-000000000102',
  'b1000000-0000-0000-0000-000000000001',
  'c1000000-0000-0000-0000-000000000001', 'llm', '{"q1":"talvez"}',
  '{"q1":"agora talvez"}', true, false, 'schema-hash', '{"q1":"q1-hash"}',
  1, 0, 0
);

SAVEPOINT owner_left;

-- 3a. O caso do #708 com o dono sem resposta corrente (troca de rodada): B
--     ganha o ciclo, numerado depois dos de A.
UPDATE public.responses SET is_latest = false
WHERE id = 'd1000000-0000-0000-0000-000000000002';

DO $$
DECLARE
  v_result JSONB;
  v_review public.field_reviews%ROWTYPE;
BEGIN
  IF pg_temp.live_owner() IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU: trocar a geração do LLM devia ter arquivado o ciclo de A';
  END IF;

  v_result := pg_temp.reconcile('d1000000-0000-0000-0000-000000000102', '{
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF (v_result->>'created')::INTEGER <> 1 THEN
    RAISE EXCEPTION
      'FALHOU: ciclo encerrado de dono fora do lote impediu o ciclo de B: %',
      v_result;
  END IF;

  SELECT * INTO STRICT v_review
  FROM public.field_reviews
  WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
    AND field_name = 'q1';
  IF v_review.self_reviewer_id <> 'a1000000-0000-0000-0000-00000000000b'
     OR v_review.cycle_no <> 3
     OR v_review.human_answer_snapshot <> '"outro"'::JSONB
     OR v_review.llm_answer_snapshot <> '"talvez"'::JSONB THEN
    RAISE EXCEPTION 'FALHOU: ciclo de B errado: %', row_to_json(v_review);
  END IF;
END;
$$;

ROLLBACK TO SAVEPOINT owner_left;

-- 3b. O caso do #708 com o dono no lote, mas concordando com o LLM novo.
DO $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := pg_temp.reconcile('d1000000-0000-0000-0000-000000000102', '{
    "d1000000-0000-0000-0000-000000000002": [],
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF (v_result->>'created')::INTEGER <> 1
     OR pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000b' THEN
    RAISE EXCEPTION
      'FALHOU: ciclo encerrado de dono que já concorda impediu o ciclo de B: %',
      v_result;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.assignments
    WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
      AND user_id = 'a1000000-0000-0000-0000-00000000000b'
      AND type = 'auto_revisao'
      AND status = 'pendente'
  ) THEN
    RAISE EXCEPTION 'FALHOU: B ficou sem a atribuição de auto-revisão';
  END IF;
END;
$$;

-- 4. Com o ciclo de B vivo, A voltar a divergir não abre um segundo ciclo.
UPDATE public.responses SET answers = '{"q1":"sim"}'
WHERE id = 'd1000000-0000-0000-0000-000000000002';

DO $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := pg_temp.reconcile('d1000000-0000-0000-0000-000000000102', '{
    "d1000000-0000-0000-0000-000000000002": ["q1"],
    "d1000000-0000-0000-0000-000000000001": ["q1"]
  }');
  IF (v_result->>'created')::INTEGER <> 0
     OR pg_temp.live_owner() IS DISTINCT FROM 'a1000000-0000-0000-0000-00000000000b'
     OR (
       SELECT count(*) FROM public.field_reviews
       WHERE document_id = 'c1000000-0000-0000-0000-000000000001'
     ) <> 1 THEN
    RAISE EXCEPTION 'FALHOU: A abriu um segundo ciclo sobre o de B: %', v_result;
  END IF;
END;
$$;

ROLLBACK;
