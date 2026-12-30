-- Pergunta alterada volta a ficar em aberto só nela (#1128).
--
-- `assignments.reopened_fields` guarda as perguntas que a pessoa ainda tem de
-- rever numa codificação já enviada. A tarefa reaberta fica 'em_andamento', e a
-- marca sai quando a pergunta é trocada ou confirmada. Quem calcula é o
-- TypeScript (lib/reopened-questions.ts), que sabe o que cada pessoa vê; o banco
-- confere que o cálculo saiu do que está gravado e recusa com P0R02 se não.
--
-- A coluna nasce vazia: aplicar esta migration e publicar o app não reabre nada.
--
-- SECURITY INVOKER: só a coordenação passa pela RLS para mexer na tarefa dos
-- outros, e o pesquisador só alcança a própria.
--
-- Ordem: aplicar ANTES do deploy do app. O app anterior segue funcionando, porque
-- os parâmetros novos têm default: em tarefa reaberta ele é recusado com P0R02,
-- em vez de concluir uma pergunta que ninguém reviu.

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE public.assignments
  ADD COLUMN reopened_fields text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT assignments_reopened_fields_only_in_open_coding CHECK (
    pg_catalog.cardinality(reopened_fields) = 0
    OR (type = 'codificacao' AND status <> 'concluido'));

COMMENT ON COLUMN public.assignments.reopened_fields IS
  'Perguntas alteradas depois da codificação, à espera de nova resposta de quem codificou (#1128).';

-- ── Marcar ───────────────────────────────────────────────────────────────────
-- `p_plan` (`planReopening`):
--   {"read": {assignment_id: [responses.updated_at | null, reopened_fields]},
--    "updates": [{"id", "reopened_fields"}]}
-- `read` tem TODAS as tarefas de codificação da rodada corrente: tarefa ou
-- resposta que apareça ou mude depois da leitura também recusa.
--
-- Quem chama já travou a linha do projeto. O lock das tarefas vem antes da
-- conferência: um envio em andamento termina antes dela, ou espera e é recusado
-- em save_coding_response.
CREATE FUNCTION public.apply_reopened_questions(
  p_project_id uuid,
  p_plan jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_round_id uuid;
  v_updated integer;
BEGIN
  SELECT project.current_round_id INTO v_round_id
  FROM public.projects AS project WHERE project.id = p_project_id;

  PERFORM 1 FROM public.assignments AS assignment
  WHERE assignment.project_id = p_project_id
    AND assignment.type = 'codificacao'
    AND assignment.round_id = v_round_id
  ORDER BY assignment.id
  FOR UPDATE;

  IF p_plan -> 'read' IS DISTINCT FROM (
    SELECT COALESCE(pg_catalog.jsonb_object_agg(assignment.id,
      pg_catalog.jsonb_build_array(response.updated_at, assignment.reopened_fields)), '{}')
    FROM public.assignments AS assignment
    LEFT JOIN public.responses AS response
      ON response.project_id = assignment.project_id
     AND response.document_id = assignment.document_id
     AND response.respondent_id = assignment.user_id
     AND response.respondent_type = 'humano'
     AND response.round_id = assignment.round_id
     AND response.is_latest
    WHERE assignment.project_id = p_project_id
      AND assignment.type = 'codificacao'
      AND assignment.round_id = v_round_id
  ) THEN
    RAISE EXCEPTION 'as codificacoes mudaram depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  -- Sem nenhuma em aberto, a tarefa volta ao status da resposta. `is_partial`, e
  -- não a régua de hoje: obrigatória criada depois do envio não desfaz a
  -- conclusão que ele teve. O gatilho de saída de membro, abaixo, faz igual.
  UPDATE public.assignments AS assignment
  SET reopened_fields = entry.fields,
      status = CASE WHEN entry.is_open OR response.is_partial THEN 'em_andamento' ELSE 'concluido' END,
      completed_at = CASE WHEN entry.is_open OR response.is_partial THEN NULL ELSE response.updated_at END
  FROM (
    SELECT (value ->> 'id')::uuid AS id,
           ARRAY(SELECT pg_catalog.jsonb_array_elements_text(value -> 'reopened_fields')) AS fields,
           pg_catalog.jsonb_array_length(value -> 'reopened_fields') > 0 AS is_open
    FROM pg_catalog.jsonb_array_elements(p_plan -> 'updates')
  ) AS entry, public.responses AS response
  WHERE assignment.id = entry.id
    AND response.project_id = assignment.project_id
    AND response.document_id = assignment.document_id
    AND response.respondent_id = assignment.user_id
    AND response.respondent_type = 'humano'
    AND response.round_id = assignment.round_id
    AND response.is_latest
    AND assignment.project_id = p_project_id
    AND assignment.type = 'codificacao'
    AND assignment.round_id = v_round_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> pg_catalog.jsonb_array_length(p_plan -> 'updates') THEN
    RAISE EXCEPTION 'sem permissao para reabrir codificacoes' USING ERRCODE = '42501';
  END IF;
END;
$$;

-- Salva o formulário e reabre as perguntas pedidas na mesma transação. `p_reopen`
-- NULL: nada a reabrir. `p_suggestion_id` NULL: save sem sugestão a aprovar.
CREATE FUNCTION public.commit_schema_and_reopen(
  p_suggestion_id uuid,
  p_project_id uuid,
  p_expected_revision bigint,
  p_pydantic_fields jsonb,
  p_version_major integer,
  p_version_minor integer,
  p_version_patch integer,
  p_change_type text,
  p_log_entries jsonb,
  p_changed_by uuid,
  p_reopen jsonb
) RETURNS TABLE(status text, schema_revision bigint, pydantic_fields jsonb, schema_version_major integer, schema_version_minor integer, schema_version_patch integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_commit record;
BEGIN
  IF p_suggestion_id IS NULL THEN
    SELECT * INTO v_commit FROM public.commit_project_schema(
      p_project_id, p_expected_revision, p_pydantic_fields,
      p_version_major, p_version_minor, p_version_patch,
      p_change_type, p_log_entries, p_changed_by);
  ELSE
    SELECT * INTO v_commit FROM public.approve_schema_suggestion(
      p_suggestion_id, p_project_id, p_expected_revision, p_pydantic_fields,
      p_version_major, p_version_minor, p_version_patch,
      p_change_type, p_log_entries, p_changed_by);
  END IF;

  IF v_commit.status = 'saved' AND p_reopen IS NOT NULL THEN
    PERFORM public.apply_reopened_questions(p_project_id, p_reopen);
  END IF;

  RETURN QUERY SELECT v_commit.status, v_commit.schema_revision, v_commit.pydantic_fields,
    v_commit.schema_version_major, v_commit.schema_version_minor, v_commit.schema_version_patch;
END;
$$;

-- Pedir de novo perguntas que já tinham mudado, sem salvar o formulário.
CREATE FUNCTION public.request_reopened_questions(
  p_project_id uuid,
  p_expected_revision bigint,
  p_plan jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_revision bigint;
BEGIN
  -- Sob a RLS, só quem pode alterar o projeto trava a linha.
  SELECT project.schema_revision INTO v_revision
  FROM public.projects AS project
  WHERE project.id = p_project_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sem permissao para reabrir codificacoes' USING ERRCODE = '42501';
  END IF;
  IF v_revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'o formulario mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;
  PERFORM public.apply_reopened_questions(p_project_id, p_plan);
END;
$$;

-- ── Responder ────────────────────────────────────────────────────────────────
-- Como na 20261226230000, com as perguntas em aberto: `p_expected_reopened` é o
-- que o app leu na tarefa, e `p_reopened`, o que continua em aberto depois deste
-- envio. DROP + CREATE porque a assinatura muda.
DROP FUNCTION public.save_coding_response(
  uuid, uuid, uuid, uuid, timestamptz, bigint, jsonb, jsonb, jsonb, boolean, boolean, boolean, text, text);

CREATE FUNCTION public.save_coding_response(
  p_project_id uuid,
  p_document_id uuid,
  p_round_id uuid,
  -- O que o app leu para calcular o resto: a resposta vigente (NULL, se não
  -- havia) e a revisão do schema.
  p_expected_response_id uuid,
  p_expected_updated_at timestamptz,
  p_expected_schema_revision bigint,
  p_answers jsonb,
  p_justifications jsonb,
  -- NULL: sem proveniência por campo; a coluna fica como está.
  p_answer_field_hashes jsonb,
  -- Falso: a resposta existente mantém a versão do schema em que foi dada.
  p_stamps_schema_version boolean,
  p_is_partial boolean,
  -- NULL: projeto sem perguntas, sem status a atualizar.
  p_completes_assignment boolean,
  -- NULL: perfil sem nome; a autoria já gravada não muda.
  p_respondent_name text,
  p_fallback_name text,
  p_expected_reopened text[] DEFAULT '{}',
  p_reopened text[] DEFAULT '{}'
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := public.clerk_uid();
  v_response_id uuid;
  v_updated_at timestamptz;
  v_project record;
  v_reopened text[];
  -- Um instante só para as duas linhas: `updated_at > completed_at` significa
  -- reenvio depois da conclusão (lib/concluded-coding-draft.ts).
  v_saved_at timestamptz;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sessao sem usuario' USING ERRCODE = '42501';
  END IF;

  SELECT response.id, response.updated_at INTO v_response_id, v_updated_at
  FROM public.responses AS response
  WHERE response.project_id = p_project_id
    AND response.document_id = p_document_id
    AND response.respondent_id = v_user_id
    AND response.respondent_type = 'humano'
    AND response.round_id = p_round_id
    AND response.is_latest
  FOR UPDATE;

  IF v_response_id IS DISTINCT FROM p_expected_response_id
     OR v_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'a resposta mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  v_saved_at := pg_catalog.clock_timestamp();
  SELECT project.schema_version_major AS major,
         project.schema_version_minor AS minor,
         project.schema_version_patch AS patch
  INTO v_project
  FROM public.projects AS project
  WHERE project.id = p_project_id;

  IF v_response_id IS NULL THEN
    INSERT INTO public.responses (
      project_id, document_id, respondent_id, respondent_type, respondent_name,
      is_latest, answers, justifications, answer_field_hashes, is_partial,
      schema_version_major, schema_version_minor, schema_version_patch,
      version_inferred_from, round_id, updated_at
    ) VALUES (
      p_project_id, p_document_id, v_user_id, 'humano',
      COALESCE(p_respondent_name, p_fallback_name),
      true, p_answers, p_justifications, p_answer_field_hashes, p_is_partial,
      v_project.major, v_project.minor, v_project.patch,
      'live_save', p_round_id, v_saved_at
    )
    -- Outra sessão criou a vigente depois da leitura acima.
    ON CONFLICT (project_id, round_id, document_id, respondent_id)
      WHERE respondent_type = 'humano' AND is_latest
      DO NOTHING
    RETURNING id INTO v_response_id;
    IF v_response_id IS NULL THEN
      RAISE EXCEPTION 'a resposta mudou depois da leitura' USING ERRCODE = 'P0R02';
    END IF;
  ELSE
    UPDATE public.responses AS response
    SET respondent_name = COALESCE(p_respondent_name, response.respondent_name),
        answers = p_answers,
        justifications = p_justifications,
        answer_field_hashes = COALESCE(p_answer_field_hashes, response.answer_field_hashes),
        is_partial = p_is_partial,
        schema_version_major = CASE WHEN p_stamps_schema_version
          THEN v_project.major ELSE response.schema_version_major END,
        schema_version_minor = CASE WHEN p_stamps_schema_version
          THEN v_project.minor ELSE response.schema_version_minor END,
        schema_version_patch = CASE WHEN p_stamps_schema_version
          THEN v_project.patch ELSE response.schema_version_patch END,
        version_inferred_from = CASE WHEN p_stamps_schema_version
          THEN 'live_save' ELSE response.version_inferred_from END,
        updated_at = v_saved_at
    WHERE response.id = v_response_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sem permissao para gravar a resposta' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- A tarefa é travada antes de ler o schema: confirmar uma pergunta não muda
  -- `answers`, e aí o gatilho de rodada abaixo não segura o projeto. Quem salva o
  -- formulário trava as tarefas para reabrir, e um dos dois espera o outro.
  SELECT assignment.reopened_fields INTO v_reopened
  FROM public.assignments AS assignment
  WHERE assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = v_user_id
    AND assignment.type = 'codificacao'
    AND assignment.round_id = p_round_id
  FOR UPDATE;
  IF COALESCE(v_reopened, '{}') IS DISTINCT FROM p_expected_reopened THEN
    RAISE EXCEPTION 'as perguntas em aberto mudaram depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  -- Depois da escrita, e não antes: quando a resposta muda, o gatilho de rodada de
  -- `responses` segura a linha do projeto até o COMMIT, e schema e rodada já não
  -- mudam. Reenvio sem mudança nenhuma não a segura.
  SELECT project.current_round_id, project.schema_revision INTO v_project
  FROM public.projects AS project
  WHERE project.id = p_project_id;
  IF v_project.current_round_id IS DISTINCT FROM p_round_id THEN
    RAISE EXCEPTION 'a rodada atual mudou; recarregue o formulario' USING ERRCODE = 'P0R01';
  END IF;
  IF v_project.schema_revision IS DISTINCT FROM p_expected_schema_revision THEN
    RAISE EXCEPTION 'o formulario mudou depois da leitura' USING ERRCODE = 'P0R02';
  END IF;

  -- Envio incompleto não desfaz conclusão: ela foi um ato do pesquisador. Pergunta
  -- em aberto desfaz. Sem atribuição (codificação pelo Explorar), não há linha a
  -- atualizar.
  UPDATE public.assignments AS assignment
  SET status = CASE WHEN p_completes_assignment THEN 'concluido' ELSE 'em_andamento' END,
      completed_at = CASE WHEN p_completes_assignment THEN v_saved_at END,
      reopened_fields = p_reopened
  WHERE p_completes_assignment IS NOT NULL
    AND assignment.project_id = p_project_id
    AND assignment.document_id = p_document_id
    AND assignment.user_id = v_user_id
    AND assignment.type = 'codificacao'
    AND assignment.round_id = p_round_id
    AND (p_completes_assignment OR assignment.status <> 'concluido'
      OR pg_catalog.cardinality(p_reopened) > 0);
END;
$$;

-- ── Saída de membro ──────────────────────────────────────────────────────────
-- Quem sai do projeto não vai mais responder, e a comparação esperaria para
-- sempre. A codificação reaberta volta ao que era: concluída, com a resposta
-- anterior valendo. Continua SECURITY DEFINER, como nasceu na 20260725120000: o
-- gatilho limpa as tarefas de quem sai, seja qual for o papel de quem remove.
CREATE OR REPLACE FUNCTION public.release_pending_assignments_on_member_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Quando o DELETE vem do cascade de `projects`, a âncora já saiu e os
  -- assignments serão cascateados pela mesma remoção: varrer aqui seria
  -- trabalho puro. Mesmo cuidado da 20260724100000.
  IF NOT EXISTS (
    SELECT 1 FROM public.projects WHERE id = OLD.project_id
  ) THEN
    RETURN OLD;
  END IF;

  DELETE FROM public.assignments AS a
  WHERE a.project_id = OLD.project_id
    AND a.user_id = OLD.user_id
    AND a.status = 'pendente';

  UPDATE public.assignments AS a
  SET reopened_fields = '{}',
      status = CASE WHEN r.is_partial THEN 'em_andamento' ELSE 'concluido' END,
      completed_at = CASE WHEN r.is_partial THEN NULL ELSE r.updated_at END
  FROM public.responses AS r
  WHERE a.project_id = OLD.project_id
    AND a.user_id = OLD.user_id
    AND pg_catalog.cardinality(a.reopened_fields) > 0
    AND r.project_id = a.project_id
    AND r.document_id = a.document_id
    AND r.respondent_id = a.user_id
    AND r.respondent_type = 'humano'
    AND r.round_id = a.round_id
    AND r.is_latest;

  RETURN OLD;
END;
$$;

DO $$
DECLARE
  v_function regprocedure;
BEGIN
  FOREACH v_function IN ARRAY ARRAY[
    'public.apply_reopened_questions(uuid,jsonb)',
    'public.commit_schema_and_reopen(uuid,uuid,bigint,jsonb,integer,integer,integer,text,jsonb,uuid,jsonb)',
    'public.request_reopened_questions(uuid,bigint,jsonb)',
    'public.save_coding_response(uuid,uuid,uuid,uuid,timestamptz,bigint,jsonb,jsonb,jsonb,boolean,boolean,boolean,text,text,text[],text[])'
  ]::regprocedure[] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', v_function);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_function);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
