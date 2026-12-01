-- Guardas de custo por linha da RLS e de índice de FK (issue #708, itens 1 a 3).
--
-- Como rodar após `npx supabase db reset`:
--   npm run test:db -- rls_fk_cost_guards
--
-- Três invariantes de catálogo, sem lista de tabelas: valem para toda policy e
-- toda FK de `public` que exista, então a próxima migration que reintroduzir o
-- padrão caro derruba o gate sem ninguém lembrar de incluí-la aqui. A regra
-- está em docs/DATABASE.md ("Custo de RLS e índices de FK").
--
--   1. Função sem argumento chamada numa policy (is_master(), clerk_uid(),
--      auth.uid(), auth.jwt()...) precisa estar em `(SELECT fn())`. Direto no
--      predicado, o Postgres a reavalia por linha; embrulhada, vira InitPlan e
--      roda uma vez por query. O deparse do catálogo escreve a forma boa como
--      `( SELECT fn() AS fn)`. `FROM fn()` dentro de subquery também é aceito:
--      é a função de conjunto como fonte de linhas, avaliada uma vez por
--      execução da subquery.
--   2. Policy não passa argumento a função dentro de subquery
--      (`IN (SELECT fn(<coluna da linha>))`, `FROM fn(...)`, `ARRAY(SELECT
--      fn(...))`): com coluna da linha como argumento, a subquery fica
--      correlacionada e o helper roda uma vez por linha varrida (~9x medido em
--      20260716155000). A forma certa é a tupla
--      `(project_id, col) IN (SELECT project_id, user_id FROM helper())`.
--   3. Toda FK de `public` tem índice cujo prefixo seja exatamente as colunas da
--      FK (em qualquer ordem), ou índice único cujas colunas estejam todas na FK
--      (a busca pela FK acha no máximo uma linha). Índice parcial ou inválido
--      não conta, nem coluna de INCLUDE; coluna de expressão só serve depois
--      do prefixo.
--
-- Exceções: nenhuma hoje. Uma exceção entra nas listas `excecoes_*` abaixo, com
-- a justificativa escrita ao lado.
--
-- Antes das invariantes reais, cada detector é provado contra um caso ruim
-- fabricado na transação (que sofre ROLLBACK no fim): um detector que nunca
-- acha nada passaria por vácuo.

BEGIN;

CREATE FUNCTION pg_temp.chamadas_por_linha(expr text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_agg(DISTINCT match[1]), '{}')
  FROM regexp_matches(
    regexp_replace(
      regexp_replace(
        coalesce(expr, ''),
        '\( SELECT (\w+\.)?\w+\(\) AS \w+\)', '', 'g'
      ),
      'FROM (\w+\.)?\w+\(\)', 'FROM', 'g'
    ),
    '((\w+\.)?\w+\(\))', 'g'
  ) AS match
$$;

CREATE FUNCTION pg_temp.tem_funcao_correlacionada(expr text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(expr, '') ~ '(IN \( SELECT|FROM|ARRAY\( SELECT) (\w+\.)?\w+\([^)]'
$$;

CREATE FUNCTION pg_temp.policies_por_linha()
RETURNS TABLE (tabela name, policy name, achado text)
LANGUAGE sql STABLE AS $$
  SELECT tablename, policyname, check_result.achado
  FROM pg_policies
  CROSS JOIN LATERAL (
    SELECT 'chamada fora de (SELECT ...): ' || string_agg(DISTINCT call, ', ')
    FROM unnest(
      pg_temp.chamadas_por_linha(qual) || pg_temp.chamadas_por_linha(with_check)
    ) AS call
    HAVING count(*) > 0
    UNION ALL
    SELECT 'função com argumento em subquery (correlacionada)'
    WHERE pg_temp.tem_funcao_correlacionada(qual)
       OR pg_temp.tem_funcao_correlacionada(with_check)
  ) AS check_result(achado)
  WHERE schemaname = 'public'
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
        AND idx.indpred IS NULL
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
CREATE POLICY guarda_correlacionada ON public.guarda_custo_filha
  FOR UPDATE USING (user_id IN (SELECT public.auth_user_member_identity_ids(project_id)));
CREATE POLICY guarda_from_correlacionada ON public.guarda_custo_filha
  FOR INSERT WITH CHECK (EXISTS (
    SELECT 1 FROM public.auth_user_member_identity_ids(project_id) AS ids(id)
    WHERE ids.id = user_id
  ));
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
     'guarda_correlacionada: função com argumento em subquery (correlacionada); '
     'guarda_from_correlacionada: função com argumento em subquery (correlacionada); '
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

  -- Índice parcial, ou com a coluna da FK só no INCLUDE, não cobre a FK; o
  -- completo cobre.
  CREATE INDEX ON public.guarda_custo_filha (pai_id) WHERE project_id IS NOT NULL;
  CREATE INDEX ON public.guarda_custo_filha (project_id) INCLUDE (pai_id);
  IF NOT EXISTS (
    SELECT 1 FROM pg_temp.fks_sem_indice()
    WHERE tabela = 'public.guarda_custo_filha'::regclass
  ) THEN
    RAISE EXCEPTION 'FALHOU detector de FK: aceitou índice parcial ou INCLUDE';
  END IF;
  CREATE INDEX ON public.guarda_custo_filha (pai_id, project_id);
  IF EXISTS (
    SELECT 1 FROM pg_temp.fks_sem_indice()
    WHERE tabela = 'public.guarda_custo_filha'::regclass
  ) THEN
    RAISE EXCEPTION 'FALHOU detector de FK: recusou índice com prefixo da FK';
  END IF;

  RAISE NOTICE 'OK detectores acham os casos fabricados e aceitam a forma certa';
END;
$$;

DROP TABLE public.guarda_custo_filha;
DROP TABLE public.guarda_custo_pai;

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
