-- Contrato da reabertura da fila de arbitragem (issue #582): a tarefa
-- 'concluido' reabre quando nova contestação é atribuída ao mesmo árbitro, e o
-- fecho toma a trava do documento, a mesma de `assign_arbitrator`.
--
-- Rodar: npm run test:db -- arbitration_reopen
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
-- o ciclo que X vai fechar, com voto diferente do cego.
INSERT INTO public.field_reviews
  (id, project_id, document_id, field_name, human_response_id, llm_response_id,
   self_reviewer_id, self_verdict, self_reviewed_at, self_justification,
   arbitrator_id, blind_verdict, blind_decided_at)
VALUES
  ('82f00000-0000-0000-0000-000000000001', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q1',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', 'contesta_llm', now(), 'difere',
   '82a00000-0000-0000-0000-000000000003', 'llm', '2026-01-01T00:00:00Z');

INSERT INTO public.assignments (id, project_id, document_id, user_id, type, status)
VALUES
  ('82e00000-0000-0000-0000-000000000001', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', '82a00000-0000-0000-0000-000000000003',
   'arbitragem', 'pendente');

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
  v_hash CONSTANT BIGINT := hashtextextended(
    '82b00000-0000-0000-0000-000000000001:82c00000-0000-0000-0000-000000000001', 0);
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
  -- `& 4294967295` porque o hash tem sinal e classid/objid são uint32.
  IF NOT EXISTS (
    SELECT 1 FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
      AND classid = ((v_hash >> 32) & 4294967295)::oid
      AND objid = (v_hash & 4294967295)::oid
  ) THEN
    RAISE EXCEPTION 'FALHOU: submit_final_review_verdicts não tomou a trava do documento';
  END IF;
  RAISE NOTICE 'OK 1: fecho conclui o assignment sob a trava do documento';
END $$;

-- ========== 2. Nova contestação REABRE o assignment concluído ==========
-- O cenário da #582: A contesta outro campo depois de X ter concluído, e X é o
-- único elegível. Vale para o envio e para o retry, que usam a mesma RPC.
INSERT INTO public.field_reviews
  (id, project_id, document_id, field_name, human_response_id, llm_response_id,
   self_reviewer_id, self_verdict, self_reviewed_at, self_justification)
VALUES
  ('82f00000-0000-0000-0000-000000000002', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q2',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', 'contesta_llm', now(), 'difere q2'),
  ('82f00000-0000-0000-0000-000000000003', '82b00000-0000-0000-0000-000000000001',
   '82c00000-0000-0000-0000-000000000001', 'q3',
   '82d00000-0000-0000-0000-000000000001', '82d00000-0000-0000-0000-000000000003',
   '82a00000-0000-0000-0000-000000000001', 'contesta_llm', now(), 'difere q3');
SELECT public.assign_arbitrator(
  '82b00000-0000-0000-0000-000000000001',
  '82c00000-0000-0000-0000-000000000001',
  '82a00000-0000-0000-0000-000000000001',
  ARRAY['82f00000-0000-0000-0000-000000000002', '82f00000-0000-0000-0000-000000000003']::uuid[]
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

-- ========== 4. Fecho parcial não conclui: q3 ainda espera ==========
DO $$
BEGIN
  IF (SELECT status FROM public.assignments
      WHERE id = '82e00000-0000-0000-0000-000000000001') <> 'pendente' THEN
    RAISE EXCEPTION 'FALHOU: fecho concluiu a tarefa com contestação pendente';
  END IF;
  RAISE NOTICE 'OK 4: a tarefa segue aberta enquanto resta contestação';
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
