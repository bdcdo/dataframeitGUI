-- Dois indices identicos a outros que ja atendem as consultas:
--   idx_responses_document = idx_responses_project_document (project_id, document_id)
--   idx_assignments_user   = idx_assignments_project_user   (project_id, user_id)
-- Em producao, o ultimo uso dos removidos foi em marco de 2026, e os gemeos
-- foram usados neste mes. Cada gravacao mantinha os dois.
DROP INDEX public.idx_responses_document;
DROP INDEX public.idx_assignments_user;
