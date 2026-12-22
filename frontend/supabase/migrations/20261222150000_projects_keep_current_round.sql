-- Projeto não fica sem rodada corrente (#687, #744).
--
-- `projects.current_round_id` é nullable, e com ele nulo todo INSERT que
-- carimba a rodada falha com 23502: `fill_current_round_id` (assignments,
-- assignment_batches, llm_runs, reviews) e `stamp_review_round`, que ainda
-- impede rearbitrar uma review que já existe. A recusa fica na origem, e por
-- isso esses gatilhos não precisam de guarda própria.
--
-- `SET NOT NULL` não serve: a rodada referencia o projeto, então
-- `create_initial_project_round` só consegue preencher a coluna depois do
-- INSERT. Mas esse INSERT já é coberto por aquele gatilho, e apagar a rodada
-- corrente já é recusado pela FK `projects_current_round_fk` (NO ACTION desde
-- 20260731120000). Resta o UPDATE que zera a coluna, aberto a qualquer
-- coordenador pela API, e é só ele que este gatilho recusa.
--
-- É gatilho próprio, e não mais um ramo de `enforce_projects_column_guard`,
-- porque aquele deixa passar quem não tem JWT (service role e scripts).

BEGIN;

LOCK TABLE public.projects IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  v_projects text;
BEGIN
  SELECT pg_catalog.string_agg(project.id::text, ', ' ORDER BY project.id)
  INTO v_projects
  FROM public.projects AS project
  WHERE project.current_round_id IS NULL;

  IF v_projects IS NOT NULL THEN
    RAISE EXCEPTION 'projetos sem rodada corrente, escolha a rodada de cada um antes de aplicar: %', v_projects;
  END IF;
END;
$$;

CREATE FUNCTION public.refuse_project_without_current_round()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'o projeto precisa de uma rodada corrente'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_project_without_current_round()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER projects_keep_current_round
BEFORE UPDATE OF current_round_id ON public.projects
FOR EACH ROW
WHEN (NEW.current_round_id IS NULL)
EXECUTE FUNCTION public.refuse_project_without_current_round();

COMMIT;
