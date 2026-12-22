-- O que cada papel alcança pela RLS, por projeto (PR #440).
--
-- Como rodar após `npx supabase db reset`:
--   docker exec -i supabase_db_frontend psql -U postgres -d postgres \
--     -X -v ON_ERROR_STOP=1 < supabase/tests/canonical_project_identity_rls.test.sql
--
-- O teste inteiro roda em BEGIN ... ROLLBACK. As consultas RLS usam o role
-- authenticated e JWTs Clerk forjados; fixtures e invariantes usam o owner.

BEGIN;

-- ========== Fixtures ==========
-- Inserir em auth.users aciona handle_new_user() e cria os profiles com os
-- mesmos ids, preservando todas as FKs reais do schema.
INSERT INTO auth.users (id, email) VALUES
  ('10000000-0000-0000-0000-000000000001', 'owner@example.test'),
  ('10000000-0000-0000-0000-000000000002', 'canonical-researcher@example.test'),
  ('10000000-0000-0000-0000-000000000004', 'canonical-coordinator@example.test'),
  ('10000000-0000-0000-0000-000000000006', 'canonical-resolver@example.test'),
  ('10000000-0000-0000-0000-000000000008', 'other-member@example.test'),
  ('10000000-0000-0000-0000-000000000009', 'other-project-member@example.test'),
  ('10000000-0000-0000-0000-00000000000c', 'creator-only@example.test'),
  ('10000000-0000-0000-0000-00000000000d', 'master@example.test');

UPDATE public.profiles
SET first_name = split_part(email, '@', 1);

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::text, id, 1
FROM auth.users
WHERE id::text LIKE '10000000-0000-0000-0000-%';

INSERT INTO public.projects (id, name, created_by) VALUES
  ('20000000-0000-0000-0000-000000000001', 'Projeto canônico', '10000000-0000-0000-0000-000000000001'),
  ('20000000-0000-0000-0000-000000000002', 'Projeto isolado', '10000000-0000-0000-0000-000000000009'),
  ('20000000-0000-0000-0000-000000000003', 'Projeto apenas do criador', '10000000-0000-0000-0000-00000000000c');

INSERT INTO public.project_members
  (project_id, user_id, role, can_resolve)
VALUES
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'coordenador', false),
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'pesquisador', false),
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000004', 'coordenador', false),
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000006', 'pesquisador', true),
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000008', 'pesquisador', false),
  ('20000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000009', 'coordenador', false);

INSERT INTO public.documents (id, project_id, title, text) VALUES
  ('40000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'Documento próprio', 'texto 1'),
  ('40000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', 'Documento alheio', 'texto 2'),
  ('40000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000002', 'Documento isolado', 'texto 3');

INSERT INTO public.assignments
  (id, project_id, document_id, user_id, status, type)
VALUES
  ('41000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'pendente', 'auto_revisao'),
  ('41000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000009', 'pendente', 'auto_revisao');

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers)
VALUES
  ('42000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'humano', '{"campo":"humano 1"}'),
  ('42000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', NULL, 'llm', '{"campo":"llm 1"}'),
  ('42000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000008', 'humano', '{"campo":"humano 2"}'),
  ('42000000-0000-0000-0000-000000000004', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', NULL, 'llm', '{"campo":"llm 2"}');

INSERT INTO public.field_reviews
  (id, project_id, document_id, field_name, human_response_id,
   llm_response_id, self_reviewer_id)
VALUES
  ('43000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '42000000-0000-0000-0000-000000000001', '42000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000002'),
  ('43000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', 'campo', '42000000-0000-0000-0000-000000000003', '42000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000008');

INSERT INTO public.reviews
  (id, project_id, document_id, field_name, reviewer_id, verdict)
VALUES
  ('44000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000001', 'humano'),
  ('44000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000003', 'campo', '10000000-0000-0000-0000-000000000009', 'humano');

-- `acknowledged_verdict`: o veredito reconhecido, que o gatilho exige igual ao
-- atual da review (20260927141000_verdict_ack_pinned_verdict.sql).
INSERT INTO public.verdict_acknowledgments
  (id, review_id, respondent_id, status, acknowledged_verdict)
VALUES
  ('45000000-0000-0000-0000-000000000002', '44000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000009', 'pending', 'humano');

INSERT INTO public.project_comments
  (id, project_id, document_id, field_name, author_id, body, resolved_at,
   resolved_by)
VALUES
  ('47000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000008', 'Comentário do projeto canônico', NULL, NULL),
  ('47000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000003', 'campo', '10000000-0000-0000-0000-000000000009', 'Comentário isolado', NULL, NULL);

INSERT INTO public.project_comments
  (id, project_id, document_id, field_name, author_id, body, kind)
VALUES
  ('47000000-0000-0000-0000-000000000010', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'delete-policy', '10000000-0000-0000-0000-000000000001', 'Ambiguidade no projeto canônico', 'ambiguity'),
  ('47000000-0000-0000-0000-000000000011', '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000003', 'delete-policy', '10000000-0000-0000-0000-000000000009', 'Ambiguidade fora do projeto', 'ambiguity'),
  ('47000000-0000-0000-0000-000000000012', '20000000-0000-0000-0000-000000000003', NULL, 'delete-policy', '10000000-0000-0000-0000-00000000000c', 'Ambiguidade do projeto criado sem membership', 'ambiguity'),
  ('47000000-0000-0000-0000-000000000013', '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000003', 'delete-policy-master', '10000000-0000-0000-0000-000000000009', 'Ambiguidade disponível ao master', 'ambiguity');

INSERT INTO public.schema_suggestions
  (id, project_id, field_name, suggested_by, suggested_changes, reason)
VALUES
  ('48000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000008', '{"description":"p1"}', 'sugestão p1'),
  ('48000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002', 'campo', '10000000-0000-0000-0000-000000000009', '{"description":"p2"}', 'sugestão p2');

INSERT INTO public.master_users (user_id)
VALUES ('10000000-0000-0000-0000-00000000000d');

-- O ambiente local não concede DML do schema public por padrão. O teste
-- concede apenas SELECT e deixa a RLS decidir quais linhas são visíveis.
GRANT SELECT ON public.profiles, public.projects, public.project_members,
  public.assignments, public.field_reviews, public.reviews,
  public.project_comments, public.schema_suggestions
  TO authenticated;
GRANT UPDATE (role) ON public.project_members TO authenticated;
-- INSERT em responses exercita o WITH CHECK (braço próprio do master); no
-- remoto o DML vem dos default privileges, aqui precisa ser concedido.
GRANT SELECT, INSERT ON public.responses TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.verdict_acknowledgments, public.researcher_field_orders
  TO authenticated;
GRANT INSERT, UPDATE
  ON public.project_comments, public.schema_suggestions
  TO authenticated;
GRANT DELETE ON public.project_comments TO authenticated;

-- ========== Pesquisador: só as próprias filas, só no próprio projeto ==========
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-000000000002","supabase_uid":"10000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM public.auth_user_project_ids()
  WHERE auth_user_project_ids = '20000000-0000-0000-0000-000000000001';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU pesquisador: projeto não resolvido';
  END IF;

  SELECT count(*) INTO n FROM public.auth_user_coordinator_project_ids();
  IF n <> 0 THEN
    RAISE EXCEPTION 'FALHOU pesquisador: ganhou coordenação';
  END IF;

  SELECT count(*) INTO n FROM public.auth_user_resolver_project_ids();
  IF n <> 0 THEN
    RAISE EXCEPTION 'FALHOU pesquisador: ganhou can_resolve';
  END IF;

  SELECT count(*) INTO n FROM public.projects
  WHERE id IN (
    '20000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000002',
    '20000000-0000-0000-0000-000000000003'
  );
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU pesquisador: esperava 1 projeto, viu %', n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000002'
  ) OR EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000009'
  ) THEN
    RAISE EXCEPTION 'FALHOU profiles: equipe do projeto não foi isolada';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.assignments
    WHERE id = '41000000-0000-0000-0000-000000000001'
  ) OR EXISTS (
    SELECT 1 FROM public.assignments
    WHERE id = '41000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU assignments: acesso ao projeto ou isolamento incorreto';
  END IF;

  SELECT count(*) INTO n FROM public.field_reviews
  WHERE id IN (
    '43000000-0000-0000-0000-000000000001',
    '43000000-0000-0000-0000-000000000002'
  );
  IF n <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE id = '43000000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU field_reviews: pesquisador viu fila incorreta';
  END IF;

  INSERT INTO public.verdict_acknowledgments
    (id, review_id, respondent_id, status, acknowledged_verdict)
  VALUES
    ('45000000-0000-0000-0000-000000000001', '44000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'pending', 'humano')
  ON CONFLICT (review_id, respondent_id)
  DO UPDATE SET status = EXCLUDED.status;

  UPDATE public.verdict_acknowledgments
  SET status = 'acknowledged'
  WHERE id = '45000000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU acknowledgment: UPDATE próprio alterou % linhas', n;
  END IF;

  BEGIN
    INSERT INTO public.verdict_acknowledgments
      (review_id, respondent_id, status, acknowledged_verdict)
    VALUES
      ('44000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000002', 'pending', 'humano');
    RAISE EXCEPTION 'TESTE FALHOU: acknowledgment cross-project foi aceito';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  SELECT count(*) INTO n
  FROM public.verdict_acknowledgments
  WHERE id IN (
    '45000000-0000-0000-0000-000000000001',
    '45000000-0000-0000-0000-000000000002'
  );
  IF n <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.verdict_acknowledgments
    WHERE id = '45000000-0000-0000-0000-000000000001'
      AND respondent_id = '10000000-0000-0000-0000-000000000002'
      AND status = 'acknowledged'
  ) THEN
    RAISE EXCEPTION 'FALHOU acknowledgment: leitura/escrita própria ou isolamento';
  END IF;

  INSERT INTO public.researcher_field_orders
    (project_id, user_id, field_order)
  VALUES
    ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', '["campo"]')
  ON CONFLICT (project_id, user_id)
  DO UPDATE SET field_order = EXCLUDED.field_order;

  UPDATE public.researcher_field_orders
  SET field_order = '["campo", "outro"]'
  WHERE project_id = '20000000-0000-0000-0000-000000000001'
    AND user_id = '10000000-0000-0000-0000-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU field order: UPDATE próprio alterou % linhas', n;
  END IF;

  BEGIN
    INSERT INTO public.researcher_field_orders
      (project_id, user_id, field_order)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000008', '["alheia"]');
    RAISE EXCEPTION 'TESTE FALHOU: field order aceitou gravar pela conta de outro membro';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM public.researcher_field_orders
    WHERE project_id = '20000000-0000-0000-0000-000000000001'
      AND user_id = '10000000-0000-0000-0000-000000000002'
      AND field_order = '["campo", "outro"]'
  ) THEN
    RAISE EXCEPTION 'FALHOU field order: linha própria não é legível';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-000000000001'
  ) OR EXISTS (
    SELECT 1 FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU comments: acesso ao projeto ou isolamento incorreto';
  END IF;

  DELETE FROM public.project_comments
  WHERE id = '47000000-0000-0000-0000-000000000010';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION
      'FALHOU comments: pesquisador não removeu ambiguidade do próprio projeto';
  END IF;

  DELETE FROM public.project_comments
  WHERE id = '47000000-0000-0000-0000-000000000011';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION
      'FALHOU comments: pesquisador removeu ambiguidade de outro projeto';
  END IF;

  INSERT INTO public.project_comments
    (id, project_id, author_id, body)
  VALUES
    ('47000000-0000-0000-0000-000000000004', '20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002', 'Comentário do pesquisador');

  BEGIN
    INSERT INTO public.project_comments
      (project_id, document_id, field_name, author_id, body, source_field_review_id)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000002', 'Tentativa de forjar proveniência automática', '43000000-0000-0000-0000-000000000001');
    RAISE EXCEPTION
      'TESTE FALHOU: cliente autenticado forjou proveniência automática';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.project_comments
      (project_id, author_id, body)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000008', 'Autoria de outro membro');
    RAISE EXCEPTION 'TESTE FALHOU: comment aceitou autoria não autenticada';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_suggestions
    WHERE id = '48000000-0000-0000-0000-000000000001'
  ) OR EXISTS (
    SELECT 1 FROM public.schema_suggestions
    WHERE id = '48000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU suggestions: acesso ao projeto ou isolamento incorreto';
  END IF;

  INSERT INTO public.schema_suggestions
    (id, project_id, field_name, suggested_by, suggested_changes)
  VALUES
    ('48000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000002', '{"description":"própria"}');

  BEGIN
    INSERT INTO public.schema_suggestions
      (project_id, field_name, suggested_by, suggested_changes)
    VALUES
      ('20000000-0000-0000-0000-000000000002', 'campo', '10000000-0000-0000-0000-000000000002', '{"description":"cross"}');
    RAISE EXCEPTION 'TESTE FALHOU: suggestion cross-project foi aceita';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  RAISE NOTICE 'OK: pesquisador alcança só as próprias filas';
END;
$$;

RESET ROLE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-000000000010'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-000000000011'
  ) THEN
    RAISE EXCEPTION
      'FALHOU comments: DELETE não preservou o isolamento por projeto';
  END IF;
  RAISE NOTICE
    'OK: pesquisador remove ambiguidade apenas no próprio projeto';
END;
$$;

-- ========== Coordenador: gere as filas de terceiros, não o próprio papel ==========
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-000000000004","supabase_uid":"10000000-0000-0000-0000-000000000004"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM public.auth_user_coordinator_project_ids()
  WHERE auth_user_coordinator_project_ids = '20000000-0000-0000-0000-000000000001';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU coordenador: papel não reconhecido';
  END IF;

  SELECT count(*) INTO n FROM public.field_reviews
  WHERE id IN (
    '43000000-0000-0000-0000-000000000001',
    '43000000-0000-0000-0000-000000000002'
  );
  IF n <> 2 THEN
    RAISE EXCEPTION 'FALHOU coordenador: esperava 2 field_reviews, viu %', n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000008'
  ) THEN
    RAISE EXCEPTION 'FALHOU coordenador: perfil de pesquisador invisível';
  END IF;

  BEGIN
    UPDATE public.project_members
    SET role = 'pesquisador'
    WHERE project_id = '20000000-0000-0000-0000-000000000001'
      AND user_id = '10000000-0000-0000-0000-000000000004';
    RAISE EXCEPTION
      'TESTE FALHOU: coordenador alterou a própria membership';
  EXCEPTION
    WHEN insufficient_privilege THEN
      IF SQLERRM <> 'Members cannot change their own role on project_members' THEN
        RAISE;
      END IF;
  END;

  UPDATE public.project_members
  SET role = 'coordenador'
  WHERE project_id = '20000000-0000-0000-0000-000000000001'
    AND user_id = '10000000-0000-0000-0000-000000000008';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION
      'FALHOU guard: coordenador não alterou membership de terceiro';
  END IF;
  UPDATE public.project_members
  SET role = 'pesquisador'
  WHERE project_id = '20000000-0000-0000-0000-000000000001'
    AND user_id = '10000000-0000-0000-0000-000000000008';

  UPDATE public.verdict_acknowledgments
  SET resolved_at = now(),
      resolved_by = '10000000-0000-0000-0000-000000000004'
  WHERE id = '45000000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU coordenador: acknowledgment não atualizável';
  END IF;

  UPDATE public.project_comments
  SET body = 'Comentário atualizado pelo coordenador'
  WHERE id = '47000000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU coordenador: comment alheio não atualizável';
  END IF;

  BEGIN
    UPDATE public.project_comments
    SET source_field_review_id =
      '43000000-0000-0000-0000-000000000001'
    WHERE id = '47000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION
      'TESTE FALHOU: cliente autenticado alterou proveniência automática';
  EXCEPTION
    WHEN insufficient_privilege THEN
      IF SQLERRM <>
        'source_field_review_id is reserved for automatic project comments'
      THEN
        RAISE;
      END IF;
  END;

  UPDATE public.schema_suggestions
  SET status = 'approved'
  WHERE id = '48000000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU coordenador: suggestion não atualizável';
  END IF;

  RAISE NOTICE 'OK: coordenador vê e gerencia filas de terceiros';
END;
$$;

RESET ROLE;

-- ========== Resolver ==========
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-000000000006","supabase_uid":"10000000-0000-0000-0000-000000000006"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM public.auth_user_resolver_project_ids()
  WHERE auth_user_resolver_project_ids = '20000000-0000-0000-0000-000000000001';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU resolver: can_resolve não reconhecido';
  END IF;

  SELECT count(*) INTO n FROM public.auth_user_coordinator_project_ids();
  IF n <> 0 THEN
    RAISE EXCEPTION 'FALHOU resolver: ganhou coordenação indevida';
  END IF;

  RAISE NOTICE 'OK: can_resolve não traz coordenação';
END;
$$;

RESET ROLE;

-- ========== Isolamento entre projetos e criador sem membership ==========
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-000000000009","supabase_uid":"10000000-0000-0000-0000-000000000009"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM public.projects
  WHERE id IN (
    '20000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000002'
  );
  IF n <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.projects
    WHERE id = '20000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU isolamento: membro de outro projeto atravessou escopo';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000002'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000009'
  ) THEN
    RAISE EXCEPTION 'FALHOU isolamento de profiles entre projetos';
  END IF;

  SELECT count(*) INTO n FROM public.assignments
  WHERE id IN (
    '41000000-0000-0000-0000-000000000001',
    '41000000-0000-0000-0000-000000000002'
  );
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU isolamento de assignments: viu % linhas', n;
  END IF;

  SELECT count(*) INTO n FROM public.verdict_acknowledgments
  WHERE id IN (
    '45000000-0000-0000-0000-000000000001',
    '45000000-0000-0000-0000-000000000002'
  );
  IF n <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.verdict_acknowledgments
    WHERE id = '45000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU isolamento de acknowledgments';
  END IF;

  RAISE NOTICE 'OK: membro permanece isolado ao próprio projeto';
END;
$$;

RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-00000000000c","supabase_uid":"10000000-0000-0000-0000-00000000000c"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  member_projects integer;
  accessible_projects integer;
  managed_projects integer;
  deleted_comments integer;
BEGIN
  SELECT count(*) INTO member_projects
  FROM public.auth_user_project_ids();
  SELECT count(*) INTO accessible_projects
  FROM public.auth_user_accessible_project_ids()
  WHERE auth_user_accessible_project_ids = '20000000-0000-0000-0000-000000000003';
  SELECT count(*) INTO managed_projects
  FROM public.auth_user_coordinator_or_creator_project_ids()
  WHERE auth_user_coordinator_or_creator_project_ids = '20000000-0000-0000-0000-000000000003';

  IF member_projects <> 0 OR accessible_projects <> 1 OR managed_projects <> 1 THEN
    RAISE EXCEPTION
      'FALHOU criador: member=%, access=%, manage=%',
      member_projects, accessible_projects, managed_projects;
  END IF;

  DELETE FROM public.project_comments
  WHERE id = '47000000-0000-0000-0000-000000000012';
  GET DIAGNOSTICS deleted_comments = ROW_COUNT;
  IF deleted_comments <> 1 THEN
    RAISE EXCEPTION
      'FALHOU criador: comentário de ambiguidade não foi excluído';
  END IF;

  RAISE NOTICE 'OK: criador sem membership acessa e gere o projeto';
END;
$$;

RESET ROLE;

-- ========== Master ==========
SELECT set_config('request.jwt.claims', '{}', true);

-- Prepara uma linha cuja fase final seria estruturalmente válida. Assim o caso
-- abaixo prova a autorização por ator, sem depender de uma CHECK lateral.
UPDATE public.field_reviews
SET self_verdict = 'contesta_llm',
    self_justification = 'contestação preparada para o teste master',
    self_reviewed_at = now(),
    arbitrator_id = '10000000-0000-0000-0000-000000000006',
    blind_verdict = 'humano',
    blind_decided_at = now()
WHERE id = '43000000-0000-0000-0000-000000000002';

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-00000000000d","supabase_uid":"10000000-0000-0000-0000-00000000000d"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  n integer;
  blocked boolean := false;
BEGIN
  SELECT count(*) INTO n FROM public.projects
  WHERE id IN (
    '20000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000002',
    '20000000-0000-0000-0000-000000000003'
  );
  IF n <> 3 THEN
    RAISE EXCEPTION 'FALHOU master: esperava 3 projetos, viu %', n;
  END IF;

  SELECT count(*) INTO n FROM public.field_reviews
  WHERE id IN (
    '43000000-0000-0000-0000-000000000001',
    '43000000-0000-0000-0000-000000000002'
  );
  IF n <> 2 THEN
    RAISE EXCEPTION 'FALHOU master: esperava 2 field_reviews, viu %', n;
  END IF;

  SELECT count(*) INTO n FROM public.verdict_acknowledgments
  WHERE id IN (
    '45000000-0000-0000-0000-000000000001',
    '45000000-0000-0000-0000-000000000002'
  );
  IF n <> 2 THEN
    RAISE EXCEPTION 'FALHOU master: esperava 2 acknowledgments, viu %', n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '10000000-0000-0000-0000-000000000009'
  ) THEN
    RAISE EXCEPTION 'FALHOU master: profile alheio invisível';
  END IF;

  DELETE FROM public.project_comments
  WHERE id = '47000000-0000-0000-0000-000000000013';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU master: comentário de ambiguidade não foi excluído';
  END IF;

  BEGIN
    UPDATE public.field_reviews
    SET final_verdict = 'humano',
        final_decided_at = '2000-01-01T00:00:00Z'
    WHERE id = '43000000-0000-0000-0000-000000000002';
  EXCEPTION
    WHEN insufficient_privilege THEN
      blocked := true;
  END;
  IF NOT blocked OR EXISTS (
    SELECT 1
    FROM public.field_reviews
    WHERE id = '43000000-0000-0000-0000-000000000002'
      AND final_verdict IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU master: acesso global forjou fase final';
  END IF;

  INSERT INTO public.researcher_field_orders
    (project_id, user_id, field_order)
  VALUES
    ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000d', '["master"]');

  SELECT count(*) INTO n
  FROM public.researcher_field_orders
  WHERE project_id = '20000000-0000-0000-0000-000000000001'
    AND user_id = '10000000-0000-0000-0000-00000000000d';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU master: preferência própria não foi persistida';
  END IF;

  BEGIN
    INSERT INTO public.researcher_field_orders
      (project_id, user_id, field_order)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000008', '["terceiro"]');
    RAISE EXCEPTION 'TESTE FALHOU: master alterou preferência de terceiro';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  -- Master sem membership grava a PRÓPRIA resposta humana (braço de escape do
  -- WITH CHECK de responses; sem ele o submit da codificação falhava com
  -- 42501 — a base permitia via uid cru no helper de identidades).
  INSERT INTO public.responses
    (id, project_id, document_id, respondent_id, respondent_type, answers)
  VALUES
    ('42000000-0000-0000-0000-00000000009d', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000d', 'humano', '{"campo":"master próprio"}');

  SELECT count(*) INTO n
  FROM public.responses
  WHERE id = '42000000-0000-0000-0000-00000000009d';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU master: resposta própria não foi persistida';
  END IF;

  -- O braço é restrito ao próprio clerk_uid(): master continua sem poder
  -- forjar resposta humana em nome de terceiro.
  BEGIN
    INSERT INTO public.responses
      (id, project_id, document_id, respondent_id, respondent_type, answers)
    VALUES
      ('42000000-0000-0000-0000-00000000009e', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000008', 'humano', '{"campo":"forjada"}');
    RAISE EXCEPTION 'TESTE FALHOU: master gravou resposta em nome de terceiro';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;

  RAISE NOTICE 'OK: acesso master não regrediu';
END;
$$;

RESET ROLE;

-- ========== field_reviews: fases válidas e nenhuma escrita direta ==========
SELECT set_config('request.jwt.claims', '{}', true);

UPDATE public.field_reviews
SET self_verdict = NULL,
    self_justification = NULL,
    self_reviewed_at = NULL,
    arbitrator_id = NULL,
    blind_verdict = NULL,
    blind_decided_at = NULL
WHERE id = '43000000-0000-0000-0000-000000000002';

-- Estados de fase malformados são irrepresentáveis mesmo em escrita interna.
DO $$
BEGIN
  BEGIN
    INSERT INTO public.field_reviews (
      id, project_id, document_id, field_name, human_response_id,
      llm_response_id, self_reviewer_id, self_verdict
    ) VALUES (
      '43100000-0000-0000-0000-000000000001',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000001',
      'invalid-self-timestamp',
      '42000000-0000-0000-0000-000000000001',
      '42000000-0000-0000-0000-000000000002',
      '10000000-0000-0000-0000-000000000002',
      'admite_erro'
    );
    RAISE EXCEPTION 'TESTE FALHOU: self verdict sem timestamp foi aceito';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.field_reviews (
      id, project_id, document_id, field_name, human_response_id,
      llm_response_id, self_reviewer_id, arbitrator_id
    ) VALUES (
      '43100000-0000-0000-0000-000000000002',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000001',
      'invalid-arbitrator-phase',
      '42000000-0000-0000-0000-000000000001',
      '42000000-0000-0000-0000-000000000002',
      '10000000-0000-0000-0000-000000000002',
      '10000000-0000-0000-0000-000000000006'
    );
    RAISE EXCEPTION 'TESTE FALHOU: árbitro sem contestação foi aceito';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.field_reviews (
      id, project_id, document_id, field_name, human_response_id,
      llm_response_id, self_reviewer_id, self_verdict, self_reviewed_at,
      arbitrator_id, blind_verdict
    ) VALUES (
      '43100000-0000-0000-0000-000000000003',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000001',
      'invalid-blind-timestamp',
      '42000000-0000-0000-0000-000000000001',
      '42000000-0000-0000-0000-000000000002',
      '10000000-0000-0000-0000-000000000002',
      'contesta_llm', now(),
      '10000000-0000-0000-0000-000000000006', 'humano'
    );
    RAISE EXCEPTION 'TESTE FALHOU: blind verdict sem timestamp foi aceito';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.field_reviews (
      id, project_id, document_id, field_name, human_response_id,
      llm_response_id, self_reviewer_id, self_verdict, self_reviewed_at,
      arbitrator_id, final_verdict, final_decided_at
    ) VALUES (
      '43100000-0000-0000-0000-000000000004',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000001',
      'invalid-final-phase',
      '42000000-0000-0000-0000-000000000001',
      '42000000-0000-0000-0000-000000000002',
      '10000000-0000-0000-0000-000000000002',
      'contesta_llm', now(),
      NULL, 'humano', now()
    );
    RAISE EXCEPTION 'TESTE FALHOU: final sem árbitro foi aceito';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  RAISE NOTICE 'OK: CHECKs rejeitam combinações adversariais de fase';
END;
$$;

-- Contestação arbitrada: estado de que os cenários adiante dependem.
UPDATE public.field_reviews
SET self_verdict = 'contesta_llm',
    self_justification = 'discordância fundamentada',
    self_reviewed_at = now(),
    arbitrator_id = '10000000-0000-0000-0000-000000000006',
    final_verdict = 'llm',
    final_decided_at = now()
WHERE id = '43000000-0000-0000-0000-000000000001';

-- Nem o auto-revisor, nem o árbitro, nem a
-- coordenação escrevem a linha que leem: só as RPCs escrevem.
DO $$
DECLARE
  actor RECORD;
  n integer;
  blocked boolean;
BEGIN
  FOR actor IN
    SELECT * FROM (VALUES
      ('auto-revisor', '10000000-0000-0000-0000-000000000002'),
      ('árbitro', '10000000-0000-0000-0000-000000000006'),
      ('coordenação', '10000000-0000-0000-0000-000000000004')
    ) AS actors(label, user_id)
  LOOP
    PERFORM set_config(
      'request.jwt.claims',
      jsonb_build_object('sub', actor.user_id, 'supabase_uid', actor.user_id)::text,
      true
    );
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO n FROM public.field_reviews
    WHERE id = '43000000-0000-0000-0000-000000000001';
    blocked := false;
    BEGIN
      UPDATE public.field_reviews SET arbitrator_comment = 'escrita direta'
      WHERE id = '43000000-0000-0000-0000-000000000001';
    EXCEPTION
      WHEN insufficient_privilege THEN
        blocked := true;
    END;
    RESET ROLE;
    IF n <> 1 OR NOT blocked THEN
      RAISE EXCEPTION 'FALHOU field_reviews: % (lê % linha, escrita barrada: %)',
        actor.label, n, blocked;
    END IF;
  END LOOP;
  RAISE NOTICE 'OK: field_reviews só é escrita pelas RPCs';
END;
$$;
SELECT set_config('request.jwt.claims', '{}', true);

-- A origem e o comentário precisam pertencer ao mesmo projeto. A FK composta
-- rejeita um UUID de revisão válido quando ele é apresentado sob outro escopo.
DO $$
BEGIN
  BEGIN
    INSERT INTO public.project_comments (
      id,
      project_id,
      document_id,
      field_name,
      author_id,
      body,
      source_field_review_id
    ) VALUES (
      '47100000-0000-0000-0000-000000000001',
      '20000000-0000-0000-0000-000000000002',
      '40000000-0000-0000-0000-000000000003',
      'campo',
      '10000000-0000-0000-0000-000000000009',
      'Proveniência cross-project inválida',
      '43000000-0000-0000-0000-000000000001'
    );
    RAISE EXCEPTION 'TESTE FALHOU: proveniência cross-project foi aceita';
  EXCEPTION
    WHEN foreign_key_violation THEN
      RAISE NOTICE 'OK: proveniência automática é escopada pelo projeto';
  END;
END;
$$;

-- Mesmo dentro do projeto, documento e campo fazem parte da identidade da
-- revisão de origem; nenhum dos dois pode ser trocado ou omitido.
DO $$
BEGIN
  BEGIN
    INSERT INTO public.project_comments (
      id, project_id, document_id, field_name, author_id, body,
      source_field_review_id
    ) VALUES (
      '47100000-0000-0000-0000-000000000002',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000002',
      'campo',
      '10000000-0000-0000-0000-000000000001',
      'Documento incompatível com a revisão',
      '43000000-0000-0000-0000-000000000001'
    );
    RAISE EXCEPTION 'TESTE FALHOU: origem aceitou outro documento';
  EXCEPTION
    WHEN foreign_key_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.project_comments (
      id, project_id, document_id, field_name, author_id, body,
      source_field_review_id
    ) VALUES (
      '47100000-0000-0000-0000-000000000003',
      '20000000-0000-0000-0000-000000000001',
      '40000000-0000-0000-0000-000000000001',
      'outro-campo',
      '10000000-0000-0000-0000-000000000001',
      'Campo incompatível com a revisão',
      '43000000-0000-0000-0000-000000000001'
    );
    RAISE EXCEPTION 'TESTE FALHOU: origem aceitou outro campo';
  EXCEPTION
    WHEN foreign_key_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.project_comments (
      id, project_id, author_id, body, source_field_review_id
    ) VALUES (
      '47100000-0000-0000-0000-000000000004',
      '20000000-0000-0000-0000-000000000001',
      '10000000-0000-0000-0000-000000000001',
      'Contexto ausente',
      '43000000-0000-0000-0000-000000000001'
    );
    RAISE EXCEPTION 'TESTE FALHOU: origem automática aceitou contexto NULL';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  RAISE NOTICE 'OK: proveniência automática fixa projeto, documento e campo';
END;
$$;

-- ========== Constraints ==========
DO $$
BEGIN
  BEGIN
    UPDATE public.field_reviews
    SET arbitrator_id = self_reviewer_id
    WHERE id = '43000000-0000-0000-0000-000000000002';
    RAISE EXCEPTION 'TESTE FALHOU: autoarbitragem pendente foi aceita';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'OK: constraint rejeita autoarbitragem pendente';
  END;
END;
$$;

INSERT INTO public.project_comments
  (id, project_id, document_id, field_name, author_id, body, source_field_review_id)
VALUES
  ('47000000-0000-0000-0000-000000000005', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000001', 'Efeito automático único', '43000000-0000-0000-0000-000000000001');

DO $$
BEGIN
  BEGIN
    INSERT INTO public.project_comments
      (id, project_id, document_id, field_name, author_id, body, source_field_review_id)
    VALUES
      ('47000000-0000-0000-0000-000000000006', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'campo', '10000000-0000-0000-0000-000000000001', 'Retry concorrente do mesmo efeito', '43000000-0000-0000-0000-000000000001');
    RAISE EXCEPTION
      'TESTE FALHOU: segunda proveniência da mesma revisão foi aceita';
  EXCEPTION
    WHEN unique_violation THEN
      RAISE NOTICE
        'OK: source_field_review_id fecha efeitos duplicados';
  END;
END;
$$;

INSERT INTO public.project_comments
  (id, project_id, author_id, body, source_field_review_id)
VALUES
  ('47000000-0000-0000-0000-000000000006', '20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'Comentário manual repetível', NULL),
  ('47000000-0000-0000-0000-000000000007', '20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'Comentário manual repetível', NULL);

DO $$
BEGIN
  RAISE NOTICE
    'OK: origem NULL permite comentários manuais repetidos';
END;
$$;

-- Excluir um documento desanexa a proveniência do comentário automático antes
-- de o FK legado aplicar SET NULL em document_id (ordem das ações referenciais
-- não é garantida e o CHECK de contexto exigiria documento com origem
-- preenchida). Automáticos e manuais passam a ter o mesmo ciclo de vida.
INSERT INTO public.documents (id, project_id, title, text)
VALUES (
  '40000000-0000-0000-0000-00000000000d',
  '20000000-0000-0000-0000-000000000001',
  'Documento para cascade de comentários',
  'texto descartável'
);

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers)
VALUES
  (
    '42000000-0000-0000-0000-00000000000d',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000d',
    '10000000-0000-0000-0000-000000000002',
    'humano',
    '{}'
  ),
  (
    '42000000-0000-0000-0000-00000000000e',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000d',
    NULL,
    'llm',
    '{}'
  );

INSERT INTO public.field_reviews (
  id,
  project_id,
  document_id,
  field_name,
  human_response_id,
  llm_response_id,
  self_reviewer_id
) VALUES (
  '43000000-0000-0000-0000-00000000000d',
  '20000000-0000-0000-0000-000000000001',
  '40000000-0000-0000-0000-00000000000d',
  'campo-cascade',
  '42000000-0000-0000-0000-00000000000d',
  '42000000-0000-0000-0000-00000000000e',
  '10000000-0000-0000-0000-000000000002'
);

INSERT INTO public.project_comments (
  id,
  project_id,
  document_id,
  field_name,
  author_id,
  body,
  source_field_review_id
) VALUES
  (
    '47000000-0000-0000-0000-00000000000d',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000d',
    'campo-cascade',
    '10000000-0000-0000-0000-000000000001',
    'Comentário automático descartável',
    '43000000-0000-0000-0000-00000000000d'
  ),
  (
    '47000000-0000-0000-0000-00000000000e',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000d',
    'campo-manual',
    '10000000-0000-0000-0000-000000000001',
    'Comentário manual preservado',
    NULL
  );

DELETE FROM public.documents
WHERE id = '40000000-0000-0000-0000-00000000000d';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-00000000000d'
      AND source_field_review_id IS NULL
      AND document_id IS NULL
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-00000000000e'
      AND document_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'FALHOU detach: comentário automático ou manual não sobreviveu ao documento';
  END IF;

  RAISE NOTICE
    'OK: excluir documento desanexa o comentário automático e preserva ambos';
END;
$$;

-- Apagar a field_review de origem (caso da regeneração do backlog) desanexa a
-- proveniência sem destruir o comentário nem as respostas humanas penduradas
-- nele por parent_id. O JWT de sessão fica presente durante o DELETE para
-- provar que o guard de proveniência distingue ação referencial (profundidade
-- de trigger > 1) de escrita direta pela API.
INSERT INTO public.documents (id, project_id, title, text)
VALUES (
  '40000000-0000-0000-0000-00000000000e',
  '20000000-0000-0000-0000-000000000001',
  'Documento para thread de comentários',
  'texto descartável'
);

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers)
VALUES
  (
    '42000000-0000-0000-0000-00000000000f',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000e',
    '10000000-0000-0000-0000-000000000002',
    'humano',
    '{}'
  ),
  (
    '42000000-0000-0000-0000-000000000010',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000e',
    NULL,
    'llm',
    '{}'
  );

INSERT INTO public.field_reviews (
  id,
  project_id,
  document_id,
  field_name,
  human_response_id,
  llm_response_id,
  self_reviewer_id
) VALUES (
  '43000000-0000-0000-0000-00000000000e',
  '20000000-0000-0000-0000-000000000001',
  '40000000-0000-0000-0000-00000000000e',
  'campo-thread',
  '42000000-0000-0000-0000-00000000000f',
  '42000000-0000-0000-0000-000000000010',
  '10000000-0000-0000-0000-000000000002'
);

INSERT INTO public.project_comments (
  id,
  project_id,
  document_id,
  field_name,
  author_id,
  body,
  source_field_review_id,
  parent_id
) VALUES
  (
    '47000000-0000-0000-0000-00000000000f',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000e',
    'campo-thread',
    '10000000-0000-0000-0000-000000000001',
    'Comentário automático com discussão',
    '43000000-0000-0000-0000-00000000000e',
    NULL
  ),
  (
    '47000000-0000-0000-0000-000000000010',
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-00000000000e',
    'campo-thread',
    '10000000-0000-0000-0000-000000000002',
    'Resposta humana na thread',
    NULL,
    '47000000-0000-0000-0000-00000000000f'
  );

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"10000000-0000-0000-0000-000000000002","supabase_uid":"10000000-0000-0000-0000-000000000002"}',
  true
);

DELETE FROM public.field_reviews
WHERE id = '43000000-0000-0000-0000-00000000000e';

SELECT set_config('request.jwt.claims', '{}', true);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-00000000000f'
      AND source_field_review_id IS NULL
      AND document_id = '40000000-0000-0000-0000-00000000000e'
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.project_comments
    WHERE id = '47000000-0000-0000-0000-000000000010'
      AND parent_id = '47000000-0000-0000-0000-00000000000f'
  ) THEN
    RAISE EXCEPTION
      'FALHOU thread: apagar a revisão de origem destruiu a discussão humana';
  END IF;

  RAISE NOTICE
    'OK: apagar field_review desanexa a proveniência e preserva a thread';
END;
$$;

-- Mesmo chamadas diretas das RPCs precisam revalidar o estado completo. A
-- aplicação filtra o pool; a transação é o backstop da mesma invariante.
UPDATE public.project_members
SET can_arbitrate = true,
    can_compare = true
WHERE project_id = '20000000-0000-0000-0000-000000000001'
  AND user_id IN (
    '10000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    '10000000-0000-0000-0000-000000000008'
  );

-- Resposta histórica não torna o autor codificador vigente do documento.
INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers,
   is_latest)
VALUES
  ('42000000-0000-0000-0000-000000000007', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000006', 'humano', '{"campo":"histórica"}', false);

-- Uma comparação ativa basta para provar o lado assignment→response; desde a
-- #496 o banco rejeita um segundo revisor ativo para o mesmo documento.
INSERT INTO public.assignments
  (id, project_id, document_id, user_id, status, type)
VALUES
  ('41000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000006', 'pendente', 'comparacao');

DO $$
BEGIN
  BEGIN
    INSERT INTO public.responses
      (project_id, document_id, respondent_id, respondent_type, answers)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000006', 'humano', '{"campo":"autoavaliação"}');
    RAISE EXCEPTION
      'TESTE FALHOU: revisor de comparação codificou o mesmo documento';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.assignments
      (project_id, document_id, user_id, status, type)
    VALUES
      ('20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000008', 'pendente', 'comparacao');
    RAISE EXCEPTION
      'TESTE FALHOU: codificador recebeu a própria comparação';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  RAISE NOTICE 'OK: invariante comparison é bilateral';
END;
$$;

DO $$
DECLARE
  assigned integer;
BEGIN
  PERFORM pg_catalog.set_config('request.jwt.claims', '{}', true);

  SELECT public.assign_arbitration_cycles_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000008',
    ARRAY['43000000-0000-0000-0000-000000000002']::uuid[]
  ) INTO assigned;

  IF assigned <> 0 OR EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE id = '43000000-0000-0000-0000-000000000002'
      AND arbitrator_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: auto-revisor foi atribuído como árbitro';
  END IF;

  SELECT public.assign_arbitration_cycles_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    ARRAY['43000000-0000-0000-0000-000000000002']::uuid[]
  ) INTO assigned;
  IF assigned <> 0 THEN
    RAISE EXCEPTION 'FALHOU RPC: linha sem contestação recebeu árbitro';
  END IF;

  UPDATE public.field_reviews
  SET self_verdict = 'contesta_llm',
      self_reviewed_at = now(),
      arbitrator_id = '10000000-0000-0000-0000-000000000004',
      blind_verdict = 'humano',
      blind_decided_at = now(),
      final_verdict = 'humano',
      final_decided_at = now()
  WHERE id = '43000000-0000-0000-0000-000000000002';

  SELECT public.assign_arbitration_cycles_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    ARRAY['43000000-0000-0000-0000-000000000002']::uuid[]
  ) INTO assigned;
  IF assigned <> 0 THEN
    RAISE EXCEPTION 'FALHOU RPC: linha concluída recebeu árbitro';
  END IF;

  UPDATE public.field_reviews
  SET arbitrator_id = NULL,
      blind_verdict = NULL,
      blind_decided_at = NULL,
      final_verdict = NULL,
      final_decided_at = NULL
  WHERE id = '43000000-0000-0000-0000-000000000002';

  SELECT public.assign_arbitration_cycles_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    ARRAY['43000000-0000-0000-0000-000000000002']::uuid[]
  ) INTO assigned;
  IF assigned <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE id = '43000000-0000-0000-0000-000000000002'
      AND arbitrator_id = '10000000-0000-0000-0000-000000000006'
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: contestação pendente elegível não foi atribuída';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.assignments
    WHERE document_id = '40000000-0000-0000-0000-000000000002'
      AND user_id = '10000000-0000-0000-0000-000000000006'
      AND type = 'arbitragem'
      AND status = 'pendente'
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: atribuição não abriu a fila do árbitro';
  END IF;

  UPDATE public.field_reviews
  SET blind_verdict = 'humano',
      blind_decided_at = now()
  WHERE id = '43000000-0000-0000-0000-000000000002';

  IF public.submit_final_review_verdicts(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    '[{"field_review_id":"43000000-0000-0000-0000-000000000002","field_name":"campo","verdict":"humano"}]'
  ) <> 1 THEN
    RAISE EXCEPTION 'FALHOU RPC: veredito final não foi gravado';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.assignments
    WHERE document_id = '40000000-0000-0000-0000-000000000002'
      AND user_id = '10000000-0000-0000-0000-000000000006'
      AND type = 'arbitragem'
      AND status = 'concluido'
      AND completed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: veredito final não concluiu o assignment';
  END IF;

  UPDATE public.field_reviews
  SET arbitrator_id = NULL,
      blind_verdict = NULL,
      blind_decided_at = NULL,
      final_verdict = NULL,
      final_decided_at = NULL
  WHERE id = '43000000-0000-0000-0000-000000000002';

  SELECT public.assign_arbitration_cycles_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    ARRAY['43000000-0000-0000-0000-000000000002']::uuid[]
  ) INTO assigned;
  IF assigned <> 1 OR NOT EXISTS (
    SELECT 1
    FROM public.assignments
    WHERE document_id = '40000000-0000-0000-0000-000000000002'
      AND user_id = '10000000-0000-0000-0000-000000000006'
      AND type = 'arbitragem'
      AND status = 'pendente'
      AND completed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: nova arbitragem não reabriu assignment';
  END IF;

  IF public.assign_comparison_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000008'
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: codificador foi atribuído à própria comparação';
  END IF;

  IF NOT public.assign_comparison_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006'
  ) THEN
    RAISE EXCEPTION 'FALHOU RPC: resposta apenas histórica bloqueou comparação';
  END IF;

  IF public.assign_comparison_if_eligible(
    '20000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000002'
  ) OR (
    SELECT count(*)
    FROM public.assignments
    WHERE project_id = '20000000-0000-0000-0000-000000000001'
      AND document_id = '40000000-0000-0000-0000-000000000002'
      AND type = 'comparacao'
      AND status <> 'concluido'
  ) <> 1 THEN
    RAISE EXCEPTION 'FALHOU RPC: auto-sorteio criou segunda comparação ativa';
  END IF;

  RAISE NOTICE 'OK: RPCs validam estado, autoria vigente e auto-sorteio único';
END;
$$;

UPDATE public.field_reviews
SET arbitrator_id = NULL,
    blind_verdict = NULL,
    blind_decided_at = NULL,
    final_verdict = NULL,
    final_decided_at = NULL
WHERE id = '43000000-0000-0000-0000-000000000002';

UPDATE public.project_members
SET can_arbitrate = false,
    can_compare = false
WHERE project_id = '20000000-0000-0000-0000-000000000001'
  AND user_id IN (
    '10000000-0000-0000-0000-000000000002',
    '10000000-0000-0000-0000-000000000006',
    '10000000-0000-0000-0000-000000000008'
  );

-- ========== Contratos estruturais ==========
DO $$
DECLARE
  definition text;
  n integer;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conrelid = 'public.field_reviews'::regclass
    AND conname = 'field_reviews_pending_distinct_actors_check';
  IF definition NOT ILIKE '%final_verdict IS NOT NULL%'
     OR definition NOT ILIKE '%arbitrator_id <> self_reviewer_id%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: autoarbitragem pendente não é irrepresentável';
  END IF;

  SELECT count(*) INTO n
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname = 'assignments_one_active_comparison_per_document_key';
  IF n <> 0 THEN
    RAISE EXCEPTION
      'FALHOU contrato: auto-sorteio restringiu comparações manuais por índice';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conrelid = 'public.project_comments'::regclass
    AND conname = 'project_comments_source_field_review_id_key';
  IF definition IS NULL
     OR definition NOT ILIKE '%UNIQUE (source_field_review_id)%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: unicidade da revisão de origem ausente';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conrelid = 'public.project_comments'::regclass
    AND conname = 'project_comments_source_field_review_id_fkey';
  -- SET NULL restrito à coluna de origem: apagar a revisão desanexa a
  -- proveniência sem destruir o comentário nem a thread pendurada nele.
  IF definition IS NULL
     OR definition NOT ILIKE
       '%FOREIGN KEY (source_field_review_id, project_id, document_id, field_name) REFERENCES field_reviews(id, project_id, document_id, field_name) ON DELETE SET NULL (source_field_review_id)%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: proveniência não fixa projeto, documento e campo';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conrelid = 'public.project_comments'::regclass
    AND conname = 'project_comments_source_field_review_context_check';
  IF definition IS NULL
     OR definition NOT ILIKE '%source_field_review_id IS NULL%'
     OR definition NOT ILIKE '%document_id IS NOT NULL%'
     OR definition NOT ILIKE '%field_name IS NOT NULL%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: origem automática aceita contexto incompleto';
  END IF;

  SELECT count(*) INTO n
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'profiles'
    AND policyname = 'Users and teammates view profiles'
    AND qual LIKE '%auth_user_accessible_project_ids%';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FALHOU contrato: policy de profiles não deriva do acesso ao projeto';
  END IF;

  SELECT count(*) INTO n
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'profiles'
    AND policyname = 'Project members view teammate profiles';
  IF n <> 0 THEN
    RAISE EXCEPTION 'FALHOU contrato: policy residual de profiles permanece';
  END IF;

  SELECT count(*) INTO n
  FROM pg_policies
  WHERE schemaname = 'public'
    AND (
      -- Aceita também a forma em InitPlan, `( SELECT clerk_uid() AS ...)`,
      -- que rls_fk_cost_guards exige desde a #708.
      coalesce(qual, '') ~ 'project_members\.user_id = (\( SELECT )?clerk_uid\(\)'
      OR coalesce(with_check, '') ~ 'project_members\.user_id = (\( SELECT )?clerk_uid\(\)'
    );
  IF n <> 0 THEN
    RAISE EXCEPTION
      'FALHOU contrato: % policies ainda resolvem membership pelo id bruto', n;
  END IF;

  SELECT pg_get_functiondef(
    'public.auth_user_coordinator_project_ids()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%auth_user_project_memberships%'
     OR definition NOT ILIKE '%role = ''coordenador''%'
  THEN
    RAISE EXCEPTION 'FALHOU contrato: coordenação não deriva de auth_user_project_memberships';
  END IF;

  SELECT pg_get_functiondef(
    'public.auth_user_resolver_project_ids()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%auth_user_project_memberships%'
     OR definition NOT ILIKE '%can_resolve%'
  THEN
    RAISE EXCEPTION 'FALHOU contrato: resolver não deriva de auth_user_project_memberships';
  END IF;

  SELECT pg_get_functiondef(
    'public.lock_project_identity_changes()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%pg_advisory_xact_lock%'
     OR definition NOT ILIKE '%canonical-project-identity%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: gestão de identidade não usa o lock global';
  END IF;

  SELECT count(*) INTO n
  FROM pg_trigger
  WHERE tgrelid = 'public.project_members'::regclass
    AND tgname = 'lock_project_members_identity_changes_trigger'
    AND NOT tgisinternal
    AND (tgtype & 1) = 0
    AND (tgtype & 2) = 2
    AND (tgtype & 4) = 4;
  IF n <> 1 THEN
    RAISE EXCEPTION
      'FALHOU contrato: project_members não toma lock antes do statement';
  END IF;

  -- Cada efeito da remoção mora em exatamente um lugar. As pendências saíram da
  -- RPC para o trigger BEFORE DELETE na 20260725120000 (issue #177), de modo que
  -- também sejam liberadas por DELETE direto, e não só pela RPC.
  SELECT pg_get_functiondef(
    'public.remove_project_member(uuid)'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%delete from public.project_members%'
     OR definition ILIKE '%delete from public.assignments%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: remoção duplica o trigger ou não apaga a membership';
  END IF;

  -- O lado positivo do mesmo contrato: a liberação existe, está no trigger e
  -- alcança só o que é pendente — histórico iniciado/concluído sobrevive.
  SELECT pg_get_functiondef(
    'public.release_pending_assignments_on_member_delete()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%delete from public.assignments%'
     OR definition NOT ILIKE '%pendente%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: liberação de pendências não vive no trigger da membership';
  END IF;

  SELECT pg_get_functiondef(
    'public.assign_comparison_if_eligible(uuid,uuid,uuid)'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%lock table public.responses, public.assignments in row exclusive mode%'
     OR pg_catalog.strpos(definition, 'FROM public.project_members') = 0
     OR pg_catalog.strpos(definition, 'LOCK TABLE public.responses') = 0
     OR pg_catalog.strpos(definition, 'FROM public.project_members') >
        pg_catalog.strpos(definition, 'LOCK TABLE public.responses')
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: comparison não segue membership→tabelas→advisory';
  END IF;

  -- Caminho de produção da arbitragem: o app chama a função por ciclos
  -- diretamente (src/actions/field-reviews.ts), então as guardas de
  -- elegibilidade/autoria vivem — e são fixadas — aqui.
  SELECT pg_get_functiondef(
    'public.assign_arbitration_cycles_if_eligible(uuid,uuid,uuid,uuid[])'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%self_reviewer_id <> p_user_id%'
     OR definition NOT ILIKE '%can_arbitrate = true%'
     OR definition NOT ILIKE '%self_verdict = ''contesta_llm''%'
     OR definition NOT ILIKE '%final_verdict IS NULL%'
     OR definition NOT ILIKE '%lock_arbitration_assignment%'
     OR definition NOT ILIKE '%for update%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: RPC de arbitragem não revalida elegibilidade e autoria';
  END IF;

  SELECT pg_get_functiondef(
    'public.lock_arbitration_assignment(uuid,uuid,uuid)'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%pg_advisory_xact_lock%'
     OR definition NOT ILIKE '%arbitration-assignment:%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: arbitragem não usa advisory compartilhado';
  END IF;

  SELECT pg_get_functiondef(
    'public.assign_comparison_if_eligible(uuid,uuid,uuid)'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%respondent_id = p_user_id%'
     OR definition NOT ILIKE '%is_latest = true%'
     OR definition NOT ILIKE '%can_compare = true%'
     OR definition NOT ILIKE '%lock_comparison_document%'
     OR definition NOT ILIKE '%status IS DISTINCT FROM ''concluido''%'
     OR definition NOT ILIKE '%for update%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: RPC de comparação não revalida elegibilidade e autoria';
  END IF;

  SELECT pg_get_functiondef(
    'public.lock_comparison_document(uuid,uuid)'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%pg_advisory_xact_lock%'
     OR definition NOT ILIKE '%comparison:%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: comparison não usa advisory compartilhado';
  END IF;

  SELECT pg_get_functiondef(
    'public.enforce_comparison_assignment_actor()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%lock_comparison_document%'
     OR definition NOT ILIKE '%from public.responses%'
     OR definition NOT ILIKE '%respondent_type = ''humano''%'
     OR definition NOT ILIKE '%response.is_latest%'
     OR definition NOT ILIKE '%status IS NOT DISTINCT FROM ''concluido''%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: trigger de assignment não inspeciona response ativa sob a trava comum';
  END IF;

  SELECT pg_get_functiondef(
    'public.enforce_comparison_response_actor()'::regprocedure
  ) INTO definition;
  IF definition NOT ILIKE '%lock_comparison_document%'
     OR definition NOT ILIKE '%from public.assignments%'
     OR definition NOT ILIKE '%assignment.type = ''comparacao''%'
     OR definition NOT ILIKE '%status IS DISTINCT FROM ''concluido''%'
     OR definition NOT ILIKE '%new.respondent_type <> ''humano''%'
  THEN
    RAISE EXCEPTION
      'FALHOU contrato: trigger de response não inspeciona assignment ativa sob a trava comum';
  END IF;

  SELECT count(*) INTO n
  FROM pg_trigger
  WHERE NOT tgisinternal
    AND (
      (
        tgrelid = 'public.assignments'::regclass
        AND tgname = 'enforce_comparison_assignment_actor_trigger'
      )
      OR (
        tgrelid = 'public.responses'::regclass
        AND tgname = 'enforce_comparison_response_actor_trigger'
      )
    );
  IF n <> 2 THEN
    RAISE EXCEPTION
      'FALHOU contrato: comparison não verifica os dois lados';
  END IF;

  RAISE NOTICE 'OK: constraints, índices, functions e policy final conferidos';
END;
$$;

ROLLBACK;
