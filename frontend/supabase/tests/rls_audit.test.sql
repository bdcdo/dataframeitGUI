-- Auditoria de catálogo da superfície de RLS e de execução (issue #134).
--
-- Como rodar após `npx supabase db reset`:
--   docker exec -i supabase_db_frontend psql -U postgres -d postgres \
--     -X -v ON_ERROR_STOP=1 < supabase/tests/rls_audit.test.sql
--
-- As invariantes de catálogo são estruturais: valem para qualquer tabela,
-- view ou função que exista, sem enumerar nomes. É isso que as torna um
-- detector — uma tabela nova sem RLS, ou uma função de trigger nova deixada
-- executável por cliente, derruba o gate sem ninguém precisar lembrar de
-- adicioná-la a uma lista. O preço é que elas ficam vermelhas quando alguém
-- introduz o gap, que é exatamente o comportamento desejado.

BEGIN;

-- ========== Invariantes de catálogo ==========

DO $$
DECLARE
  achado text;
BEGIN
  -- Toda tabela de `public` carrega dado de projeto e precisa de RLS. A ausência
  -- não é degradação parcial: sem RLS a tabela fica legível por qualquer sessão
  -- autenticada, independentemente das policies das tabelas vizinhas.
  SELECT relation.relname INTO achado
  FROM pg_class AS relation
  WHERE relation.relnamespace = 'public'::regnamespace
    AND relation.relkind = 'r'
    AND NOT relation.relrowsecurity
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: tabela public sem RLS: %', achado;
  END IF;

  -- RLS habilitada sem nenhuma policy nega tudo — o que é seguro, mas indica
  -- tabela exposta a papel de cliente por engano. O par com a invariante acima
  -- é o que fecha o deny-by-default: uma cobre "sem RLS", a outra "com RLS e
  -- sem regra".
  SELECT relation.relname INTO achado
  FROM pg_class AS relation
  WHERE relation.relnamespace = 'public'::regnamespace
    AND relation.relkind = 'r'
    AND NOT EXISTS (
      SELECT 1 FROM pg_policy AS policy WHERE policy.polrelid = relation.oid
    )
    AND (
      has_table_privilege(
        'anon', relation.oid,
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
      )
      OR has_table_privilege(
        'authenticated', relation.oid,
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
      )
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION
      'FALHOU contrato: tabela sem policy exposta a papel de cliente: %', achado;
  END IF;

  -- `USING (true)` / `WITH CHECK (true)` numa tabela de projeto anula a RLS sem
  -- desabilitá-la, o que é pior que não ter policy: o catálogo parece protegido.
  SELECT policy.tablename || '.' || policy.policyname INTO achado
  FROM pg_policies AS policy
  WHERE policy.schemaname = 'public'
    AND (
      btrim(lower(coalesce(policy.qual, '')), '() ') = 'true'
      OR btrim(lower(coalesce(policy.with_check, '')), '() ') = 'true'
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: policy literalmente permissiva: %', achado;
  END IF;

  -- View sem `security_invoker=true` no PG15 executa com os direitos do dono e
  -- ignora a RLS das tabelas de base — o furo que motivou a correção de
  -- lottery_doc_stats.
  SELECT relation.relname INTO achado
  FROM pg_class AS relation
  WHERE relation.relnamespace = 'public'::regnamespace
    AND relation.relkind = 'v'
    AND NOT (
      coalesce(relation.reloptions, ARRAY[]::text[])
      @> ARRAY['security_invoker=true']
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: view sem security_invoker: %', achado;
  END IF;

  -- SECURITY DEFINER sem `search_path` fixado deixa o chamador escolher em que
  -- schema os nomes não qualificados resolvem, com os privilégios do owner.
  SELECT procedure.oid::regprocedure::text INTO achado
  FROM pg_proc AS procedure
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND procedure.prosecdef
    AND NOT (
      coalesce(procedure.proconfig, ARRAY[]::text[])
      @> ARRAY['search_path=""']
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION
      'FALHOU contrato: SECURITY DEFINER sem search_path vazio: %', achado;
  END IF;

  RAISE NOTICE 'OK catálogo: RLS, deny-by-default, policies, views e definers';
END;
$$;

DO $$
DECLARE
  achado text;
BEGIN
  -- O PostgREST expõe como RPC toda função que o papel da requisição pode
  -- executar. Função de trigger chamada fora do trigger recebe NEW/OLD nulos e
  -- um TG_OP inexistente; com DEFINER, grava com os privilégios do owner.
  -- Toda função em `public` nasce com EXECUTE para PUBLIC, então o fechamento
  -- exige revogar de PUBLIC — revogar só dos papéis nomeados deixa a herança.
  SELECT procedure.oid::regprocedure::text INTO achado
  FROM pg_proc AS procedure
  JOIN pg_trigger AS trigger ON trigger.tgfoid = procedure.oid
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND NOT trigger.tgisinternal
    AND (
      has_function_privilege('anon', procedure.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', procedure.oid, 'EXECUTE')
      OR has_function_privilege('service_role', procedure.oid, 'EXECUTE')
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION
      'FALHOU contrato: função de trigger executável por cliente: %', achado;
  END IF;

  -- As duas RPCs de domínio são chamadas só pelo client de sessão. O par de
  -- asserções é deliberado: exigir que `authenticated` TENHA execute impede que
  -- alguém "conserte" a primeira metade revogando de todo mundo e quebrando o
  -- caminho de produção.
  IF has_function_privilege(
       'anon',
       'public.replace_and_add_documents(uuid,uuid[],boolean,jsonb,jsonb)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'service_role',
       'public.replace_and_add_documents(uuid,uuid[],boolean,jsonb,jsonb)',
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'authenticated',
       'public.replace_and_add_documents(uuid,uuid[],boolean,jsonb,jsonb)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'FALHOU contrato: grants de replace_and_add_documents';
  END IF;

  IF to_regprocedure(
       'public.apply_lottery_assignments(uuid,text,uuid,jsonb,boolean)'
     ) IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: overload legada de apply_lottery_assignments ainda existe';
  END IF;

  IF has_function_privilege(
       'anon',
       'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'service_role',
       'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)',
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'authenticated',
       'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'FALHOU contrato: grants de apply_lottery_assignments';
  END IF;

  -- O app não lê o banco como `anon`, e a chave publicável é pública: nenhuma
  -- tabela, view ou função de `public` fica ao alcance dele (20261226210000).
  --
  -- Limitação conhecida: a pilha local só mostra o que as migrations fazem.
  -- Privilégio dado direto em produção não aparece aqui: a asserção pega
  -- regressão de migration e não substitui auditar o catálogo de lá.
  SELECT relation.oid::regclass::text INTO achado
  FROM pg_class AS relation
  WHERE relation.relnamespace = 'public'::regnamespace
    AND relation.relkind IN ('r', 'v', 'm', 'p')
    AND has_table_privilege(
      'anon', relation.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'
    )
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: anon tem privilégio em relação de public: %', achado;
  END IF;

  SELECT procedure.oid::regprocedure::text INTO achado
  FROM pg_proc AS procedure
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND has_function_privilege('anon', procedure.oid, 'EXECUTE')
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: função de public executável por anon: %', achado;
  END IF;

  -- Nenhum dos dois passa pela RLS: TRUNCATE esvazia a tabela, e MAINTAIN (do
  -- Postgres 17 em diante) deixa travá-la com LOCK TABLE.
  SELECT relation.oid::regclass::text INTO achado
  FROM pg_class AS relation
  WHERE relation.relnamespace = 'public'::regnamespace
    AND relation.relkind IN ('r', 'v', 'm', 'p')
    AND has_table_privilege('authenticated', relation.oid, 'TRUNCATE,MAINTAIN')
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: authenticated tem TRUNCATE ou MAINTAIN: %', achado;
  END IF;

  -- O Postgres não registra o que o corpo de uma função usa: remover tabela ou
  -- função deixa a chamadora de pé, e ela só falha quando roda. Não alcança nome
  -- sem `public.`, SQL dinâmico nem overload removida cujo nome continua. Um
  -- `public.x` dentro de texto ou de comentário de bloco conta como uso.
  SELECT procedure.oid::regprocedure::text || ' -> public.' || ref.name[1] INTO achado
  FROM pg_proc AS procedure
  CROSS JOIN LATERAL regexp_matches(
    regexp_replace(procedure.prosrc, '--[^\n]*', '', 'g'),
    '\mpublic\.([a-z_][a-z0-9_]*)', 'g'
  ) AS ref(name)
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT 1 FROM pg_proc
                    WHERE pronamespace = 'public'::regnamespace AND proname = ref.name[1])
    AND NOT EXISTS (SELECT 1 FROM pg_class
                    WHERE relnamespace = 'public'::regnamespace AND relname = ref.name[1])
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: função usa nome que não existe: %', achado;
  END IF;

  -- O PostgREST 14 repete sem limite a transação que falha com 40001. Recusa que
  -- só muda quando alguém recarrega a página usa P0R02 (20261226200000); recriar
  -- a função a partir de uma migration antiga traria o laço de volta.
  SELECT procedure.oid::regprocedure::text INTO achado
  FROM pg_proc AS procedure
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND regexp_replace(procedure.prosrc, '--[^\n]*', '', 'g') ~* '40001|serialization_failure'
  ORDER BY 1
  LIMIT 1;
  IF achado IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: função usa 40001: %', achado;
  END IF;

  -- RPC alcançável sem call site é superfície sem contrapartida.
  IF to_regprocedure('public.remove_answer_key(uuid,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'FALHOU contrato: RPC órfã remove_answer_key ainda existe';
  END IF;

  RAISE NOTICE 'OK superfície: funções de trigger fechadas e RPCs explícitas';
END;
$$;

ROLLBACK;
