-- PDF original do documento, ao lado do texto (#1100).
--
-- O arquivo fica no bucket privado `document-pdfs`, em
-- `<project_id>/<document_id>.pdf`. O caminho sai dos ids, então não há coluna
-- de caminho para divergir do arquivo: `documents.pdf_hash` (SHA-256 do
-- arquivo) diz ao mesmo tempo que o documento tem PDF e qual é.
--
-- O texto segue em `documents.text`: é o que o LLM lê e a segunda opção de
-- leitura de quem codifica. PDF sem texto (escaneado) grava `text = ''`.

ALTER TABLE public.documents
  ADD COLUMN pdf_hash text
    CONSTRAINT documents_pdf_hash_sha256_check CHECK (pdf_hash ~ '^[0-9a-f]{64}$');

COMMENT ON COLUMN public.documents.pdf_hash IS
  'SHA-256 do PDF original, em document-pdfs/<project_id>/<id>.pdf; NULL = documento só de texto.';

-- Duplicata é o mesmo arquivo, e não o mesmo texto: dois PDFs escaneados têm
-- texto igual (vazio). Mesmo recorte de "ativo" do índice de external_id.
CREATE UNIQUE INDEX documents_project_pdf_hash_active_uniq
  ON public.documents (project_id, pdf_hash)
  WHERE pdf_hash IS NOT NULL AND excluded_at IS NULL;

-- As respostas valem para o PDF que foi lido, como valem para o texto
-- (replace_and_add_documents). Juntar um PDF a um documento só de texto é
-- permitido; trocar ou tirar o que já existe, não.
CREATE FUNCTION public.enforce_document_pdf_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'O PDF de um documento não pode ser trocado. Exclua o documento e importe o arquivo novo.'
    USING ERRCODE = '55000';
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_document_pdf_immutable()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER enforce_document_pdf_immutable_trigger
  BEFORE UPDATE OF pdf_hash ON public.documents
  FOR EACH ROW
  WHEN (OLD.pdf_hash IS NOT NULL AND NEW.pdf_hash IS DISTINCT FROM OLD.pdf_hash)
  EXECUTE FUNCTION public.enforce_document_pdf_immutable();

-- 50 MB é o teto por arquivo do plano gratuito do Supabase; o mesmo número está
-- em MAX_PDF_BYTES (frontend/src/lib/document-pdf.ts).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('document-pdfs', 'document-pdfs', false, 52428800, ARRAY['application/pdf']);

-- Lê o arquivo quem lê a linha em `documents` (policy "Members view documents").
CREATE POLICY "Members read document PDFs" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'document-pdfs'
    AND (
      (storage.foldername(name))[1] IN (
        SELECT p.id::text FROM public.auth_user_accessible_project_ids() AS p(id)
      )
      OR (SELECT public.is_master())
    )
  );

CREATE POLICY "Coordinators upload document PDFs" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'document-pdfs'
    AND name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.pdf$'
    AND (
      (storage.foldername(name))[1] IN (
        SELECT p.id::text FROM public.auth_user_coordinator_or_creator_project_ids() AS p(id)
      )
      OR (SELECT public.is_master())
    )
  );

-- Sem policy de UPDATE nem de DELETE: ninguém sobrescreve nem apaga o arquivo
-- pela API do Storage. Quem apaga é o servidor, com a service key, ao apagar o
-- documento de vez (frontend/src/lib/server/document-pdfs.ts).
