-- Contração do voto único (20261222230000), aplicada depois do deploy do app que
-- não usa mais nada do que sai aqui.
--
-- `field_reviews` passa a ser escrita só pelas RPCs. O app já não a atualizava
-- com o cliente do usuário; a única escrita que ainda dependia das policies era
-- a de set_member_arbitration_permission. Sem escrita direta, saem também os dois
-- gatilhos que a vigiavam e que descreviam a arbitragem em duas fases. A leitura
-- (policy de SELECT) não muda.

-- Corpo de 20260717120000_auto_review_reconciliation_outbox.sql. Como SECURITY
-- DEFINER não passa pela RLS, o filtro da policy "Coordinators manage members"
-- vai no WHERE: sem coordenação do projeto, nenhuma linha casa e nada muda.
CREATE OR REPLACE FUNCTION public.set_member_arbitration_permission(
  p_member_id UUID,
  p_enabled BOOLEAN
) RETURNS TABLE(project_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_project_id UUID;
  v_user_id UUID;
  v_document_ids UUID[];
BEGIN
  UPDATE public.project_members AS member
  SET can_arbitrate = p_enabled
  WHERE member.id = p_member_id
    AND (
      member.project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())
      OR (SELECT public.is_master())
    )
  RETURNING member.project_id, member.user_id
  INTO v_project_id, v_user_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT p_enabled THEN
    WITH released_reviews AS (
      UPDATE public.field_reviews AS review
      SET arbitrator_id = NULL,
          blind_verdict = NULL,
          blind_decided_at = NULL
      WHERE review.project_id = v_project_id
        AND review.arbitrator_id = v_user_id
        AND review.superseded_at IS NULL
        AND review.self_verdict = 'contesta_llm'
        AND review.final_verdict IS NULL
      RETURNING review.document_id
    )
    SELECT pg_catalog.array_agg(DISTINCT released.document_id)
    INTO v_document_ids
    FROM released_reviews AS released;

    IF v_document_ids IS NOT NULL THEN
      DELETE FROM public.assignments AS assignment
      WHERE assignment.project_id = v_project_id
        AND assignment.user_id = v_user_id
        AND assignment.document_id = ANY(v_document_ids)
        AND assignment.type = 'arbitragem'
        AND assignment.status <> 'concluido';
    END IF;
  END IF;

  RETURN QUERY SELECT v_project_id;
END;
$$;

DROP POLICY "Arbitrator updates own row" ON public.field_reviews;
DROP POLICY "Self reviewer updates own row" ON public.field_reviews;
DROP POLICY "Coordinators release field_reviews" ON public.field_reviews;
DROP POLICY "Coordinators update field_reviews" ON public.field_reviews;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.field_reviews FROM anon, authenticated;

DROP TRIGGER enforce_field_review_phase_transition_trigger ON public.field_reviews;
DROP TRIGGER guard_field_review_update_columns ON public.field_reviews;
DROP FUNCTION public.enforce_field_review_phase_transition();
DROP FUNCTION public.guard_field_review_update_columns();

-- Parciais já cobertos: idx_field_reviews_arbitrator_id e
-- idx_field_reviews_self_reviewer_id têm a mesma coluna sem o filtro, e as filas
-- usam os idx_field_reviews_current_*.
DROP INDEX public.idx_field_reviews_pending_arbitration;
DROP INDEX public.idx_field_reviews_self_reviewer;

ALTER TABLE public.projects DROP COLUMN arbitration_blind;
