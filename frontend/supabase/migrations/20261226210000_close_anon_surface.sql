-- Fecha o que o papel `anon` ainda alcançava em `public`.
--
-- O app nunca lê o banco sem sessão: `createSupabaseServer` manda o JWT do Clerk,
-- que traz role=authenticated. A chave publicável, porém, é pública, e com ela
-- qualquer pessoa fala com o PostgREST como `anon`. A RLS já devolvia zero linhas;
-- isto tira a dependência de ela ser a única barreira.

-- 1. Sete funções SECURITY DEFINER que a RLS usa (advisor
--    anon_security_definer_function_executable) e a que valida o schema.
--    `authenticated` precisa de EXECUTE: as policies as avaliam como quem consulta.
REVOKE ALL ON FUNCTION
  public.auth_user_accessible_project_ids(),
  public.auth_user_coordinator_or_creator_project_ids(),
  public.auth_user_coordinator_project_ids(),
  public.auth_user_project_ids(),
  public.auth_user_resolver_project_ids(),
  public.clerk_uid(),
  public.is_master(),
  public.pydantic_fields_shape_valid(JSONB)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.auth_user_accessible_project_ids(),
  public.auth_user_coordinator_or_creator_project_ids(),
  public.auth_user_coordinator_project_ids(),
  public.auth_user_project_ids(),
  public.auth_user_resolver_project_ids(),
  public.clerk_uid(),
  public.is_master(),
  public.pydantic_fields_shape_valid(JSONB)
TO authenticated, service_role;

-- 2. Tabelas e views: `anon` sem privilégio nenhum. `authenticated` perde só o que
--    a RLS não filtra e o app não usa: TRUNCATE ignora policies.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM authenticated;

-- MAINTAIN existe a partir do Postgres 17, o de producao; a pilha local usa o 15.
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::INTEGER >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON ALL TABLES IN SCHEMA public FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE MAINTAIN ON TABLES FROM authenticated';
  END IF;
END $$;

-- 3. O que nascer daqui em diante. O EXECUTE de PUBLIC em função nova é default do
--    Postgres e não se revoga por schema: cada migration revoga, e a suíte
--    `rls_audit` reprova quem esquecer.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM authenticated;

-- 4. record_value_equivalences: com reviewer_id nulo, `= clerk_uid()` dava NULL e o
--    NOT (...) da guarda não barrava. Um membro gravaria equivalência sem autor.
--    Parte da definição viva, e só a comparação muda.
DO $$
DECLARE
  v_definition TEXT := pg_catalog.pg_get_functiondef('public.record_value_equivalences(jsonb)'::REGPROCEDURE);
  v_old CONSTANT TEXT := '(row->>''reviewer_id'')::UUID = public.clerk_uid()';
BEGIN
  IF pg_catalog.strpos(v_definition, v_old) = 0 THEN
    RAISE EXCEPTION 'definicao inesperada de record_value_equivalences';
  END IF;
  EXECUTE pg_catalog.replace(v_definition, v_old,
    '(row->>''reviewer_id'')::UUID IS NOT DISTINCT FROM public.clerk_uid()');
END $$;
