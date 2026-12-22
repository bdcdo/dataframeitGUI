-- Contrato da reabertura da fila de arbitragem (issue #582, migration
-- 20260724110000): assignment 'concluido' reabre quando nova contestação é
-- atribuída ao mesmo árbitro, e o fecho adquire o advisory lock por
-- (project, document). O cenário 4 (caminho de retry) é garantido pela
-- 20260724100100 — este contrato o cobre para que uma redefinição futura de
-- assign_arbitration_cycles_if_eligible não regrida a reabertura de novo.
--
-- field_reviews tem UM ciclo operacional por (document, field_name)
-- (field_reviews_unique); o cenário real da issue é uma contestação de OUTRO
-- campo (ou um ciclo novo do mesmo campo) chegando depois de o árbitro ter
-- concluído o assignment do documento.
--
-- Como rodar (após `npx supabase start` e `npx supabase db reset`):
--   bash scripts/run-sql-test.sh supabase/tests/arbitration_reopen.test.sql
--
-- Validar pelo exit code, não por contar OKs na saída.
-- Roda inteiro em BEGIN ... ROLLBACK; não deixa fixtures no banco local.

BEGIN;

-- ========== Fixtures ==========
-- A codifica e auto-revisa; X é o único membro com can_arbitrate, então a
-- seleção de árbitro é determinística.
INSERT INTO auth.users (id, email) VALUES
  ('82a00000-0000-0000-0000-000000000001', 'coder-a-582@example.test'),
  ('82a00000-0000-0000-0000-000000000003', 'arbitro-x-582@example.test');

INSERT INTO public.clerk_user_mapping
  (clerk_user_id, supabase_user_id, access_sync_version)
SELECT id::text, id, 1
FROM auth.users
WHERE id::text LIKE '82a00000-0000-0000-0000-%';

INSERT INTO public.projects (id, name, created_by, pydantic_fields) VALUES
  ('82b00000-0000-0000-0000-000000000001', 'arbitration reopen #582',
   '82a00000-0000-0000-0000-000000000001',
   -- Ids obrigatórios desde a #473: projects_pydantic_fields_shape recusa
   -- elemento sem id UUID canônico.
   '[{"id":"00000000-0000-4000-8000-0000000582a1","name":"q1"},
     {"id":"00000000-0000-4000-8000-0000000582a2","name":"q2"},
     {"id":"00000000-0000-4000-8000-0000000582a3","name":"q3"}]');

INSERT INTO public.documents (id, project_id, title, text, text_hash) VALUES
  ('82c00000-0000-0000-0000-000000000001',
   '82b00000-0000-0000-0000-000000000001', 'doc', 'texto', 'h-582');

INSERT INTO public.project_members (project_id, user_id, role, can_arbitrate)
VALUES
  ('82b00000-0000-0000-0000-000000000001',
   '82a00000-0000-0000-0000-000000000001', 'pesquisador', false),
  ('82b00000-0000-0000-0000-000000000001',
   '82a00000-0000-0000-0000-000000000003', 'pesquisador', true);

INSERT INTO public.responses
  (id, project_id, document_id, respondent_id, respondent_type, answers, schema_version_major, schema_version_minor, schema_version_patch)
VALUES
  ('82d00000-0000-0000-0000-000000000001', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', '82a00000-0000-0000-0000-000000000001',
   'humano', '{"q1":"a","q2":"a","q3":"a"}', 0, 1, 0),
  ('82d00000-0000-0000-0000-000000000003', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', NULL,
   'llm', '{"q1":"llm","q2":"llm","q3":"llm"}', 0, 1, 0);

-- fr1 (q1): contestação com o voto cego do modelo de duas fases e sem final — é
-- o ciclo que X vai fechar, com voto diferente do cego. fr2 (q2): auto-revisão ainda sem veredito próprio.
INSERT INTO public.field_reviews
  (id, project_id, document_id, field_name, human_response_id, llm_response_id,
   self_reviewer_id, self_verdict, self_reviewed_at, self_justification,
   arbitrator_id, blind_verdict, blind_decided_at)
VALUES
  ('82f00000-0000-0000-0000-000000000001', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q1',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', 'contesta_llm', now(), 'difere',
   '82a00000-0000-0000-0000-000000000003', 'llm', '2026-01-01T00:00:00Z'),
  ('82f00000-0000-0000-0000-000000000002', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q2',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', NULL, NULL, NULL,
   NULL, NULL, NULL);

INSERT INTO public.assignments (id, project_id, document_id, user_id, type, status)
VALUES
  ('82e00000-0000-0000-0000-000000000001', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', '82a00000-0000-0000-0000-000000000003',
   'arbitragem', 'pendente'),
  ('82e00000-0000-0000-0000-000000000002', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', '82a00000-0000-0000-0000-000000000001',
   'auto_revisao', 'pendente');

-- ========== 1. Fecho da arbitragem adquire o advisory lock e conclui ==========
SELECT public.submit_final_review_verdicts(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000003',
  '[{"field_review_id":"82f00000-0000-0000-0000-000000000001",
     "field_name":"q1","verdict":"humano"}]'::jsonb
);

DO $$
DECLARE
  v_key TEXT;
  v_hash BIGINT;
BEGIN
  IF (SELECT status FROM public.assignments
      WHERE id = '82e00000-0000-0000-0000-000000000001') <> 'concluido' THEN
    RAISE EXCEPTION 'FALHOU: fecho não concluiu o assignment de arbitragem';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE id = '82f00000-0000-0000-0000-000000000001'
      AND final_verdict = 'humano'
      AND blind_verdict = 'llm' AND blind_decided_at = '2026-01-01T00:00:00Z'
  ) THEN
    RAISE EXCEPTION 'FALHOU: o voto único não preservou o voto cego anterior';
  END IF;
  -- O lock é xact-scoped: dentro desta transação ele ainda aparece em
  -- pg_locks. Os locks são identificados pela CHAVE (classid = 32 bits altos
  -- do hash, objid = 32 bits baixos) e não por existência, porque outros
  -- triggers da transação seguram advisory locks próprios.
  --
  -- São DUAS chaves porque há dois criadores de contestação com quem o fecho
  -- precisa excluir-se mutuamente (ver o comentário na migration):
  --   1. submit_auto_review_verdicts    -> 'project:document'
  --   2. assign_arbitration_cycles_if_eligible (retry, via
  --      lock_arbitration_assignment) -> 'arbitration-assignment:p:d:user'
  -- Faltando qualquer uma, a corrida da #582 volta por aquele caminho.
  FOREACH v_key IN ARRAY ARRAY[
    '82b00000-0000-0000-0000-000000000001:82c00000-0000-0000-0000-000000000001',
    'arbitration-assignment:82b00000-0000-0000-0000-000000000001'
      || ':82c00000-0000-0000-0000-000000000001'
      || ':82a00000-0000-0000-0000-000000000003'
  ]
  LOOP
    v_hash := hashtextextended(v_key, 0);
    -- O `& 4294967295` nos DOIS campos não é decorativo: hashtextextended
    -- devolve bigint COM SINAL e pg_locks guarda classid/objid como uint32.
    -- Para hash negativo, `>> 32` propaga o sinal e o cast estoura com "OID
    -- out of range" — a asserção morreria com erro em vez de comparar. A chave
    -- 'arbitration-assignment:...' cai justamente nesse caso.
    IF NOT EXISTS (
      SELECT 1 FROM pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        AND classid = ((v_hash >> 32) & 4294967295)::oid
        AND objid = (v_hash & 4294967295)::oid
    ) THEN
      RAISE EXCEPTION
        'FALHOU: submit_final_review_verdicts não adquiriu o advisory lock da chave %',
        v_key;
    END IF;
  END LOOP;
  RAISE NOTICE 'OK 1: fecho conclui o assignment sob os dois advisory locks';
END $$;

-- ========== 2. Nova contestação REABRE o assignment concluído ==========
-- É o cenário da issue #582: A contesta outro campo depois de X ter
-- concluído; X é o único elegível e é reescolhido. Na versão outbox
-- (DO NOTHING) o assignment fica 'concluido' e a contestação nunca aparece
-- na fila de X (a página filtra status <> 'concluido').
SELECT public.submit_auto_review_verdicts(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000001',
  '[{"field_review_id":"82f00000-0000-0000-0000-000000000002",
     "field_name":"q2","verdict":"contesta_llm","justification":"difere do llm"}]'::jsonb
);

DO $$
DECLARE
  v_assignment public.assignments%ROWTYPE;
BEGIN
  IF (SELECT arbitrator_id FROM public.field_reviews
      WHERE id = '82f00000-0000-0000-0000-000000000002')
     IS DISTINCT FROM '82a00000-0000-0000-0000-000000000003'::uuid THEN
    RAISE EXCEPTION 'FALHOU: contestação não foi atribuída ao árbitro X';
  END IF;
  SELECT * INTO v_assignment FROM public.assignments
  WHERE id = '82e00000-0000-0000-0000-000000000001';
  IF v_assignment.status <> 'pendente' OR v_assignment.completed_at IS NOT NULL THEN
    RAISE EXCEPTION
      'FALHOU: assignment de arbitragem não reabriu (status=%, completed_at=%)',
      v_assignment.status, v_assignment.completed_at;
  END IF;
  RAISE NOTICE 'OK 2: nova contestação reabre o assignment concluído';
END $$;

-- ========== 3. Voto único: sem voto cego e sem sugestão obrigatória ==========
-- fr2 ainda não tem voto cego (só o modelo de duas fases o grava).
SELECT public.submit_final_review_verdicts(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000003',
  '[{"field_review_id":"82f00000-0000-0000-0000-000000000002",
     "field_name":"q2","verdict":"llm"}]'::jsonb
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.field_reviews
    WHERE id = '82f00000-0000-0000-0000-000000000002'
      AND final_verdict = 'llm' AND blind_verdict IS NULL
      AND question_improvement_suggestion IS NULL
  ) THEN
    RAISE EXCEPTION 'FALHOU: voto único no LLM, sem sugestão, não foi gravado';
  END IF;
  IF EXISTS (SELECT 1 FROM public.project_comments
             WHERE field_review_id = '82f00000-0000-0000-0000-000000000002') THEN
    RAISE EXCEPTION 'FALHOU: voto sem sugestão abriu nota de discussão';
  END IF;

  BEGIN
    PERFORM public.submit_final_review_verdicts(
      '82b00000-0000-0000-0000-000000000001',
      '82c00000-0000-0000-0000-000000000001',
      '82a00000-0000-0000-0000-000000000003',
      '[{"field_review_id":"82f00000-0000-0000-0000-000000000002",
         "field_name":"q2","verdict":"humano"}]'::jsonb
    );
    RAISE EXCEPTION 'FALHOU: voto já gravado foi trocado';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM LIKE 'FALHOU:%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'OK 3: voto único grava, não exige sugestão e não troca';
END $$;

-- ========== 4. retry (assign_arbitration_cycles_if_eligible) também reabre ==========
INSERT INTO public.field_reviews
  (id, project_id, document_id, field_name, human_response_id, llm_response_id,
   self_reviewer_id, self_verdict, self_reviewed_at, self_justification)
VALUES
  ('82f00000-0000-0000-0000-000000000003', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q3',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', 'contesta_llm', now(), 'difere q3');

UPDATE public.assignments
SET status = 'concluido', completed_at = now()
WHERE id = '82e00000-0000-0000-0000-000000000001';

DO $$
DECLARE
  v_assigned INTEGER;
BEGIN
  SELECT public.assign_arbitration_cycles_if_eligible(
    '82b00000-0000-0000-0000-000000000001',
    '82c00000-0000-0000-0000-000000000001',
    '82a00000-0000-0000-0000-000000000003',
    ARRAY['82f00000-0000-0000-0000-000000000003']::uuid[]
  ) INTO v_assigned;
  IF v_assigned <> 1 THEN
    RAISE EXCEPTION 'FALHOU: retry não atribuiu a contestação (assigned=%)', v_assigned;
  END IF;
  IF (SELECT status FROM public.assignments
      WHERE id = '82e00000-0000-0000-0000-000000000001') <> 'pendente' THEN
    RAISE EXCEPTION 'FALHOU: retry não reabriu o assignment concluído';
  END IF;
  RAISE NOTICE 'OK 4: retry de arbitragem reabre o assignment concluído';
END $$;

-- ========== 5. Fecho volta a concluir quando tudo é decidido ==========
SELECT public.submit_final_review_verdicts(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000003',
  '[{"field_review_id":"82f00000-0000-0000-0000-000000000003",
     "field_name":"q3","verdict":"humano",
     "question_improvement_suggestion":"clarificar","comment_body":"nota"}]'::jsonb
);

DO $$
BEGIN
  IF (SELECT status FROM public.assignments
      WHERE id = '82e00000-0000-0000-0000-000000000001') <> 'concluido' THEN
    RAISE EXCEPTION 'FALHOU: fecho não concluiu após todos os vereditos';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_comments
                 WHERE field_review_id = '82f00000-0000-0000-0000-000000000003') THEN
    RAISE EXCEPTION 'FALHOU: sugestão na vitória do humano não abriu nota';
  END IF;
  RAISE NOTICE 'OK 5: fecho conclui quando não resta contestação pendente';
END $$;

-- ========== 6. Reenvio do mesmo voto não muda nada ==========
-- q2 foi votado sem sugestão: a nota de um reenvio divergiria do veredito.
UPDATE public.assignments SET completed_at = '2026-01-01T00:00:00Z'
WHERE id = '82e00000-0000-0000-0000-000000000001';

SELECT public.submit_final_review_verdicts(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000003',
  '[{"field_review_id":"82f00000-0000-0000-0000-000000000003",
     "field_name":"q3","verdict":"humano"},
    {"field_review_id":"82f00000-0000-0000-0000-000000000002",
     "field_name":"q2","verdict":"llm",
     "question_improvement_suggestion":"tardia","comment_body":"nota tardia"}]'::jsonb
);

DO $$
BEGIN
  IF (SELECT completed_at FROM public.assignments
      WHERE id = '82e00000-0000-0000-0000-000000000001') <> '2026-01-01T00:00:00Z' THEN
    RAISE EXCEPTION 'FALHOU: reenvio trocou a data de conclusão';
  END IF;
  IF EXISTS (SELECT 1 FROM public.project_comments
             WHERE field_review_id = '82f00000-0000-0000-0000-000000000002') THEN
    RAISE EXCEPTION 'FALHOU: reenvio criou nota que o veredito não tem';
  END IF;
  RAISE NOTICE 'OK 6: reenvio não muda a data de conclusão nem cria nota';
END $$;

ROLLBACK;
