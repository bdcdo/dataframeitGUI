-- Quem sai do projeto solta todo o trabalho em aberto, e não só o que nem começou.
--
-- A tarefa em andamento de quem saiu ficava ocupando o documento sem aparecer na
-- tabela de atribuições:
--   * comparação: só uma pode estar ativa por documento e rodada, então ninguém mais
--     a recebia, nem pela tabela nem pelo sorteio;
--   * codificação: o sorteio a contava como vaga preenchida;
--   * arbitragem: a tarefa pendente saía, mas a contestação seguia com o árbitro que
--     saiu, e a redistribuição só pega contestação sem árbitro.
--
-- Vereditos, respostas (rascunho incluído) e tarefas concluídas ficam. Se a pessoa
-- voltar e receber o documento de novo, a tarefa nasce do que ela já tinha feito.
-- O que uma remoção anterior já tinha prendido é solto uma vez, no fim do arquivo.
--
-- Ordem: aplicar ANTES do deploy do app. O app anterior segue funcionando: a
-- contestação solta espera a próxima redistribuição, que ele já faz ao habilitar
-- quem arbitra.
--
-- Parte da definição vigente (20261227020000). Continua SECURITY DEFINER: o gatilho
-- limpa as tarefas de quem sai, seja qual for o papel de quem remove.
BEGIN;

CREATE OR REPLACE FUNCTION public.release_pending_assignments_on_member_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Quando o DELETE vem do cascade de `projects`, a âncora já saiu e os
  -- assignments serão cascateados pela mesma remoção: varrer aqui seria
  -- trabalho puro. Mesmo cuidado da 20260724100000.
  IF NOT EXISTS (
    SELECT 1 FROM public.projects WHERE id = OLD.project_id
  ) THEN
    RETURN OLD;
  END IF;

  -- A codificação enviada e reaberta por mudança de pergunta (#1128) volta ao que
  -- era: concluída, com a resposta anterior valendo.
  UPDATE public.assignments AS a
  SET reopened_fields = '{}',
      status = 'concluido',
      completed_at = r.updated_at
  FROM public.responses AS r
  WHERE a.project_id = OLD.project_id
    AND a.user_id = OLD.user_id
    AND pg_catalog.cardinality(a.reopened_fields) > 0
    AND r.project_id = a.project_id
    AND r.document_id = a.document_id
    AND r.respondent_id = a.user_id
    AND r.respondent_type = 'humano'
    AND r.round_id = a.round_id
    AND r.is_latest
    AND NOT r.is_partial;

  -- Mesma liberação de set_member_arbitration_permission, e na mesma ordem do voto
  -- (submit_final_review_verdicts): a contestação antes da tarefa.
  UPDATE public.field_reviews AS review
  SET arbitrator_id = NULL,
      blind_verdict = NULL,
      blind_decided_at = NULL
  WHERE review.project_id = OLD.project_id
    AND review.arbitrator_id = OLD.user_id
    AND review.superseded_at IS NULL
    AND review.self_verdict = 'contesta_llm'
    AND review.final_verdict IS NULL;

  DELETE FROM public.assignments AS a
  WHERE a.project_id = OLD.project_id
    AND a.user_id = OLD.user_id
    AND a.status <> 'concluido';

  RETURN OLD;
END;
$$;

-- Quem saiu antes desta migration: a mesma liberação, uma vez. `user_id` nulo é
-- tarefa sem pessoa, e não de alguém que saiu. Quem criou o projeto e os
-- administradores têm acesso sem linha de membro, e o trabalho deles fica.
CREATE TEMP TABLE former_members ON COMMIT DROP AS
SELECT held.project_id, held.user_id
FROM (
  SELECT project_id, user_id FROM public.assignments
  UNION
  SELECT project_id, arbitrator_id FROM public.field_reviews
) AS held
JOIN public.projects AS project ON project.id = held.project_id
WHERE held.user_id IS NOT NULL
  AND held.user_id IS DISTINCT FROM project.created_by
  AND NOT EXISTS (SELECT 1 FROM public.master_users AS master WHERE master.user_id = held.user_id)
  AND NOT EXISTS (
    SELECT 1 FROM public.project_members AS m
    WHERE m.project_id = held.project_id AND m.user_id = held.user_id
  );

UPDATE public.assignments AS a
SET reopened_fields = '{}',
    status = 'concluido',
    completed_at = r.updated_at
FROM public.responses AS r, former_members AS former
WHERE a.project_id = former.project_id
  AND a.user_id = former.user_id
  AND pg_catalog.cardinality(a.reopened_fields) > 0
  AND r.project_id = a.project_id
  AND r.document_id = a.document_id
  AND r.respondent_id = a.user_id
  AND r.respondent_type = 'humano'
  AND r.round_id = a.round_id
  AND r.is_latest
  AND NOT r.is_partial;

UPDATE public.field_reviews AS review
SET arbitrator_id = NULL,
    blind_verdict = NULL,
    blind_decided_at = NULL
FROM former_members AS former
WHERE review.project_id = former.project_id
  AND review.arbitrator_id = former.user_id
  AND review.superseded_at IS NULL
  AND review.self_verdict = 'contesta_llm'
  AND review.final_verdict IS NULL;

DELETE FROM public.assignments AS a
USING former_members AS former
WHERE a.project_id = former.project_id
  AND a.user_id = former.user_id
  AND a.status <> 'concluido';

COMMIT;
