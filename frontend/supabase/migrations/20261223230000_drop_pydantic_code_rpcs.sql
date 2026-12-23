-- Remove as RPCs de schema que recebiam o código Pydantic gerado. Aplicar DEPOIS
-- do deploy que passou a chamar as de 20261223220000.
--
-- As colunas ficam, com o que já guardavam: apagá-las não tem volta. O trigger
-- de revisão deixa de olhar `pydantic_code`, que ninguém mais escreve.
--
-- Reverter: recriar as duas funções com o corpo de 20260930150000 e o trigger
-- com o de 20260715180000.

BEGIN;

SET LOCAL lock_timeout = '10s';

DROP FUNCTION public.approve_schema_suggestion(
  uuid, uuid, bigint, jsonb, text, integer, integer, integer, text, jsonb, uuid
);
DROP FUNCTION public.commit_project_schema(
  uuid, bigint, jsonb, text, integer, integer, integer, text, jsonb, uuid
);

CREATE OR REPLACE FUNCTION public.enforce_project_schema_revision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_schema_changed boolean;
BEGIN
  v_schema_changed :=
    NEW.pydantic_fields IS DISTINCT FROM OLD.pydantic_fields
    OR NEW.schema_version_major IS DISTINCT FROM OLD.schema_version_major
    OR NEW.schema_version_minor IS DISTINCT FROM OLD.schema_version_minor
    OR NEW.schema_version_patch IS DISTINCT FROM OLD.schema_version_patch;

  IF v_schema_changed
     AND NEW.schema_revision IS DISTINCT FROM OLD.schema_revision + 1 THEN
    RAISE EXCEPTION
      'Schema changes must increment schema_revision exactly once'
      USING ERRCODE = '23514';
  END IF;

  IF NOT v_schema_changed
     AND NEW.schema_revision IS DISTINCT FROM OLD.schema_revision THEN
    RAISE EXCEPTION
      'schema_revision cannot change without a schema change'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON COLUMN public.projects.pydantic_code IS
  'Sem uso e congelada desde 23/12/2026: não acompanha o schema, que é pydantic_fields.';
COMMENT ON COLUMN public.projects.pydantic_hash IS
  'Sem uso e congelada desde 23/12/2026: sha256 de pydantic_code.';
COMMENT ON COLUMN public.responses.pydantic_hash IS
  'Sem uso desde 23/12/2026. A versão da resposta é answer_field_hashes e schema_version_*.';
COMMENT ON COLUMN public.llm_runs.pydantic_code IS
  'Sem uso desde 23/12/2026: só as execuções anteriores a têm.';

NOTIFY pgrst, 'reload schema';

COMMIT;
