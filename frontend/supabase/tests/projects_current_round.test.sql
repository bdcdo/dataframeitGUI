-- Projeto sem rodada corrente é inconstruível (#687, #744).
--
-- Os três caminhos que levariam a `projects.current_round_id` nulo: nascer sem
-- rodada (a), zerar a coluna (b, c) e apagar a rodada corrente (d). (e) são os
-- controles: trocar de rodada, editar outra coluna e excluir o projeto seguem
-- funcionando.
--
-- Roda numa transação e não deixa fixture no banco local.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('7e000000-0000-0000-0000-000000000001', 'current-round-owner@example.test'),
  ('7e000000-0000-0000-0000-000000000002', 'current-round-coordinator@example.test');

INSERT INTO public.clerk_user_mapping (clerk_user_id, supabase_user_id, access_sync_version) VALUES
  ('7e000000-0000-0000-0000-000000000002', '7e000000-0000-0000-0000-000000000002', 1);

INSERT INTO public.projects (id, name, created_by) VALUES
  ('7e100000-0000-0000-0000-000000000001', 'rodada corrente',
   '7e000000-0000-0000-0000-000000000001');

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('7e100000-0000-0000-0000-000000000001', '7e000000-0000-0000-0000-000000000002', 'coordenador');

-- (a) INSERT sem rodada: o gatilho de criação preenche na mesma transação.
DO $$
BEGIN
  IF (SELECT current_round_id FROM public.projects
      WHERE id = '7e100000-0000-0000-0000-000000000001') IS NULL THEN
    RAISE EXCEPTION 'FALHOU: projeto nasceu sem rodada corrente';
  END IF;
  RAISE NOTICE 'OK: projeto nasce com rodada corrente';
END;
$$;

-- (b) Sem JWT (service role, script): `enforce_projects_column_guard` deixa
-- passar, e é este gatilho que recusa.
DO $$
BEGIN
  UPDATE public.projects SET current_round_id = NULL
  WHERE id = '7e100000-0000-0000-0000-000000000001';
  RAISE EXCEPTION 'FALHOU: UPDATE sem JWT deixou o projeto sem rodada corrente';
EXCEPTION
  WHEN check_violation THEN
    RAISE NOTICE 'OK: UPDATE sem JWT nao zera a rodada corrente';
END;
$$;

-- (c) O PATCH que a API aceita de um coordenador. O GRANT some no ROLLBACK.
GRANT SELECT, UPDATE ON public.projects TO authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"7e000000-0000-0000-0000-000000000002","supabase_uid":"7e000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- Prova que a policy alcança a linha: sem isto, zero linhas atualizadas
  -- pareceria recusa.
  UPDATE public.projects SET description = 'editado pelo coordenador'
  WHERE id = '7e100000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FALHOU: coordenador nao alcanca o projeto, o caso (c) nao prova nada';
  END IF;

  BEGIN
    UPDATE public.projects SET current_round_id = NULL
    WHERE id = '7e100000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FALHOU: coordenador deixou o projeto sem rodada corrente';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'OK: coordenador nao zera a rodada corrente';
  END;
END;
$$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '{}', true);

-- (d) Apagar a rodada corrente é recusado pela FK.
DO $$
BEGIN
  DELETE FROM public.rounds
  WHERE id = (SELECT current_round_id FROM public.projects
              WHERE id = '7e100000-0000-0000-0000-000000000001');
  RAISE EXCEPTION 'FALHOU: a rodada corrente foi apagada';
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE NOTICE 'OK: rodada corrente nao pode ser apagada';
END;
$$;

-- (e) Controles.
INSERT INTO public.rounds (id, project_id, label) VALUES
  ('7e200000-0000-0000-0000-000000000002', '7e100000-0000-0000-0000-000000000001', 'Rodada 2');

UPDATE public.projects SET current_round_id = '7e200000-0000-0000-0000-000000000002'
WHERE id = '7e100000-0000-0000-0000-000000000001';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.projects
    WHERE id = '7e100000-0000-0000-0000-000000000001'
      AND current_round_id = '7e200000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU: trocar de rodada deixou de funcionar';
  END IF;

  DELETE FROM public.projects WHERE id = '7e100000-0000-0000-0000-000000000001';
  IF EXISTS (SELECT 1 FROM public.rounds WHERE project_id = '7e100000-0000-0000-0000-000000000001') THEN
    RAISE EXCEPTION 'FALHOU: excluir o projeto deixou rodadas';
  END IF;
  RAISE NOTICE 'OK: trocar de rodada e excluir o projeto seguem funcionando';
END;
$$;

ROLLBACK;
