-- Remove a conta-alias: a tabela `member_email_links` e tudo o que só existia
-- por causa dela.
--
-- O vínculo deixava uma segunda conta agir como um membro do projeto. Nunca foi
-- usado (0 linhas e 0 inserções em produção), e o app parou de criar, ler e
-- resolver vínculo nos PRs #1065 e #1068: a conta logada é a única identidade
-- de alguém num projeto. O banco ainda resolvia o vínculo em cada policy.
--
-- O que muda para quem usa: nada. Com a tabela vazia, cada função abaixo já
-- devolvia o mesmo que devolve sem o ramo do vínculo.
--
-- As funções partem da definição em produção, menos as linhas do vínculo.

BEGIN;

SET LOCAL lock_timeout = '10s';

-- O DROP TABLE trava as tabelas que a FK referencia, e a policy de profiles e
-- os gatilhos de project_members também pedem trava exclusiva. Tomar todas de
-- início, na ordem em que as leituras do app as alcançam, evita deadlock com
-- uma leitura no meio do caminho.
LOCK TABLE public.projects, public.profiles, public.project_members,
  public.member_email_links IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.member_email_links) THEN
    RAISE EXCEPTION
      'member_email_links tem linhas: alguém criou vínculo, e removê-lo tira o acesso dessa conta';
  END IF;
END;
$$;

-- ---------- Funções e gatilhos que só existiam para o vínculo ----------

DROP FUNCTION public.unify_project_members(uuid, uuid, uuid, uuid, text, uuid, bigint);
DROP FUNCTION public.preview_project_member_unification(uuid, uuid, uuid);
DROP FUNCTION public.write_member_email_link_with_identity_proof(
  uuid, uuid, text, uuid, uuid, uuid, uuid, bigint
);

-- Quem revoga o acesso é begin_clerk_user_revocation, que marca o mapping como
-- excluído. A segunda fase só desligava vínculos.
DROP FUNCTION public.complete_clerk_user_revocation(text, uuid);

-- ---------- Uma identidade por conta ----------
CREATE OR REPLACE FUNCTION public.auth_user_project_memberships()
 RETURNS TABLE(project_id uuid, user_id uuid, role text, can_arbitrate boolean, can_resolve boolean, can_compare boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER ROWS 16
 SET search_path TO ''
AS $function$
  SELECT
    pm.project_id,
    pm.user_id,
    pm.role,
    pm.can_arbitrate,
    pm.can_resolve,
    pm.can_compare
  FROM public.project_members AS pm
  WHERE pm.user_id = (SELECT public.clerk_uid())
$function$;

-- A policy de profiles mostrava também a conta vinculada a um projeto acessível.
ALTER POLICY "Users and teammates view profiles" ON public.profiles
  USING (
    id = (SELECT public.clerk_uid())
    OR (SELECT public.is_master())
    OR EXISTS (
      SELECT 1
      FROM public.project_members AS teammate
      WHERE teammate.user_id = profiles.id
        AND teammate.project_id IN (
          SELECT accessible.project_id
          FROM public.auth_user_accessible_project_ids() AS accessible(project_id)
        )
    )
  );

-- auth_user_member_identity_ids(projeto) devolvia as identidades da conta num
-- projeto. Sem vínculo é a própria conta, então os três usos passam a comparar
-- com clerk_uid() e o helper sai.
CREATE OR REPLACE FUNCTION public.enforce_project_members_column_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  -- Sem JWT do Clerk (service role, migrations, scripts admin) bypassa.
  IF public.clerk_uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Master mantém permissão ampla, inclusive para alterar o próprio papel.
  IF public.is_master() THEN
    RETURN NEW;
  END IF;

  IF OLD.user_id = public.clerk_uid() THEN
    RAISE EXCEPTION 'Members cannot change their own role on project_members'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_value_equivalences(p_rows jsonb)
 RETURNS TABLE(field_name text, value_a jsonb, value_b jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- As colunas de saida tem os nomes das colunas da tabela.
#variable_conflict use_column
BEGIN
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_rows must be a JSON array';
  END IF;

  -- Quem marca em nome proprio num projeto a que tem acesso, ou coordenacao,
  -- criadora ou master.
  IF SESSION_USER <> 'postgres'
     AND auth.role() IS DISTINCT FROM 'service_role'
     AND EXISTS (
       SELECT 1
       FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
       WHERE NOT (
         (
           (row->>'reviewer_id')::UUID = public.clerk_uid()
           AND (row->>'project_id')::UUID IN (
             SELECT public.auth_user_accessible_project_ids()
           )
         )
         OR (row->>'project_id')::UUID IN (
           SELECT public.auth_user_coordinator_project_ids()
         )
         OR (row->>'project_id')::UUID IN (
           SELECT project.id
           FROM public.projects AS project
           WHERE project.created_by = public.clerk_uid()
         )
         OR public.is_master()
       )
     ) THEN
    RAISE EXCEPTION 'not allowed to record equivalences for this reviewer/project';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
    WHERE row->>'source' IS NULL
       OR row->>'source' NOT IN ('comparacao', 'llm_insights')
  ) THEN
    RAISE EXCEPTION 'invalid equivalence source';
  END IF;

  -- Serializa as escritas no mesmo (projeto, campo).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'value_equivalence:' || cells.project_id || ':' || cells.field_name,
      0
    )
  )
  FROM (
    SELECT DISTINCT
      row->>'project_id' AS project_id,
      row->>'field_name' AS field_name
    FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
    ORDER BY project_id, field_name
  ) AS cells;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
    LEFT JOIN public.responses AS response_a
      ON response_a.id = (row->>'response_a_id')::UUID
    LEFT JOIN public.responses AS response_b
      ON response_b.id = (row->>'response_b_id')::UUID
    WHERE response_a.id IS NULL
       OR response_b.id IS NULL
       OR response_a.project_id IS DISTINCT FROM (row->>'project_id')::UUID
       OR response_b.project_id IS DISTINCT FROM (row->>'project_id')::UUID
       OR response_a.document_id IS DISTINCT FROM (row->>'document_id')::UUID
       OR response_b.document_id IS DISTINCT FROM (row->>'document_id')::UUID
       OR NOT (response_a.answers ? (row->>'field_name'))
       OR NOT (response_b.answers ? (row->>'field_name'))
  ) THEN
    RAISE EXCEPTION 'equivalence responses must belong to the declared project and document and answer the field';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
    LEFT JOIN public.projects AS project
      ON project.id = (row->>'project_id')::UUID
    LEFT JOIN public.responses AS response_a
      ON response_a.id = (row->>'response_a_id')::UUID
    LEFT JOIN public.responses AS response_b
      ON response_b.id = (row->>'response_b_id')::UUID
    CROSS JOIN LATERAL (
      SELECT public.pydantic_field_by_name(project.pydantic_fields, row->>'field_name') AS value
    ) AS field
    WHERE field.value ->> 'hash' IS NULL
       OR NOT public.response_answers_current_question(response_a.answer_field_hashes, field.value)
       OR NOT public.response_answers_current_question(response_b.answer_field_hashes, field.value)
  ) THEN
    RAISE EXCEPTION 'Uma das respostas foi dada a outra versão da pergunta e não pode ser marcada como equivalente. Só respostas à versão atual da pergunta podem ser fundidas com "=".'
      USING ERRCODE = '23514';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT DISTINCT ON (
      project.id, field.name,
      LEAST(response_a.answers -> field.name, response_b.answers -> field.name),
      GREATEST(response_a.answers -> field.name, response_b.answers -> field.name)
    )
      project.id AS project_id,
      field.name AS field_name,
      field.hash AS field_hash,
      LEAST(response_a.answers -> field.name, response_b.answers -> field.name) AS value_a,
      GREATEST(response_a.answers -> field.name, response_b.answers -> field.name) AS value_b,
      (row->>'reviewer_id')::UUID AS reviewer_id,
      row->>'source' AS source,
      (row->>'document_id')::UUID AS origin_document_id
    FROM pg_catalog.jsonb_array_elements(p_rows) AS rows(row)
    JOIN public.projects AS project ON project.id = (row->>'project_id')::UUID
    JOIN public.responses AS response_a ON response_a.id = (row->>'response_a_id')::UUID
    JOIN public.responses AS response_b ON response_b.id = (row->>'response_b_id')::UUID
    CROSS JOIN LATERAL (
      SELECT
        row->>'field_name' AS name,
        public.pydantic_field_by_name(project.pydantic_fields, row->>'field_name') ->> 'hash' AS hash
    ) AS field
    WHERE (response_a.answers -> field.name) IS DISTINCT FROM (response_b.answers -> field.name)
  ),
  inserted AS (
    INSERT INTO public.value_equivalences (
      project_id, field_name, field_hash, value_a, value_b,
      reviewer_id, source, origin_document_id
    )
    SELECT
      candidates.project_id, candidates.field_name, candidates.field_hash,
      candidates.value_a, candidates.value_b, candidates.reviewer_id,
      candidates.source, candidates.origin_document_id
    FROM candidates
    ON CONFLICT (
      project_id, field_name, field_hash,
      (pg_catalog.md5(value_a::TEXT)), (pg_catalog.md5(value_b::TEXT))
    ) DO NOTHING
    RETURNING
      public.value_equivalences.field_name,
      public.value_equivalences.value_a,
      public.value_equivalences.value_b
  )
  SELECT inserted.field_name, inserted.value_a, inserted.value_b FROM inserted;
END;
$function$;

CREATE OR REPLACE FUNCTION public.remove_value_equivalence(p_project_id uuid, p_equivalence_id uuid)
 RETURNS TABLE(field_name text, field_hash text, value_a jsonb, value_b jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- As colunas de saida tem os nomes das colunas da tabela.
#variable_conflict use_column
DECLARE
  v_removed public.value_equivalences%ROWTYPE;
BEGIN
  SELECT equivalence.*
  INTO v_removed
  FROM public.value_equivalences AS equivalence
  WHERE equivalence.id = p_equivalence_id
    AND equivalence.project_id = p_project_id
    AND (
      (
        equivalence.reviewer_id = public.clerk_uid()
        AND equivalence.project_id IN (SELECT public.auth_user_project_ids())
      )
      OR equivalence.project_id IN (
        SELECT public.auth_user_coordinator_or_creator_project_ids()
      )
      OR public.is_master()
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- O gatilho de historico grava 'manually_removed' quando o motivo nao vem.
  DELETE FROM public.value_equivalences AS equivalence
  WHERE equivalence.id = p_equivalence_id;

  DELETE FROM public.field_reviews AS review
  WHERE review.project_id = p_project_id
    AND review.field_name = v_removed.field_name
    AND review.field_hash = v_removed.field_hash
    AND review.self_verdict = 'equivalente'
    AND LEAST(review.human_answer_snapshot, review.llm_answer_snapshot) = v_removed.value_a
    AND GREATEST(review.human_answer_snapshot, review.llm_answer_snapshot) = v_removed.value_b;

  RETURN QUERY SELECT v_removed.field_name, v_removed.field_hash, v_removed.value_a, v_removed.value_b;
END;
$function$;

DROP FUNCTION public.auth_user_member_identity_ids(uuid);

CREATE OR REPLACE FUNCTION public.remove_project_member(p_member_id uuid)
 RETURNS TABLE(project_id uuid)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_project_id uuid;
  v_user_id uuid;
BEGIN
  -- A RLS continua valendo (SECURITY INVOKER), então este SELECT só enxerga o
  -- que o chamador poderia enxergar.
  SELECT pm.project_id, pm.user_id
  INTO v_project_id, v_user_id
  FROM public.project_members AS pm
  WHERE pm.id = p_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT (SELECT public.is_master()) AND v_user_id = public.clerk_uid() THEN
    RAISE EXCEPTION 'Você não pode remover sua própria associação ao projeto.'
      USING ERRCODE = '42501';
  END IF;

  -- As pendências saem pelo trigger BEFORE DELETE. Repetir isso aqui criaria
  -- uma segunda fonte da mesma regra.
  DELETE FROM public.project_members AS pm
  WHERE pm.id = p_member_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT v_project_id;
END;
$function$;

-- ---------- project_members: resta a imutabilidade da identidade ----------
-- No INSERT a função só recusava a conta já vinculada; no UPDATE ela recusa
-- trocar projeto ou pessoa de uma linha, e isso continua.
-- A trava antes de cada escrita impedia que um vínculo e uma membership da mesma
-- conta nascessem ao mesmo tempo. add_project_member_with_identity_proof, que lê
-- a identidade antes de gravar, toma a mesma trava por conta própria.

DROP TRIGGER lock_project_members_identity_changes_trigger ON public.project_members;
DROP TRIGGER enforce_terminal_project_membership_insert_trigger ON public.project_members;
ALTER TRIGGER enforce_terminal_project_membership_update_trigger ON public.project_members
  RENAME TO enforce_immutable_project_membership_trigger;
ALTER FUNCTION public.enforce_terminal_project_membership()
  RENAME TO enforce_immutable_project_membership;

CREATE OR REPLACE FUNCTION public.enforce_immutable_project_membership()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF OLD.project_id IS DISTINCT FROM NEW.project_id
     OR OLD.user_id IS DISTINCT FROM NEW.user_id
  THEN
    RAISE EXCEPTION 'project_id e user_id de uma membership são imutáveis'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

-- ---------- Sincronização com o Clerk ----------
-- `p_verified_emails` só servia ao vínculo e deixa de ser lido nas duas fases.
-- O parâmetro fica porque o app o envia por nome, e trocar a assinatura
-- derrubaria o login entre a migration e o deploy.

CREATE OR REPLACE FUNCTION public.begin_clerk_access_snapshot(p_clerk_user_id text, p_supabase_user_id uuid, p_snapshot_version bigint, p_verified_emails text[])
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_current_snapshot_version BIGINT;
  v_clerk_deleted BOOLEAN;
  v_access_sync_version INTEGER;
BEGIN
  IF p_snapshot_version < 0 THEN
    RAISE EXCEPTION 'snapshot Clerk inválido' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('canonical-project-identity', 0)
  );

  SELECT
    mapping.access_snapshot_version,
    mapping.clerk_deleted,
    mapping.access_sync_version
  INTO
    v_current_snapshot_version,
    v_clerk_deleted,
    v_access_sync_version
  FROM public.clerk_user_mapping mapping
  WHERE mapping.clerk_user_id = p_clerk_user_id
    AND mapping.supabase_user_id = p_supabase_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'mapping Clerk-Supabase inexistente'
      USING ERRCODE = '23503';
  END IF;

  IF v_clerk_deleted OR v_current_snapshot_version > p_snapshot_version THEN
    RETURN false;
  END IF;

  -- Replay da geração já concluída é no-op DE SUCESSO, não recomeço nem
  -- conflito. A versão vem do `updatedAt` do Clerk e o Svix entrega
  -- at-least-once, então a mesma versão chega mais de uma vez. Duas proteções
  -- compostas: (1) o marker NÃO cai para 0 — sem isso a reentrega revogava o
  -- acesso de conta já sincronizada até a fase 2 refazer a concessão; (2) o
  -- retorno segue TRUE — devolver false aqui classificava o estado convergido
  -- (o estado normal de toda conta estável) como "superseded" nos callers,
  -- fazendo addMember falhar para sempre, o webhook responder 500 em loop de
  -- reentrega e o reparo de metadata (que vive depois da fase 2 no caller)
  -- ficar inalcançável. A fase 2 é idempotente sobre a mesma geração, então
  -- seguir adiante sem resetar o marker é seguro.
  IF NOT (
    v_current_snapshot_version = p_snapshot_version
    AND v_access_sync_version >= 1
  ) THEN
    UPDATE public.clerk_user_mapping
    SET access_sync_version = 0,
        access_snapshot_version = p_snapshot_version
    WHERE clerk_user_id = p_clerk_user_id
      AND supabase_user_id = p_supabase_user_id;
  END IF;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_clerk_access_snapshot(p_clerk_user_id text, p_supabase_user_id uuid, p_snapshot_version bigint, p_verified_emails text[], p_first_name text, p_last_name text, p_activate boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_current_snapshot_version BIGINT;
  v_clerk_deleted BOOLEAN;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('canonical-project-identity', 0)
  );

  SELECT mapping.access_snapshot_version, mapping.clerk_deleted
  INTO v_current_snapshot_version, v_clerk_deleted
  FROM public.clerk_user_mapping mapping
  WHERE mapping.clerk_user_id = p_clerk_user_id
    AND mapping.supabase_user_id = p_supabase_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'mapping Clerk-Supabase inexistente'
      USING ERRCODE = '23503';
  END IF;

  IF v_clerk_deleted OR v_current_snapshot_version <> p_snapshot_version THEN
    RETURN false;
  END IF;

  IF p_activate THEN
    UPDATE public.profiles AS profile
    SET first_name = p_first_name,
        last_name = p_last_name,
        activated_at = COALESCE(
          profile.activated_at,
          pg_catalog.statement_timestamp()
        )
    WHERE profile.id = p_supabase_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'profile Supabase inexistente'
        USING ERRCODE = '23503';
    END IF;

    UPDATE public.clerk_user_mapping
    SET access_sync_version = 1
    WHERE clerk_user_id = p_clerk_user_id
      AND supabase_user_id = p_supabase_user_id
      AND access_snapshot_version = p_snapshot_version
      AND NOT clerk_deleted;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'mapping Clerk-Supabase mudou durante a reconciliação'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_clerk_supabase_identity(p_clerk_user_id text, p_email text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_email TEXT := pg_catalog.lower(pg_catalog.btrim(p_email));
  v_existing_uid UUID;
  v_profile_id UUID;
  v_activated_at TIMESTAMPTZ;
  v_profile_count INTEGER;
BEGIN
  IF NULLIF(v_email, '') IS NULL THEN
    RAISE EXCEPTION 'e-mail canônico é obrigatório'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('canonical-project-identity', 0)
  );

  SELECT mapping.supabase_user_id
  INTO v_existing_uid
  FROM public.clerk_user_mapping mapping
  WHERE mapping.clerk_user_id = p_clerk_user_id
  FOR UPDATE;

  IF FOUND THEN
    RETURN v_existing_uid;
  END IF;

  -- Trava todos os candidatos antes de contar: duplicidade administrativa de
  -- profile também falha fechada, sem escolher um UUID arbitrário.
  PERFORM 1
  FROM public.profiles profile
  WHERE pg_catalog.lower(pg_catalog.btrim(profile.email)) = v_email
  ORDER BY profile.id
  FOR UPDATE;

  SELECT count(*)
  INTO v_profile_count
  FROM public.profiles profile
  WHERE pg_catalog.lower(pg_catalog.btrim(profile.email)) = v_email;

  IF v_profile_count = 0 THEN
    RETURN NULL;
  END IF;
  IF v_profile_count > 1 THEN
    RAISE EXCEPTION 'mais de um profile possui o e-mail informado'
      USING ERRCODE = '23514';
  END IF;

  SELECT profile.id, profile.activated_at
  INTO STRICT v_profile_id, v_activated_at
  FROM public.profiles profile
  WHERE pg_catalog.lower(pg_catalog.btrim(profile.email)) = v_email;

  IF v_activated_at IS NOT NULL THEN
    RAISE EXCEPTION 'profile ativo não pode ser reclamado por e-mail'
      USING ERRCODE = '23514';
  END IF;

  PERFORM 1
  FROM public.clerk_user_mapping mapping
  WHERE mapping.supabase_user_id = v_profile_id
  FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION 'placeholder já pertence a outra conta Clerk'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.clerk_user_mapping (
    clerk_user_id,
    supabase_user_id,
    access_sync_version,
    access_snapshot_version,
    clerk_deleted
  ) VALUES (
    p_clerk_user_id,
    v_profile_id,
    0,
    0,
    false
  );

  RETURN v_profile_id;
END;
$function$;

DROP FUNCTION public.reconcile_member_email_links(uuid, text[]);
DROP FUNCTION public.normalized_verified_emails(text[]);

-- ---------- Auto-revisão: o último dono do campo é a própria conta ----------

CREATE OR REPLACE FUNCTION public.reconcile_auto_review_cycles(p_groups jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_group JSONB;
  v_human public.responses%ROWTYPE;
  v_llm public.responses%ROWTYPE;
  v_field_names TEXT[];
  v_divergent TEXT[];
  v_created INTEGER := 0;
  v_superseded INTEGER := 0;
  v_unchanged INTEGER := 0;
  v_count INTEGER;
  v_created_in_group INTEGER;
  v_current_equivalence_ids JSONB;
  v_project_pydantic_hash TEXT;
  v_project_fields JSONB;
BEGIN
  IF p_groups IS NULL OR pg_catalog.jsonb_typeof(p_groups) <> 'array' THEN
    RAISE EXCEPTION 'p_groups must be a JSON array';
  END IF;

  FOR v_group IN
    SELECT item
    FROM pg_catalog.jsonb_array_elements(p_groups) AS items(item)
    ORDER BY item->>'human_response_id', item->>'llm_response_id'
  LOOP
    v_created_in_group := 0;

    SELECT * INTO v_human
    FROM public.responses
    WHERE id = (v_group->>'human_response_id')::UUID
    FOR UPDATE;

    SELECT * INTO v_llm
    FROM public.responses
    WHERE id = (v_group->>'llm_response_id')::UUID
    FOR UPDATE;

    IF v_human.id IS NULL
       OR v_llm.id IS NULL
       OR v_human.respondent_type <> 'humano'
       OR v_llm.respondent_type <> 'llm'
       OR v_human.respondent_id IS NULL
       OR v_human.is_latest IS DISTINCT FROM true
       OR v_llm.is_latest IS DISTINCT FROM true
       OR v_human.project_id IS DISTINCT FROM v_llm.project_id
       OR v_human.document_id IS DISTINCT FROM v_llm.document_id THEN
      RAISE EXCEPTION 'auto-review responses must be current human/LLM rows from the same project and document';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        v_human.project_id::TEXT || ':' || v_human.document_id::TEXT,
        0
      )
    );

    SELECT COALESCE(pg_catalog.array_agg(DISTINCT name ORDER BY name), ARRAY[]::TEXT[])
    INTO v_field_names
    FROM pg_catalog.jsonb_array_elements_text(
      COALESCE(v_group->'field_names', '[]'::JSONB)
    ) AS names(name);

    SELECT COALESCE(pg_catalog.array_agg(DISTINCT name ORDER BY name), ARRAY[]::TEXT[])
    INTO v_divergent
    FROM pg_catalog.jsonb_array_elements_text(
      COALESCE(v_group->'divergent_field_names', '[]'::JSONB)
    ) AS names(name);

    IF EXISTS (
      SELECT 1 FROM pg_catalog.unnest(v_divergent) AS divergent(name)
      WHERE NOT (divergent.name = ANY(v_field_names))
    ) THEN
      RAISE EXCEPTION 'divergent fields must be a subset of field_names';
    END IF;

    IF NOT (
      v_group ? 'expected_human_updated_at'
      AND v_group ? 'expected_llm_updated_at'
      AND v_group ? 'expected_project_pydantic_hash'
      AND v_group ? 'expected_equivalence_ids'
    ) THEN
      RAISE EXCEPTION 'auto-review reconciliation requires versioned inputs';
    END IF;

    SELECT project.pydantic_hash, project.pydantic_fields
    INTO v_project_pydantic_hash, v_project_fields
    FROM public.projects AS project
    WHERE project.id = v_human.project_id;

    -- As equivalencias de valor que o worker usou para este documento (as das
    -- classes dos valores do humano e do LLM, calculadas no TS, onde a chave
    -- normalizada vive) ainda existem. Desfazer uma delas recusa a
    -- reconciliacao; criar uma nova nao precisa recusar, porque a propagacao
    -- da criacao reenfileira o documento com outro `requested_at`, e o ACK
    -- desta leitura nao apaga o pedido novo. Conferir so as do documento, e
    -- nao todas as do projeto, evita que um "=" em outro documento derrube
    -- toda reconciliacao em curso.
    SELECT COALESCE(
      pg_catalog.jsonb_agg(locked.id::TEXT ORDER BY locked.id),
      '[]'::JSONB
    )
    INTO v_current_equivalence_ids
    FROM (
      SELECT equivalence.id
      FROM public.value_equivalences AS equivalence
      WHERE equivalence.project_id = v_human.project_id
        AND equivalence.id::TEXT IN (
          SELECT expected.id
          FROM pg_catalog.jsonb_array_elements_text(
            COALESCE(v_group->'expected_equivalence_ids', '[]'::JSONB)
          ) AS expected(id)
        )
      ORDER BY equivalence.id
      FOR SHARE
    ) AS locked;

    IF v_human.updated_at IS DISTINCT FROM
         (v_group->>'expected_human_updated_at')::TIMESTAMPTZ
       OR v_llm.updated_at IS DISTINCT FROM
         (v_group->>'expected_llm_updated_at')::TIMESTAMPTZ
       OR v_project_pydantic_hash IS DISTINCT FROM
         v_group->>'expected_project_pydantic_hash'
       OR v_current_equivalence_ids IS DISTINCT FROM
         COALESCE(v_group->'expected_equivalence_ids', '[]'::JSONB) THEN
      RAISE EXCEPTION 'auto-review reconciliation inputs changed; retry required';
    END IF;

    WITH changed AS (
      UPDATE public.field_reviews AS review
      SET superseded_at = pg_catalog.now(),
          superseded_reason = CASE
            WHEN public.pydantic_field_by_name(v_project_fields, review.field_name) IS NULL
            THEN 'field_removed'
            WHEN NOT (review.field_name = ANY(v_divergent))
            THEN 'no_longer_divergent'
            WHEN review.human_response_id <> v_human.id
              OR review.human_answer_snapshot IS DISTINCT FROM
                 v_human.answers -> review.field_name
            THEN 'answer_changed'
            WHEN review.llm_response_id <> v_llm.id
              OR review.llm_answer_snapshot IS DISTINCT FROM
                 v_llm.answers -> review.field_name
              OR review.llm_justification_snapshot IS DISTINCT FROM
                 v_llm.justifications -> review.field_name
            THEN 'llm_changed'
            ELSE 'question_changed'
          END
      WHERE review.project_id = v_human.project_id
        AND review.document_id = v_human.document_id
        AND review.self_reviewer_id = v_human.respondent_id
        AND review.superseded_at IS NULL
        AND (
          NOT (review.field_name = ANY(v_divergent))
          OR review.human_response_id <> v_human.id
          OR review.llm_response_id <> v_llm.id
          OR review.human_answer_snapshot IS DISTINCT FROM
             v_human.answers -> review.field_name
          OR review.llm_answer_snapshot IS DISTINCT FROM
             v_llm.answers -> review.field_name
          OR review.llm_justification_snapshot IS DISTINCT FROM
             v_llm.justifications -> review.field_name
          OR NOT public.field_review_question_current(
            review.field_hash,
            public.pydantic_field_by_name(v_project_fields, review.field_name)
          )
        )
      RETURNING 1
    )
    SELECT count(*)::INTEGER INTO v_count FROM changed;
    v_superseded := v_superseded + v_count;

    INSERT INTO public.field_review_cycle_history_entries
    SELECT review.*
    FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL
      AND review.field_name = ANY(v_divergent)
    ON CONFLICT (id) DO NOTHING;

    DELETE FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL
      AND NOT (review.field_name = ANY(v_divergent));

    UPDATE public.field_reviews AS review
    SET id = pg_catalog.gen_random_uuid(),
        human_response_id = v_human.id,
        llm_response_id = v_llm.id,
        cycle_no = review.cycle_no + 1,
        human_answer_snapshot = v_human.answers -> review.field_name,
        llm_answer_snapshot = v_llm.answers -> review.field_name,
        llm_justification_snapshot = v_llm.justifications -> review.field_name,
        snapshot_reliable = true,
        self_verdict = NULL,
        self_reviewed_at = NULL,
        self_justification = NULL,
        arbitrator_id = NULL,
        blind_verdict = NULL,
        blind_decided_at = NULL,
        final_verdict = NULL,
        final_decided_at = NULL,
        question_improvement_suggestion = NULL,
        arbitrator_comment = NULL,
        created_at = pg_catalog.now(),
        superseded_at = NULL,
        superseded_reason = NULL
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_created_in_group := v_created_in_group + v_count;
    v_created := v_created + v_count;

    WITH candidates AS (
      SELECT field_name
      FROM pg_catalog.unnest(v_divergent) AS fields(field_name)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS current_review
        WHERE current_review.document_id = v_human.document_id
          AND current_review.field_name = fields.field_name
          AND current_review.superseded_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS other_review
        WHERE other_review.document_id = v_human.document_id
          AND other_review.field_name = fields.field_name
          AND other_review.self_reviewer_id <> v_human.respondent_id
      )
      -- Preferência do último dono do histórico (regra no cabeçalho de
      -- 20261222193000_auto_review_cycle_without_history_owner.sql): só
      -- bloqueia quando ele está neste lote divergindo no campo.
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT history.self_reviewer_id AS user_id
          FROM public.field_review_cycle_history_entries AS history
          WHERE history.document_id = v_human.document_id
            AND history.field_name = fields.field_name
          ORDER BY history.cycle_no DESC
          LIMIT 1
        ) AS last_owner
        JOIN public.responses AS owner_response
          ON owner_response.respondent_id = last_owner.user_id
        JOIN pg_catalog.jsonb_array_elements(p_groups) AS owner_group(item)
          ON owner_response.id = (owner_group.item->>'human_response_id')::UUID
        WHERE owner_group.item->'divergent_field_names' ? fields.field_name
          AND owner_response.document_id = v_human.document_id
          AND last_owner.user_id <> v_human.respondent_id
      )
    ), inserted AS (
      INSERT INTO public.field_reviews (
        project_id,
        document_id,
        field_name,
        human_response_id,
        llm_response_id,
        self_reviewer_id
      )
      SELECT
        v_human.project_id,
        v_human.document_id,
        candidate.field_name,
        v_human.id,
        v_llm.id,
        v_human.respondent_id
      FROM candidates AS candidate
      ON CONFLICT (document_id, field_name) DO NOTHING
      RETURNING 1
    )
    SELECT count(*)::INTEGER INTO v_count FROM inserted;
    v_created_in_group := v_created_in_group + v_count;
    v_created := v_created + v_count;

    SELECT count(*)::INTEGER INTO v_count
    FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NULL
      AND review.field_name = ANY(v_divergent);
    v_unchanged := v_unchanged + GREATEST(v_count - v_created_in_group, 0);

    -- Temporary compatibility projection for the frontend deployed before this
    -- migration.  The cycle-aware frontend does not read this assignment.
    INSERT INTO public.assignments (
      project_id, document_id, user_id, type, status
    )
    SELECT
      v_human.project_id,
      v_human.document_id,
      v_human.respondent_id,
      'auto_revisao',
      'pendente'
    WHERE EXISTS (
      SELECT 1
      FROM public.field_reviews AS review
      WHERE review.project_id = v_human.project_id
        AND review.document_id = v_human.document_id
        AND review.self_reviewer_id = v_human.respondent_id
        AND review.superseded_at IS NULL
        AND review.self_verdict IS NULL
    )
    ON CONFLICT (document_id, user_id, type, round_id) DO UPDATE
    SET status = 'pendente', completed_at = NULL;

    UPDATE public.assignments AS assignment
    SET status = 'concluido', completed_at = pg_catalog.now()
    WHERE assignment.project_id = v_human.project_id
      AND assignment.document_id = v_human.document_id
      AND assignment.user_id = v_human.respondent_id
      AND assignment.type = 'auto_revisao'
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS review
        WHERE review.project_id = assignment.project_id
          AND review.document_id = assignment.document_id
          AND review.self_reviewer_id = assignment.user_id
          AND review.superseded_at IS NULL
          AND review.self_verdict IS NULL
      );

    DELETE FROM public.assignments AS assignment
    WHERE assignment.project_id = v_human.project_id
      AND assignment.document_id = v_human.document_id
      AND assignment.type = 'arbitragem'
      AND assignment.status <> 'concluido'
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS review
        WHERE review.project_id = assignment.project_id
          AND review.document_id = assignment.document_id
          AND review.arbitrator_id = assignment.user_id
          AND review.superseded_at IS NULL
          AND review.final_verdict IS NULL
      );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'created', v_created,
    'superseded', v_superseded,
    'unchanged', v_unchanged
  );
END;
$function$;

-- ---------- A tabela ----------

DROP TABLE public.member_email_links;
DROP FUNCTION public.enforce_terminal_member_email_alias();
DROP FUNCTION public.lock_project_identity_changes();

-- Corpo plpgsql não registra dependência: uma função esquecida só falharia na
-- primeira chamada.
DO $$
DECLARE
  v_leftover TEXT;
BEGIN
  SELECT pg_catalog.string_agg(function.oid::regprocedure::TEXT, ', ')
  INTO v_leftover
  FROM pg_catalog.pg_proc AS function
  WHERE function.pronamespace = 'public'::regnamespace
    AND function.prosrc ~ ('member_email_links|auth_user_member_identity_ids'
      || '|normalized_verified_emails|unify_project_members'
      || '|preview_project_member_unification|complete_clerk_user_revocation'
      || '|write_member_email_link_with_identity_proof'
      || '|enforce_terminal_|lock_project_identity_changes');
  IF v_leftover IS NOT NULL THEN
    RAISE EXCEPTION 'Funções que ainda usam a conta-alias: %', v_leftover;
  END IF;
END;
$$;

COMMIT;
