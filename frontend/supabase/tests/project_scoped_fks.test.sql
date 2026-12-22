-- Nenhuma linha aponta para documento, lote, rodada, resposta ou comentário de
-- outro projeto (#603).
--
-- Duas provas. A de catálogo não tem lista de tabelas: vale para toda FK de
-- `public` entre tabelas com `project_id`, então a próxima FK de coluna única
-- reprova sem ninguém lembrar de incluí-la aqui. A de comportamento tenta o
-- vínculo cruzado de verdade e confere o que o DELETE do pai deixa para trás.
--
-- Roda numa transação e não deixa fixture no banco local.

BEGIN;

-- Um achado por FK. A FK está presa ao projeto quando leva o par
-- (project_id, project_id); ou quando leva (document_id, document_id) e as duas
-- tabelas têm, para `documents`, uma FK presa ao projeto. Coluna de escopo nula desliga
-- a FK composta inteira (MATCH SIMPLE), por isso ela também tem de ser NOT NULL.
CREATE FUNCTION pg_temp.fks_sem_projeto()
RETURNS TABLE (tabela regclass, fk name, achado text)
LANGUAGE sql STABLE AS $$
  WITH par AS (
    SELECT constraint_row.oid, constraint_row.conrelid, constraint_row.confrelid,
           constraint_row.conname, constraint_row.conkey,
           child.attname AS coluna, child.attnotnull AS obrigatoria, parent.attname AS alvo
    FROM pg_constraint AS constraint_row
    CROSS JOIN LATERAL unnest(constraint_row.conkey, constraint_row.confkey) AS key(child, parent)
    JOIN pg_attribute AS child
      ON child.attrelid = constraint_row.conrelid AND child.attnum = key.child
    JOIN pg_attribute AS parent
      ON parent.attrelid = constraint_row.confrelid AND parent.attnum = key.parent
    WHERE constraint_row.contype = 'f'
      AND constraint_row.connamespace = 'public'::regnamespace
  ),
  com_projeto AS (
    SELECT attrelid FROM pg_attribute WHERE attname = 'project_id' AND NOT attisdropped
  ),
  fk AS (
    SELECT oid, conrelid, confrelid, conname, conkey,
           bool_or(coluna = 'project_id' AND alvo = 'project_id') AS por_projeto,
           bool_or(coluna = 'document_id' AND alvo = 'document_id') AS por_documento,
           bool_and(obrigatoria OR coluna NOT IN ('project_id', 'document_id')) AS escopo_obrigatorio
    FROM par
    WHERE conrelid IN (SELECT attrelid FROM com_projeto)
      AND confrelid IN (SELECT attrelid FROM com_projeto)
    GROUP BY oid, conrelid, confrelid, conname, conkey
  )
  SELECT fk.conrelid::regclass, fk.conname, 'aceita linha de outro projeto'
  FROM fk
  WHERE NOT fk.por_projeto
    AND NOT (fk.por_documento AND 2 = (
      SELECT count(DISTINCT documento.conrelid) FROM fk AS documento
      WHERE documento.conrelid IN (fk.conrelid, fk.confrelid)
        AND documento.confrelid = 'public.documents'::regclass
        AND documento.por_projeto
    ))
  UNION ALL
  -- `document_id` nulo é "sem documento" quando a FK aponta para `documents`,
  -- e brecha quando ele é só o escopo de outra referência.
  SELECT fk.conrelid::regclass, fk.conname, 'coluna de escopo aceita NULL'
  FROM fk
  WHERE NOT fk.escopo_obrigatorio
    AND EXISTS (
      SELECT 1 FROM par
      WHERE par.oid = fk.oid AND NOT par.obrigatoria
        AND (par.coluna = 'project_id'
             OR (par.coluna = 'document_id' AND par.alvo = 'document_id'))
    )
    -- MATCH SIMPLE com `document_id` nulo e CHECK que o exige quando há fonte.
    AND fk.conname <> 'project_comments_source_field_review_id_fkey'
  UNION ALL
  -- Duas FKs entre as mesmas tabelas, uma contida na outra: o PostgREST devolve
  -- PGRST201 (relacionamento ambíguo) em todo embed entre elas.
  SELECT fk.conrelid::regclass, fk.conname, 'redundante com ' || maior.conname
  FROM fk
  JOIN fk AS maior
    ON maior.conrelid = fk.conrelid AND maior.confrelid = fk.confrelid
   AND maior.oid <> fk.oid AND fk.conkey <@ maior.conkey
$$;

-- ========== Prova do detector (casos ruins fabricados) ==========

CREATE TABLE public.guarda_projeto_filha (
  id uuid PRIMARY KEY,
  project_id uuid,
  round_solta uuid CONSTRAINT guarda_solta REFERENCES public.rounds (id),
  round_dupla uuid CONSTRAINT guarda_dupla REFERENCES public.rounds (id),
  CONSTRAINT guarda_composta FOREIGN KEY (project_id, round_dupla)
    REFERENCES public.rounds (project_id, id)
);

-- A neta está presa ao projeto pelo documento, mas o pai dela não.
CREATE TABLE public.guarda_projeto_pai (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  document_id uuid NOT NULL,
  UNIQUE (document_id, id)
);
CREATE TABLE public.guarda_projeto_neta (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  document_id uuid NOT NULL,
  pai_id uuid,
  CONSTRAINT guarda_neta FOREIGN KEY (document_id, pai_id)
    REFERENCES public.guarda_projeto_pai (document_id, id)
);

DO $$
DECLARE
  achados text;
BEGIN
  SELECT string_agg(fk || ': ' || achado, '; ' ORDER BY fk::text, achado) INTO achados
  FROM pg_temp.fks_sem_projeto()
  WHERE tabela::text LIKE 'guarda\_projeto\_%';
  IF achados IS DISTINCT FROM
     'guarda_composta: coluna de escopo aceita NULL; '
     'guarda_dupla: aceita linha de outro projeto; '
     'guarda_dupla: redundante com guarda_composta; '
     'guarda_neta: aceita linha de outro projeto; '
     'guarda_solta: aceita linha de outro projeto'
  THEN
    RAISE EXCEPTION 'FALHOU detector: achou %', coalesce(achados, 'nada');
  END IF;
  RAISE NOTICE 'OK detector acha os casos fabricados';
END;
$$;

DROP TABLE public.guarda_projeto_neta;
DROP TABLE public.guarda_projeto_pai;
DROP TABLE public.guarda_projeto_filha;

-- ========== Comportamento ==========

INSERT INTO auth.users (id, email) VALUES
  ('60300000-0000-0000-0000-000000000001', 'project-scope@example.test');

INSERT INTO public.projects (id, name, created_by) VALUES
  ('60310000-0000-0000-0000-000000000001', 'escopo A', '60300000-0000-0000-0000-000000000001'),
  ('60310000-0000-0000-0000-000000000002', 'escopo B', '60300000-0000-0000-0000-000000000001');

INSERT INTO public.documents (id, project_id, title, text) VALUES
  ('60320000-0000-0000-0000-000000000001', '60310000-0000-0000-0000-000000000001', 'A1', 'texto'),
  ('60320000-0000-0000-0000-000000000002', '60310000-0000-0000-0000-000000000002', 'B1', 'texto');

INSERT INTO public.assignment_batches (id, project_id) VALUES
  ('60330000-0000-0000-0000-000000000001', '60310000-0000-0000-0000-000000000001'),
  ('60330000-0000-0000-0000-000000000002', '60310000-0000-0000-0000-000000000002');

INSERT INTO public.responses (id, project_id, document_id, respondent_type, respondent_name, answers, schema_version_major, schema_version_minor, schema_version_patch) VALUES
  ('60340000-0000-0000-0000-000000000002', '60310000-0000-0000-0000-000000000002',
   '60320000-0000-0000-0000-000000000002', 'llm', 'escopo/teste', '{}', 0, 1, 0);

INSERT INTO public.project_comments (id, project_id, author_id, body) VALUES
  ('60350000-0000-0000-0000-000000000002', '60310000-0000-0000-0000-000000000002',
   '60300000-0000-0000-0000-000000000001', 'comentário de B');

-- Cada comando grava em A uma referência a B. Todos rodam, e a falha lista os
-- que passaram. A constraint é conferida pelo nome para que a recusa de outra
-- regra não conte como prova.
CREATE TEMP TABLE cruzados (vinculo text, comando text, restricao text);
INSERT INTO cruzados VALUES
  ('assignments.document_id',
   $q$INSERT INTO public.assignments (project_id, document_id) VALUES
      ('60310000-0000-0000-0000-000000000001', '60320000-0000-0000-0000-000000000002')$q$,
   'assignments_project_document_fk'),
  ('assignments.batch_id',
   $q$INSERT INTO public.assignments (project_id, document_id, batch_id) VALUES
      ('60310000-0000-0000-0000-000000000001', '60320000-0000-0000-0000-000000000001',
       '60330000-0000-0000-0000-000000000002')$q$,
   'assignments_project_batch_fk'),
  ('responses.document_id',
   -- Humana: a do LLM já era recusada por validate_auto_review_reconciliation_request.
   $q$INSERT INTO public.responses (project_id, document_id, respondent_type, respondent_id, answers, schema_version_major, schema_version_minor, schema_version_patch) VALUES
      ('60310000-0000-0000-0000-000000000001', '60320000-0000-0000-0000-000000000002', 'humano',
       '60300000-0000-0000-0000-000000000001', '{}', 0, 1, 0)$q$,
   'responses_project_document_fk'),
  ('reviews.document_id',
   $q$INSERT INTO public.reviews (project_id, document_id, field_name, reviewer_id, verdict) VALUES
      ('60310000-0000-0000-0000-000000000001', '60320000-0000-0000-0000-000000000002', 'q',
       '60300000-0000-0000-0000-000000000001', 'v')$q$,
   'reviews_project_document_fk'),
  ('note_resolutions.response_id',
   $q$INSERT INTO public.note_resolutions (project_id, response_id, resolved_by) VALUES
      ('60310000-0000-0000-0000-000000000001', '60340000-0000-0000-0000-000000000002',
       '60300000-0000-0000-0000-000000000001')$q$,
   'note_resolutions_project_response_fk'),
  ('project_comments.document_id',
   $q$INSERT INTO public.project_comments (project_id, author_id, body, document_id) VALUES
      ('60310000-0000-0000-0000-000000000001', '60300000-0000-0000-0000-000000000001', 'x',
       '60320000-0000-0000-0000-000000000002')$q$,
   'project_comments_project_document_fk'),
  ('project_comments.parent_id',
   $q$INSERT INTO public.project_comments (project_id, author_id, body, parent_id) VALUES
      ('60310000-0000-0000-0000-000000000001', '60300000-0000-0000-0000-000000000001', 'x',
       '60350000-0000-0000-0000-000000000002')$q$,
   'project_comments_project_parent_fk'),
  ('rounds.source_batch_id',
   $q$INSERT INTO public.rounds (project_id, label, source_batch_id) VALUES
      ('60310000-0000-0000-0000-000000000001', 'cruzada', '60330000-0000-0000-0000-000000000002')$q$,
   'rounds_project_source_batch_fk'),
  -- Mudar o documento de projeto deixaria as filhas para trás.
  ('documents.project_id',
   $q$UPDATE public.documents SET project_id = '60310000-0000-0000-0000-000000000001'
      WHERE id = '60320000-0000-0000-0000-000000000002'$q$,
   'responses_project_document_fk');

DO $$
DECLARE
  caso record;
  v_restricao text;
  v_falhas text[] := '{}';
BEGIN
  FOR caso IN SELECT * FROM cruzados LOOP
    v_restricao := NULL;
    BEGIN
      EXECUTE caso.comando;
      RAISE EXCEPTION USING ERRCODE = 'ZZ603';  -- desfaz a linha aceita
    EXCEPTION
      WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS v_restricao = CONSTRAINT_NAME;
        IF v_restricao <> caso.restricao THEN
          v_falhas := v_falhas || format('%s: recusado por %s', caso.vinculo, v_restricao);
        END IF;
      WHEN SQLSTATE 'ZZ603' THEN
        v_falhas := v_falhas || format('%s: aceito', caso.vinculo);
      WHEN OTHERS THEN
        v_falhas := v_falhas || format('%s: recusado fora da FK (%s)', caso.vinculo, SQLERRM);
    END;
  END LOOP;

  IF cardinality(v_falhas) > 0 THEN
    RAISE EXCEPTION E'FALHOU: vínculo com outro projeto\n  %', array_to_string(v_falhas, E'\n  ');
  END IF;
  RAISE NOTICE 'OK: os vínculos com outro projeto são recusados pela FK';
END;
$$;

-- Excluir o pai não muda de efeito: o que era SET NULL perde só a referência,
-- nunca o `project_id`, e o que era CASCADE continua saindo junto.
INSERT INTO public.assignments (id, project_id, document_id, batch_id) VALUES
  ('60360000-0000-0000-0000-000000000001', '60310000-0000-0000-0000-000000000001',
   '60320000-0000-0000-0000-000000000001', '60330000-0000-0000-0000-000000000001');
INSERT INTO public.rounds (id, project_id, label, source_batch_id) VALUES
  ('60370000-0000-0000-0000-000000000001', '60310000-0000-0000-0000-000000000001',
   'do lote', '60330000-0000-0000-0000-000000000001');
INSERT INTO public.project_comments (id, project_id, author_id, body, document_id) VALUES
  ('60350000-0000-0000-0000-000000000001', '60310000-0000-0000-0000-000000000001',
   '60300000-0000-0000-0000-000000000001', 'comentário de A', '60320000-0000-0000-0000-000000000001');

-- A troca de FK não leva junto a unicidade de `idx_rounds_source_batch`.
DO $$
BEGIN
  INSERT INTO public.rounds (project_id, label, source_batch_id) VALUES
    ('60310000-0000-0000-0000-000000000001', 'segunda do lote', '60330000-0000-0000-0000-000000000001');
  RAISE EXCEPTION 'FALHOU: o mesmo lote gerou duas rodadas';
EXCEPTION
  WHEN unique_violation THEN
    RAISE NOTICE 'OK: um lote gera no máximo uma rodada';
END;
$$;

DO $$
BEGIN
  DELETE FROM public.assignment_batches WHERE id = '60330000-0000-0000-0000-000000000001';
  IF NOT EXISTS (
    SELECT 1 FROM public.assignments
    WHERE id = '60360000-0000-0000-0000-000000000001' AND batch_id IS NULL
      AND project_id = '60310000-0000-0000-0000-000000000001'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.rounds
    WHERE id = '60370000-0000-0000-0000-000000000001' AND source_batch_id IS NULL
      AND project_id = '60310000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU: excluir o lote não preservou a atribuição ou a rodada';
  END IF;

  DELETE FROM public.documents WHERE id = '60320000-0000-0000-0000-000000000001';
  IF NOT EXISTS (
    SELECT 1 FROM public.project_comments
    WHERE id = '60350000-0000-0000-0000-000000000001' AND document_id IS NULL
      AND project_id = '60310000-0000-0000-0000-000000000001'
  ) THEN
    RAISE EXCEPTION 'FALHOU: excluir o documento não preservou o comentário';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assignments WHERE id = '60360000-0000-0000-0000-000000000001') THEN
    RAISE EXCEPTION 'FALHOU: excluir o documento deixou a atribuição';
  END IF;

  DELETE FROM public.projects WHERE id = '60310000-0000-0000-0000-000000000002';
  IF EXISTS (SELECT 1 FROM public.documents WHERE id = '60320000-0000-0000-0000-000000000002') THEN
    RAISE EXCEPTION 'FALHOU: excluir o projeto deixou documentos';
  END IF;
  RAISE NOTICE 'OK: excluir lote, documento e projeto mantém o efeito de antes';
END;
$$;

-- ========== Invariante do schema real ==========

DO $$
DECLARE
  v_achados text;
BEGIN
  SELECT string_agg(format('%s.%s: %s', tabela, fk, achado), E'\n  ' ORDER BY tabela::text, fk::text)
  INTO v_achados
  FROM pg_temp.fks_sem_projeto();
  IF v_achados IS NOT NULL THEN
    RAISE EXCEPTION E'FALHOU: FK entre tabelas de projeto sem escopo (regra em docs/DATABASE.md)\n  %', v_achados;
  END IF;
  RAISE NOTICE 'OK: toda FK entre tabelas de projeto está presa ao projeto';
END;
$$;

ROLLBACK;
