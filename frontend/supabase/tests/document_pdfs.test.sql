-- PDF do documento (20261223235000_documents_pdf.sql): quem lê e envia o
-- arquivo no Storage, duplicata pelo arquivo e PDF que não se troca.
--
-- Como rodar (após `npx supabase start` e `npx supabase db reset`):
--   npm run test:db -- document_pdfs
-- Qualquer FALHOU aborta. Roda inteiro dentro de BEGIN ... ROLLBACK.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('c1000000-0000-0000-0000-000000000001', 'pdf-coord@example.test'),
  ('c1000000-0000-0000-0000-000000000002', 'pdf-pesq@example.test'),
  ('c1000000-0000-0000-0000-000000000003', 'pdf-coord-de-fora@example.test');
INSERT INTO public.clerk_user_mapping (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::text, id, 1 FROM auth.users WHERE id::text LIKE 'c1000000-%';

INSERT INTO public.projects (id, name) VALUES
  ('c2000000-0000-0000-0000-000000000001', 'proj pdf'),
  ('c2000000-0000-0000-0000-000000000002', 'proj vizinho');
INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'coordenador'),
  ('c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'pesquisador'),
  ('c2000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000003', 'coordenador');

INSERT INTO storage.objects (bucket_id, name) VALUES
  ('document-pdfs', 'c2000000-0000-0000-0000-000000000001/c3000000-0000-0000-0000-000000000001.pdf');

CREATE FUNCTION pg_temp.login(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object(
    'sub', p_user::text, 'supabase_uid', p_user::text, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.visible() RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM storage.objects WHERE bucket_id = 'document-pdfs';
$$;

CREATE FUNCTION pg_temp.can_upload(p_name text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO storage.objects (bucket_id, name) VALUES ('document-pdfs', p_name);
  RETURN true;
EXCEPTION WHEN insufficient_privilege THEN
  RETURN false;
END;
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated, anon;

-- ----- (1) o bucket é privado, só de PDF e com teto -----
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'document-pdfs' AND NOT public
      AND file_size_limit = 52428800 AND allowed_mime_types = ARRAY['application/pdf']
  ) THEN RAISE EXCEPTION 'FALHOU (1): bucket público, sem teto ou aberto a outro tipo'; END IF;
END $$;

SET LOCAL ROLE authenticated;

-- ----- (2) coordenador lê e envia, só no próprio projeto e no formato do caminho -----
DO $$
BEGIN
  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000001');
  IF pg_temp.visible() <> 1 THEN RAISE EXCEPTION 'FALHOU (2): coordenador não lê o PDF do projeto'; END IF;
  IF NOT pg_temp.can_upload('c2000000-0000-0000-0000-000000000001/c3000000-0000-0000-0000-000000000002.pdf') THEN
    RAISE EXCEPTION 'FALHOU (2): coordenador não envia'; END IF;
  IF pg_temp.can_upload('c2000000-0000-0000-0000-000000000002/c3000000-0000-0000-0000-000000000003.pdf') THEN
    RAISE EXCEPTION 'FALHOU (2): coordenador enviou para outro projeto'; END IF;
  IF pg_temp.can_upload('c2000000-0000-0000-0000-000000000001/solto.pdf')
     OR pg_temp.can_upload('c2000000-0000-0000-0000-000000000001/x/c3000000-0000-0000-0000-000000000004.pdf') THEN
    RAISE EXCEPTION 'FALHOU (2): aceitou caminho fora de <projeto>/<documento>.pdf'; END IF;
END $$;

-- ----- (3) pesquisador lê, e não envia -----
DO $$
BEGIN
  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000002');
  IF pg_temp.visible() <> 2 THEN RAISE EXCEPTION 'FALHOU (3): pesquisador não lê os PDFs do projeto'; END IF;
  IF pg_temp.can_upload('c2000000-0000-0000-0000-000000000001/c3000000-0000-0000-0000-000000000005.pdf') THEN
    RAISE EXCEPTION 'FALHOU (3): pesquisador enviou'; END IF;
END $$;

-- ----- (4) quem não é membro não lê nem envia, nem coordenando outro projeto -----
DO $$
BEGIN
  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000003');
  IF pg_temp.visible() <> 0 THEN RAISE EXCEPTION 'FALHOU (4): PDF legível por quem é de outro projeto'; END IF;
  IF pg_temp.can_upload('c2000000-0000-0000-0000-000000000001/c3000000-0000-0000-0000-000000000006.pdf') THEN
    RAISE EXCEPTION 'FALHOU (4): quem é de outro projeto enviou'; END IF;
END $$;

-- ----- (5) ninguém troca nem apaga o arquivo pela API, nem o coordenador -----
-- O gatilho do Storage barra DELETE por SQL; a API o libera com esta variável.
SELECT set_config('storage.allow_delete_query', 'true', true);
DO $$
DECLARE v_user uuid; v_changed bigint;
BEGIN
  FOREACH v_user IN ARRAY ARRAY[
    'c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002']::uuid[] LOOP
    PERFORM pg_temp.login(v_user);
    UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'document-pdfs';
    GET DIAGNOSTICS v_changed = ROW_COUNT;
    IF v_changed <> 0 THEN RAISE EXCEPTION 'FALHOU (5): % trocou o arquivo', v_user; END IF;
    DELETE FROM storage.objects WHERE bucket_id = 'document-pdfs';
    GET DIAGNOSTICS v_changed = ROW_COUNT;
    IF v_changed <> 0 THEN RAISE EXCEPTION 'FALHOU (5): % apagou o arquivo', v_user; END IF;
  END LOOP;
END $$;

RESET ROLE;
SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  IF pg_temp.visible() <> 0 THEN RAISE EXCEPTION 'FALHOU (5): PDF legível sem sessão'; END IF;
END $$;
RESET ROLE;

-- ----- (6) duplicata é o mesmo arquivo; texto vazio igual não é -----
INSERT INTO public.documents (id, project_id, title, text, pdf_hash) VALUES
  ('c3000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001', 'escaneado 1', '', repeat('a', 64)),
  ('c3000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-000000000001', 'escaneado 2', '', repeat('b', 64)),
  ('c3000000-0000-0000-0000-000000000007', 'c2000000-0000-0000-0000-000000000002', 'mesmo arquivo, outro projeto', '', repeat('a', 64)),
  ('c3000000-0000-0000-0000-000000000008', 'c2000000-0000-0000-0000-000000000001', 'só texto', 'texto', NULL);
DO $$
BEGIN
  BEGIN
    INSERT INTO public.documents (project_id, title, text, pdf_hash) VALUES
      ('c2000000-0000-0000-0000-000000000001', 'repetido', 'outro texto', repeat('a', 64));
    RAISE EXCEPTION 'FALHOU (6): o mesmo arquivo entrou duas vezes';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE public.documents SET excluded_at = now(), excluded_reason = 'teste'
  WHERE id = 'c3000000-0000-0000-0000-000000000001';
  INSERT INTO public.documents (project_id, title, text, pdf_hash) VALUES
    ('c2000000-0000-0000-0000-000000000001', 'reimportado', '', repeat('a', 64));
END $$;

-- ----- (7) juntar PDF a documento de texto pode; trocar e tirar, não -----
DO $$
DECLARE v_new text;
BEGIN
  UPDATE public.documents SET pdf_hash = repeat('c', 64) WHERE id = 'c3000000-0000-0000-0000-000000000008';
  UPDATE public.documents SET title = 'novo título', pdf_hash = pdf_hash WHERE id = 'c3000000-0000-0000-0000-000000000008';
  FOREACH v_new IN ARRAY ARRAY[repeat('d', 64), NULL] LOOP
    BEGIN
      UPDATE public.documents SET pdf_hash = v_new WHERE id = 'c3000000-0000-0000-0000-000000000008';
      RAISE EXCEPTION 'FALHOU (7): o PDF do documento foi trocado por %', v_new;
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
    END;
  END LOOP;
END $$;

DO $$ BEGIN RAISE NOTICE 'OK: PDFs restritos ao projeto, sem troca e sem duplicata'; END $$;

ROLLBACK;
