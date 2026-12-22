-- `status` e `completed_at` de uma atribuição não discordam (#656).
--
-- Os dois lados do CHECK `assignments_completed_at_matches_status`: concluída
-- sem data (a, b) e não concluída com data (c). (d) é o caminho da API, em que
-- o pesquisador escreve as duas colunas da própria atribuição. (e) são os
-- controles. A escrita que violava o par, em `replace_and_add_documents`, é
-- coberta em atomic_replace_rpcs.test.sql.
--
-- Roda numa transação e não deixa fixture no banco local.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('7f000000-0000-0000-0000-000000000001', 'completed-at-owner@example.test'),
  ('7f000000-0000-0000-0000-000000000002', 'completed-at-researcher@example.test');

INSERT INTO public.clerk_user_mapping (clerk_user_id, supabase_user_id, access_sync_version) VALUES
  ('completed-at-clerk', '7f000000-0000-0000-0000-000000000002', 1);

INSERT INTO public.projects (id, name, created_by) VALUES
  ('7f100000-0000-0000-0000-000000000001', 'conclusao coerente',
   '7f000000-0000-0000-0000-000000000001');

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('7f100000-0000-0000-0000-000000000001', '7f000000-0000-0000-0000-000000000002', 'pesquisador');

INSERT INTO public.documents (id, project_id, title, text) VALUES
  ('7f200000-0000-0000-0000-000000000001', '7f100000-0000-0000-0000-000000000001', 'D1', 'texto 1'),
  ('7f200000-0000-0000-0000-000000000002', '7f100000-0000-0000-0000-000000000001', 'D2', 'texto 2');

INSERT INTO public.assignments (id, project_id, document_id, user_id, status, type) VALUES
  ('7f300000-0000-0000-0000-000000000001', '7f100000-0000-0000-0000-000000000001',
   '7f200000-0000-0000-0000-000000000001', '7f000000-0000-0000-0000-000000000002',
   'pendente', 'codificacao');

-- (a) Concluir sem data.
DO $$
BEGIN
  UPDATE public.assignments SET status = 'concluido'
  WHERE id = '7f300000-0000-0000-0000-000000000001';
  RAISE EXCEPTION 'FALHOU: UPDATE concluiu a atribuicao sem data';
EXCEPTION
  WHEN check_violation THEN
    RAISE NOTICE 'OK: concluir sem data e recusado';
END;
$$;

-- (b) Nascer concluída sem data.
DO $$
BEGIN
  INSERT INTO public.assignments (project_id, document_id, user_id, status, type) VALUES
    ('7f100000-0000-0000-0000-000000000001', '7f200000-0000-0000-0000-000000000002',
     '7f000000-0000-0000-0000-000000000002', 'concluido', 'codificacao');
  RAISE EXCEPTION 'FALHOU: INSERT criou atribuicao concluida sem data';
EXCEPTION
  WHEN check_violation THEN
    RAISE NOTICE 'OK: nascer concluida sem data e recusado';
END;
$$;

UPDATE public.assignments SET status = 'concluido', completed_at = now()
WHERE id = '7f300000-0000-0000-0000-000000000001';

-- (c) Reabrir mantendo a data.
DO $$
BEGIN
  UPDATE public.assignments SET status = 'pendente'
  WHERE id = '7f300000-0000-0000-0000-000000000001';
  RAISE EXCEPTION 'FALHOU: atribuicao reaberta ficou com a data de conclusao';
EXCEPTION
  WHEN check_violation THEN
    RAISE NOTICE 'OK: reabrir mantendo a data e recusado';
END;
$$;

-- (d) O PATCH que a API aceita do pesquisador. O GRANT some no ROLLBACK.
GRANT SELECT, UPDATE ON public.assignments TO authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"completed-at-clerk","supabase_uid":"7f000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- Prova que a policy alcança a linha, e de quebra o controle de reabrir:
  -- sem isto, zero linhas atualizadas pareceria recusa.
  UPDATE public.assignments SET status = 'em_andamento', completed_at = NULL
  WHERE id = '7f300000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FALHOU: pesquisador nao alcanca a atribuicao, o caso (d) nao prova nada';
  END IF;

  BEGIN
    UPDATE public.assignments SET status = 'concluido'
    WHERE id = '7f300000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FALHOU: pesquisador concluiu pela API sem data';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'OK: pesquisador nao conclui pela API sem data';
  END;
END;
$$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '{}', true);

-- (e) Controle, e a constraint vale também para as linhas que já existiam.
DO $$
BEGIN
  UPDATE public.assignments SET status = 'concluido', completed_at = now()
  WHERE id = '7f300000-0000-0000-0000-000000000001';

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.assignments'::regclass
      AND conname = 'assignments_completed_at_matches_status'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'FALHOU: o CHECK nao esta validado';
  END IF;
  RAISE NOTICE 'OK: concluir com data funciona e o CHECK esta validado';
END;
$$;

ROLLBACK;
