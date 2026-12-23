-- O arquivo do PDF passou para o Cloudflare R2, e quem confere o acesso é o app,
-- pela RLS de `documents` (frontend/src/lib/server/document-pdfs.ts). O bucket do
-- Supabase sai junto com as policies, para não sobrar um segundo lugar onde a
-- coordenação consegue pôr arquivo.
--
-- Aplicar DEPOIS do deploy do código que usa o R2. O bucket com arquivo dentro
-- faz o DELETE falhar na chave estrangeira: nada é perdido em silêncio.

DROP POLICY "Members read document PDFs" ON storage.objects;
DROP POLICY "Coordinators upload document PDFs" ON storage.objects;

SELECT set_config('storage.allow_delete_query', 'true', true);
DELETE FROM storage.buckets WHERE id = 'document-pdfs';

COMMENT ON COLUMN public.documents.pdf_hash IS
  'SHA-256 do PDF original, no R2 em <project_id>/<id>/<pdf_hash>.pdf; NULL = documento só de texto.';
