-- `status` e `completed_at` de uma atribuição não discordam (#656).
--
-- Concluída tem data, e as demais não têm. As duas colunas eram independentes,
-- e um escritor já discordava: `replace_and_add_documents`, ao apagar respostas,
-- devolvia a atribuição para 'pendente' e deixava a data da conclusão desfeita.
--
-- A função vem antes do CHECK porque, com ele no lugar, a versão antiga
-- abortaria toda reimportação com "apagar respostas" sobre documento concluído.
-- O corpo é o vigente (20260927160000), com `completed_at = NULL` como única
-- mudança. CREATE OR REPLACE mantém os privilégios.
--
-- O CHECK nasce validado, numa migration só: em 2026-12-22 produção não tinha
-- linha incoerente. Se surgir uma até o `db push`, o ALTER falha e a função
-- também não muda. `status` é NOT NULL desde 20260716160100, então o CHECK nunca
-- avalia NULL.
--
-- Não há gatilho que derive uma coluna da outra: ele esconderia o escritor
-- errado em vez de acusá-lo.

BEGIN;

CREATE OR REPLACE FUNCTION public.replace_and_add_documents(
  p_project_id uuid,
  p_existing_doc_ids uuid[],
  p_delete_responses boolean,
  p_duplicate_updates jsonb,
  p_new_documents jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_inserted integer := 0;
BEGIN
  IF p_delete_responses
     AND p_existing_doc_ids IS NOT NULL
     AND array_length(p_existing_doc_ids, 1) > 0 THEN
    -- reviews antes (FK chosen_response_id -> responses sem CASCADE)
    DELETE FROM public.reviews
    WHERE project_id = p_project_id
      AND document_id = ANY(p_existing_doc_ids);

    DELETE FROM public.responses
    WHERE project_id = p_project_id
      AND document_id = ANY(p_existing_doc_ids);

    UPDATE public.assignments
    SET status = 'pendente', completed_at = NULL
    WHERE project_id = p_project_id
      AND document_id = ANY(p_existing_doc_ids)
      AND NOT (type = 'comparacao' AND status = 'concluido');
  END IF;

  IF p_duplicate_updates IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM jsonb_to_recordset(p_duplicate_updates) AS u(id uuid, "text" text)
       JOIN public.documents d
         ON d.id = u.id
        AND d.project_id = p_project_id
       WHERE d."text" IS DISTINCT FROM u."text"
         AND EXISTS (
           SELECT 1 FROM public.responses r
           WHERE r.project_id = p_project_id
             AND r.document_id = d.id
         )
     ) THEN
    RAISE EXCEPTION
      'Há documentos já respondidos cujo texto no arquivo difere do texto atual, mesmo que só na formatação (quebra de linha, espaço no fim). As respostas valem para o texto atual. Para manter esses documentos como estão, use "Importar apenas novos" (ou "Voltar ao mapeamento", se não houver novos). Para trocar o texto, use "Substituir duplicatas e importar novos" com "Apagar respostas e exigir re-codificação", que apaga as respostas de todas as duplicatas do envio, inclusive as de texto igual.'
      USING ERRCODE = '55000';
  END IF;

  IF p_duplicate_updates IS NOT NULL
     AND jsonb_array_length(p_duplicate_updates) > 0 THEN
    UPDATE public.documents d
    SET text = u."text",
        title = u.title,
        external_id = u.external_id,
        text_hash = u.text_hash,
        metadata = u.metadata
    FROM jsonb_to_recordset(p_duplicate_updates)
      AS u(id uuid, "text" text, title text, external_id text,
           text_hash text, metadata jsonb)
    WHERE d.id = u.id
      AND d.project_id = p_project_id;  -- defense-in-depth: escopa ao projeto,
                                        -- coerente com os DELETE/INSERT acima
  END IF;

  IF p_new_documents IS NOT NULL
     AND jsonb_array_length(p_new_documents) > 0 THEN
    INSERT INTO public.documents
      (project_id, external_id, title, text, text_hash, metadata)
    SELECT p_project_id, n.external_id, n.title, n."text", n.text_hash, n.metadata
    FROM jsonb_to_recordset(p_new_documents)
      AS n(external_id text, title text, "text" text,
           text_hash text, metadata jsonb);
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN v_inserted;
END;
$$;

ALTER TABLE public.assignments
  ADD CONSTRAINT assignments_completed_at_matches_status
  CHECK ((status = 'concluido') = (completed_at IS NOT NULL));

COMMIT;
