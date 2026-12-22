-- Contrato de `reviews.reviewer_role` e `reviews.decided_at` (#489): o papel de
-- quem decidiu e a data da última decisão são carimbo do banco.
--
-- As escritas de (b) e (c) são o write real de `submitVerdict`, um upsert em
-- UNIQUE(project_id, document_id, field_name, reviewer_id), feito como
-- `authenticated`: o gatilho precisa ler `master_users` e o papel de terceiros,
-- que o cliente não alcança.
--
-- Roda numa transação e não deixa fixture no banco local.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('8d000000-0000-0000-0000-000000000001', 'decision-owner@example.test'),
  ('8d000000-0000-0000-0000-000000000002', 'decision-coord@example.test'),
  ('8d000000-0000-0000-0000-000000000003', 'decision-researcher@example.test'),
  ('8d000000-0000-0000-0000-000000000004', 'decision-master@example.test'),
  ('8d000000-0000-0000-0000-000000000005', 'decision-outsider@example.test');
INSERT INTO public.clerk_user_mapping (clerk_user_id, supabase_user_id, access_sync_version)
  SELECT id::text, id, 1 FROM auth.users WHERE id::text LIKE '8d000000-%';
INSERT INTO public.master_users (user_id) VALUES ('8d000000-0000-0000-0000-000000000004');

INSERT INTO public.projects (id, name, created_by) VALUES
  ('8d100000-0000-0000-0000-000000000001', 'papel do veredito', '8d000000-0000-0000-0000-000000000001'),
  ('8d100000-0000-0000-0000-000000000002', 'projeto vizinho', '8d000000-0000-0000-0000-000000000005'),
  ('8d100000-0000-0000-0000-000000000003', 'projeto do pesquisador', '8d000000-0000-0000-0000-000000000003');
INSERT INTO public.project_members (project_id, user_id, role) VALUES
  ('8d100000-0000-0000-0000-000000000001', '8d000000-0000-0000-0000-000000000002', 'coordenador'),
  ('8d100000-0000-0000-0000-000000000001', '8d000000-0000-0000-0000-000000000003', 'pesquisador'),
  ('8d100000-0000-0000-0000-000000000003', '8d000000-0000-0000-0000-000000000003', 'coordenador');
INSERT INTO public.documents (id, project_id, title, text) VALUES
  ('8d200000-0000-0000-0000-000000000001', '8d100000-0000-0000-0000-000000000001', 'Documento', 'Texto'),
  ('8d200000-0000-0000-0000-000000000003', '8d100000-0000-0000-0000-000000000003', 'Documento próprio', 'Texto');

-- (a) O papel de cada situação, que é também o do backfill da migration.
DO $$
DECLARE
  item RECORD;
  v_project CONSTANT uuid := '8d100000-0000-0000-0000-000000000001';
BEGIN
  FOR item IN SELECT * FROM (VALUES
      ('criador sem linha de membro', '8d000000-0000-0000-0000-000000000001'::uuid, 'coordenador'),
      ('membro coordenador', '8d000000-0000-0000-0000-000000000002', 'coordenador'),
      ('membro pesquisador', '8d000000-0000-0000-0000-000000000003', 'pesquisador'),
      ('master sem linha de membro', '8d000000-0000-0000-0000-000000000004', 'coordenador'),
      ('fora do projeto, criador de outro', '8d000000-0000-0000-0000-000000000005', NULL),
      ('sem revisor', NULL, NULL)
    ) AS cases(label, reviewer, expected)
  LOOP
    IF public.review_decider_role(v_project, item.reviewer) IS DISTINCT FROM item.expected THEN
      RAISE EXCEPTION 'FALHOU: papel de "%" deveria ser %', item.label, COALESCE(item.expected, 'NULL');
    END IF;
  END LOOP;

  INSERT INTO public.project_members (project_id, user_id, role)
  VALUES (v_project, '8d000000-0000-0000-0000-000000000001', 'pesquisador'),
         (v_project, '8d000000-0000-0000-0000-000000000004', 'pesquisador');
  IF public.review_decider_role(v_project, '8d000000-0000-0000-0000-000000000001') IS DISTINCT FROM 'coordenador' THEN
    RAISE EXCEPTION 'FALHOU: criador com linha de pesquisador continua com poder de coordenador';
  END IF;
  IF public.review_decider_role(v_project, '8d000000-0000-0000-0000-000000000004') IS DISTINCT FROM 'pesquisador' THEN
    RAISE EXCEPTION 'FALHOU: master que é membro decide com o papel de membro';
  END IF;

  IF has_function_privilege('authenticated', 'public.review_decider_role(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.review_decider_role(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHOU: review_decider_role executável por cliente';
  END IF;
  RAISE NOTICE 'OK: papel de criador, membro, master e quem está fora';
END;
$$;

-- (b) INSERT do pesquisador pela API: o papel e a data do payload são ignorados.
SELECT set_config('request.jwt.claims', '{"sub":"8d000000-0000-0000-0000-000000000003","supabase_uid":"8d000000-0000-0000-0000-000000000003"}', true);
SET LOCAL ROLE authenticated;
INSERT INTO public.reviews (id, project_id, document_id, field_name, reviewer_id, verdict, reviewer_role, decided_at)
VALUES ('8d400000-0000-0000-0000-000000000001', '8d100000-0000-0000-0000-000000000001',
  '8d200000-0000-0000-0000-000000000001', 'q', '8d000000-0000-0000-0000-000000000003', 'Sim',
  'coordenador', '2099-01-01T00:00:00Z');

DO $$
DECLARE
  v_review public.reviews%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v_review FROM public.reviews WHERE id = '8d400000-0000-0000-0000-000000000001';
  IF v_review.reviewer_role IS DISTINCT FROM 'pesquisador' THEN
    RAISE EXCEPTION 'FALHOU: INSERT aceitou o papel do cliente (%)', v_review.reviewer_role;
  END IF;
  IF v_review.decided_at NOT BETWEEN now() AND clock_timestamp() THEN
    RAISE EXCEPTION 'FALHOU: INSERT aceitou a data do cliente (%)', v_review.decided_at;
  END IF;

  BEGIN
    UPDATE public.reviews SET reviewer_role = 'coordenador' WHERE id = v_review.id;
    RAISE EXCEPTION 'FALHOU: o pesquisador se declarou coordenador';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.reviews SET verdict = 'Sim', decided_at = '2099-01-01T00:00:00Z' WHERE id = v_review.id;
    RAISE EXCEPTION 'FALHOU: UPDATE direto de decided_at foi aceito';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  RAISE NOTICE 'OK: papel e data são do banco, no INSERT e no UPDATE';
END;
$$;

-- A decisão tomada no projeto próprio não viaja, com o papel de coordenador,
-- para a célula de um projeto em que a pessoa é pesquisadora.
DO $$
DECLARE
  v_role text;
BEGIN
  INSERT INTO public.reviews (id, project_id, document_id, field_name, reviewer_id, verdict)
  VALUES ('8d400000-0000-0000-0000-000000000002', '8d100000-0000-0000-0000-000000000003',
    '8d200000-0000-0000-0000-000000000003', 'q', '8d000000-0000-0000-0000-000000000003', 'Não')
  RETURNING reviewer_role INTO v_role;
  IF v_role IS DISTINCT FROM 'coordenador' THEN
    RAISE EXCEPTION 'FALHOU: criador do projeto próprio decide como coordenador (%)', v_role;
  END IF;
  BEGIN
    UPDATE public.reviews
    SET project_id = '8d100000-0000-0000-0000-000000000001', document_id = '8d200000-0000-0000-0000-000000000001', field_name = 'q2'
    WHERE id = '8d400000-0000-0000-0000-000000000002';
    RAISE EXCEPTION 'FALHOU: a review mudou de projeto com o papel do projeto de origem';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.reviews SET field_name = 'q2' WHERE id = '8d400000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FALHOU: a review mudou de campo com o carimbo da outra célula';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  RAISE NOTICE 'OK: a review não muda de célula';
END;
$$;
RESET ROLE;

CREATE TEMP TABLE before_change ON COMMIT DROP AS
  SELECT * FROM public.reviews WHERE id = '8d400000-0000-0000-0000-000000000001';
GRANT SELECT ON before_change TO authenticated;

-- (c) Nem a promoção do revisor, nem a manutenção da linha, nem a unificação
-- de contas (que reescreve `reviewer_id`) mudam uma decisão já dada. Sem JWT,
-- porque ninguém muda o próprio papel.
SELECT set_config('request.jwt.claims', '', true);
UPDATE public.project_members SET role = 'coordenador'
WHERE project_id = '8d100000-0000-0000-0000-000000000001' AND user_id = '8d000000-0000-0000-0000-000000000003';
UPDATE public.reviews SET resolved_at = now(), resolved_by = '8d000000-0000-0000-0000-000000000002', comment = 'nota'
WHERE id = '8d400000-0000-0000-0000-000000000001';
UPDATE public.reviews SET reviewer_id = '8d000000-0000-0000-0000-000000000002'
WHERE id = '8d400000-0000-0000-0000-000000000001';
UPDATE public.reviews SET reviewer_id = '8d000000-0000-0000-0000-000000000003'
WHERE id = '8d400000-0000-0000-0000-000000000001';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.reviews AS review JOIN before_change USING (id)
    WHERE review.reviewer_role = 'pesquisador' AND review.decided_at = before_change.decided_at
  ) THEN
    RAISE EXCEPTION 'FALHOU: promoção, manutenção ou unificação mexeu no carimbo da decisão';
  END IF;
  RAISE NOTICE 'OK: o carimbo só muda com uma decisão nova';
END;
$$;

-- Rearbitragem com payload idêntico, pelo upsert: é decisão nova, com o papel
-- de agora e a data de agora, e `created_at` não anda.
SELECT set_config('request.jwt.claims', '{"sub":"8d000000-0000-0000-0000-000000000003","supabase_uid":"8d000000-0000-0000-0000-000000000003"}', true);
SET LOCAL ROLE authenticated;
INSERT INTO public.reviews (project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id, comment, response_snapshot)
VALUES ('8d100000-0000-0000-0000-000000000001', '8d200000-0000-0000-0000-000000000001', 'q',
  '8d000000-0000-0000-0000-000000000003', 'Sim', NULL, NULL, NULL)
ON CONFLICT (project_id, document_id, field_name, reviewer_id) DO UPDATE SET
  project_id = EXCLUDED.project_id, document_id = EXCLUDED.document_id, field_name = EXCLUDED.field_name,
  reviewer_id = EXCLUDED.reviewer_id, verdict = EXCLUDED.verdict, chosen_response_id = EXCLUDED.chosen_response_id,
  comment = EXCLUDED.comment, response_snapshot = EXCLUDED.response_snapshot;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.reviews AS review JOIN before_change USING (id)
    WHERE review.reviewer_role = 'coordenador'
      AND review.decided_at > before_change.decided_at
      AND review.created_at = before_change.created_at
  ) THEN
    RAISE EXCEPTION 'FALHOU: rearbitragem não recarimbou papel e data (ou moveu created_at)';
  END IF;
  RAISE NOTICE 'OK: rearbitragem recarimba papel e data';
END;
$$;
RESET ROLE;

-- (d) Quem sai do projeto deixa a decisão com o papel que tinha.
SELECT set_config('request.jwt.claims', '', true);
DELETE FROM public.project_members
WHERE project_id = '8d100000-0000-0000-0000-000000000001' AND user_id = '8d000000-0000-0000-0000-000000000003';

DO $$
BEGIN
  IF (SELECT reviewer_role FROM public.reviews WHERE id = '8d400000-0000-0000-0000-000000000001') IS DISTINCT FROM 'coordenador' THEN
    RAISE EXCEPTION 'FALHOU: a saída do revisor apagou o papel da decisão';
  END IF;
  RAISE NOTICE 'OK: a saída do projeto não muda o papel gravado';
END;
$$;

ROLLBACK;
