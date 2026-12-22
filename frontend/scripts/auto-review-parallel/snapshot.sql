-- Foto de tudo que a comparação da auto-revisão precisa, uma linha por projeto
-- que tem ciclo em `field_reviews`. Só SELECT; roda com o papel somente-leitura
-- de `supabase db query --read-only` (ver compare.ts).
--
-- `view_rows` é a definição de `public.final_answers` (migration
-- 20260927130000_judgments_follow_question.sql) com as duas funções
-- substituídas pelo corpo delas, porque o papel somente-leitura não tem EXECUTE
-- em `is_auto_review_reconciliation_pending`.
WITH target AS (
  SELECT project.*
  FROM public.projects AS project
  WHERE EXISTS (SELECT 1 FROM public.field_reviews AS review WHERE review.project_id = project.id)
), view_rows AS (
  SELECT
    r_llm.project_id,
    r_llm.document_id,
    fld.field_name,
    CASE
      WHEN reconciliation.pending OR question.changed THEN NULL
      WHEN fr.id IS NULL THEN r_llm.answers -> fld.field_name
      WHEN fr.self_verdict = 'admite_erro' OR (fr.self_verdict = 'contesta_llm' AND fr.final_verdict = 'llm')
        THEN fr.llm_answer_snapshot
      WHEN fr.self_verdict = 'equivalente' OR (fr.self_verdict = 'contesta_llm' AND fr.final_verdict = 'humano')
        THEN fr.human_answer_snapshot
    END AS answer,
    CASE
      WHEN reconciliation.pending THEN 'aguarda_reconciliacao'
      WHEN question.changed THEN 'pergunta_alterada'
      WHEN fr.id IS NULL THEN 'consenso'
      WHEN fr.self_verdict IS NULL THEN 'aguarda_auto_revisao'
      WHEN fr.self_verdict = 'admite_erro' THEN 'auto_corrigido'
      WHEN fr.self_verdict = 'equivalente' THEN 'equivalente'
      WHEN fr.self_verdict = 'ambiguo' THEN 'ambiguo'
      WHEN fr.final_verdict IS NULL THEN 'aguarda_arbitragem'
      ELSE 'arbitrado'
    END AS provenance
  FROM public.responses AS r_llm
  JOIN target AS project ON project.id = r_llm.project_id
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(project.pydantic_fields, '[]'::JSONB)) AS field_raw
  CROSS JOIN LATERAL (SELECT field_raw->>'name' AS field_name) AS fld
  LEFT JOIN public.field_reviews AS fr
    ON fr.document_id = r_llm.document_id
    AND fr.field_name = fld.field_name
    AND fr.superseded_at IS NULL
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM public.auto_review_reconciliation_requests AS request
      WHERE request.project_id = r_llm.project_id
        AND request.document_id = r_llm.document_id
        AND request.llm_response_id = r_llm.id
    ) AS pending
  ) AS reconciliation
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN fr.id IS NOT NULL
        THEN NOT COALESCE(fr.field_hash IS NULL OR fr.field_hash = field_raw->>'hash', false)
      ELSE jsonb_typeof(r_llm.answer_field_hashes) = 'object'
        AND r_llm.answer_field_hashes <> '{}'::JSONB
        AND NOT (r_llm.answer_field_hashes ? fld.field_name)
    END AS changed
  ) AS question
  WHERE r_llm.respondent_type = 'llm' AND r_llm.is_latest = true
)
SELECT
  project.name,
  project.automation_mode,
  project.min_responses_for_comparison AS min_responses,
  COALESCE(project.pydantic_fields, '[]'::JSONB) AS fields,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', d.id, 'active', d.excluded_at IS NULL AND d.exclusion_pending_at IS NULL,
      'exported', d.excluded_at IS NULL))
   FROM public.documents AS d WHERE d.project_id = project.id), '[]'::JSONB) AS documents,
  COALESCE((SELECT jsonb_agg(m.user_id) FROM public.project_members AS m WHERE m.project_id = project.id), '[]'::JSONB) AS members,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', r.id, 'document_id', r.document_id, 'respondent_id', r.respondent_id,
      'respondent_type', r.respondent_type, 'is_partial', r.is_partial, 'answers', r.answers,
      'answer_field_hashes', r.answer_field_hashes, 'created_at', r.created_at, 'is_latest', r.is_latest))
   FROM public.responses AS r WHERE r.project_id = project.id AND r.is_latest), '[]'::JSONB) AS responses,
  COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM (
      SELECT v.id, v.field_name, v.field_hash, v.value_a, v.value_b, v.reviewer_id
      FROM public.value_equivalences AS v WHERE v.project_id = project.id) AS e), '[]'::JSONB) AS equivalences,
  COALESCE((SELECT jsonb_agg(to_jsonb(rv)) FROM (
      SELECT v.id, v.document_id, v.field_name, v.verdict, v.comment, v.created_at, v.field_hash,
        v.chosen_response_id, v.reviewer_id
      FROM public.reviews AS v WHERE v.project_id = project.id) AS rv), '[]'::JSONB) AS reviews,
  -- Só o ciclo vigente, como a view e a fila do app: o encerrado que ainda não
  -- foi para o histórico não é pendência.
  COALESCE((SELECT jsonb_agg(to_jsonb(fr)) FROM (
      SELECT x.id, x.document_id, x.field_name, x.field_hash, x.self_reviewer_id, x.human_answer_snapshot,
        x.llm_answer_snapshot, x.self_verdict, x.self_reviewed_at, x.final_verdict,
        x.human_response_id, x.llm_response_id, x.final_decided_at, x.arbitrator_comment
      FROM public.field_reviews AS x WHERE x.project_id = project.id AND x.superseded_at IS NULL) AS fr), '[]'::JSONB) AS cycles,
  COALESCE((SELECT jsonb_agg(to_jsonb(h)) FROM (
      SELECT x.id, x.document_id, x.field_name, x.field_hash, x.self_reviewer_id, x.human_answer_snapshot,
        x.llm_answer_snapshot, x.self_verdict, x.self_reviewed_at, x.final_verdict,
        x.human_response_id, x.llm_response_id, x.final_decided_at, x.arbitrator_comment
      FROM public.field_review_cycle_history_entries AS x WHERE x.project_id = project.id) AS h), '[]'::JSONB) AS history,
  COALESCE((SELECT jsonb_agg(to_jsonb(v)) FROM view_rows AS v WHERE v.project_id = project.id), '[]'::JSONB) AS view_rows
FROM target AS project
ORDER BY project.name;
