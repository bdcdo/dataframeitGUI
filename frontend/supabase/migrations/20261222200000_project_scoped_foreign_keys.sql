-- Nenhuma linha aponta para documento, lote, resposta ou comentário de outro
-- projeto (#603).
--
-- As FKs entre tabelas de projeto só conferiam o id da linha apontada. Uma
-- resposta do projeto A podia apontar para um documento do projeto B, e nada no
-- banco notava. Cada FK passa a levar `project_id` junto.
--
-- - A FK antiga sai no MESMO ALTER TABLE em que a nova entra. Duas FKs entre as
--   mesmas tabelas fazem o PostgREST devolver PGRST201 (relacionamento ambíguo)
--   em todo embed `documents!inner`.
-- - `ON DELETE` é o de antes. Onde era SET NULL, a lista de colunas é
--   obrigatória: sem ela o Postgres zeraria também `project_id`.
-- - As FKs nascem validadas: em 2026-12-22 produção não tinha linha cruzada em
--   nenhum dos vínculos, nem nulo nas colunas do fim do arquivo. Se surgir uma
--   até o `db push`, a migration inteira falha e nada muda.
-- - DROP sem IF EXISTS: uma constraint com outro nome é divergência entre o
--   banco e as migrations, e ignorá-la deixaria as duas FKs convivendo.
--
-- A regra para a próxima FK está em docs/DATABASE.md, e a suíte
-- supabase/tests/project_scoped_fks.test.sql a cobra pelo catálogo.

BEGIN;

-- As ALTER abaixo bloqueiam leitura e escrita das tabelas até o COMMIT. Se uma
-- transação longa segurar alguma delas, é melhor desistir do que enfileirar o
-- app inteiro atrás desta migration.
SET LOCAL lock_timeout = '10s';

-- ========== Alvos das FKs ==========

ALTER TABLE public.documents
  ADD CONSTRAINT documents_project_id_id_key UNIQUE (project_id, id);
ALTER TABLE public.assignment_batches
  ADD CONSTRAINT assignment_batches_project_id_id_key UNIQUE (project_id, id);
ALTER TABLE public.responses
  ADD CONSTRAINT responses_project_id_id_key UNIQUE (project_id, id);
ALTER TABLE public.project_comments
  ADD CONSTRAINT project_comments_project_id_id_key UNIQUE (project_id, id);

-- ========== Índices ==========
-- Para as FKs que nenhum índice atual cobre. A coluna seletiva vai na frente,
-- então cada um também substitui o índice de coluna única da FK antiga.
-- `idx_rounds_source_batch` fica: é UNIQUE (um lote gera no máximo uma rodada)
-- e já cobre a FK nova.

DROP INDEX public.idx_assignments_batch_id;
CREATE INDEX idx_assignments_batch_id_project_id ON public.assignments (batch_id, project_id);
DROP INDEX public.idx_difficulty_resolutions_document_id;
CREATE INDEX idx_difficulty_resolutions_document_id_project_id ON public.difficulty_resolutions (document_id, project_id);
DROP INDEX public.idx_project_comments_parent_id;
CREATE INDEX idx_project_comments_parent_id_project_id ON public.project_comments (parent_id, project_id);
DROP INDEX public.idx_value_equivalences_origin_document_id;
CREATE INDEX idx_value_equivalences_origin_document_id_project_id ON public.value_equivalences (origin_document_id, project_id);
CREATE INDEX idx_field_reviews_document_id_project_id ON public.field_reviews (document_id, project_id);

-- Só serviam às FKs que saem abaixo. As novas já têm índice em
-- (project_id, document_id) nas mesmas tabelas.
DROP INDEX public.idx_reviews_document_id;
DROP INDEX public.idx_error_resolutions_document_id;
DROP INDEX public.idx_project_comments_document_id;
DROP INDEX public.idx_response_equivalences_document_id;
DROP INDEX public.idx_response_equivalence_history_entries_document_id;
DROP INDEX public.idx_responses_round_id;

-- ========== FKs ==========

ALTER TABLE public.responses
  DROP CONSTRAINT responses_document_id_fkey,
  ADD CONSTRAINT responses_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.reviews
  DROP CONSTRAINT reviews_document_id_fkey,
  ADD CONSTRAINT reviews_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.field_reviews
  DROP CONSTRAINT field_reviews_document_id_fkey,
  ADD CONSTRAINT field_reviews_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.field_review_cycle_history_entries
  DROP CONSTRAINT field_review_cycle_history_document_fk,
  ADD CONSTRAINT field_review_cycle_history_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.response_equivalences
  DROP CONSTRAINT response_equivalences_document_id_fkey,
  ADD CONSTRAINT response_equivalences_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.response_equivalence_history_entries
  DROP CONSTRAINT response_equivalence_history_document_fk,
  ADD CONSTRAINT response_equivalence_history_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.value_equivalences
  DROP CONSTRAINT value_equivalences_origin_document_id_fkey,
  ADD CONSTRAINT value_equivalences_project_origin_document_fk
    FOREIGN KEY (project_id, origin_document_id) REFERENCES public.documents (project_id, id)
    ON DELETE SET NULL (origin_document_id);

ALTER TABLE public.assignments
  DROP CONSTRAINT assignments_document_id_fkey,
  ADD CONSTRAINT assignments_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE,
  DROP CONSTRAINT assignments_batch_id_fkey,
  ADD CONSTRAINT assignments_project_batch_fk
    FOREIGN KEY (project_id, batch_id) REFERENCES public.assignment_batches (project_id, id)
    ON DELETE SET NULL (batch_id);

ALTER TABLE public.rounds
  DROP CONSTRAINT rounds_source_batch_id_fkey,
  ADD CONSTRAINT rounds_project_source_batch_fk
    FOREIGN KEY (project_id, source_batch_id) REFERENCES public.assignment_batches (project_id, id)
    ON DELETE SET NULL (source_batch_id);

ALTER TABLE public.auto_review_reconciliation_requests
  DROP CONSTRAINT auto_review_reconciliation_requests_document_id_fkey,
  ADD CONSTRAINT auto_review_requests_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE,
  DROP CONSTRAINT auto_review_reconciliation_requests_llm_response_id_fkey,
  ADD CONSTRAINT auto_review_requests_project_llm_response_fk
    FOREIGN KEY (project_id, llm_response_id) REFERENCES public.responses (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.error_resolutions
  DROP CONSTRAINT error_resolutions_document_id_fkey,
  ADD CONSTRAINT error_resolutions_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.difficulty_resolutions
  DROP CONSTRAINT difficulty_resolutions_document_id_fkey,
  ADD CONSTRAINT difficulty_resolutions_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE CASCADE,
  DROP CONSTRAINT difficulty_resolutions_response_id_fkey,
  ADD CONSTRAINT difficulty_resolutions_project_response_fk
    FOREIGN KEY (project_id, response_id) REFERENCES public.responses (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.note_resolutions
  DROP CONSTRAINT note_resolutions_response_id_fkey,
  ADD CONSTRAINT note_resolutions_project_response_fk
    FOREIGN KEY (project_id, response_id) REFERENCES public.responses (project_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.project_comments
  DROP CONSTRAINT project_comments_document_id_fkey,
  ADD CONSTRAINT project_comments_project_document_fk
    FOREIGN KEY (project_id, document_id) REFERENCES public.documents (project_id, id)
    ON DELETE SET NULL (document_id),
  DROP CONSTRAINT project_comments_parent_id_fkey,
  ADD CONSTRAINT project_comments_project_parent_fk
    FOREIGN KEY (project_id, parent_id) REFERENCES public.project_comments (project_id, id)
    ON DELETE CASCADE;

-- Redundante com `responses_project_round_fk`, que já confere a rodada e o
-- projeto.
ALTER TABLE public.responses DROP CONSTRAINT responses_round_id_fkey;

-- ========== Colunas obrigatórias ==========
-- FK composta não confere nada quando uma das colunas é nula (MATCH SIMPLE).
-- `reviews.reviewer_id` não entra em FK de projeto: nulo, ele escapa da
-- unicidade por (projeto, documento, campo, revisor).

ALTER TABLE public.documents ALTER COLUMN project_id SET NOT NULL;
ALTER TABLE public.assignments ALTER COLUMN document_id SET NOT NULL;
ALTER TABLE public.responses ALTER COLUMN document_id SET NOT NULL;
ALTER TABLE public.reviews ALTER COLUMN reviewer_id SET NOT NULL;
ALTER TABLE public.field_review_cycle_history_entries
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN document_id SET NOT NULL;
ALTER TABLE public.response_equivalence_history_entries
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN document_id SET NOT NULL;

COMMIT;
