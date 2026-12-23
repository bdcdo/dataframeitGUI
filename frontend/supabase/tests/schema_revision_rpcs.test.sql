-- Regressão da revisão monotônica e das RPCs atômicas de schema.
--
-- Como rodar depois de `npx supabase start` e `npx supabase db reset`:
--   npm run test:db -- schema_revision_rpcs
--
-- O teste inteiro roda em BEGIN ... ROLLBACK. Os GRANTs compensam o ambiente
-- local e também são revertidos.

BEGIN;

-- ----- Fixtures -----
INSERT INTO auth.users (id, email) VALUES
  ('81000000-0000-0000-0000-000000000001', 'schema-coordinator@example.test'),
  ('81000000-0000-0000-0000-000000000002', 'schema-researcher@example.test'),
  ('81000000-0000-0000-0000-000000000003', 'schema-outsider@example.test'),
  ('81000000-0000-0000-0000-000000000004', 'schema-master@example.test');

-- O trigger on_auth_user_created espelha auth.users em profiles, e master_users
-- referencia profiles — por isso o INSERT abaixo só funciona depois dos usuários.
INSERT INTO public.master_users (user_id) VALUES
  ('81000000-0000-0000-0000-000000000004');

-- Identidade canônica (migration 20260716155000, #440): `clerk_uid()` só resolve
-- o autor quando o JWT carrega `sub` E `supabase_uid` casando com uma linha
-- ativa de `clerk_user_mapping` (access_sync_version >= 1, não deletada). Sem o
-- mapeamento, as RPCs devolvem `not_found` para as quatro identidades, e os
-- caminhos negativos passariam a ser recusados por identidade inexistente em
-- vez de pela autorização que testam. Por isso todo claim abaixo leva os dois
-- campos, com `sub` distinto do UUID como em produção (ler o `sub` cru em vez
-- de `clerk_uid()` reprova aqui).
INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version) VALUES
  ('user_schema_coordinator', '81000000-0000-0000-0000-000000000001', 1),
  ('user_schema_researcher', '81000000-0000-0000-0000-000000000002', 1),
  ('user_schema_outsider', '81000000-0000-0000-0000-000000000003', 1),
  ('user_schema_master', '81000000-0000-0000-0000-000000000004', 1);

-- Guarda da fixture: se `clerk_uid()` ganhar um requisito novo que o mapeamento
-- acima não cumpra, os testes negativos continuariam verdes pelo motivo errado
-- (identidade inexistente). Aqui isso falha alto, antes de qualquer teste.
DO $$
DECLARE
  v_identity record;
BEGIN
  FOR v_identity IN
    SELECT clerk_user_id, supabase_user_id
    FROM public.clerk_user_mapping
    WHERE supabase_user_id::text LIKE '81000000-%'
  LOOP
    PERFORM set_config(
      'request.jwt.claims',
      jsonb_build_object(
        'sub', v_identity.clerk_user_id,
        'supabase_uid', v_identity.supabase_user_id
      )::text,
      true
    );
    IF public.clerk_uid() IS DISTINCT FROM v_identity.supabase_user_id THEN
      RAISE EXCEPTION 'FALHOU fixture: clerk_uid() não resolve %',
        v_identity.clerk_user_id;
    END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claims', '', true);
END;
$$;

INSERT INTO public.projects (
  id,
  name,
  created_by,
  pydantic_fields,
  pydantic_code,
  pydantic_hash
) VALUES
  (
    '82000000-0000-0000-0000-000000000001',
    'schema rpc test',
    '81000000-0000-0000-0000-000000000001',
    '[{"id":"00000000-0000-4000-8000-000000000001","name":"old_field"}]',
    'class Analysis: old',
    'hash-old'
  ),
  (
    '82000000-0000-0000-0000-000000000002',
    'schema trigger test',
    '81000000-0000-0000-0000-000000000001',
    '[]',
    'class Analysis: pass',
    'hash-trigger'
  ),
  (
    '82000000-0000-0000-0000-000000000004',
    'schema suggestion atomic test',
    '81000000-0000-0000-0000-000000000001',
    '[{"id":"00000000-0000-4000-8000-000000000002","name":"suggested_field","type":"text","options":null,"description":"Antes"}]',
    'class Analysis: before',
    'hash-before'
  ),
  (
    '82000000-0000-0000-0000-000000000006',
    'schema master bypass test',
    '81000000-0000-0000-0000-000000000001',
    '[]',
    'class Analysis: pass',
    'hash-master'
  ),
  (
    '82000000-0000-0000-0000-000000000007',
    'schema service role test',
    '81000000-0000-0000-0000-000000000001',
    '[]',
    'class Analysis: pass',
    'hash-service'
  ),
  (
    -- Projeto próprio para `resolve_schema_suggestion`: os testes de aprovação
    -- acima avançam a revisão do 04, e depender dessa ordem tornaria estes
    -- frágeis a qualquer inserção no meio do arquivo.
    '82000000-0000-0000-0000-000000000008',
    'schema suggestion no-op test',
    '81000000-0000-0000-0000-000000000001',
    '[{"id":"00000000-0000-4000-8000-000000000003","name":"suggested_field","type":"text","options":null,"description":"Depois"}]',
    'class Analysis: after',
    'hash-noop'
  );

INSERT INTO public.project_members (project_id, user_id, role) VALUES
  (
    '82000000-0000-0000-0000-000000000001',
    '81000000-0000-0000-0000-000000000001',
    'coordenador'
  ),
  (
    '82000000-0000-0000-0000-000000000001',
    '81000000-0000-0000-0000-000000000002',
    'pesquisador'
  ),
  (
    '82000000-0000-0000-0000-000000000004',
    '81000000-0000-0000-0000-000000000001',
    'coordenador'
  ),
  (
    '82000000-0000-0000-0000-000000000004',
    '81000000-0000-0000-0000-000000000002',
    'pesquisador'
  ),
  (
    '82000000-0000-0000-0000-000000000008',
    '81000000-0000-0000-0000-000000000001',
    'coordenador'
  ),
  (
    '82000000-0000-0000-0000-000000000008',
    '81000000-0000-0000-0000-000000000002',
    'pesquisador'
  );

INSERT INTO public.schema_suggestions (
  id,
  project_id,
  field_name,
  suggested_by,
  suggested_changes,
  reason
) VALUES (
  '85000000-0000-0000-0000-000000000001',
  '82000000-0000-0000-0000-000000000004',
  'suggested_field',
  '81000000-0000-0000-0000-000000000002',
  '{"description":"Depois"}',
  'melhorar descrição'
),
(
  -- Sugestão que permanece pendente: serve de sentinela para provar que uma
  -- aprovação recusada não resolve a sugestão como efeito colateral.
  '85000000-0000-0000-0000-000000000002',
  '82000000-0000-0000-0000-000000000004',
  'suggested_field',
  '81000000-0000-0000-0000-000000000002',
  '{"description":"Nunca aprovada"}',
  'sentinela de autorização'
),
(
  -- Sugestão cujo conteúdo o schema do projeto 08 JÁ tem: aprová-la não commita
  -- nada, e é o caso que `approve_schema_suggestion` não consegue atender.
  '85000000-0000-0000-0000-000000000003',
  '82000000-0000-0000-0000-000000000008',
  'suggested_field',
  '81000000-0000-0000-0000-000000000002',
  '{"description":"Depois"}',
  'já aplicada à mão'
);

GRANT SELECT, UPDATE ON public.projects TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.schema_change_log TO authenticated;
GRANT SELECT, UPDATE ON public.schema_suggestions TO authenticated;
GRANT SELECT ON public.project_members TO authenticated;

-- No remoto, `service_role` já tem DML no `public` por default privileges; o
-- ambiente local não concede, então sem isto o teste de service_role falharia
-- por uma lacuna do ambiente e não pelo comportamento sob teste.
GRANT SELECT, UPDATE ON public.projects TO service_role;
GRANT SELECT, INSERT ON public.schema_change_log TO service_role;

CREATE TEMP TABLE schema_rpc_results (
  name text PRIMARY KEY,
  status text NOT NULL,
  revision bigint,
  fields jsonb,
  major int,
  minor int,
  patch int
);
GRANT SELECT, INSERT ON schema_rpc_results TO authenticated, service_role;

-- ----- ACL -----
DO $$
BEGIN
  IF NOT has_function_privilege(
    'authenticated',
    'public.commit_project_schema(uuid,bigint,jsonb,text,integer,integer,integer,text,jsonb,uuid)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'authenticated',
    'public.approve_schema_suggestion(uuid,uuid,bigint,jsonb,text,integer,integer,integer,text,jsonb,uuid)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'authenticated',
    'public.resolve_schema_suggestion(uuid,uuid,bigint,uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FALHOU ACL: authenticated sem EXECUTE nas RPCs de schema';
  END IF;

  IF has_function_privilege(
    'anon',
    'public.commit_project_schema(uuid,bigint,jsonb,text,integer,integer,integer,text,jsonb,uuid)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.approve_schema_suggestion(uuid,uuid,bigint,jsonb,text,integer,integer,integer,text,jsonb,uuid)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.resolve_schema_suggestion(uuid,uuid,bigint,uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FALHOU ACL: anon pode executar RPC de schema';
  END IF;

  RAISE NOTICE 'OK ACL: RPCs de schema não estão expostas a anon';

  -- As RPCs são SECURITY INVOKER e chamam `schema_write_gate` por dentro, então
  -- o EXECUTE do gate é conferido contra o papel efetivo. `service_role` não
  -- herda de `authenticated`: sem grant próprio no gate, o GRANT das RPCs
  -- promete um caminho que morre em `permission denied` na primeira linha útil.
  IF NOT has_function_privilege(
    'service_role',
    'public.schema_write_gate(uuid,bigint,integer,integer,integer)',
    'EXECUTE'
  ) OR NOT has_function_privilege(
    'authenticated',
    'public.schema_write_gate(uuid,bigint,integer,integer,integer)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FALHOU ACL: papel chamador sem EXECUTE em schema_write_gate';
  END IF;

  IF has_function_privilege(
    'anon',
    'public.schema_write_gate(uuid,bigint,integer,integer,integer)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FALHOU ACL: anon pode executar schema_write_gate';
  END IF;

  IF NOT has_function_privilege(
    'service_role',
    'public.commit_project_schema(uuid,bigint,jsonb,text,integer,integer,integer,text,jsonb,uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FALHOU ACL: service_role sem EXECUTE nas RPCs de schema';
  END IF;

  RAISE NOTICE 'OK ACL: service_role alcança o gate e as RPCs que o chamam';
END;
$$;

-- ----- Commit feliz: projects e histórico entram juntos -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'commit-saved', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000001',
  0,
  '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"}]',
  'class Analysis: new',
  0,
  2,
  0,
  'minor',
  '[{"field_name":"new_field","change_summary":"adicionado","before_value":{},"after_value":{"name":"new_field"}}]',
  '81000000-0000-0000-0000-000000000001'
) AS result;

RESET ROLE;

DO $$
DECLARE
  v_result schema_rpc_results%ROWTYPE;
  v_log record;
  v_hash text;
BEGIN
  SELECT * INTO v_result
  FROM schema_rpc_results
  WHERE name = 'commit-saved';

  IF v_result.status <> 'saved'
     OR v_result.revision <> 1
     OR v_result.fields <> '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"}]'::jsonb
     OR (v_result.major, v_result.minor, v_result.patch) <> (0, 2, 0) THEN
    RAISE EXCEPTION 'FALHOU commit: retorno inesperado: %', row_to_json(v_result);
  END IF;

  SELECT changed_by, change_type, version_major, version_minor, version_patch
  INTO v_log
  FROM public.schema_change_log
  WHERE project_id = '82000000-0000-0000-0000-000000000001'
    AND field_name = 'new_field';

  IF v_log.changed_by <> '81000000-0000-0000-0000-000000000001'::uuid
     OR v_log.change_type <> 'minor'
     OR (v_log.version_major, v_log.version_minor, v_log.version_patch)
        <> (0, 2, 0) THEN
    RAISE EXCEPTION 'FALHOU commit: metadados do histórico não foram preenchidos pela RPC';
  END IF;

  SELECT pydantic_hash INTO v_hash
  FROM public.projects
  WHERE id = '82000000-0000-0000-0000-000000000001';
  IF v_hash <> substring(
    encode(extensions.digest('class Analysis: new', 'sha256'), 'hex')
    FROM 1 FOR 16
  ) THEN
    RAISE EXCEPTION 'FALHOU commit: hash não foi derivado do código persistido';
  END IF;

  RAISE NOTICE 'OK commit: schema, revisão e histórico foram persistidos atomicamente';
END;
$$;

-- ----- CAS stale: retorna conflito e não grava nada -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'commit-conflict', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000001',
  0,
  '[{"id":"00000000-0000-4000-8000-000000000012","name":"stale_field"}]',
  'class Analysis: stale',
  0,
  3,
  0,
  'minor',
  '[{"field_name":"stale_field","change_summary":"stale","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000001'
) AS result;

RESET ROLE;

DO $$
DECLARE
  v_revision bigint;
  v_fields jsonb;
  v_log_count int;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'commit-conflict'
      AND status = 'conflict'
      AND revision = 1
      AND fields = '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"}]'::jsonb
  ) THEN
    RAISE EXCEPTION 'FALHOU CAS: snapshot corrente não retornado no conflito';
  END IF;

  SELECT schema_revision, pydantic_fields
  INTO v_revision, v_fields
  FROM public.projects
  WHERE id = '82000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO v_log_count
  FROM public.schema_change_log
  WHERE project_id = '82000000-0000-0000-0000-000000000001';

  IF v_revision <> 1
     OR v_fields <> '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"}]'::jsonb
     OR v_log_count <> 1 THEN
    RAISE EXCEPTION 'FALHOU CAS: conflito stale produziu escrita';
  END IF;

  RAISE NOTICE 'OK CAS: revisão stale retornou conflito sem qualquer escrita';
END;
$$;

-- ----- Log inválido: o UPDATE anterior da mesma RPC sofre rollback -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '{}',
    'class Analysis: malformed',
    0,
    3,
    0,
    'minor',
    '[{"field_name":"malformed","change_summary":"payload inválido","before_value":{},"after_value":{}}]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: fields não-array deveria ser rejeitado';
EXCEPTION
  WHEN invalid_parameter_value THEN
    RAISE NOTICE 'OK contrato: pydantic_fields não-array foi rejeitado';
END;
$$;

DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '[{"id":"00000000-0000-4000-8000-000000000013","name":"invalid_semver"}]',
    'class Analysis: invalid_semver',
    9,
    0,
    0,
    'patch',
    '[{"field_name":"invalid_semver","change_summary":"salto inválido","before_value":{},"after_value":{}}]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: change_type incompatível com semver foi aceito';
EXCEPTION
  WHEN invalid_parameter_value THEN
    RAISE NOTICE 'OK semver: change_type precisa corresponder ao incremento exato';
END;
$$;

DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '[{"id":"00000000-0000-4000-8000-000000000014","name":"must_rollback"}]',
    'class Analysis: must_rollback',
    0,
    3,
    0,
    'minor',
    '[{"change_summary":"field_name ausente","before_value":{},"after_value":{}}]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: log sem field_name deveria violar NOT NULL';
EXCEPTION
  WHEN not_null_violation THEN
    RAISE NOTICE 'OK rollback: log inválido abortou a chamada';
END;
$$;

DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '[{"id":"00000000-0000-4000-8000-000000000015","name":"without_audit"}]',
    'class Analysis: without_audit',
    0,
    3,
    0,
    'minor',
    '[]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: commit sem histórico deveria ser rejeitado';
EXCEPTION
  WHEN invalid_parameter_value THEN
    RAISE NOTICE 'OK auditoria: commit sem entradas de histórico foi rejeitado';
END;
$$;

-- Reordenar campos produzia exatamente este par: change_type 'patch' (a versão
-- avança) com log vazio (nenhum campo mudou de conteúdo). O par descreve um
-- estado incoerente — uma versão nova sem nada que explique a mudança —, e o
-- banco precisa recusá-lo por conta própria, independentemente de o frontend
-- ter parado de emiti-lo. Sem esta guarda, a mesma regressão volta silenciosa.
DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"},{"id":"00000000-0000-4000-8000-000000000016","name":"reordered_field"}]',
    'class Analysis: reordered',
    0,
    2,
    1,
    'patch',
    '[]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: patch com log vazio deveria ser rejeitado';
EXCEPTION
  WHEN invalid_parameter_value THEN
    RAISE NOTICE 'OK auditoria: patch sem entradas de histórico foi rejeitado';
END;
$$;

-- `pydantic_hash` é derivado do código e de nada mais. Aceitar código nulo
-- gravaria hash nulo, que `compare-version.ts` interpreta como "projeto anterior
-- ao versionamento" — o schema recém-salvo seria lido como legado e a comparação
-- por versão passaria a mentir. Nulo não descreve nenhum estado legítimo, então
-- a RPC o recusa em vez de derivar hash de string vazia.
DO $$
BEGIN
  PERFORM *
  FROM public.commit_project_schema(
    '82000000-0000-0000-0000-000000000001',
    1,
    '[{"id":"00000000-0000-4000-8000-000000000017","name":"null_code"}]',
    NULL,
    0,
    3,
    0,
    'minor',
    '[{"field_name":"null_code","change_summary":"código nulo","before_value":{},"after_value":{}}]',
    '81000000-0000-0000-0000-000000000001'
  );
  RAISE EXCEPTION 'TESTE FALHOU: pydantic_code nulo deveria ser rejeitado';
EXCEPTION
  WHEN invalid_parameter_value THEN
    RAISE NOTICE 'OK contrato: pydantic_code nulo foi rejeitado';
END;
$$;

RESET ROLE;

DO $$
DECLARE
  v_project record;
  v_log_count int;
BEGIN
  SELECT schema_revision, pydantic_fields, schema_version_minor
  INTO v_project
  FROM public.projects
  WHERE id = '82000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO v_log_count
  FROM public.schema_change_log
  WHERE project_id = '82000000-0000-0000-0000-000000000001';

  IF v_project.schema_revision <> 1
     OR v_project.pydantic_fields <> '[{"id":"00000000-0000-4000-8000-000000000011","name":"new_field"}]'::jsonb
     OR v_project.schema_version_minor <> 2
     OR v_log_count <> 1 THEN
    RAISE EXCEPTION 'FALHOU rollback: commit inválido ou sem auditoria reteve escrita';
  END IF;

  RAISE NOTICE 'OK rollback: falha ou ausência de histórico preservou schema e log';
END;
$$;

-- ----- RLS: pesquisador recebe forbidden; linha invisível recebe not_found -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_researcher","supabase_uid":"81000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'researcher-forbidden', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000001',
  1,
  '[{"id":"00000000-0000-4000-8000-000000000018","name":"forbidden"}]',
  'forbidden',
  0,
  3,
  0,
  'minor',
  '[{"field_name":"forbidden","change_summary":"sem permissão","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000002'
) AS result;

RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_outsider","supabase_uid":"81000000-0000-0000-0000-000000000003"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'outsider-not-found', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000001',
  1,
  '[]',
  'not visible',
  0,
  3,
  0,
  'minor',
  '[{"field_name":"not_visible","change_summary":"sem acesso","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000003'
) AS result;

RESET ROLE;

-- `p_changed_by` é atribuição de autoria: vira `schema_change_log.changed_by`, a
-- linha que o histórico exibe como responsável pela mudança. Como é parâmetro, e
-- não valor derivado do JWT, um coordenador legítimo poderia assinar a mudança
-- com o id de outra pessoa. A RPC amarra o parâmetro ao `clerk_uid()` da sessão
-- para que a autoria registrada não possa divergir de quem executou.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'impersonation-forbidden', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000001',
  1,
  '[{"id":"00000000-0000-4000-8000-000000000019","name":"impersonated"}]',
  'class Analysis: impersonated',
  0,
  3,
  0,
  'minor',
  '[{"field_name":"impersonated","change_summary":"autoria forjada","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000002'
) AS result;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'researcher-forbidden' AND status = 'forbidden'
  ) OR NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'outsider-not-found' AND status = 'not_found'
  ) THEN
    RAISE EXCEPTION 'FALHOU RLS: statuses forbidden/not_found incorretos';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'impersonation-forbidden' AND status = 'forbidden'
  ) THEN
    RAISE EXCEPTION 'FALHOU autoria: changed_by divergente do JWT foi aceito';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000001'
      AND changed_by = '81000000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FALHOU autoria: histórico registrou autor forjado';
  END IF;

  IF (SELECT schema_revision FROM public.projects
      WHERE id = '82000000-0000-0000-0000-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FALHOU RLS: chamada não autorizada alterou o projeto';
  END IF;

  RAISE NOTICE 'OK RLS: membro sem escrita e outsider receberam estados distintos';
  RAISE NOTICE 'OK autoria: changed_by não pode divergir do clerk_uid() da sessão';
END;
$$;

-- ----- Aprovação de sugestão: schema, log e status são atômicos -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_result record;
BEGIN
  SELECT * INTO v_result
  FROM public.approve_schema_suggestion(
    '85000000-0000-0000-0000-000000000001',
    '82000000-0000-0000-0000-000000000004',
    0,
    '[{"id":"00000000-0000-4000-8000-000000000002","name":"suggested_field","type":"text","options":null,"description":"Depois"}]',
    'class Analysis: after',
    0,
    1,
    1,
    'patch',
    '[{"field_name":"suggested_field","change_summary":"descrição","before_value":{"description":"Antes"},"after_value":{"description":"Depois"}}]',
    '81000000-0000-0000-0000-000000000001'
  );

  IF v_result.status <> 'saved' OR v_result.schema_revision <> 1 THEN
    RAISE EXCEPTION 'FALHOU sugestão atômica: retorno inesperado %', row_to_json(v_result);
  END IF;
END;
$$;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.projects
    WHERE id = '82000000-0000-0000-0000-000000000004'
      AND schema_revision = 1
      AND schema_version_patch = 1
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.schema_suggestions
    WHERE id = '85000000-0000-0000-0000-000000000001'
      AND project_id = '82000000-0000-0000-0000-000000000004'
      AND status = 'approved'
      AND resolved_by = '81000000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão atômica: projeto e sugestão divergiram';
  END IF;

  -- O par do que o happy path de `commit_project_schema` asserta: sem a linha
  -- do histórico, a atomicidade projeto+log ficava sem prova neste caminho.
  IF NOT EXISTS (
    SELECT 1
    FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000004'
      AND field_name = 'suggested_field'
      AND changed_by = '81000000-0000-0000-0000-000000000001'
      AND change_type = 'patch'
      AND (version_major, version_minor, version_patch) = (0, 1, 1)
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão atômica: histórico não registrou a mudança aprovada';
  END IF;
END;
$$;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_failed boolean := false;
BEGIN
  BEGIN
    PERFORM *
    FROM public.approve_schema_suggestion(
      '85000000-0000-0000-0000-000000000099',
      '82000000-0000-0000-0000-000000000004',
      1,
      '[{"id":"00000000-0000-4000-8000-000000000002","name":"suggested_field","type":"text","options":null,"description":"Não persistir"}]',
      'class Analysis: rollback',
      0,
      1,
      2,
      'patch',
      '[{"field_name":"rollback","change_summary":"não persistir","before_value":{},"after_value":{}}]',
      '81000000-0000-0000-0000-000000000001'
    );
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;

  IF NOT v_failed THEN
    RAISE EXCEPTION 'TESTE FALHOU: sugestão inexistente deveria abortar';
  END IF;
END;
$$;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.projects
    WHERE id = '82000000-0000-0000-0000-000000000004'
      AND schema_revision = 1
      AND schema_version_patch = 1
      AND pydantic_fields->0->>'description' = 'Depois'
  ) OR EXISTS (
    SELECT 1
    FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000004'
      AND field_name = 'rollback'
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão rollback: escrita parcial escapou';
  END IF;

  RAISE NOTICE 'OK sugestão atômica: falha ao resolver reverteu schema e log';
END;
$$;

-- approve_schema_suggestion delega a autorização ao commit canônico, e propaga o
-- status dele em vez de levantar exceção. A ordem importa: o commit precisa
-- recusar ANTES do UPDATE da sugestão, senão um pesquisador conseguiria resolver
-- a sugestão de outrem — marcá-la como aprovada sem poder aplicar o schema — e a
-- fila de sugestões perderia o item sem nenhuma mudança correspondente.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_researcher","supabase_uid":"81000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'approve-forbidden', result.*
FROM public.approve_schema_suggestion(
  '85000000-0000-0000-0000-000000000002',
  '82000000-0000-0000-0000-000000000004',
  1,
  '[{"id":"00000000-0000-4000-8000-000000000002","name":"suggested_field","type":"text","options":null,"description":"Nunca aprovada"}]',
  'class Analysis: forbidden',
  0,
  1,
  2,
  'patch',
  '[{"field_name":"suggested_field","change_summary":"sem permissão","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000002'
) AS result;

RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_outsider","supabase_uid":"81000000-0000-0000-0000-000000000003"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'approve-not-found', result.*
FROM public.approve_schema_suggestion(
  '85000000-0000-0000-0000-000000000002',
  '82000000-0000-0000-0000-000000000004',
  1,
  '[{"id":"00000000-0000-4000-8000-000000000002","name":"suggested_field","type":"text","options":null,"description":"Nunca aprovada"}]',
  'class Analysis: not_found',
  0,
  1,
  2,
  'patch',
  '[{"field_name":"suggested_field","change_summary":"sem acesso","before_value":{},"after_value":{}}]',
  '81000000-0000-0000-0000-000000000003'
) AS result;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'approve-forbidden' AND status = 'forbidden'
  ) OR NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'approve-not-found' AND status = 'not_found'
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão RLS: statuses forbidden/not_found incorretos';
  END IF;

  -- A sentinela continua pendente: nenhuma das duas chamadas recusadas resolveu
  -- a sugestão como efeito colateral do commit negado.
  IF NOT EXISTS (
    SELECT 1
    FROM public.schema_suggestions
    WHERE id = '85000000-0000-0000-0000-000000000002'
      AND status = 'pending'
      AND resolved_by IS NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão RLS: aprovação recusada resolveu a sugestão';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.projects
    WHERE id = '82000000-0000-0000-0000-000000000004'
      AND schema_revision = 1
      AND schema_version_patch = 1
  ) THEN
    RAISE EXCEPTION 'FALHOU sugestão RLS: chamada recusada alterou o projeto';
  END IF;

  RAISE NOTICE 'OK sugestão RLS: recusa precede a resolução e preserva a fila';
END;
$$;

-- ----- Master ignora a fronteira de coordenador, mas não a de autoria -----
-- is_master() é o bypass de super-admin da plataforma: o master não é criador nem
-- membro do projeto 006, e ainda assim precisa conseguir commitar — é o caminho
-- de manutenção. O teste fixa que o bypass atravessa a checagem explícita da RPC
-- E as policies de projects/schema_change_log; se qualquer uma perder o
-- `OR is_master()`, o commit para de funcionar aqui em vez de em produção.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_master","supabase_uid":"81000000-0000-0000-0000-000000000004"}',
  true
);
SET LOCAL ROLE authenticated;

INSERT INTO schema_rpc_results
SELECT 'master-saved', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000006',
  0,
  '[{"id":"00000000-0000-4000-8000-000000000020","name":"master_field"}]',
  'class Analysis: master',
  0,
  2,
  0,
  'minor',
  '[{"field_name":"master_field","change_summary":"manutenção do master","before_value":{},"after_value":{"name":"master_field"}}]',
  '81000000-0000-0000-0000-000000000004'
) AS result;

RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_rpc_results
    WHERE name = 'master-saved'
      AND status = 'saved'
      AND revision = 1
      AND (major, minor, patch) = (0, 2, 0)
  ) THEN
    RAISE EXCEPTION 'FALHOU master: bypass não commitou projeto de terceiro';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000006'
      AND field_name = 'master_field'
      AND changed_by = '81000000-0000-0000-0000-000000000004'
  ) THEN
    RAISE EXCEPTION 'FALHOU master: histórico do commit do master não foi gravado';
  END IF;

  RAISE NOTICE 'OK master: bypass commita projeto onde não é membro nem criador';
END;
$$;

-- ----- Service role escreve schema sem JWT: o gate interno tem que ser alcançável -----
-- `apply-decisions.ts` chama `commit_project_schema` com a service key, sem JWT.
-- Sem `clerk_uid()`, a autorização e a amarração de autoria são puladas de
-- propósito — mas a RPC só chega lá se `service_role` puder executar o gate.
-- A asserção de ACL acima é estática; esta percorre a chamada interna de fato.
SELECT set_config('request.jwt.claims', '{}', true);
SET LOCAL ROLE service_role;

INSERT INTO schema_rpc_results
SELECT 'commit-service-role', result.*
FROM public.commit_project_schema(
  '82000000-0000-0000-0000-000000000007',
  0,
  '[{"id":"00000000-0000-4000-8000-000000000021","name":"service_field"}]',
  'class Analysis: service',
  0,
  2,
  0,
  'minor',
  '[{"field_name":"service_field","change_summary":"adicionado","before_value":{},"after_value":{"name":"service_field"}}]',
  '81000000-0000-0000-0000-000000000001'
) AS result;

RESET ROLE;

DO $$
DECLARE
  v_result schema_rpc_results%ROWTYPE;
  v_project record;
BEGIN
  SELECT * INTO v_result
  FROM schema_rpc_results
  WHERE name = 'commit-service-role';

  IF v_result.status <> 'saved' OR v_result.revision <> 1 THEN
    RAISE EXCEPTION 'FALHOU service_role: retorno inesperado: %',
      row_to_json(v_result);
  END IF;

  SELECT pydantic_fields, schema_revision INTO v_project
  FROM public.projects
  WHERE id = '82000000-0000-0000-0000-000000000007';

  IF v_project.pydantic_fields <> '[{"id":"00000000-0000-4000-8000-000000000021","name":"service_field"}]'::jsonb
     OR v_project.schema_revision <> 1 THEN
    RAISE EXCEPTION 'FALHOU service_role: projeto não recebeu a escrita: %',
      row_to_json(v_project);
  END IF;

  -- Sem JWT não há autoria a conferir, então o payload assina o log. É o que
  -- permite a um script de manutenção creditar a mudança a quem a decidiu.
  IF NOT EXISTS (
    SELECT 1
    FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000007'
      AND changed_by = '81000000-0000-0000-0000-000000000001'
      AND field_name = 'service_field'
  ) THEN
    RAISE EXCEPTION 'FALHOU service_role: log não registrou a autoria do payload';
  END IF;

  RAISE NOTICE 'OK service_role: escrita de schema atravessa o gate sem JWT';
END;
$$;

-- ----- Trigger: revisão e schema só podem avançar juntos -----
DO $$
BEGIN
  BEGIN
    INSERT INTO public.projects (id, name, created_by, schema_revision)
    VALUES (
      '82000000-0000-0000-0000-000000000003',
      'schema revision negativa',
      '81000000-0000-0000-0000-000000000001',
      -1
    );
    RAISE EXCEPTION 'TESTE FALHOU: INSERT aceitou revisão negativa';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    INSERT INTO public.projects (id, name, created_by, pydantic_fields)
    VALUES (
      '82000000-0000-0000-0000-000000000005',
      'schema fields nulo',
      '81000000-0000-0000-0000-000000000001',
      NULL
    );
    RAISE EXCEPTION 'TESTE FALHOU: projeto aceitou pydantic_fields nulo';
  EXCEPTION
    WHEN not_null_violation THEN
      NULL;
  END;

  BEGIN
    UPDATE public.projects
    SET pydantic_code = 'mudança sem revisão'
    WHERE id = '82000000-0000-0000-0000-000000000002';
    RAISE EXCEPTION 'TESTE FALHOU: schema mudou sem revisão';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  BEGIN
    UPDATE public.projects
    SET schema_revision = 1
    WHERE id = '82000000-0000-0000-0000-000000000002';
    RAISE EXCEPTION 'TESTE FALHOU: revisão mudou isoladamente';
  EXCEPTION
    WHEN check_violation THEN
      NULL;
  END;

  UPDATE public.projects
  SET pydantic_hash = 'hash-runner'
  WHERE id = '82000000-0000-0000-0000-000000000002';

  UPDATE public.projects
  SET schema_version_patch = schema_version_patch + 1,
      schema_revision = schema_revision + 1
  WHERE id = '82000000-0000-0000-0000-000000000002';

  IF NOT EXISTS (
    SELECT 1 FROM public.projects
    WHERE id = '82000000-0000-0000-0000-000000000002'
      AND pydantic_hash = 'hash-runner'
      AND schema_revision = 1
      AND schema_version_patch = 1
  ) THEN
    RAISE EXCEPTION 'FALHOU trigger: caminhos válidos não foram preservados';
  END IF;

  RAISE NOTICE 'OK trigger: estado schema/revisão malformado é irrepresentável';
END;
$$;

-- O shape de pydantic_fields (CHECK projects_pydantic_fields_shape) tem suíte
-- de gate própria: projects_pydantic_fields_shape.test.sql.

-- ----- resolve_schema_suggestion: aprovar o que o schema já contém -----
-- O coordenador aplicou a mudança à mão e só depois foi aprovar a sugestão. Não
-- há diff, `commit_project_schema` recusa log vazio por contrato, e aprovar pela
-- RPC de commit deixava a sugestão pendente para sempre — com rejeitá-la como
-- única saída para uma sugestão que foi ATENDIDA.

-- Autorização: pesquisador não resolve, e a recusa não pode tocar a sugestão.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_researcher","supabase_uid":"81000000-0000-0000-0000-000000000002"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_result record;
BEGIN
  SELECT * INTO v_result
  FROM public.resolve_schema_suggestion(
    '85000000-0000-0000-0000-000000000003',
    '82000000-0000-0000-0000-000000000008',
    0,
    '81000000-0000-0000-0000-000000000002'
  );

  IF v_result.status <> 'forbidden' THEN
    RAISE EXCEPTION 'FALHOU resolve autz: pesquisador recebeu %', v_result.status;
  END IF;
END;
$$;

RESET ROLE;

DO $$
BEGIN
  IF (SELECT status FROM public.schema_suggestions
      WHERE id = '85000000-0000-0000-0000-000000000003') <> 'pending' THEN
    RAISE EXCEPTION 'FALHOU resolve autz: recusa resolveu a sugestão mesmo assim';
  END IF;
  RAISE NOTICE 'OK resolve autz: pesquisador não resolve e a sugestão segue pendente';
END;
$$;

-- CAS: revisão divergente é conflito, não aprovação. Sem isto, um commit
-- concorrente entre a leitura do contexto e esta escrita deixaria a sugestão
-- marcada como atendida logo depois de o schema deixar de contê-la.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_result record;
BEGIN
  SELECT * INTO v_result
  FROM public.resolve_schema_suggestion(
    '85000000-0000-0000-0000-000000000003',
    '82000000-0000-0000-0000-000000000008',
    99,
    '81000000-0000-0000-0000-000000000001'
  );

  IF v_result.status <> 'conflict' OR v_result.schema_revision <> 0 THEN
    RAISE EXCEPTION 'FALHOU resolve CAS: retorno inesperado %', row_to_json(v_result);
  END IF;
END;
$$;

RESET ROLE;

DO $$
BEGIN
  IF (SELECT status FROM public.schema_suggestions
      WHERE id = '85000000-0000-0000-0000-000000000003') <> 'pending' THEN
    RAISE EXCEPTION 'FALHOU resolve CAS: conflito aprovou a sugestão';
  END IF;
  RAISE NOTICE 'OK resolve CAS: revisão divergente não resolve a sugestão';
END;
$$;

-- Caminho feliz: aprova sem tocar o schema.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_result record;
BEGIN
  SELECT * INTO v_result
  FROM public.resolve_schema_suggestion(
    '85000000-0000-0000-0000-000000000003',
    '82000000-0000-0000-0000-000000000008',
    0,
    '81000000-0000-0000-0000-000000000001'
  );

  IF v_result.status <> 'saved' OR v_result.schema_revision <> 0 THEN
    RAISE EXCEPTION 'FALHOU resolve: retorno inesperado %', row_to_json(v_result);
  END IF;
END;
$$;

RESET ROLE;

DO $$
DECLARE
  v_suggestion record;
BEGIN
  SELECT status, resolved_by INTO v_suggestion
  FROM public.schema_suggestions
  WHERE id = '85000000-0000-0000-0000-000000000003';

  IF v_suggestion.status <> 'approved'
     OR v_suggestion.resolved_by <> '81000000-0000-0000-0000-000000000001' THEN
    RAISE EXCEPTION 'FALHOU resolve: sugestão não foi aprovada (%)', row_to_json(v_suggestion);
  END IF;

  -- A revisão e a versão não podem se mexer: bumpar por uma aprovação sem
  -- mudança invalidaria a baseline das outras abas e registraria no histórico
  -- uma alteração que ninguém fez.
  IF (SELECT schema_revision FROM public.projects
      WHERE id = '82000000-0000-0000-0000-000000000008') <> 0 THEN
    RAISE EXCEPTION 'FALHOU resolve: aprovação sem mudança avançou a revisão';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.schema_change_log
    WHERE project_id = '82000000-0000-0000-0000-000000000008'
  ) THEN
    RAISE EXCEPTION 'FALHOU resolve: aprovação sem mudança escreveu no histórico';
  END IF;

  RAISE NOTICE 'OK resolve: sugestão atendida é aprovada sem commitar schema';
END;
$$;

-- Reaprovar não é idempotente em silêncio: a sugestão já saiu de pendente, e
-- P0001 é o que o chamador traduz em copy própria.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_result record;
BEGIN
  BEGIN
    SELECT * INTO v_result
    FROM public.resolve_schema_suggestion(
      '85000000-0000-0000-0000-000000000003',
      '82000000-0000-0000-0000-000000000008',
      0,
      '81000000-0000-0000-0000-000000000001'
    );
    RAISE EXCEPTION 'FALHOU resolve repetido: sugestão já resolvida foi aceita';
  EXCEPTION
    WHEN sqlstate 'P0001' THEN
      IF SQLERRM NOT LIKE 'Suggestion is missing%' THEN
        RAISE;
      END IF;
      RAISE NOTICE 'OK resolve repetido: sugestão já resolvida volta como P0001';
  END;
END;
$$;

RESET ROLE;

-- ===== Autoria e visibilidade explícitas (#504) =====
-- Fixtures próprias. O projeto 09 é criado pelo coordenador, que NÃO é membro
-- dele: cobre o criador sem linha em project_members.
INSERT INTO public.projects
  (id, name, created_by, pydantic_fields, pydantic_code, pydantic_hash)
VALUES (
  '82000000-0000-0000-0000-000000000009',
  'schema actor test',
  '81000000-0000-0000-0000-000000000001',
  '[]',
  'class Analysis: pass',
  'hash-actor'
);
INSERT INTO public.project_members (project_id, user_id, role) VALUES (
  '82000000-0000-0000-0000-000000000009',
  '81000000-0000-0000-0000-000000000002',
  'pesquisador'
);
INSERT INTO public.schema_suggestions
  (id, project_id, field_name, suggested_by, suggested_changes)
SELECT id::uuid,
       '82000000-0000-0000-0000-000000000009',
       'campo',
       '81000000-0000-0000-0000-000000000002',
       '{}'
FROM (VALUES
  ('85000000-0000-0000-0000-000000000011'),
  ('85000000-0000-0000-0000-000000000012'),
  ('85000000-0000-0000-0000-000000000013'),
  ('85000000-0000-0000-0000-000000000014')
) AS suggestion(id);

GRANT SELECT, UPDATE ON public.schema_suggestions TO service_role;

-- O gate chamado por uma função do dono, em que a RLS de `projects` não se
-- aplica: a resposta tem de sair da checagem do próprio gate.
CREATE FUNCTION pg_temp.gate_without_rls(p_project_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT g.status
  FROM public.schema_revision_gate(p_project_id, 0) AS g
$$;
GRANT EXECUTE ON FUNCTION pg_temp.gate_without_rls(uuid)
  TO authenticated, service_role;

-- ----- Gate sem a RLS: cada papel recebe a resposta certa -----
DO $$
DECLARE
  v_case record;
  v_status text;
BEGIN
  FOR v_case IN
    SELECT * FROM (VALUES
      ('coordenador membro', 'authenticated', 'user_schema_coordinator', '81000000-0000-0000-0000-000000000001', '82000000-0000-0000-0000-000000000008', 'ok'),
      ('criador sem membership', 'authenticated', 'user_schema_coordinator', '81000000-0000-0000-0000-000000000001', '82000000-0000-0000-0000-000000000009', 'ok'),
      ('master', 'authenticated', 'user_schema_master', '81000000-0000-0000-0000-000000000004', '82000000-0000-0000-0000-000000000009', 'ok'),
      ('pesquisador', 'authenticated', 'user_schema_researcher', '81000000-0000-0000-0000-000000000002', '82000000-0000-0000-0000-000000000009', 'forbidden'),
      ('não membro', 'authenticated', 'user_schema_outsider', '81000000-0000-0000-0000-000000000003', '82000000-0000-0000-0000-000000000009', 'not_found'),
      ('não membro, projeto inexistente', 'authenticated', 'user_schema_outsider', '81000000-0000-0000-0000-000000000003', '82000000-0000-0000-0000-000000000099', 'not_found'),
      ('master, projeto inexistente', 'authenticated', 'user_schema_master', '81000000-0000-0000-0000-000000000004', '82000000-0000-0000-0000-000000000099', 'not_found'),
      ('identidade sem vínculo', 'authenticated', 'user_schema_unmapped', '81000000-0000-0000-0000-000000000001', '82000000-0000-0000-0000-000000000009', 'not_found'),
      ('sem claims', 'authenticated', NULL, NULL, '82000000-0000-0000-0000-000000000009', 'not_found'),
      ('serviço', 'service_role', NULL, NULL, '82000000-0000-0000-0000-000000000009', 'ok'),
      ('serviço, projeto inexistente', 'service_role', NULL, NULL, '82000000-0000-0000-0000-000000000099', 'not_found')
    ) AS c(label, role_name, sub, uid, project_id, expected)
  LOOP
    PERFORM set_config(
      'request.jwt.claims',
      jsonb_strip_nulls(
        jsonb_build_object('sub', v_case.sub, 'supabase_uid', v_case.uid)
      )::text,
      true
    );
    PERFORM set_config('role', v_case.role_name, true);
    v_status := pg_temp.gate_without_rls(v_case.project_id::uuid);
    PERFORM set_config('role', 'none', true);

    IF v_status IS DISTINCT FROM v_case.expected THEN
      RAISE EXCEPTION 'FALHOU gate explícito (%): esperado %, veio %',
        v_case.label, v_case.expected, v_status;
    END IF;
  END LOOP;

  RAISE NOTICE 'OK gate explícito: papel e identidade decidem sem depender da RLS';
END;
$$;

-- ----- RPCs: projeto fora do alcance responde igual a projeto inexistente -----
-- Vale para quem não é membro e para a sessão sem identidade resolvida.
DO $$
DECLARE
  v_claims text;
  v_actor uuid := '81000000-0000-0000-0000-000000000003';
  v_project uuid;
  v_rows jsonb;
BEGIN
  FOREACH v_claims IN ARRAY ARRAY[
    '{"sub":"user_schema_outsider","supabase_uid":"81000000-0000-0000-0000-000000000003"}',
    '{"sub":"user_schema_unmapped","supabase_uid":"81000000-0000-0000-0000-000000000001"}'
  ] LOOP
    FOREACH v_project IN ARRAY ARRAY[
      '82000000-0000-0000-0000-000000000009',
      '82000000-0000-0000-0000-000000000099'
    ]::uuid[] LOOP
      PERFORM set_config('request.jwt.claims', v_claims, true);
      PERFORM set_config('role', 'authenticated', true);
      SELECT jsonb_agg(to_jsonb(r)) INTO v_rows
      FROM (
        SELECT * FROM public.commit_project_schema(
          v_project, 0, '[]', 'x', 0, 2, 0, 'minor',
          '[{"field_name":"x","change_summary":"x"}]', v_actor
        )
        UNION ALL
        SELECT * FROM public.approve_schema_suggestion(
          '85000000-0000-0000-0000-000000000011',
          v_project, 0, '[]', 'x', 0, 2, 0, 'minor',
          '[{"field_name":"x","change_summary":"x"}]', v_actor
        )
        UNION ALL
        SELECT * FROM public.resolve_schema_suggestion(
          '85000000-0000-0000-0000-000000000011', v_project, 0, v_actor
        )
      ) AS r;
      PERFORM set_config('role', 'none', true);

      IF jsonb_array_length(v_rows) <> 3 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_rows) AS e(r)
        WHERE jsonb_strip_nulls(e.r) <> '{"status":"not_found"}'
      ) THEN
        RAISE EXCEPTION 'FALHOU resposta uniforme (%, %): %',
          v_claims, v_project, v_rows;
      END IF;
    END LOOP;
  END LOOP;

  RAISE NOTICE 'OK resposta uniforme: as três RPCs devolvem not_found sem distinguir';
END;
$$;

-- ----- resolve_schema_suggestion: o autor é o usuário da sessão -----
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_coordinator","supabase_uid":"81000000-0000-0000-0000-000000000001"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_actor uuid;
  v_status text;
BEGIN
  FOREACH v_actor IN ARRAY ARRAY[
    '81000000-0000-0000-0000-000000000002', NULL
  ]::uuid[] LOOP
    SELECT r.status INTO v_status
    FROM public.resolve_schema_suggestion(
      '85000000-0000-0000-0000-000000000011',
      '82000000-0000-0000-0000-000000000009',
      0,
      v_actor
    ) AS r;
    IF v_status IS DISTINCT FROM 'forbidden' THEN
      RAISE EXCEPTION 'FALHOU resolve autoria: autor % recebeu %', v_actor, v_status;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_suggestions
    WHERE id = '85000000-0000-0000-0000-000000000011'
      AND status = 'pending'
      AND resolved_by IS NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU resolve autoria: a recusa escreveu na sugestão';
  END IF;
  RAISE NOTICE 'OK resolve autoria: autor divergente é recusado sem escrita';
END;
$$;

-- ----- resolved_by: guarda de coluna no UPDATE direto -----
DO $$
DECLARE
  v_count int;
BEGIN
  BEGIN
    UPDATE public.schema_suggestions
    SET status = 'rejected',
        resolved_by = '81000000-0000-0000-0000-000000000002',
        resolved_at = now()
    WHERE id = '85000000-0000-0000-0000-000000000012';
    RAISE EXCEPTION 'TESTE FALHOU: resolved_by aceitou outro usuário';
  EXCEPTION
    WHEN insufficient_privilege THEN
      IF SQLERRM <> 'resolved_by must be the authenticated user' THEN
        RAISE;
      END IF;
  END;

  -- A rejeição como `rejectSchemaSuggestion` a grava.
  UPDATE public.schema_suggestions
  SET status = 'rejected',
      resolved_by = '81000000-0000-0000-0000-000000000001',
      resolved_at = now(),
      rejection_reason = 'não se aplica'
  WHERE id = '85000000-0000-0000-0000-000000000012'
    AND status = 'pending';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FALHOU resolved_by: rejeição legítima não gravou';
  END IF;

  BEGIN
    UPDATE public.schema_suggestions
    SET resolved_by = NULL
    WHERE id = '85000000-0000-0000-0000-000000000012';
    RAISE EXCEPTION 'TESTE FALHOU: resolved_by aceitou ser apagado';
  EXCEPTION
    WHEN insufficient_privilege THEN
      IF SQLERRM <> 'resolved_by must be the authenticated user' THEN
        RAISE;
      END IF;
  END;
  RAISE NOTICE 'OK resolved_by: só muda para o próprio usuário';
END;
$$;

RESET ROLE;

-- Outro gestor edita uma sugestão já resolvida sem tocar em `resolved_by`: a
-- guarda é da coluna, não da linha.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"user_schema_master","supabase_uid":"81000000-0000-0000-0000-000000000004"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count int;
  v_status text;
BEGIN
  UPDATE public.schema_suggestions
  SET rejection_reason = 'motivo corrigido'
  WHERE id = '85000000-0000-0000-0000-000000000012';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FALHOU resolved_by: edição de outra coluna foi barrada';
  END IF;

  SELECT r.status INTO v_status
  FROM public.resolve_schema_suggestion(
    '85000000-0000-0000-0000-000000000013',
    '82000000-0000-0000-0000-000000000009',
    0,
    '81000000-0000-0000-0000-000000000004'
  ) AS r;
  IF v_status IS DISTINCT FROM 'saved' THEN
    RAISE EXCEPTION 'FALHOU resolve master: recebeu %', v_status;
  END IF;
  RAISE NOTICE 'OK resolve master: resolve em nome próprio';
END;
$$;

RESET ROLE;

-- ----- Serviço: resolve em nome de quem decidiu -----
-- Os claims de usuário ficam de propósito no segundo passo: quem decide é o
-- papel da requisição, não o que sobrou no contexto da sessão.
SELECT set_config('request.jwt.claims', '{}', true);
SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_status text;
BEGIN
  SELECT r.status INTO v_status
  FROM public.resolve_schema_suggestion(
    '85000000-0000-0000-0000-000000000014',
    '82000000-0000-0000-0000-000000000009',
    0,
    '81000000-0000-0000-0000-000000000001'
  ) AS r;
  IF v_status IS DISTINCT FROM 'saved' THEN
    RAISE EXCEPTION 'FALHOU resolve serviço: recebeu %', v_status;
  END IF;

  PERFORM set_config(
    'request.jwt.claims',
    '{"sub":"user_schema_researcher","supabase_uid":"81000000-0000-0000-0000-000000000002"}',
    true
  );
  UPDATE public.schema_suggestions
  SET status = 'approved',
      resolved_by = '81000000-0000-0000-0000-000000000001',
      resolved_at = now()
  WHERE id = '85000000-0000-0000-0000-000000000011';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FALHOU resolve serviço: UPDATE direto não gravou';
  END IF;
  RAISE NOTICE 'OK resolve serviço: service_role grava a autoria informada';
END;
$$;

RESET ROLE;

ROLLBACK;
