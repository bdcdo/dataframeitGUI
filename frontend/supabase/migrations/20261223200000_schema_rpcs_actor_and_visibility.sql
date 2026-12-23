-- Autoria e visibilidade explícitas nas RPCs de schema (#504).
--
-- 1. `schema_revision_gate`, porta comum das RPCs que escrevem schema ou
--    resolvem sugestão, confere por conta própria se a sessão alcança o projeto,
--    e só o papel `service_role` dispensa a identidade do usuário.
-- 2. `resolve_schema_suggestion` recusa autor diferente do usuário da sessão,
--    como `commit_project_schema` já faz.
-- 3. `schema_suggestions.resolved_by` só muda, numa sessão de usuário, para o
--    próprio usuário, seja qual for o caminho da escrita.
--
-- Assinaturas, privilégios e linhas existentes não mudam.
--
-- Reverter: recriar `schema_revision_gate` e `resolve_schema_suggestion` com o
-- corpo de 20260715180000 e
--   DROP TRIGGER enforce_schema_suggestion_resolver_trigger
--     ON public.schema_suggestions;
--   DROP FUNCTION public.enforce_schema_suggestion_resolver();

BEGIN;

SET LOCAL lock_timeout = '10s';

-- Devolve 'ok' com o estado travado, ou o estado terminal ('not_found',
-- 'forbidden', 'conflict') que o chamador repassa. O `FOR UPDATE` vale para a
-- transação inteira: é ele que serializa o chamador contra escrita concorrente.
CREATE OR REPLACE FUNCTION public.schema_revision_gate(
  p_project_id uuid,
  p_expected_revision bigint
) RETURNS TABLE(
  status text,
  schema_revision bigint,
  pydantic_fields jsonb,
  schema_version_major int,
  schema_version_minor int,
  schema_version_patch int
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  -- Papel efetivo da requisição. `current_user` não serve: dentro de uma função
  -- SECURITY DEFINER ele é o dono da função.
  v_is_service boolean :=
    COALESCE(pg_catalog.current_setting('role', true), '') = 'service_role';
  v_is_master boolean := public.is_master();
  v_revision bigint;
  v_fields jsonb;
  v_major int;
  v_minor int;
  v_patch int;
BEGIN
  IF p_expected_revision IS NULL
     OR p_expected_revision < 0 THEN
    RAISE EXCEPTION 'Schema revisions must be non-negative'
      USING ERRCODE = '22023';
  END IF;

  -- Projeto fora do alcance da sessão responde igual a projeto inexistente. A
  -- regra é a da policy de SELECT de `projects`, escrita aqui para valer também
  -- quando a RLS não se aplica ao chamador. Sessão sem identidade resolvida não
  -- alcança projeto nenhum e para aqui.
  IF NOT EXISTS (
    SELECT 1
    FROM public.projects AS p
    WHERE p.id = p_project_id
  ) OR NOT (
    v_is_service
    OR v_is_master
    OR EXISTS (
      SELECT 1
      FROM public.auth_user_accessible_project_ids() AS accessible(id)
      WHERE accessible.id = p_project_id
    )
  ) THEN
    RETURN QUERY
      SELECT 'not_found', NULL::bigint, NULL::jsonb,
             NULL::int, NULL::int, NULL::int;
    RETURN;
  END IF;

  -- Um membro pesquisador enxerga o projeto, mas não escreve o schema.
  IF NOT (
    v_is_service
    OR v_is_master
    OR EXISTS (
      SELECT 1
      FROM public.auth_user_coordinator_or_creator_project_ids() AS allowed(id)
      WHERE allowed.id = p_project_id
    )
  ) THEN
    RETURN QUERY
      SELECT 'forbidden', NULL::bigint, NULL::jsonb,
             NULL::int, NULL::int, NULL::int;
    RETURN;
  END IF;

  SELECT p.schema_revision,
         p.pydantic_fields,
         p.schema_version_major,
         p.schema_version_minor,
         p.schema_version_patch
  INTO v_revision, v_fields, v_major, v_minor, v_patch
  FROM public.projects AS p
  WHERE p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
      SELECT 'forbidden', NULL::bigint, NULL::jsonb,
             NULL::int, NULL::int, NULL::int;
    RETURN;
  END IF;

  IF v_revision <> p_expected_revision THEN
    RETURN QUERY
      SELECT 'conflict', v_revision, v_fields, v_major, v_minor, v_patch;
    RETURN;
  END IF;

  RETURN QUERY
    SELECT 'ok', v_revision, v_fields, v_major, v_minor, v_patch;
END;
$$;

REVOKE ALL ON FUNCTION public.schema_revision_gate(
  uuid, bigint
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.schema_revision_gate(
  uuid, bigint
) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_schema_suggestion(
  p_suggestion_id uuid,
  p_project_id uuid,
  p_expected_revision bigint,
  p_resolved_by uuid
) RETURNS TABLE(
  status text,
  schema_revision bigint,
  pydantic_fields jsonb,
  schema_version_major int,
  schema_version_minor int,
  schema_version_patch int
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_status text;
  v_revision bigint;
  v_fields jsonb;
  v_major int;
  v_minor int;
  v_patch int;
  v_suggestion_id uuid;
BEGIN
  -- Antes do gate, como em `commit_project_schema`: quem resolve assina com a
  -- própria identidade.
  v_uid := public.clerk_uid();
  IF v_uid IS NOT NULL AND p_resolved_by IS DISTINCT FROM v_uid THEN
    RETURN QUERY
      SELECT 'forbidden', NULL::bigint, NULL::jsonb,
             NULL::int, NULL::int, NULL::int;
    RETURN;
  END IF;

  SELECT g.status,
         g.schema_revision,
         g.pydantic_fields,
         g.schema_version_major,
         g.schema_version_minor,
         g.schema_version_patch
  INTO v_status, v_revision, v_fields, v_major, v_minor, v_patch
  FROM public.schema_revision_gate(p_project_id, p_expected_revision) AS g;

  IF v_status <> 'ok' THEN
    RETURN QUERY
      SELECT v_status, v_revision, v_fields, v_major, v_minor, v_patch;
    RETURN;
  END IF;

  UPDATE public.schema_suggestions AS suggestion
  SET status = 'approved',
      resolved_by = p_resolved_by,
      resolved_at = now()
  WHERE suggestion.id = p_suggestion_id
    AND suggestion.project_id = p_project_id
    AND suggestion.status = 'pending'
  RETURNING suggestion.id INTO v_suggestion_id;

  IF v_suggestion_id IS NULL THEN
    RAISE EXCEPTION 'Suggestion is missing, belongs to another project, or is not pending'
      USING ERRCODE = 'P0001';
  END IF;

  -- 'saved' e não 'ok': o chamador é o mesmo `mapCommitResult` das demais, e o
  -- schema resultante é exatamente o que o gate travou.
  RETURN QUERY
    SELECT 'saved', v_revision, v_fields, v_major, v_minor, v_patch;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_schema_suggestion(
  uuid, uuid, bigint, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_schema_suggestion(
  uuid, uuid, bigint, uuid
) TO authenticated, service_role;

-- Cobre as RPCs e o UPDATE direto da rejeição. Sessão sem usuário resolvido
-- (service key, manutenção) passa: a do cliente já é barrada pela policy de
-- UPDATE da tabela.
CREATE FUNCTION public.enforce_schema_suggestion_resolver()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := public.clerk_uid();
BEGIN
  IF v_uid IS NOT NULL
     AND COALESCE(pg_catalog.current_setting('role', true), '') <> 'service_role'
     AND NEW.resolved_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'resolved_by must be the authenticated user'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_schema_suggestion_resolver()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER enforce_schema_suggestion_resolver_trigger
  BEFORE UPDATE ON public.schema_suggestions
  FOR EACH ROW
  WHEN (NEW.resolved_by IS DISTINCT FROM OLD.resolved_by)
  EXECUTE FUNCTION public.enforce_schema_suggestion_resolver();

COMMIT;
