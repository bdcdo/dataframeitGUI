-- Contrato das referências a `responses`: toda coluna que aponta para uma
-- resposta carrega o documento dela (issues #625, #628; migration
-- 20260924110000_response_references_document_scoped.sql).
--
-- As colunas NÃO estavam no mesmo estado antes desta migration, e a
-- estrutura do arquivo reflete isso:
--
--  * `reviews.chosen_response_id` não tinha guarda NENHUMA — e é exatamente
--    onde a #623 encontrou 3 vereditos gravados no documento errado, em
--    produção. Para ela, a FK é garantia nova.
--  * `field_reviews` já era protegida por trigger
--    (`snapshot_field_review_cycle`), e por isso produção nunca acusou violação
--    nela. Ali a FK é DEFESA EM PROFUNDIDADE: não depende de o trigger
--    sobreviver a uma migration futura — risco concreto, documentado na #602,
--    onde guards por trigger tiveram de ser retirados por efeito colateral.
--
-- Consequência para o teste: em `field_reviews` o trigger recusa ANTES da
-- checagem da FK, então uma asserção ingênua passaria idêntica se a FK não
-- existisse. Por isso há DOIS casos — um fixando o comportamento vigente
-- (recusa por trigger) e outro com o trigger desabilitado dentro da transação,
-- que é o único que de fato mede a FK.
--
-- Os demais casos e o que cada um impede:
--
--  * POSITIVO (referência dentro do mesmo documento passa): sem ele, uma FK que
--    recusasse TUDO faria os negativos passarem e o contrato seria vácuo.
--  * NULO em `reviews.chosen_response_id`: 360 das 1.929 reviews de produção
--    (2026-09-24) não escolhem resposta — veredito sem escolha é legítimo. Uma FK composta
--    que recusasse NULL quebraria a Comparação inteira; MATCH SIMPLE é o que
--    permite isso, e o caso fixa a permissão.
--  * `reviews.document_id` NOT NULL: é ELE que faz a FK valer, porque MATCH
--    SIMPLE não verifica nada quando qualquer coluna da chave é nula. Sem a
--    restrição de nulidade a FK existiria sem restringir — mesmo modo de falha
--    que o CHECK de autoria de 20260727120000:117-128 evita no índice único.
--
-- Como rodar (após `npx supabase start` e `npx supabase db reset`):
--   psql "$(npx supabase status -o env | grep DB_URL | cut -d= -f2- | tr -d '"')" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/response_references_document_scoped.test.sql
--
-- Validar pelo exit code, não por contar OKs na saída.
-- A transação termina em ROLLBACK e não deixa fixtures no banco local.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT plan(10);

CREATE OR REPLACE FUNCTION pg_temp.rejected_constraint(statement TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  actual_constraint TEXT;
BEGIN
  EXECUTE statement;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS actual_constraint = CONSTRAINT_NAME;
  RETURN actual_constraint;
END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.rejected_sqlstate(statement TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  actual_sqlstate TEXT;
BEGIN
  EXECUTE statement;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS actual_sqlstate = RETURNED_SQLSTATE;
  RETURN actual_sqlstate;
END;
$$;

-- ========== Fixtures ========================================================
-- O trigger de auth cria os profiles que sustentam reviewer_id/respondent_id.
INSERT INTO auth.users (id, email) VALUES
  ('62510000-0000-0000-0000-000000000001', 'coordenadora-625@example.test'),
  ('62510000-0000-0000-0000-000000000002', 'pesquisadora-625@example.test');

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::TEXT, id, 1
FROM auth.users
WHERE id::TEXT LIKE '62510000-0000-0000-0000-%';

INSERT INTO public.projects (id, name, created_by) VALUES (
  '62520000-0000-0000-0000-000000000001',
  'referencias document-scoped',
  '62510000-0000-0000-0000-000000000001'
);

-- DOIS documentos no MESMO projeto: é essa a configuração que a FK
-- project-scoped da #603 deixaria passar e que esta migration fecha.
INSERT INTO public.documents (id, project_id, title, text) VALUES
  ('62530000-0000-0000-0000-00000000000A',
   '62520000-0000-0000-0000-000000000001', 'documento A', 'texto A'),
  ('62530000-0000-0000-0000-00000000000B',
   '62520000-0000-0000-0000-000000000001', 'documento B', 'texto B');

-- Uma resposta humana e uma LLM por documento.
INSERT INTO public.responses
  (id, project_id, document_id, respondent_type, respondent_id, answers, is_latest, schema_version_major, schema_version_minor, schema_version_patch)
VALUES
  ('62540000-0000-0000-000a-0000000000aa',
   '62520000-0000-0000-0000-000000000001',
   '62530000-0000-0000-0000-00000000000A',
   'humano', '62510000-0000-0000-0000-000000000002', '{"q1": "a"}'::jsonb, true, 0, 1, 0),
  ('62540000-0000-0000-000b-0000000000aa',
   '62520000-0000-0000-0000-000000000001',
   '62530000-0000-0000-0000-00000000000B',
   'humano', '62510000-0000-0000-0000-000000000002', '{"q1": "b"}'::jsonb, true, 0, 1, 0),
  ('62540000-0000-0000-000a-0000000000cc',
   '62520000-0000-0000-0000-000000000001',
   '62530000-0000-0000-0000-00000000000A',
   'llm', NULL, '{"q1": "a-llm"}'::jsonb, true, 0, 1, 0),
  ('62540000-0000-0000-000b-0000000000cc',
   '62520000-0000-0000-0000-000000000001',
   '62530000-0000-0000-0000-00000000000B',
   'llm', NULL, '{"q1": "b-llm"}'::jsonb, true, 0, 1, 0);

-- ========== reviews.chosen_response_id ======================================

-- O caso da #625/#628: veredito do documento A escolhendo resposta do B.
-- Mesmo projeto, mesma pessoa, mesmo campo — só o documento diverge.
SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.reviews
      (project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q1', '62510000-0000-0000-0000-000000000001', 'humano',
       '62540000-0000-0000-000b-0000000000aa')
  $$),
  'reviews_document_chosen_response_fk',
  'review do doc A não pode escolher response do doc B'
);

-- Positivo: sem ele os negativos passariam mesmo com uma FK que recusa tudo.
--
-- `field_name` PRÓPRIO, e não o 'q1' do caso acima, de propósito: reviews tem
-- UNIQUE(project_id, document_id, field_name, reviewer_id), então reusar 'q1'
-- acoplaria este caso ao anterior — no estado SEM a migration o INSERT de cima
-- tem sucesso e este colidiria por unicidade, falhando por um motivo que nada
-- tem a ver com o contrato sob teste. Cada caso responde por si.
SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.reviews
      (project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q1_positivo', '62510000-0000-0000-0000-000000000001', 'humano',
       '62540000-0000-0000-000a-0000000000aa')
  $$),
  NULL,
  'review do doc A escolhe response do doc A'
);

-- Veredito sem escolha continua legítimo (360 linhas assim em produção em 2026-09-24).
SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.reviews
      (project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000B',
       'q1', '62510000-0000-0000-0000-000000000001', 'ambiguo', NULL)
  $$),
  NULL,
  'chosen_response_id NULL continua permitido'
);

-- É o NOT NULL que faz a FK valer: com document_id nulo, MATCH SIMPLE não
-- verificaria a chave e a referência cruzada entraria pela porta dos fundos.
SELECT is(
  pg_temp.rejected_sqlstate($$
    INSERT INTO public.reviews
      (project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       NULL,
       'q1', '62510000-0000-0000-0000-000000000001', 'humano',
       '62540000-0000-0000-000b-0000000000aa')
  $$),
  '23502',
  'review sem document_id é recusada (senão a FK ficaria inerte)'
);

-- UPDATE também é coberto: a FK vale para toda escrita, não só INSERT. Sem
-- este caso, um caminho que repontasse o veredito depois de criado passaria.
INSERT INTO public.reviews
  (id, project_id, document_id, field_name, reviewer_id, verdict, chosen_response_id)
VALUES
  ('62550000-0000-0000-0000-000000000001',
   '62520000-0000-0000-0000-000000000001',
   '62530000-0000-0000-0000-00000000000B',
   'q2', '62510000-0000-0000-0000-000000000001', 'humano',
   '62540000-0000-0000-000b-0000000000aa');

SELECT is(
  pg_temp.rejected_constraint($$
    UPDATE public.reviews
    SET chosen_response_id = '62540000-0000-0000-000a-0000000000aa'
    WHERE id = '62550000-0000-0000-0000-000000000001'
  $$),
  'reviews_document_chosen_response_fk',
  'repontar veredito para response de outro documento é recusado'
);

-- ========== field_reviews ===================================================

-- Aqui a amarra vale dobrado: um par (humano, LLM) cruzando documento faria a
-- arbitragem comparar respostas de textos diferentes, e o veredito seria
-- gravado como se fosse do documento da linha.
--
-- São dois casos, como diz o cabeçalho: o trigger `snapshot_field_review_cycle`
-- já recusa o par cruzado ("field review responses must match its project,
-- document, and reviewer"), então só com ele desabilitado é possível provar que
-- a FK morde por conta própria.
SELECT is(
  pg_temp.rejected_sqlstate($$
    INSERT INTO public.field_reviews
      (project_id, document_id, field_name, human_response_id, llm_response_id,
       self_reviewer_id, self_verdict, self_reviewed_at)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q1',
       '62540000-0000-0000-000b-0000000000aa',
       '62540000-0000-0000-000a-0000000000cc',
       '62510000-0000-0000-0000-000000000002', 'admite_erro', now())
  $$),
  'P0001',
  'field_review cruzado é recusado pelo trigger (comportamento vigente)'
);

ALTER TABLE public.field_reviews DISABLE TRIGGER snapshot_field_review_cycle;

SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.field_reviews
      (project_id, document_id, field_name, human_response_id, llm_response_id,
       self_reviewer_id, self_verdict, self_reviewed_at)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q1',
       '62540000-0000-0000-000b-0000000000aa',
       '62540000-0000-0000-000a-0000000000cc',
       '62510000-0000-0000-0000-000000000002', 'admite_erro', now())
  $$),
  'field_reviews_document_human_response_fk',
  'sem o trigger, a FK recusa human_response de outro documento'
);

SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.field_reviews
      (project_id, document_id, field_name, human_response_id, llm_response_id,
       self_reviewer_id, self_verdict, self_reviewed_at)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q2',
       '62540000-0000-0000-000a-0000000000aa',
       '62540000-0000-0000-000b-0000000000cc',
       '62510000-0000-0000-0000-000000000002', 'admite_erro', now())
  $$),
  'field_reviews_document_llm_response_fk',
  'sem o trigger, a FK recusa llm_response de outro documento'
);

ALTER TABLE public.field_reviews ENABLE TRIGGER snapshot_field_review_cycle;

SELECT is(
  pg_temp.rejected_constraint($$
    INSERT INTO public.field_reviews
      (project_id, document_id, field_name, human_response_id, llm_response_id,
       self_reviewer_id, self_verdict, self_reviewed_at)
    VALUES
      ('62520000-0000-0000-0000-000000000001',
       '62530000-0000-0000-0000-00000000000A',
       'q3',
       '62540000-0000-0000-000a-0000000000aa',
       '62540000-0000-0000-000a-0000000000cc',
       '62510000-0000-0000-0000-000000000002', 'admite_erro', now())
  $$),
  NULL,
  'field_review com os dois lados do mesmo documento passa'
);

-- ========== ON DELETE de reviews ============================================
--
-- A FK de reviews não tem CASCADE, de propósito: apagar a resposta escolhida
-- não pode apagar o veredito em silêncio. A review positiva do documento A,
-- gravada acima, escolhe a resposta humana de A; apagá-la tem de ser recusado
-- pela FK nova. Sem este caso, trocar NO ACTION por CASCADE deixaria a suíte
-- verde.
SELECT is(
  pg_temp.rejected_constraint($$
    DELETE FROM public.responses
    WHERE id = '62540000-0000-0000-000a-0000000000aa'
  $$),
  'reviews_document_chosen_response_fk',
  'apagar a response escolhida por um veredito é recusado'
);

SELECT * FROM finish();

ROLLBACK;
