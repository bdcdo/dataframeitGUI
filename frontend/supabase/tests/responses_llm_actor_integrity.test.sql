-- Contrato de autoria das responses: toda sessão JWT grava somente sua
-- resposta humana; o backend privilegiado grava o braço LLM sem respondent_id.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT plan(22);

CREATE OR REPLACE FUNCTION pg_temp.rejected_sqlstate(statement TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  actual_sqlstate TEXT;
BEGIN
  EXECUTE statement;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS actual_sqlstate = RETURNED_SQLSTATE;
  RETURN actual_sqlstate;
END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.rejected_constraint(statement TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  actual_constraint TEXT;
BEGIN
  EXECUTE statement;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS actual_constraint = CONSTRAINT_NAME;
  RETURN actual_constraint;
END;
$$;

-- O trigger de auth cria automaticamente os profiles correspondentes.
INSERT INTO auth.users (id, email) VALUES
  ('48310000-0000-0000-0000-000000000001', 'coordinator-483@example.test'),
  ('48310000-0000-0000-0000-000000000002', 'researcher-483@example.test'),
  ('48310000-0000-0000-0000-000000000003', 'creator-483@example.test'),
  ('48310000-0000-0000-0000-000000000004', 'master-483@example.test'),
  ('48310000-0000-0000-0000-000000000005', 'outsider-483@example.test'),
  ('48310000-0000-0000-0000-000000000006', 'alias-483@example.test');

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::TEXT, id, 1
FROM auth.users
WHERE id::TEXT LIKE '48310000-0000-0000-0000-%';

INSERT INTO public.projects (id, name, created_by) VALUES (
  '48320000-0000-0000-0000-000000000001',
  'responses actor integrity',
  '48310000-0000-0000-0000-000000000003'
);

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  (
    '48320000-0000-0000-0000-000000000001',
    '48310000-0000-0000-0000-000000000001',
    'coordenador'
  ),
  (
    '48320000-0000-0000-0000-000000000001',
    '48310000-0000-0000-0000-000000000002',
    'pesquisador'
  );

INSERT INTO public.master_users (user_id) VALUES
  ('48310000-0000-0000-0000-000000000004');

INSERT INTO public.member_email_links (
  project_id,
  member_user_id,
  email,
  linked_user_id,
  created_by
) VALUES (
  '48320000-0000-0000-0000-000000000001',
  '48310000-0000-0000-0000-000000000002',
  'alias-483@example.test',
  '48310000-0000-0000-0000-000000000006',
  '48310000-0000-0000-0000-000000000003'
);

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  (
    '48330000-0000-0000-0000-000000000001',
    '48320000-0000-0000-0000-000000000001',
    'backend llm', 'texto', 'hash-483-1'
  ),
  (
    '48330000-0000-0000-0000-000000000002',
    '48320000-0000-0000-0000-000000000001',
    'human response', 'texto', 'hash-483-2'
  ),
  (
    '48330000-0000-0000-0000-000000000003',
    '48320000-0000-0000-0000-000000000001',
    'alias response', 'texto', 'hash-483-3'
  ),
  (
    '48330000-0000-0000-0000-000000000004',
    '48320000-0000-0000-0000-000000000001',
    'schema version', 'texto', 'hash-483-4'
  ),
  (
    '48330000-0000-0000-0000-000000000005',
    '48320000-0000-0000-0000-000000000001',
    'field hashes', 'texto', 'hash-483-5'
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.responses TO authenticated;

SELECT lives_ok(
  $sql$
    INSERT INTO public.responses (
      project_id, document_id, respondent_type, respondent_name, answers, schema_version_major, schema_version_minor, schema_version_patch
    ) VALUES (
      '48320000-0000-0000-0000-000000000001',
      '48330000-0000-0000-0000-000000000001',
      'llm', 'openai/gpt-5', '{"q1":"backend"}', 0, 1, 0
    )
  $sql$,
  'backend privilegiado grava LLM sem respondent_id'
);

SELECT is(
  pg_temp.rejected_constraint(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000001',
        '48310000-0000-0000-0000-000000000002',
        'llm', '{"q1":"forjado"}', 0, 1, 0
      )
    $sql$
  ),
  'responses_llm_has_no_human_actor_check',
  'constraint nomeada rejeita LLM com ator humano até em escrita privilegiada'
);

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000002","supabase_uid":"48310000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT lives_ok(
  $sql$
    INSERT INTO public.responses (
      id, project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
    ) VALUES (
      '48340000-0000-0000-0000-000000000001',
      '48320000-0000-0000-0000-000000000001',
      '48330000-0000-0000-0000-000000000002',
      '48310000-0000-0000-0000-000000000002',
      'humano', '{"q1":"legitimo"}', 0, 1, 0
    )
  $sql$,
  'pesquisador grava a própria resposta humana'
);
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000001',
        'llm', '{"q1":"forjado"}', 0, 1, 0
      )
    $sql$
  ),
  '42501',
  'pesquisador não grava resposta LLM anônima'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000001","supabase_uid":"48310000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000001',
        'llm', '{"q1":"coordenador"}', 0, 1, 0
      )
    $sql$
  ),
  '42501',
  'coordenador não grava resposta LLM'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000003","supabase_uid":"48310000-0000-0000-0000-000000000003"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000001',
        'llm', '{"q1":"criador"}', 0, 1, 0
      )
    $sql$
  ),
  '42501',
  'criador não grava resposta LLM'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000004","supabase_uid":"48310000-0000-0000-0000-000000000004"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000001',
        'llm', '{"q1":"master"}', 0, 1, 0
      )
    $sql$
  ),
  '42501',
  'master não grava resposta LLM'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000005","supabase_uid":"48310000-0000-0000-0000-000000000005"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000002',
        '48310000-0000-0000-0000-000000000005',
        'humano', '{"q1":"outsider"}', 0, 1, 0
      )
    $sql$
  ),
  '42501',
  'outsider não grava resposta humana em projeto alheio'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000006","supabase_uid":"48310000-0000-0000-0000-000000000006"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT lives_ok(
  $sql$
    INSERT INTO public.responses (
      project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch
    ) VALUES (
      '48320000-0000-0000-0000-000000000001',
      '48330000-0000-0000-0000-000000000003',
      '48310000-0000-0000-0000-000000000002',
      'humano', '{"q1":"alias"}', 0, 1, 0
    )
  $sql$,
  'conta-alias grava com a identidade canônica do projeto'
);
RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"48310000-0000-0000-0000-000000000002","supabase_uid":"48310000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;
SELECT is(
  pg_temp.rejected_sqlstate(
    $sql$
      UPDATE public.responses
      SET respondent_type = 'llm', respondent_id = NULL
      WHERE id = '48340000-0000-0000-0000-000000000001'
    $sql$
  ),
  '42501',
  'pesquisador não converte sua resposta humana em LLM anônima'
);
RESET ROLE;

-- Versão do schema na resposta (#657): a vigente tem as três colunas, e nenhuma
-- linha tem versão pela metade.
SELECT is(
  pg_temp.rejected_constraint(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000004',
        'llm', '{}'
      )
    $sql$
  ),
  'responses_latest_has_schema_version_check',
  'resposta vigente sem versão é recusada'
);
SELECT is(
  pg_temp.rejected_constraint(
    $sql$
      INSERT INTO public.responses (
        project_id, document_id, respondent_type, answers, is_latest, schema_version_major
      ) VALUES (
        '48320000-0000-0000-0000-000000000001',
        '48330000-0000-0000-0000-000000000004',
        'llm', '{}', false, 1
      )
    $sql$
  ),
  'responses_latest_has_schema_version_check',
  'versão pela metade é recusada até em resposta que não é a vigente'
);
SELECT lives_ok(
  $sql$
    INSERT INTO public.responses (
      id, project_id, document_id, respondent_type, answers, is_latest
    ) VALUES (
      '48340000-0000-0000-0000-000000000009',
      '48320000-0000-0000-0000-000000000001',
      '48330000-0000-0000-0000-000000000004',
      'llm', '{}', false
    )
  $sql$,
  'resposta antiga pode seguir sem versão'
);
SELECT is(
  pg_temp.rejected_constraint(
    $sql$
      UPDATE public.responses SET is_latest = true
      WHERE id = '48340000-0000-0000-0000-000000000009'
    $sql$
  ),
  'responses_latest_has_schema_version_check',
  'resposta sem versão não volta a ser a vigente'
);

-- Hashes por campo (#648): NULL ou um objeto com ao menos uma pergunta.
CREATE FUNCTION pg_temp.insert_with_hashes(p_id UUID, p_hashes JSONB)
RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO public.responses (
    id, project_id, document_id, respondent_type, answers, answer_field_hashes, is_latest
  ) VALUES (
    p_id, '48320000-0000-0000-0000-000000000001',
    '48330000-0000-0000-0000-000000000005', 'llm', '{}', p_hashes, false
  );
$$;

SELECT is(
  pg_temp.rejected_constraint(
    $sql$SELECT pg_temp.insert_with_hashes('48340000-0000-0000-0000-000000000011', '{}')$sql$
  ),
  'responses_answer_field_hashes_not_empty_check',
  'INSERT com mapa de hashes vazio é recusado'
);
SELECT is(
  pg_temp.rejected_constraint(
    $sql$SELECT pg_temp.insert_with_hashes('48340000-0000-0000-0000-000000000011', '["h1"]')$sql$
  ),
  'responses_answer_field_hashes_not_empty_check',
  'INSERT com hashes que não são objeto é recusado'
);
SELECT is(
  pg_temp.rejected_constraint(
    $sql$SELECT pg_temp.insert_with_hashes('48340000-0000-0000-0000-000000000011', 'null')$sql$
  ),
  'responses_answer_field_hashes_not_empty_check',
  'INSERT com o null do JSON é recusado: legado é o NULL do SQL'
);
SELECT lives_ok(
  $sql$SELECT pg_temp.insert_with_hashes('48340000-0000-0000-0000-000000000012', NULL)$sql$,
  'resposta sem proveniência por campo grava NULL'
);
SELECT lives_ok(
  $sql$SELECT pg_temp.insert_with_hashes('48340000-0000-0000-0000-000000000013', '{"q1":null}')$sql$,
  'mapa com pergunta sem hash conhecido é aceito'
);
SELECT is(
  pg_temp.rejected_constraint(
    $sql$
      UPDATE public.responses SET answer_field_hashes = '{}'
      WHERE id = '48340000-0000-0000-0000-000000000013'
    $sql$
  ),
  'responses_answer_field_hashes_not_empty_check',
  'UPDATE para mapa de hashes vazio é recusado'
);

-- O CLI anterior ao #1039 publica `{}` em projeto sem perguntas: a publicação
-- não pode falhar, e grava NULL.
CREATE FUNCTION pg_temp.published_hashes(p_hashes JSONB)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  v_id UUID;
BEGIN
  SELECT public.publish_latest_llm_response(jsonb_build_object(
    'project_id', project.id,
    'document_id', '48330000-0000-0000-0000-000000000005',
    'round_id', project.current_round_id,
    'respondent_name', 'test/hashes',
    'answers', '{}'::JSONB,
    'answer_field_hashes', p_hashes
  )) INTO v_id
  FROM public.projects AS project
  WHERE project.id = '48320000-0000-0000-0000-000000000001';
  RETURN (SELECT COALESCE(answer_field_hashes, '"NULL do SQL"')
          FROM public.responses WHERE id = v_id);
END;
$$;
SELECT is(
  pg_temp.published_hashes('{}'), '"NULL do SQL"'::JSONB,
  'publicação do LLM com mapa vazio grava NULL'
);
SELECT is(
  pg_temp.published_hashes('{"q1":"h1"}'), '{"q1":"h1"}'::JSONB,
  'publicação do LLM conserva o mapa preenchido'
);

SELECT * FROM finish();

ROLLBACK;
