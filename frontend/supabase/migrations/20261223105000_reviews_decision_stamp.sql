-- `reviews` registra o papel de quem decidiu e a data da última decisão (#489).
--
-- Uma célula (documento, campo) pode ter veredito de mais de um revisor. Vale o
-- do coordenador e, no mesmo papel, a decisão mais recente; a regra mora em
-- `pickCellReview` (frontend/src/lib/review-validity.ts). Faltavam os dois
-- dados: o papel não era guardado, e `created_at` não anda quando o revisor
-- rearbitra, porque `submitVerdict` faz upsert na mesma linha.
--
-- Os dois são carimbo do banco, como `field_hash` (20260926120000): o gatilho
-- `BEFORE INSERT OR UPDATE OF verdict, chosen_response_id` dispara pela coluna
-- no SET, então toda rearbitragem recarimba, inclusive a de payload idêntico, e
-- resolver comentário ou unificar contas (`reviewer_id`) não. O cliente não
-- altera nenhum dos dois (23514): a policy "Reviewers manage reviews" deixaria
-- um pesquisador se declarar coordenador na própria linha. Pelo mesmo motivo a
-- célula da review (projeto, documento e campo) não muda depois de criada: a
-- decisão tomada no projeto próprio, onde a pessoa é coordenadora, chegaria
-- carimbada a um projeto em que ela é pesquisadora. Isso protege também o
-- `field_hash`, que é da pergunta daquela célula. Os gatilhos BEFORE
-- disparam em ordem alfabética, e `reviews_decision_stamp_immutable` precisa vir
-- antes de `reviews_stamp_decision`.
--
-- O papel é o de `reviewer_id` (o membro canônico), e não o da sessão. Criador
-- do projeto conta como coordenador mesmo sem linha em `project_members`, como
-- nos helpers de gestão, e master sem linha também. Quem não é nada disso fica
-- com NULL, "papel desconhecido", que na regra não prevalece sobre ninguém.
--
-- Vereditos anteriores a esta migration:
--   * papel: o ATUAL do revisor, único registro que existe. É aproximação: quem
--     foi promovido ou rebaixado depois de decidir leva o papel de hoje. Quem
--     saiu do projeto fica com NULL, porque a linha de membro foi apagada;
--   * data: `created_at`, a da primeira decisão. A data de rearbitragem anterior
--     não foi gravada em lugar nenhum.

BEGIN;

-- O ALTER bloqueia `reviews` até o COMMIT. Se uma transação longa a segurar, é
-- melhor desistir do que enfileirar o app atrás desta migration.
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.reviews
  ADD COLUMN reviewer_role text CHECK (reviewer_role IN ('coordenador', 'pesquisador')),
  ADD COLUMN decided_at timestamptz;

CREATE FUNCTION public.review_decider_role(p_project_id uuid, p_reviewer_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT 'coordenador' FROM public.projects AS project
     WHERE project.id = p_project_id AND project.created_by = p_reviewer_id),
    (SELECT membership.role FROM public.project_members AS membership
     WHERE membership.project_id = p_project_id AND membership.user_id = p_reviewer_id),
    (SELECT 'coordenador' FROM public.master_users AS master
     WHERE master.user_id = p_reviewer_id));
$$;

UPDATE public.reviews
SET reviewer_role = public.review_decider_role(project_id, reviewer_id),
    decided_at = created_at;

ALTER TABLE public.reviews ALTER COLUMN decided_at SET NOT NULL;

CREATE FUNCTION public.stamp_review_decision()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.reviewer_role := public.review_decider_role(NEW.project_id, NEW.reviewer_id);
  NEW.decided_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_review_decision_stamp_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.reviewer_role IS DISTINCT FROM OLD.reviewer_role
     OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
    RAISE EXCEPTION 'reviews.reviewer_role e reviews.decided_at são carimbadas pelo servidor e não podem ser alteradas pelo cliente'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_review_cell_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.project_id, NEW.document_id, NEW.field_name)
     IS DISTINCT FROM (OLD.project_id, OLD.document_id, OLD.field_name) THEN
    RAISE EXCEPTION 'review não muda de projeto, documento ou campo: os carimbos dela são da decisão nesta célula'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.review_decider_role(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.stamp_review_decision()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_review_decision_stamp_immutable()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_review_cell_immutable()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER reviews_cell_immutable
BEFORE UPDATE ON public.reviews
FOR EACH ROW EXECUTE FUNCTION public.enforce_review_cell_immutable();

CREATE TRIGGER reviews_decision_stamp_immutable
BEFORE UPDATE ON public.reviews
FOR EACH ROW EXECUTE FUNCTION public.enforce_review_decision_stamp_immutable();

CREATE TRIGGER reviews_stamp_decision
BEFORE INSERT OR UPDATE OF verdict, chosen_response_id ON public.reviews
FOR EACH ROW EXECUTE FUNCTION public.stamp_review_decision();

COMMIT;
