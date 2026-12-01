-- Custo por linha da RLS e FKs sem índice (itens 1 a 3 da issue #708).
--
-- Nenhuma policy muda de semântica: as alterações abaixo só trocam a FORMA do
-- predicado para que o planner avalie cada helper uma vez por query, e não uma
-- vez por linha. A regra que fica, e que a suíte
-- supabase/tests/rls_fk_cost_guards.test.sql passa a cobrar, está em
-- docs/DATABASE.md ("Custo de RLS e índices de FK").
--
-- ========== Item 3 da #708: Índice para toda FK de public ==========
-- Os índices vêm antes das policies: CREATE INDEX trava a tabela só para
-- escrita, e o ALTER POLICY (AccessExclusiveLock até o commit) fica para o fim,
-- segurando as tabelas pelo menor tempo possível.
-- Sem índice que comece pelas colunas da FK, cada DELETE (ou UPDATE da chave)
-- na tabela referenciada varre a tabela filha inteira para checar o CASCADE /
-- NO ACTION. As tabelas são pequenas hoje (~35 MB no total), por isso
-- CREATE INDEX comum, dentro da transação da migration, e não CONCURRENTLY.
-- Nas FKs compostas que levam document_id/project_id junto da chave
-- seletiva, a coluna seletiva vai na frente: o índice cobre a FK do mesmo
-- jeito e também serve à busca só pela resposta/rodada/membro.
-- value_equivalences.project_id fica de fora: value_equivalences_unique_pair
-- já começa por project_id (20261112120000).
CREATE INDEX idx_assignment_batches_created_by ON public.assignment_batches (created_by);  -- assignment_batches_created_by_fkey
CREATE INDEX idx_assignments_batch_id ON public.assignments (batch_id);  -- assignments_batch_id_fkey
CREATE INDEX idx_assignments_self_comparison_approved_by ON public.assignments (self_comparison_approved_by);  -- assignments_self_comparison_approved_by_fkey
CREATE INDEX idx_assignments_user_id ON public.assignments (user_id);  -- assignments_user_id_fkey
CREATE INDEX idx_auto_review_reconciliation_requests_project_id ON public.auto_review_reconciliation_requests (project_id);  -- auto_review_reconciliation_requests_project_id_fkey
CREATE INDEX idx_difficulty_resolutions_document_id ON public.difficulty_resolutions (document_id);  -- difficulty_resolutions_document_id_fkey
CREATE INDEX idx_difficulty_resolutions_resolved_by ON public.difficulty_resolutions (resolved_by);  -- difficulty_resolutions_resolved_by_fkey
CREATE INDEX idx_difficulty_resolutions_response_id ON public.difficulty_resolutions (response_id);  -- difficulty_resolutions_response_id_fkey
CREATE INDEX idx_documents_excluded_by ON public.documents (excluded_by);  -- documents_excluded_by_fkey
CREATE INDEX idx_error_resolutions_document_id ON public.error_resolutions (document_id);  -- error_resolutions_document_id_fkey
CREATE INDEX idx_error_resolutions_resolved_by ON public.error_resolutions (resolved_by);  -- error_resolutions_resolved_by_fkey
CREATE INDEX idx_field_reviews_arbitrator_id ON public.field_reviews (arbitrator_id);  -- field_reviews_arbitrator_id_fkey
CREATE INDEX idx_field_reviews_human_response_id_document_id ON public.field_reviews (human_response_id, document_id);  -- field_reviews_document_human_response_fk
CREATE INDEX idx_field_reviews_llm_response_id_document_id ON public.field_reviews (llm_response_id, document_id);  -- field_reviews_document_llm_response_fk
CREATE INDEX idx_field_reviews_self_reviewer_id ON public.field_reviews (self_reviewer_id);  -- field_reviews_self_reviewer_id_fkey
CREATE INDEX idx_llm_runs_round_id_project_id ON public.llm_runs (round_id, project_id);  -- llm_runs_project_round_fk
CREATE INDEX idx_member_email_links_created_by ON public.member_email_links (created_by);  -- member_email_links_created_by_fkey
CREATE INDEX idx_member_email_links_linked_user_id ON public.member_email_links (linked_user_id);  -- member_email_links_linked_user_id_fkey
CREATE INDEX idx_member_email_links_member_user_id_project_id ON public.member_email_links (member_user_id, project_id);  -- member_email_links_project_member_fkey
CREATE INDEX idx_note_resolutions_resolved_by ON public.note_resolutions (resolved_by);  -- note_resolutions_resolved_by_fkey
CREATE INDEX idx_project_comments_document_id ON public.project_comments (document_id);  -- project_comments_document_id_fkey
CREATE INDEX idx_project_comments_parent_id ON public.project_comments (parent_id);  -- project_comments_parent_id_fkey
CREATE INDEX idx_project_comments_resolved_by ON public.project_comments (resolved_by);  -- project_comments_resolved_by_fkey
CREATE INDEX idx_researcher_field_orders_user_id ON public.researcher_field_orders (user_id);  -- researcher_field_orders_user_id_fkey
CREATE INDEX idx_response_equivalence_history_entries_document_id ON public.response_equivalence_history_entries (document_id);  -- response_equivalence_history_document_fk
CREATE INDEX idx_response_equivalences_document_id ON public.response_equivalences (document_id);  -- response_equivalences_document_id_fkey
CREATE INDEX idx_response_equivalences_response_a_id_document_id ON public.response_equivalences (response_a_id, document_id);  -- response_equivalences_document_response_a_fk
CREATE INDEX idx_response_equivalences_response_b_id_document_id ON public.response_equivalences (response_b_id, document_id);  -- response_equivalences_document_response_b_fk
CREATE INDEX idx_response_equivalences_reviewer_id ON public.response_equivalences (reviewer_id);  -- response_equivalences_reviewer_id_fkey
CREATE INDEX idx_responses_respondent_id ON public.responses (respondent_id);  -- responses_respondent_id_fkey
CREATE INDEX idx_responses_round_id ON public.responses (round_id);  -- responses_round_id_fkey
CREATE INDEX idx_reviews_chosen_response_id_document_id ON public.reviews (chosen_response_id, document_id);  -- reviews_document_chosen_response_fk
CREATE INDEX idx_reviews_document_id ON public.reviews (document_id);  -- reviews_document_id_fkey
CREATE INDEX idx_reviews_resolved_by ON public.reviews (resolved_by);  -- reviews_resolved_by_fkey
CREATE INDEX idx_reviews_reviewer_id ON public.reviews (reviewer_id);  -- reviews_reviewer_id_fkey
CREATE INDEX idx_rounds_source_batch_id ON public.rounds (source_batch_id);  -- rounds_source_batch_id_fkey
CREATE INDEX idx_schema_change_log_changed_by ON public.schema_change_log (changed_by);  -- schema_change_log_changed_by_fkey
CREATE INDEX idx_schema_suggestions_resolved_by ON public.schema_suggestions (resolved_by);  -- schema_suggestions_resolved_by_fkey
CREATE INDEX idx_schema_suggestions_suggested_by ON public.schema_suggestions (suggested_by);  -- schema_suggestions_suggested_by_fkey
CREATE INDEX idx_value_equivalences_origin_document_id ON public.value_equivalences (origin_document_id);  -- value_equivalences_origin_document_id_fkey
CREATE INDEX idx_value_equivalences_reviewer_id ON public.value_equivalences (reviewer_id);  -- value_equivalences_reviewer_id_fkey
CREATE INDEX idx_verdict_acknowledgments_resolved_by ON public.verdict_acknowledgments (resolved_by);  -- verdict_acknowledgments_resolved_by_fkey
CREATE INDEX idx_verdict_acknowledgments_respondent_id ON public.verdict_acknowledgments (respondent_id);  -- verdict_acknowledgments_respondent_id_fkey

-- ========== Item 1 da #708: Policies correlacionadas (assignments e verdict_acknowledgments) ==========
-- `user_id IN (SELECT auth_user_member_identity_ids(project_id))` passa o
-- project_id DA LINHA ao helper, e o Postgres reexecuta a subquery (e a cadeia
-- clerk_uid() -> project_members -> member_email_links) para cada linha
-- varrida. É o padrão que 20260716155000 mediu como ~9x de regressão e corrigiu
-- em responses, reviews e field_reviews, mas não em assignments. A forma por
-- tupla é equivalente: auth_user_member_identity_ids(p) é, por definição,
-- `SELECT user_id FROM auth_user_project_memberships() WHERE project_id = p`,
-- e linha com project_id ou user_id NULL continua sem passar (NULL nas duas
-- formas). Com a tupla, o helper roda uma vez e cada linha custa um probe de
-- hash.
ALTER POLICY "Researchers update own assignments" ON public.assignments
  USING (
    (project_id, user_id) IN (
      SELECT membership.project_id, membership.user_id
      FROM public.auth_user_project_memberships() AS membership
    )
  )
  WITH CHECK (
    (project_id, user_id) IN (
      SELECT membership.project_id, membership.user_id
      FROM public.auth_user_project_memberships() AS membership
    )
  );

-- O mesmo padrão, escrito com `FROM auth_user_member_identity_ids(
-- review.project_id)` dentro do EXISTS, sobrevivia nas policies de escrita do
-- respondente em verdict_acknowledgments. Mesma troca pela tupla.
ALTER POLICY "Respondents can upsert own acknowledgments" ON public.verdict_acknowledgments
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.reviews AS review
      WHERE review.id = verdict_acknowledgments.review_id
        AND (review.project_id, verdict_acknowledgments.respondent_id) IN (
          SELECT membership.project_id, membership.user_id
          FROM public.auth_user_project_memberships() AS membership
        )
    )
  );
ALTER POLICY "Respondents can update own acknowledgments" ON public.verdict_acknowledgments
  USING (
    EXISTS (
      SELECT 1
      FROM public.reviews AS review
      WHERE review.id = verdict_acknowledgments.review_id
        AND (review.project_id, verdict_acknowledgments.respondent_id) IN (
          SELECT membership.project_id, membership.user_id
          FROM public.auth_user_project_memberships() AS membership
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.reviews AS review
      WHERE review.id = verdict_acknowledgments.review_id
        AND (review.project_id, verdict_acknowledgments.respondent_id) IN (
          SELECT membership.project_id, membership.user_id
          FROM public.auth_user_project_memberships() AS membership
        )
    )
  );

-- ========== Item 2 da #708: Funções sem argumento envoltas em (SELECT ...) ==========
-- is_master() e clerk_uid() são STABLE e não dependem da linha. Chamadas
-- direto no predicado, são reavaliadas por linha (cada uma consulta tabela);
-- envoltas em `(SELECT ...)`, viram InitPlan e rodam uma vez por query, com o
-- mesmo resultado. Os predicados abaixo são os vivos (pg_policies) depois de
-- todas as migrations anteriores, com essa única troca; os helpers que já
-- estavam em `IN (SELECT fn())` só ganharam o schema explícito. ALTER POLICY
-- mantém comando, papéis e o modo permissivo de cada policy; policy FOR ALL
-- sem WITH CHECK continua usando o USING como check.

-- assignment_batches
ALTER POLICY "Coordinators manage batches" ON public.assignment_batches
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view batches" ON public.assignment_batches
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- assignments
ALTER POLICY "Coordinators manage assignments" ON public.assignments
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view assignments" ON public.assignments
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- difficulty_resolutions
ALTER POLICY "Coordinators or resolvers delete difficulty_resolutions" ON public.difficulty_resolutions
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Coordinators or resolvers insert difficulty_resolutions" ON public.difficulty_resolutions
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view difficulty_resolutions" ON public.difficulty_resolutions
  USING ((project_id IN (SELECT public.auth_user_project_ids())) OR (SELECT public.is_master()));

-- documents
ALTER POLICY "Coordinators manage documents" ON public.documents
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view documents" ON public.documents
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- error_resolutions
ALTER POLICY "Coordinators or resolvers delete error_resolutions" ON public.error_resolutions
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Coordinators or resolvers insert error_resolutions" ON public.error_resolutions
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view error_resolutions" ON public.error_resolutions
  USING ((project_id IN (SELECT public.auth_user_project_ids())) OR (project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));

-- field_review_cycle_history_entries
ALTER POLICY "Members view field review cycle history" ON public.field_review_cycle_history_entries
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- field_reviews
ALTER POLICY "Coordinators update field_reviews" ON public.field_reviews
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()))
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));

-- member_email_links
ALTER POLICY "Coordinators manage member_email_links" ON public.member_email_links
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view member_email_links" ON public.member_email_links
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- note_resolutions
ALTER POLICY "Coordinators or resolvers delete note_resolutions" ON public.note_resolutions
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Coordinators or resolvers insert note_resolutions" ON public.note_resolutions
  WITH CHECK ((resolved_by = (SELECT public.clerk_uid())) AND ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (project_id IN (SELECT public.auth_user_resolver_project_ids())) OR (SELECT public.is_master())));

-- project_comments
ALTER POLICY "Authors can delete own pending exclusion requests" ON public.project_comments
  USING ((kind = 'exclusion_request'::text) AND (author_id = (SELECT public.clerk_uid())) AND (resolved_at IS NULL) AND (rejected_at IS NULL));
ALTER POLICY "Authors can update own comments" ON public.project_comments
  USING (author_id = (SELECT public.clerk_uid()))
  WITH CHECK (author_id = (SELECT public.clerk_uid()));

-- project_members
ALTER POLICY "Coordinators manage members" ON public.project_members
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()))
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view members" ON public.project_members
  USING ((project_id IN (SELECT public.auth_user_project_ids())) OR (SELECT public.is_master()));

-- projects
ALTER POLICY "Creator manages projects" ON public.projects
  USING ((created_by = (SELECT public.clerk_uid())) OR (SELECT public.is_master()));
ALTER POLICY "Members view projects" ON public.projects
  USING ((id IN (SELECT public.auth_user_project_ids())) OR (created_by = (SELECT public.clerk_uid())) OR (SELECT public.is_master()));

-- question_meta
ALTER POLICY "Coordinators manage question_meta" ON public.question_meta
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view question_meta" ON public.question_meta
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- responses
ALTER POLICY "Members view responses" ON public.responses
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- reviews
ALTER POLICY "Members view reviews" ON public.reviews
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- rounds
ALTER POLICY "Coordinators manage rounds" ON public.rounds
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()))
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));

-- schema_change_log
ALTER POLICY "Coordinators insert schema_change_log" ON public.schema_change_log
  WITH CHECK (((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master())) AND (changed_by = (SELECT public.clerk_uid())));
ALTER POLICY "Coordinators update schema_change_log" ON public.schema_change_log
  USING ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()))
  WITH CHECK ((project_id IN (SELECT public.auth_user_coordinator_or_creator_project_ids())) OR (SELECT public.is_master()));
ALTER POLICY "Members view schema_change_log" ON public.schema_change_log
  USING ((project_id IN (SELECT public.auth_user_accessible_project_ids())) OR (SELECT public.is_master()));

-- Policies cujo predicado tem subquery sobre projects: mesma troca, dentro e
-- fora da subquery.
ALTER POLICY "Members view llm_runs" ON public.llm_runs
  USING (
    (project_id IN (SELECT public.auth_user_project_ids()))
    OR (project_id IN (
      SELECT projects.id FROM public.projects
      WHERE projects.created_by = (SELECT public.clerk_uid())
    ))
  );
ALTER POLICY "Creator inserts members" ON public.project_members
  WITH CHECK (
    (project_id IN (
      SELECT projects.id FROM public.projects
      WHERE projects.created_by = (SELECT public.clerk_uid())
    ))
    OR (SELECT public.is_master())
  );
ALTER POLICY "Members view response equivalence history" ON public.response_equivalence_history_entries
  USING (
    (project_id IN (SELECT public.auth_user_project_ids()))
    OR (project_id IN (
      SELECT project.id FROM public.projects AS project
      WHERE project.created_by = (SELECT public.clerk_uid())
    ))
    OR (SELECT public.is_master())
  );
ALTER POLICY "Members view rounds" ON public.rounds
  USING (
    (project_id IN (SELECT public.auth_user_project_ids()))
    OR (project_id IN (
      SELECT projects.id FROM public.projects
      WHERE projects.created_by = (SELECT public.clerk_uid())
    ))
  );
