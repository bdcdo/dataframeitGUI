-- Remove `response_equivalences`, o "=" que ligava duas respostas.
--
-- Desde 20261112120000 o "=" vale por valor (`value_equivalences`), e o app não
-- lê nem grava a tabela antiga. Em 2026-12-22 ela tinha 1.138 linhas, todas já
-- copiadas para o modelo novo (`migrated_to_value`) e nenhuma viva. Esta é a
-- remoção que aquela migration prometeu, com a repetição do backfill.
--
-- As linhas vão para `response_equivalence_history_entries`, que passa a ser o
-- único registro dessas decisões; a view que juntava as duas tabelas sai. O
-- histórico guarda quem decidiu na época: unificar membros não o reescreve,
-- como já não reescrevia as linhas que estavam lá.
--
-- `archive_review_dependencies_on_response_change` e `unify_project_members`
-- são redefinidas só para deixar de usar a tabela (e, na segunda, um comentário
-- citava funções removidas em 20261222220000).

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.archive_review_dependencies_on_response_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  DELETE FROM public.field_reviews AS review
  WHERE (
    review.human_response_id = NEW.id
    AND (
      OLD.is_latest = true AND NEW.is_latest = false
      OR review.human_answer_snapshot IS DISTINCT FROM
         NEW.answers -> review.field_name
    )
  ) OR (
    review.llm_response_id = NEW.id
    AND (
      OLD.is_latest = true AND NEW.is_latest = false
      OR review.llm_answer_snapshot IS DISTINCT FROM
         NEW.answers -> review.field_name
      OR review.llm_justification_snapshot IS DISTINCT FROM
         NEW.justifications -> review.field_name
    )
  );

  -- A resolução julgou o texto que estava em `_notes`; outro texto, ou a
  -- anotação apagada, é outra anotação e volta aberta ao coordenador.
  IF OLD.justifications -> '_notes' IS DISTINCT FROM
     NEW.justifications -> '_notes' THEN
    DELETE FROM public.note_resolutions AS resolution
    WHERE resolution.response_id = NEW.id;
  END IF;

  UPDATE public.assignments AS assignment
  SET status = 'concluido', completed_at = pg_catalog.now()
  WHERE assignment.project_id = NEW.project_id
    AND assignment.document_id = NEW.document_id
    AND assignment.type = 'auto_revisao'
    AND NOT EXISTS (
      SELECT 1
      FROM public.field_reviews AS review
      WHERE review.project_id = assignment.project_id
        AND review.document_id = assignment.document_id
        AND review.self_reviewer_id = assignment.user_id
        AND review.self_verdict IS NULL
    );

  DELETE FROM public.assignments AS assignment
  WHERE assignment.project_id = NEW.project_id
    AND assignment.document_id = NEW.document_id
    AND assignment.type = 'arbitragem'
    AND assignment.status <> 'concluido'
    AND NOT EXISTS (
      SELECT 1
      FROM public.field_reviews AS review
      WHERE review.project_id = assignment.project_id
        AND review.document_id = assignment.document_id
        AND review.arbitrator_id = assignment.user_id
        AND review.final_verdict IS NULL
    );

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.unify_project_members(p_project_id uuid, p_source_user_id uuid, p_target_user_id uuid, p_linked_user_id uuid, p_link_email text, p_acting_user_id uuid, p_expected_snapshot_version bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_locked_membership_count INTEGER;
  v_review_conflicts BIGINT;
  v_arbitration_conflicts BIGINT;
  v_comparison_conflicts BIGINT;
BEGIN
  IF p_source_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'source e target devem ser membros distintos';
  END IF;
  IF btrim(p_link_email) = '' THEN
    RAISE EXCEPTION 'e-mail do vínculo não pode ser vazio';
  END IF;
  IF p_linked_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'a conta vinculada já é o membro de destino'
      USING ERRCODE = '23514';
  END IF;

  -- A gestão de identidade toma o lock global antes de qualquer linha.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('canonical-project-identity', 0)
  );

  PERFORM public.assert_identity_write_proof(
    p_linked_user_id,
    p_link_email,
    p_expected_snapshot_version
  );
  IF p_linked_user_id <> p_source_user_id THEN
    PERFORM public.assert_identity_write_proof(
      p_source_user_id,
      p_link_email,
      NULL
    );
  END IF;

  -- A ordem global dos UUIDs evita deadlocks entre unificações sobrepostas.
  -- Depois de aguardar um lock, READ COMMITTED reavalia a linha atualizada ou
  -- removida; por isso a contagem também é a validação de membership.
  PERFORM pm.user_id
  FROM public.project_members pm
  WHERE pm.project_id = p_project_id
    AND pm.user_id IN (p_source_user_id, p_target_user_id)
  ORDER BY pm.user_id
  FOR UPDATE;
  GET DIAGNOSTICS v_locked_membership_count = ROW_COUNT;

  IF v_locked_membership_count <> 2 THEN
    RAISE EXCEPTION 'source e target devem ser membros do projeto';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.member_email_links mel
    WHERE mel.project_id = p_project_id
      AND mel.email = lower(btrim(p_link_email))
      AND mel.member_user_id NOT IN (p_source_user_id, p_target_user_id)
  ) THEN
    RAISE EXCEPTION 'e-mail já está vinculado a outro membro do projeto'
      USING ERRCODE = '23514';
  END IF;

  -- DML já em voo termina antes destes locks; novo DML espera o commit da
  -- unificação. A ordem membership→tabelas acompanha as RPCs de permissão e
  -- remoção, evitando ciclo com transações que já bloquearam a membership.
  -- field_reviews precede assignments porque as RPCs de arbitragem atualizam
  -- essas duas tabelas nessa ordem; reviews e responses precedem assignments
  -- para acompanhar replace_and_add_documents.
  LOCK TABLE
    public.field_reviews,
    public.reviews,
    public.responses,
    public.assignments,
    public.researcher_field_orders,
    public.value_equivalences,
    public.verdict_acknowledgments
  IN SHARE ROW EXCLUSIVE MODE;

  SELECT
    preview.review_conflicts,
    preview.arbitration_conflicts,
    preview.comparison_conflicts
  INTO STRICT
    v_review_conflicts,
    v_arbitration_conflicts,
    v_comparison_conflicts
  FROM public.preview_project_member_unification(
    p_project_id,
    p_source_user_id,
    p_target_user_id
  ) preview;

  IF v_arbitration_conflicts > 0 THEN
    RAISE EXCEPTION
      'source e target participam da mesma arbitragem pendente'
      USING ERRCODE = '23514';
  END IF;

  IF v_review_conflicts > 0 THEN
    RAISE EXCEPTION
      'source e target possuem revisões do mesmo campo; a unificação preserva ambas e deve ser cancelada'
      USING ERRCODE = '23514';
  END IF;

  IF v_comparison_conflicts > 0 THEN
    RAISE EXCEPTION
      'source e target tornariam revisor e codificador da mesma comparação a mesma pessoa'
      USING ERRCODE = '23514';
  END IF;

  -- ===== assignments (colisão: target prevalece) =====
  -- Precedência do target vale para a identidade e para o progresso: uma
  -- codificação concluída do target supera uma em andamento do source, e o
  -- DELETE abaixo descarta a do source sem dó.
  --
  -- Auto-revisão e arbitragem são as exceções, porque o trabalho delas não
  -- vive no assignment e sim nos field_reviews, que a fusão transfere logo
  -- adiante: field_reviews é
  -- UNIQUE(document_id, field_name), então source e target podem deter campos
  -- distintos do MESMO documento. Se o target já concluiu a fila daquele
  -- documento e o source deixou campos sem veredito, descartar o assignment do
  -- source faria os field_reviews pendentes migrarem para uma fila fechada —
  -- estado que a pós-condição de 20260716160300 trata como erro de deploy, e
  -- que sumiria o documento da fila do target sem volta. Reabrir só quando há
  -- pendência real migrando mantém a regra estreita: nenhum outro tipo é
  -- tocado, e nada é reaberto sem trabalho a fazer.
  UPDATE public.assignments t
  SET status = 'pendente',
      completed_at = NULL
  WHERE t.project_id = p_project_id
    AND t.user_id = p_target_user_id
    AND t.type = 'auto_revisao'
    AND t.status = 'concluido'
    AND EXISTS (
      SELECT 1
      FROM public.field_reviews fr
      WHERE fr.project_id = p_project_id
        AND fr.document_id = t.document_id
        AND fr.self_reviewer_id = p_source_user_id
        AND fr.self_verdict IS NULL
    );

  -- A arbitragem tem a MESMA anatomia (trabalho nos field_reviews, não no
  -- assignment) e o mesmo buraco: campos contestados de levas distintas podem
  -- deixar o source com fila pendente enquanto o target já concluiu a dele no
  -- mesmo documento. Sem reabrir, o DELETE abaixo migraria final_verdict IS
  -- NULL para debaixo de assignment 'concluido' — e nenhum caminho reabre
  -- arbitragem depois (assign_arbitration_cycles_if_eligible só pega
  -- arbitrator_id IS NULL; submit_final_review_verdicts só fecha): o documento
  -- sumiria da fila de arbitragem para sempre.
  UPDATE public.assignments t
  SET status = 'pendente',
      completed_at = NULL
  WHERE t.project_id = p_project_id
    AND t.user_id = p_target_user_id
    AND t.type = 'arbitragem'
    AND t.status = 'concluido'
    AND EXISTS (
      SELECT 1
      FROM public.field_reviews fr
      WHERE fr.project_id = p_project_id
        AND fr.document_id = t.document_id
        AND fr.arbitrator_id = p_source_user_id
        AND fr.final_verdict IS NULL
    );

  DELETE FROM public.assignments s
  WHERE s.project_id = p_project_id
    AND s.user_id = p_source_user_id
    AND EXISTS (
      SELECT 1 FROM public.assignments t
      WHERE t.project_id = p_project_id
        AND t.user_id = p_target_user_id
        AND t.document_id = s.document_id
        AND t.type = s.type
    );
  UPDATE public.assignments
  SET user_id = p_target_user_id
  WHERE project_id = p_project_id AND user_id = p_source_user_id;

  -- ===== responses =====
  -- Demover ANTES de repontar (#609). O repoint sozinho produz duas linhas
  -- correntes do target no mesmo documento sempre que source e target
  -- codificaram o mesmo doc, e responses_one_latest_human_per_document é
  -- imediato — índice parcial não pode ser DEFERRABLE. Rankear sobre a UNIÃO
  -- source ∪ target dá o mesmo vencedor que o rank pós-repoint dava sobre o
  -- conjunto fundido, com o mesmo desempate; só a ordem das duas mutações
  -- mudou. Manter nesta ordem.
  WITH ranked AS (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY document_id
             ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
           ) AS rn
    FROM public.responses
    WHERE project_id = p_project_id
      AND respondent_id IN (p_source_user_id, p_target_user_id)
      AND respondent_type = 'humano'
      AND is_latest
  )
  UPDATE public.responses r
  SET is_latest = false
  FROM ranked
  WHERE r.id = ranked.id AND ranked.rn > 1;

  UPDATE public.responses
  SET respondent_id = p_target_user_id
  WHERE project_id = p_project_id AND respondent_id = p_source_user_id;

  -- ===== reviews =====
  -- Colisões foram rejeitadas antes da primeira mutação para que nenhuma
  -- revisão histórica seja descartada.
  UPDATE public.reviews
  SET reviewer_id = p_target_user_id
  WHERE project_id = p_project_id AND reviewer_id = p_source_user_id;

  -- ===== verdict_acknowledgments (target prevalece) =====
  DELETE FROM public.verdict_acknowledgments s
  WHERE s.respondent_id = p_source_user_id
    AND s.review_id IN (
      SELECT id FROM public.reviews WHERE project_id = p_project_id
    )
    AND EXISTS (
      SELECT 1 FROM public.verdict_acknowledgments t
      WHERE t.review_id = s.review_id
        AND t.respondent_id = p_target_user_id
    );
  UPDATE public.verdict_acknowledgments
  SET respondent_id = p_target_user_id
  WHERE respondent_id = p_source_user_id
    AND review_id IN (
      SELECT id FROM public.reviews WHERE project_id = p_project_id
    );

  -- ===== field_reviews =====
  UPDATE public.field_reviews
  SET self_reviewer_id = p_target_user_id
  WHERE project_id = p_project_id AND self_reviewer_id = p_source_user_id;
  UPDATE public.field_reviews
  SET arbitrator_id = p_target_user_id
  WHERE project_id = p_project_id AND arbitrator_id = p_source_user_id;

  -- ===== value_equivalences =====
  -- A unicidade nao envolve reviewer_id: a reescrita nao colide.
  UPDATE public.value_equivalences
  SET reviewer_id = p_target_user_id
  WHERE project_id = p_project_id AND reviewer_id = p_source_user_id;

  -- Preferência pessoal do source não é herdada.
  DELETE FROM public.researcher_field_orders
  WHERE project_id = p_project_id AND user_id = p_source_user_id;

  -- Vínculos que tinham o source como identidade canônica passam ao target.
  UPDATE public.member_email_links
  SET member_user_id = p_target_user_id
  WHERE project_id = p_project_id AND member_user_id = p_source_user_id;

  -- A membership precisa sair antes do alias source→target: o trigger torna a
  -- coexistência irrepresentável. Falha posterior reverte toda a transação.
  DELETE FROM public.project_members
  WHERE project_id = p_project_id AND user_id = p_source_user_id;

  INSERT INTO public.member_email_links
    (project_id, member_user_id, email, linked_user_id, created_by)
  VALUES
    (
      p_project_id,
      p_target_user_id,
      lower(btrim(p_link_email)),
      p_linked_user_id,
      p_acting_user_id
    )
  ON CONFLICT (project_id, email) DO UPDATE
  SET member_user_id = EXCLUDED.member_user_id,
      linked_user_id = EXCLUDED.linked_user_id,
      created_by = EXCLUDED.created_by;
END;
$function$;

-- Nenhum par novo entra entre a cópia e a remoção. `responses` vem primeiro,
-- na ordem do gatilho antigo (UPDATE em `responses`, depois DELETE aqui): o
-- DROP TABLE também a trava, por causa das FKs, e na ordem inversa um save
-- simultâneo terminaria em deadlock.
LOCK TABLE public.responses, public.response_equivalences
  IN ACCESS EXCLUSIVE MODE;

SELECT public.backfill_value_equivalences_from_response_pairs();

-- Sem ON CONFLICT: id repetido no histórico desfaz a migration, em vez de
-- perder uma linha em silêncio.
INSERT INTO public.response_equivalence_history_entries (
  id, project_id, document_id, field_name, response_a_id, response_b_id,
  reviewer_id, created_at, response_a_answer_snapshot,
  response_b_answer_snapshot, superseded_at, superseded_reason
)
SELECT
  id, project_id, document_id, field_name, response_a_id, response_b_id,
  reviewer_id, created_at, response_a_answer_snapshot,
  response_b_answer_snapshot, superseded_at, superseded_reason
FROM public.response_equivalences;

DROP VIEW public.response_equivalence_history;
DROP FUNCTION public.record_response_equivalences(jsonb);
DROP FUNCTION public.remove_response_equivalence(uuid, uuid);
DROP FUNCTION public.backfill_value_equivalences_from_response_pairs();
DROP TABLE public.response_equivalences;
DROP FUNCTION public.archive_response_equivalence_before_delete();
DROP FUNCTION public.snapshot_response_equivalence_answers();

-- O Postgres não registra o que o corpo de uma função usa.
DO $$
DECLARE
  v_callers text;
BEGIN
  SELECT string_agg(DISTINCT procedure.proname, ', ') INTO v_callers
  FROM pg_catalog.pg_proc AS procedure
  WHERE procedure.pronamespace = 'public'::regnamespace
    AND procedure.prosrc ~ ('\m((record_response_equivalences'
      || '|remove_response_equivalence'
      || '|backfill_value_equivalences_from_response_pairs)\s*\('
      || '|(response_equivalences|response_equivalence_history)\M)');
  IF v_callers IS NOT NULL THEN
    RAISE EXCEPTION 'função ou tabela removida ainda é usada por: %', v_callers;
  END IF;
END;
$$;

COMMIT;
