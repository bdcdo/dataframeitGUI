-- Reimportar com "apagar respostas" devolvia a pendente também a tarefa de quem já
-- tinha saído do projeto: o documento voltava a ter dono ausente, fora da tabela de
-- atribuições. Agora essa tarefa sai, e só a de quem é membro reabre.
--
-- O corpo é o vigente (20261222190000), com o DELETE em assignments como única
-- mudança. CREATE OR REPLACE mantém os privilégios. O app não muda.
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

    -- Sem a resposta, a codificação concluída de quem já saiu do projeto não registra
    -- mais nada, e reaberta ocuparia uma vaga do sorteio que ninguém vai preencher.
    DELETE FROM public.assignments AS a
    WHERE a.project_id = p_project_id
      AND a.document_id = ANY(p_existing_doc_ids)
      AND a.user_id IS NOT NULL
      AND NOT (a.type = 'comparacao' AND a.status = 'concluido')
      AND NOT EXISTS (
        SELECT 1 FROM public.project_members AS m
        WHERE m.project_id = a.project_id AND m.user_id = a.user_id
      );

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
