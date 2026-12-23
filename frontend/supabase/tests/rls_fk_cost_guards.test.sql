-- Guardas de custo por linha da RLS e de índice de FK (issue #708, itens 1 a 3).
--
-- Como rodar após `npx supabase db reset`:
--   npm run test:db -- rls_fk_cost_guards
--
-- Três invariantes de catálogo, sem lista de tabelas: valem para toda policy e
-- toda FK de `public` que exista, então a próxima migration que reintroduzir o
-- padrão caro derruba o gate sem ninguém lembrar de incluí-la aqui. O porquê
-- de cada regra está em docs/DATABASE.md ("Custo de RLS e índices de FK").
--
--   1. Função sem argumento chamada numa policy (is_master(), clerk_uid(),
--      auth.uid()...) só em `(SELECT fn())`, que o catálogo escreve
--      `( SELECT fn() AS fn)`. `FROM fn()` dentro de subquery também passa: é a
--      função de conjunto como fonte de linhas.
--   2. Helper do app (função de `public` ou `auth`) não recebe argumento numa
--      policy: o argumento é coluna da linha, e a chamada roda por linha, solta
--      ou dentro de subquery correlacionada (`IN (SELECT fn(project_id))`).
--   3. Toda FK de `public` tem índice válido cujas primeiras colunas-chave sejam
--      as da FK (em qualquer ordem), ou índice único com todas as colunas na FK.
--      Parcial só conta com filtro `<coluna da FK> IS NOT NULL`; coluna de
--      INCLUDE não conta.
--
-- Exceções: nenhuma hoje. Uma exceção entra nas listas `excecoes_*` abaixo, com
-- a justificativa escrita ao lado.
--
-- Antes das invariantes reais, cada detector é provado contra um caso ruim
-- fabricado na transação (que sofre ROLLBACK no fim): um detector que nunca
-- acha nada passaria por vácuo.

BEGIN;

-- Um achado por policy e regra; `expr` junta qual e with_check.
CREATE FUNCTION pg_temp.policies_por_linha()
RETURNS TABLE (tabela name, policy name, achado text)
LANGUAGE sql STABLE AS $$
  WITH policy AS (
    SELECT tablename, policyname, concat_ws(' ', qual, with_check) AS expr
    FROM pg_policies
    WHERE schemaname = 'public'
  )
  SELECT policy.tablename, policy.policyname, finding.achado
  FROM policy
  CROSS JOIN LATERAL (
    -- Regra 1: tirando `( SELECT fn() AS fn)` e `FROM fn()`, não sobra fn().
    SELECT 'chamada fora de (SELECT ...): ' || string_agg(DISTINCT call[1], ', ')
    FROM regexp_matches(
      regexp_replace(
        policy.expr,
        '\( SELECT (\w+\.)?\w+\(\) AS \w+\)|FROM (\w+\.)?\w+\(\)', '', 'g'
      ),
      '((\w+\.)?\w+\(\))', 'g'
    ) AS call
    HAVING count(*) > 0
    UNION ALL
    -- Regra 2: helper do app (schema public ou auth) recebendo argumento.
    SELECT 'helper com argumento, avaliado por linha: '
           || string_agg(DISTINCT call[1], ', ')
    FROM regexp_matches(policy.expr, '(\w+)\([^)]', 'g') AS call
    WHERE EXISTS (
      SELECT 1 FROM pg_proc
      WHERE pg_proc.proname = call[1]
        AND pg_proc.pronamespace IN ('public'::regnamespace, 'auth'::regnamespace)
    )
    HAVING count(*) > 0
  ) AS finding(achado)
$$;

CREATE FUNCTION pg_temp.fks_sem_indice()
RETURNS TABLE (tabela regclass, fk name, colunas text)
LANGUAGE sql STABLE AS $$
  SELECT fk.conrelid::regclass, fk.conname,
         (SELECT string_agg(attribute.attname, ', ' ORDER BY key.ord)
          FROM unnest(fk.conkey) WITH ORDINALITY AS key(attnum, ord)
          JOIN pg_attribute AS attribute
            ON attribute.attrelid = fk.conrelid
           AND attribute.attnum = key.attnum)
  FROM pg_constraint AS fk
  WHERE fk.contype = 'f'
    AND fk.connamespace = 'public'::regnamespace
    AND NOT EXISTS (
      SELECT 1
      FROM pg_index AS idx
      WHERE idx.indrelid = fk.conrelid
        AND idx.indisvalid
        -- Parcial só vale se o filtro for `<coluna da FK> IS NOT NULL`
        -- (em conjunção): a busca da FK por igualdade já implica isso.
        AND NOT EXISTS (
          SELECT 1
          FROM regexp_split_to_table(
            coalesce(pg_get_expr(idx.indpred, idx.indrelid), ''), ' AND '
          ) AS conjunct
          WHERE conjunct <> ''
            AND NOT EXISTS (
              SELECT 1
              FROM unnest(fk.conkey) AS key(attnum)
              JOIN pg_attribute AS attribute
                ON attribute.attrelid = fk.conrelid
               AND attribute.attnum = key.attnum
              WHERE conjunct ~ ('^\(*' || attribute.attname || ' IS NOT NULL\)*$')
            )
        )
        AND (
          (
            -- Só colunas-chave (INCLUDE não serve à busca); coluna de
            -- expressão aparece como 0 em indkey e não casa com a FK.
            idx.indnkeyatts >= cardinality(fk.conkey)
            AND (idx.indkey::int2[])[0:cardinality(fk.conkey) - 1] @> fk.conkey
            AND (idx.indkey::int2[])[0:cardinality(fk.conkey) - 1] <@ fk.conkey
          )
          OR (
            idx.indisunique
            AND (idx.indkey::int2[])[0:idx.indnkeyatts - 1] <@ fk.conkey
          )
        )
    )
$$;

-- ========== Prova dos detectores (casos ruins fabricados) ==========

CREATE TABLE public.guarda_custo_pai (id uuid PRIMARY KEY);
CREATE TABLE public.guarda_custo_filha (
  id uuid PRIMARY KEY,
  project_id uuid,
  user_id uuid,
  pai_id uuid REFERENCES public.guarda_custo_pai (id) ON DELETE CASCADE
);
ALTER TABLE public.guarda_custo_filha ENABLE ROW LEVEL SECURITY;
CREATE POLICY guarda_por_linha ON public.guarda_custo_filha
  FOR SELECT USING (user_id = public.clerk_uid() OR public.is_master());
CREATE FUNCTION public.guarda_custo_ids(p_project_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$ SELECT p_project_id $$;
CREATE POLICY guarda_correlacionada ON public.guarda_custo_filha
  FOR UPDATE USING (user_id IN (SELECT public.guarda_custo_ids(project_id)));
CREATE POLICY guarda_from_correlacionada ON public.guarda_custo_filha
  FOR INSERT WITH CHECK (EXISTS (
    SELECT 1 FROM public.guarda_custo_ids(project_id) AS ids(id)
    WHERE ids.id = user_id
  ));
CREATE FUNCTION public.guarda_custo_acessa(p_project_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT p_project_id IS NOT NULL $$;
CREATE POLICY guarda_direta ON public.guarda_custo_filha
  FOR ALL USING (public.guarda_custo_acessa(project_id));
CREATE POLICY guarda_boa ON public.guarda_custo_filha
  FOR DELETE USING (
    (project_id, user_id) IN (
      SELECT membership.project_id, membership.user_id
      FROM public.auth_user_project_memberships() AS membership
    )
    OR (SELECT public.is_master())
  );

DO $$
DECLARE
  achados text;
BEGIN
  SELECT string_agg(policy || ': ' || achado, '; ' ORDER BY policy) INTO achados
  FROM pg_temp.policies_por_linha()
  WHERE tabela = 'guarda_custo_filha';
  IF achados IS DISTINCT FROM
     'guarda_correlacionada: helper com argumento, avaliado por linha: guarda_custo_ids; '
     'guarda_direta: helper com argumento, avaliado por linha: guarda_custo_acessa; '
     'guarda_from_correlacionada: helper com argumento, avaliado por linha: guarda_custo_ids; '
     'guarda_por_linha: chamada fora de (SELECT ...): clerk_uid(), is_master()'
  THEN
    RAISE EXCEPTION 'FALHOU detector de policy: achou %', coalesce(achados, 'nada');
  END IF;

  SELECT string_agg(fk || ' (' || colunas || ')', '; ') INTO achados
  FROM pg_temp.fks_sem_indice()
  WHERE tabela = 'public.guarda_custo_filha'::regclass;
  IF achados IS DISTINCT FROM 'guarda_custo_filha_pai_id_fkey (pai_id)' THEN
    RAISE EXCEPTION 'FALHOU detector de FK: achou %', coalesce(achados, 'nada');
  END IF;

  -- Índice parcial com outro filtro, ou com a coluna da FK só no INCLUDE, não
  -- cobre a FK; o que começa pela FK, mesmo parcial em `pai_id IS NOT NULL`,
  -- cobre.
  CREATE INDEX ON public.guarda_custo_filha (pai_id) WHERE project_id IS NOT NULL;
  CREATE INDEX ON public.guarda_custo_filha (project_id) INCLUDE (pai_id);
  IF NOT EXISTS (
    SELECT 1 FROM pg_temp.fks_sem_indice()
    WHERE tabela = 'public.guarda_custo_filha'::regclass
  ) THEN
    RAISE EXCEPTION 'FALHOU detector de FK: aceitou índice parcial ou INCLUDE';
  END IF;
  CREATE INDEX ON public.guarda_custo_filha (pai_id, project_id) WHERE pai_id IS NOT NULL;
  IF EXISTS (
    SELECT 1 FROM pg_temp.fks_sem_indice()
    WHERE tabela = 'public.guarda_custo_filha'::regclass
  ) THEN
    RAISE EXCEPTION 'FALHOU detector de FK: recusou índice com prefixo da FK';  -- (parcial em IS NOT NULL)
  END IF;

  RAISE NOTICE 'OK detectores acham os casos fabricados e aceitam a forma certa';
END;
$$;

DROP TABLE public.guarda_custo_filha;
DROP TABLE public.guarda_custo_pai;
DROP FUNCTION public.guarda_custo_acessa(uuid);
DROP FUNCTION public.guarda_custo_ids(uuid);

-- ========== Invariantes do schema real ==========
-- Num bloco só, para que o vermelho liste de uma vez tudo o que falta.

DO $$
DECLARE
  -- Exceções, cada uma com a justificativa ao lado. Vazias hoje.
  excecoes_policy text[] := ARRAY[]::text[];  -- 'tabela.policy'
  excecoes_fk text[] := ARRAY[]::text[];      -- nome da FK
  policies text;
  fks text;
BEGIN
  SELECT string_agg(format('%s / %s: %s', tabela, policy, achado), E'\n  '
                    ORDER BY tabela, policy)
  INTO policies
  FROM pg_temp.policies_por_linha()
  WHERE NOT (tabela || '.' || policy) = ANY (excecoes_policy);

  SELECT string_agg(format('%s.%s (%s)', tabela, fk, colunas), E'\n  '
                    ORDER BY tabela::text, fk)
  INTO fks
  FROM pg_temp.fks_sem_indice()
  WHERE NOT fk = ANY (excecoes_fk);

  IF policies IS NOT NULL OR fks IS NOT NULL THEN
    RAISE EXCEPTION E'FALHOU contrato de custo (regra em docs/DATABASE.md)\n'
      'policy com custo por linha:\n  %\nFK de public sem índice que a cubra:\n  %',
      coalesce(policies, '(nenhuma)'), coalesce(fks, '(nenhuma)');
  END IF;
  RAISE NOTICE 'OK nenhuma policy de public avalia função por linha';
  RAISE NOTICE 'OK toda FK de public tem índice que a cobre';
END;
$$;

ROLLBACK;
