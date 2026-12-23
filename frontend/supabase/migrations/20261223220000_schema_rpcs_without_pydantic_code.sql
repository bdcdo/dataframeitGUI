-- RPCs de schema sem o código Pydantic gerado.
--
-- O schema é `projects.pydantic_fields`; o código era derivado dele e servia a
-- uma tela que saiu. As funções nascem com assinatura própria, ao lado das que
-- recebem `p_pydantic_code`, para o app publicado e o novo salvarem durante o
-- deploy. Aplicar ANTES do deploy; as antigas saem em 20261223230000.
--
-- Os corpos são os vigentes, menos a exigência e a gravação do código e do hash.
--
-- Reverter: DROP das duas funções criadas aqui.

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.commit_project_schema(p_project_id uuid, p_expected_revision bigint, p_pydantic_fields jsonb, p_version_major integer, p_version_minor integer, p_version_patch integer, p_change_type text, p_log_entries jsonb, p_changed_by uuid)
 RETURNS TABLE(status text, schema_revision bigint, pydantic_fields jsonb, schema_version_major integer, schema_version_minor integer, schema_version_patch integer)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid;
  v_status text;
  v_revision bigint;
  v_fields jsonb;
  v_major int;
  v_minor int;
  v_patch int;
BEGIN
  IF p_change_type IS NULL
     OR p_change_type NOT IN ('major', 'minor', 'patch') THEN
    RAISE EXCEPTION 'Invalid schema change_type: %', p_change_type
      USING ERRCODE = '22023';
  END IF;

  IF p_pydantic_fields IS NULL
     OR jsonb_typeof(p_pydantic_fields) <> 'array' THEN
    RAISE EXCEPTION 'p_pydantic_fields must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF p_log_entries IS NULL
     OR jsonb_typeof(p_log_entries) <> 'array'
     OR jsonb_array_length(p_log_entries) = 0 THEN
    RAISE EXCEPTION 'p_log_entries must be a non-empty JSON array'
      USING ERRCODE = '22023';
  END IF;

  -- Antes do gate: a autoria é do payload, não do projeto, e recusá-la aqui
  -- evita travar a linha por uma chamada que nunca poderia escrever. A RPC tem
  -- GRANT para `authenticated`, ou seja, é chamável direto via PostgREST — sem
  -- isto, quem tem JWT poderia assinar no schema_change_log uma mudança em nome
  -- de outra pessoa.
  v_uid := public.clerk_uid();
  IF v_uid IS NOT NULL AND p_changed_by IS DISTINCT FROM v_uid THEN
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
  FROM public.schema_write_gate(
    p_project_id,
    p_expected_revision,
    p_version_major,
    p_version_minor,
    p_version_patch
  ) AS g;

  IF v_status <> 'ok' THEN
    RETURN QUERY
      SELECT v_status, v_revision, v_fields, v_major, v_minor, v_patch;
    RETURN;
  END IF;

  IF (p_change_type = 'major' AND
      (p_version_major, p_version_minor, p_version_patch)
        IS DISTINCT FROM (v_major + 1, 0, 0))
     OR (p_change_type = 'minor' AND
         (p_version_major, p_version_minor, p_version_patch)
           IS DISTINCT FROM (v_major, v_minor + 1, 0))
     OR (p_change_type = 'patch' AND
         (p_version_major, p_version_minor, p_version_patch)
           IS DISTINCT FROM (v_major, v_minor, v_patch + 1)) THEN
    RAISE EXCEPTION
      'Schema change_type % does not match version transition %.%.% -> %.%.%',
      p_change_type, v_major, v_minor, v_patch,
      p_version_major, p_version_minor, p_version_patch
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.projects AS p
  SET pydantic_fields = p_pydantic_fields,
      schema_version_major = p_version_major,
      schema_version_minor = p_version_minor,
      schema_version_patch = p_version_patch,
      schema_revision = v_revision + 1
  WHERE p.id = p_project_id
  RETURNING p.schema_revision,
            p.pydantic_fields,
            p.schema_version_major,
            p.schema_version_minor,
            p.schema_version_patch
  INTO v_revision, v_fields, v_major, v_minor, v_patch;

  IF NOT FOUND THEN
    RETURN QUERY
      SELECT 'forbidden', NULL::bigint, NULL::jsonb,
             NULL::int, NULL::int, NULL::int;
    RETURN;
  END IF;

  INSERT INTO public.schema_change_log (
    project_id,
    changed_by,
    field_name,
    change_summary,
    before_value,
    after_value,
    change_type,
    version_major,
    version_minor,
    version_patch
  )
  SELECT p_project_id,
         p_changed_by,
         entry.field_name,
         entry.change_summary,
         entry.before_value,
         entry.after_value,
         p_change_type,
         p_version_major,
         p_version_minor,
         p_version_patch
  FROM jsonb_to_recordset(COALESCE(p_log_entries, '[]'::jsonb)) AS entry(
    field_name text,
    change_summary text,
    before_value jsonb,
    after_value jsonb
  );

  RETURN QUERY
    SELECT 'saved', v_revision, v_fields, v_major, v_minor, v_patch;
END;
$function$;

CREATE FUNCTION public.approve_schema_suggestion(p_suggestion_id uuid, p_project_id uuid, p_expected_revision bigint, p_pydantic_fields jsonb, p_version_major integer, p_version_minor integer, p_version_patch integer, p_change_type text, p_log_entries jsonb, p_changed_by uuid)
 RETURNS TABLE(status text, schema_revision bigint, pydantic_fields jsonb, schema_version_major integer, schema_version_minor integer, schema_version_patch integer)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_commit record;
  v_suggestion_id uuid;
BEGIN
  SELECT * INTO v_commit
  FROM public.commit_project_schema(
    p_project_id,
    p_expected_revision,
    p_pydantic_fields,
    p_version_major,
    p_version_minor,
    p_version_patch,
    p_change_type,
    p_log_entries,
    p_changed_by
  );

  IF v_commit.status <> 'saved' THEN
    RETURN QUERY
      SELECT v_commit.status,
             v_commit.schema_revision,
             v_commit.pydantic_fields,
             v_commit.schema_version_major,
             v_commit.schema_version_minor,
             v_commit.schema_version_patch;
    RETURN;
  END IF;

  UPDATE public.schema_suggestions AS suggestion
  SET status = 'approved',
      resolved_by = p_changed_by,
      resolved_at = now()
  WHERE suggestion.id = p_suggestion_id
    AND suggestion.project_id = p_project_id
    AND suggestion.status = 'pending'
  RETURNING suggestion.id INTO v_suggestion_id;

  IF v_suggestion_id IS NULL THEN
    RAISE EXCEPTION 'Suggestion is missing, belongs to another project, or is not pending'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY
    SELECT v_commit.status,
           v_commit.schema_revision,
           v_commit.pydantic_fields,
           v_commit.schema_version_major,
           v_commit.schema_version_minor,
           v_commit.schema_version_patch;
END;
$function$;

REVOKE ALL ON FUNCTION public.commit_project_schema(
  uuid, bigint, jsonb, integer, integer, integer, text, jsonb, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commit_project_schema(
  uuid, bigint, jsonb, integer, integer, integer, text, jsonb, uuid
) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.approve_schema_suggestion(
  uuid, uuid, bigint, jsonb, integer, integer, integer, text, jsonb, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_schema_suggestion(
  uuid, uuid, bigint, jsonb, integer, integer, integer, text, jsonb, uuid
) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
