-- PDF do documento (20261223235000_documents_pdf.sql): quem lê e grava a linha
-- que libera o arquivo, duplicata pelo arquivo e PDF que não se troca.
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

INSERT INTO public.documents (id, project_id, title, text, pdf_hash) VALUES
  ('c3000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001', 'escaneado 1', '', repeat('a', 64)),
  ('c3000000-0000-0000-0000-000000000008', 'c2000000-0000-0000-0000-000000000001', 'só texto', 'texto', NULL);

CREATE FUNCTION pg_temp.login(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object(
    'sub', p_user::text, 'supabase_uid', p_user::text, 'role', 'authenticated')::text, true);
$$;

-- O que a rota do PDF lê para liberar o arquivo.
CREATE FUNCTION pg_temp.can_open() RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.documents
    WHERE id = 'c3000000-0000-0000-0000-000000000001' AND pdf_hash IS NOT NULL
  );
$$;

CREATE FUNCTION pg_temp.can_attach() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_changed bigint;
BEGIN
  UPDATE public.documents SET title = title, pdf_hash = NULL WHERE id = 'c3000000-0000-0000-0000-000000000008';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed = 1;
END;
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated, anon;

-- ----- (1) o Supabase não guarda mais PDF: sem bucket nem policy -----
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'document-pdfs')
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND policyname LIKE '%document PDFs') THEN
    RAISE EXCEPTION 'FALHOU (1): sobrou bucket ou policy de PDF no Storage'; END IF;
END $$;

-- ----- (2) a linha que libera o arquivo: membro lê, só a coordenação grava -----
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000001');
  IF NOT pg_temp.can_open() OR NOT pg_temp.can_attach() THEN
    RAISE EXCEPTION 'FALHOU (2): coordenador não abre ou não junta PDF'; END IF;

  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000002');
  IF NOT pg_temp.can_open() THEN RAISE EXCEPTION 'FALHOU (2): pesquisador não abre o PDF do projeto'; END IF;
  IF pg_temp.can_attach() THEN RAISE EXCEPTION 'FALHOU (2): pesquisador juntou PDF'; END IF;

  PERFORM pg_temp.login('c1000000-0000-0000-0000-000000000003');
  IF pg_temp.can_open() OR pg_temp.can_attach() THEN
    RAISE EXCEPTION 'FALHOU (2): quem é de outro projeto abre ou junta PDF'; END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  -- Sem sessão, a recusa vem antes da RLS: o anon não tem privilégio em
  -- `documents` (20261226210000_close_anon_surface.sql).
  BEGIN
    IF pg_temp.can_open() THEN RAISE EXCEPTION 'FALHOU (2): PDF aberto sem sessão'; END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ----- (3) duplicata é o mesmo arquivo; texto vazio igual não é -----
INSERT INTO public.documents (id, project_id, title, text, pdf_hash) VALUES
  ('c3000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-000000000001', 'escaneado 2', '', repeat('b', 64)),
  ('c3000000-0000-0000-0000-000000000007', 'c2000000-0000-0000-0000-000000000002', 'mesmo arquivo, outro projeto', '', repeat('a', 64));
DO $$
BEGIN
  BEGIN
    INSERT INTO public.documents (project_id, title, text, pdf_hash) VALUES
      ('c2000000-0000-0000-0000-000000000001', 'repetido', 'outro texto', repeat('a', 64));
    RAISE EXCEPTION 'FALHOU (3): o mesmo arquivo entrou duas vezes';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE public.documents SET excluded_at = now(), excluded_reason = 'teste'
  WHERE id = 'c3000000-0000-0000-0000-000000000001';
  INSERT INTO public.documents (project_id, title, text, pdf_hash) VALUES
    ('c2000000-0000-0000-0000-000000000001', 'reimportado', '', repeat('a', 64));
END $$;

-- ----- (4) juntar PDF a documento de texto pode; trocar e tirar, não -----
DO $$
DECLARE v_new text;
BEGIN
  UPDATE public.documents SET pdf_hash = repeat('c', 64) WHERE id = 'c3000000-0000-0000-0000-000000000008';
  UPDATE public.documents SET title = 'novo título', pdf_hash = pdf_hash WHERE id = 'c3000000-0000-0000-0000-000000000008';
  FOREACH v_new IN ARRAY ARRAY[repeat('d', 64), NULL] LOOP
    BEGIN
      UPDATE public.documents SET pdf_hash = v_new WHERE id = 'c3000000-0000-0000-0000-000000000008';
      RAISE EXCEPTION 'FALHOU (4): o PDF do documento foi trocado por %', v_new;
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
    END;
  END LOOP;
END $$;

DO $$ BEGIN RAISE NOTICE 'OK: PDFs restritos ao projeto, sem troca e sem duplicata'; END $$;

ROLLBACK;
