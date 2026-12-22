-- Auto-revisão: o histórico de ciclos deixa de dar dono permanente ao campo
-- (#708, #932).
--
-- `reconcile_auto_review_cycles` só abria ciclo para o codificador se
-- `field_review_cycle_history_entries` não tivesse, no mesmo (documento,
-- campo), ciclo de outro revisor. Quem teve o primeiro ciclo ficava dono do
-- campo para sempre, mesmo depois de sair dele: perdeu a resposta corrente
-- numa troca de rodada, ou passou a concordar com uma geração nova do LLM. O
-- codificador que continuava divergindo nunca ganhava ciclo, e `final_answers`
-- exportava a resposta do LLM como consenso. Em produção eram 71 pares em 19
-- documentos de um projeto.
--
-- Agora o histórico só dá preferência ao ÚLTIMO dono (maior `cycle_no`,
-- contando as contas ligadas a ele por alias): ele bloqueia os outros só quando
-- está na mesma reconciliação, divergindo naquele campo, e então abre o ciclo
-- na mesma chamada. Nunca há bloqueio sem quem abra o ciclo. O worker manda num
-- lote os humanos correntes e completos do documento, e a RPC o percorre em
-- ordem de `human_response_id`; sem a preferência, o dono que edita a própria
-- resposta e continua divergindo (o gatilho arquiva o ciclo dele) perderia o
-- campo para quem viesse antes no lote. Fora do lote (sem resposta corrente,
-- resposta parcial, lote lido antes de ele salvar) ou sem divergir, o último
-- dono perde a preferência, e o campo vai a quem diverge.

-- Continua valendo um ciclo por (documento, campo): a restrição única de
-- `field_reviews` (o `ON CONFLICT ... DO NOTHING` do INSERT) e a checagem de
-- que nenhum outro revisor tem linha em `field_reviews`. O histórico segue
-- preservado, e `cycle_no` continua a numeração dele (gatilho de
-- `field_reviews`). O resto da função é cópia da versão de
-- 20261112120000_value_equivalences.sql, com o alias `first_review` renomeado.
--
-- Os documentos já afetados só voltam a ser reconciliados quando alguém os
-- reenfileira (save, publicação do LLM ou "Regenerar backlog"), e o codificador
-- que nunca teve ciclo só entra no lote em projeto `auto_review_llm` (fora
-- dele, o worker só reconcilia quem já tem ciclo ou histórico no documento).
-- O reparo é uma escrita em produção à parte.

CREATE OR REPLACE FUNCTION public.reconcile_auto_review_cycles(p_groups jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_group JSONB;
  v_human public.responses%ROWTYPE;
  v_llm public.responses%ROWTYPE;
  v_field_names TEXT[];
  v_divergent TEXT[];
  v_created INTEGER := 0;
  v_superseded INTEGER := 0;
  v_unchanged INTEGER := 0;
  v_count INTEGER;
  v_created_in_group INTEGER;
  v_current_equivalence_ids JSONB;
  v_project_pydantic_hash TEXT;
  v_project_fields JSONB;
BEGIN
  IF p_groups IS NULL OR pg_catalog.jsonb_typeof(p_groups) <> 'array' THEN
    RAISE EXCEPTION 'p_groups must be a JSON array';
  END IF;

  FOR v_group IN
    SELECT item
    FROM pg_catalog.jsonb_array_elements(p_groups) AS items(item)
    ORDER BY item->>'human_response_id', item->>'llm_response_id'
  LOOP
    v_created_in_group := 0;

    SELECT * INTO v_human
    FROM public.responses
    WHERE id = (v_group->>'human_response_id')::UUID
    FOR UPDATE;

    SELECT * INTO v_llm
    FROM public.responses
    WHERE id = (v_group->>'llm_response_id')::UUID
    FOR UPDATE;

    IF v_human.id IS NULL
       OR v_llm.id IS NULL
       OR v_human.respondent_type <> 'humano'
       OR v_llm.respondent_type <> 'llm'
       OR v_human.respondent_id IS NULL
       OR v_human.is_latest IS DISTINCT FROM true
       OR v_llm.is_latest IS DISTINCT FROM true
       OR v_human.project_id IS DISTINCT FROM v_llm.project_id
       OR v_human.document_id IS DISTINCT FROM v_llm.document_id THEN
      RAISE EXCEPTION 'auto-review responses must be current human/LLM rows from the same project and document';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        v_human.project_id::TEXT || ':' || v_human.document_id::TEXT,
        0
      )
    );

    SELECT COALESCE(pg_catalog.array_agg(DISTINCT name ORDER BY name), ARRAY[]::TEXT[])
    INTO v_field_names
    FROM pg_catalog.jsonb_array_elements_text(
      COALESCE(v_group->'field_names', '[]'::JSONB)
    ) AS names(name);

    SELECT COALESCE(pg_catalog.array_agg(DISTINCT name ORDER BY name), ARRAY[]::TEXT[])
    INTO v_divergent
    FROM pg_catalog.jsonb_array_elements_text(
      COALESCE(v_group->'divergent_field_names', '[]'::JSONB)
    ) AS names(name);

    IF EXISTS (
      SELECT 1 FROM pg_catalog.unnest(v_divergent) AS divergent(name)
      WHERE NOT (divergent.name = ANY(v_field_names))
    ) THEN
      RAISE EXCEPTION 'divergent fields must be a subset of field_names';
    END IF;

    IF NOT (
      v_group ? 'expected_human_updated_at'
      AND v_group ? 'expected_llm_updated_at'
      AND v_group ? 'expected_project_pydantic_hash'
      AND v_group ? 'expected_equivalence_ids'
    ) THEN
      RAISE EXCEPTION 'auto-review reconciliation requires versioned inputs';
    END IF;

    SELECT project.pydantic_hash, project.pydantic_fields
    INTO v_project_pydantic_hash, v_project_fields
    FROM public.projects AS project
    WHERE project.id = v_human.project_id;

    -- As equivalencias de valor que o worker usou para este documento (as das
    -- classes dos valores do humano e do LLM, calculadas no TS, onde a chave
    -- normalizada vive) ainda existem. Desfazer uma delas recusa a
    -- reconciliacao; criar uma nova nao precisa recusar, porque a propagacao
    -- da criacao reenfileira o documento com outro `requested_at`, e o ACK
    -- desta leitura nao apaga o pedido novo. Conferir so as do documento, e
    -- nao todas as do projeto, evita que um "=" em outro documento derrube
    -- toda reconciliacao em curso.
    SELECT COALESCE(
      pg_catalog.jsonb_agg(locked.id::TEXT ORDER BY locked.id),
      '[]'::JSONB
    )
    INTO v_current_equivalence_ids
    FROM (
      SELECT equivalence.id
      FROM public.value_equivalences AS equivalence
      WHERE equivalence.project_id = v_human.project_id
        AND equivalence.id::TEXT IN (
          SELECT expected.id
          FROM pg_catalog.jsonb_array_elements_text(
            COALESCE(v_group->'expected_equivalence_ids', '[]'::JSONB)
          ) AS expected(id)
        )
      ORDER BY equivalence.id
      FOR SHARE
    ) AS locked;

    IF v_human.updated_at IS DISTINCT FROM
         (v_group->>'expected_human_updated_at')::TIMESTAMPTZ
       OR v_llm.updated_at IS DISTINCT FROM
         (v_group->>'expected_llm_updated_at')::TIMESTAMPTZ
       OR v_project_pydantic_hash IS DISTINCT FROM
         v_group->>'expected_project_pydantic_hash'
       OR v_current_equivalence_ids IS DISTINCT FROM
         COALESCE(v_group->'expected_equivalence_ids', '[]'::JSONB) THEN
      RAISE EXCEPTION 'auto-review reconciliation inputs changed; retry required';
    END IF;

    WITH changed AS (
      UPDATE public.field_reviews AS review
      SET superseded_at = pg_catalog.now(),
          superseded_reason = CASE
            WHEN public.pydantic_field_by_name(v_project_fields, review.field_name) IS NULL
            THEN 'field_removed'
            WHEN NOT (review.field_name = ANY(v_divergent))
            THEN 'no_longer_divergent'
            WHEN review.human_response_id <> v_human.id
              OR review.human_answer_snapshot IS DISTINCT FROM
                 v_human.answers -> review.field_name
            THEN 'answer_changed'
            WHEN review.llm_response_id <> v_llm.id
              OR review.llm_answer_snapshot IS DISTINCT FROM
                 v_llm.answers -> review.field_name
              OR review.llm_justification_snapshot IS DISTINCT FROM
                 v_llm.justifications -> review.field_name
            THEN 'llm_changed'
            ELSE 'question_changed'
          END
      WHERE review.project_id = v_human.project_id
        AND review.document_id = v_human.document_id
        AND review.self_reviewer_id = v_human.respondent_id
        AND review.superseded_at IS NULL
        AND (
          NOT (review.field_name = ANY(v_divergent))
          OR review.human_response_id <> v_human.id
          OR review.llm_response_id <> v_llm.id
          OR review.human_answer_snapshot IS DISTINCT FROM
             v_human.answers -> review.field_name
          OR review.llm_answer_snapshot IS DISTINCT FROM
             v_llm.answers -> review.field_name
          OR review.llm_justification_snapshot IS DISTINCT FROM
             v_llm.justifications -> review.field_name
          OR NOT public.field_review_question_current(
            review.field_hash,
            public.pydantic_field_by_name(v_project_fields, review.field_name)
          )
        )
      RETURNING 1
    )
    SELECT count(*)::INTEGER INTO v_count FROM changed;
    v_superseded := v_superseded + v_count;

    INSERT INTO public.field_review_cycle_history_entries
    SELECT review.*
    FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL
      AND review.field_name = ANY(v_divergent)
    ON CONFLICT (id) DO NOTHING;

    DELETE FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL
      AND NOT (review.field_name = ANY(v_divergent));

    UPDATE public.field_reviews AS review
    SET id = pg_catalog.gen_random_uuid(),
        human_response_id = v_human.id,
        llm_response_id = v_llm.id,
        cycle_no = review.cycle_no + 1,
        human_answer_snapshot = v_human.answers -> review.field_name,
        llm_answer_snapshot = v_llm.answers -> review.field_name,
        llm_justification_snapshot = v_llm.justifications -> review.field_name,
        snapshot_reliable = true,
        self_verdict = NULL,
        self_reviewed_at = NULL,
        self_justification = NULL,
        arbitrator_id = NULL,
        blind_verdict = NULL,
        blind_decided_at = NULL,
        final_verdict = NULL,
        final_decided_at = NULL,
        question_improvement_suggestion = NULL,
        arbitrator_comment = NULL,
        created_at = pg_catalog.now(),
        superseded_at = NULL,
        superseded_reason = NULL
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NOT NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_created_in_group := v_created_in_group + v_count;
    v_created := v_created + v_count;

    WITH candidates AS (
      SELECT field_name
      FROM pg_catalog.unnest(v_divergent) AS fields(field_name)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS current_review
        WHERE current_review.document_id = v_human.document_id
          AND current_review.field_name = fields.field_name
          AND current_review.superseded_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS other_review
        WHERE other_review.document_id = v_human.document_id
          AND other_review.field_name = fields.field_name
          AND other_review.self_reviewer_id <> v_human.respondent_id
      )
      -- O histórico só dá preferência ao último dono (ou a conta ligada a ele
      -- por alias): bloqueia os outros apenas quando ele está neste lote, neste
      -- documento, divergindo no campo, e portanto abre o ciclo nesta mesma
      -- chamada. Sem isso, o dono que editou a própria resposta e segue
      -- divergindo perderia o campo para quem vem antes na ordem do lote.
      AND NOT EXISTS (
        WITH last_owner AS (
          SELECT history.self_reviewer_id AS user_id
          FROM public.field_review_cycle_history_entries AS history
          WHERE history.document_id = v_human.document_id
            AND history.field_name = fields.field_name
          ORDER BY history.cycle_no DESC
          LIMIT 1
        ), owner_identity AS (
          SELECT user_id FROM last_owner
          UNION
          SELECT CASE
                   WHEN alias.member_user_id = last_owner.user_id
                   THEN alias.linked_user_id
                   ELSE alias.member_user_id
                 END
          FROM public.member_email_links AS alias
          JOIN last_owner
            ON last_owner.user_id IN (alias.member_user_id, alias.linked_user_id)
          WHERE alias.project_id = v_human.project_id
            AND alias.linked_user_id IS NOT NULL
        )
        SELECT 1
        FROM pg_catalog.jsonb_array_elements(p_groups) AS owner_group(item)
        JOIN public.responses AS owner_response
          ON owner_response.id = (owner_group.item->>'human_response_id')::UUID
        WHERE owner_group.item->'divergent_field_names' ? fields.field_name
          AND owner_response.document_id = v_human.document_id
          AND owner_response.respondent_id IN (SELECT user_id FROM owner_identity)
          AND NOT EXISTS (
            SELECT 1 FROM owner_identity
            WHERE owner_identity.user_id = v_human.respondent_id
          )
      )
    ), inserted AS (
      INSERT INTO public.field_reviews (
        project_id,
        document_id,
        field_name,
        human_response_id,
        llm_response_id,
        self_reviewer_id
      )
      SELECT
        v_human.project_id,
        v_human.document_id,
        candidate.field_name,
        v_human.id,
        v_llm.id,
        v_human.respondent_id
      FROM candidates AS candidate
      ON CONFLICT (document_id, field_name) DO NOTHING
      RETURNING 1
    )
    SELECT count(*)::INTEGER INTO v_count FROM inserted;
    v_created_in_group := v_created_in_group + v_count;
    v_created := v_created + v_count;

    SELECT count(*)::INTEGER INTO v_count
    FROM public.field_reviews AS review
    WHERE review.project_id = v_human.project_id
      AND review.document_id = v_human.document_id
      AND review.self_reviewer_id = v_human.respondent_id
      AND review.superseded_at IS NULL
      AND review.field_name = ANY(v_divergent);
    v_unchanged := v_unchanged + GREATEST(v_count - v_created_in_group, 0);

    -- Temporary compatibility projection for the frontend deployed before this
    -- migration.  The cycle-aware frontend does not read this assignment.
    INSERT INTO public.assignments (
      project_id, document_id, user_id, type, status
    )
    SELECT
      v_human.project_id,
      v_human.document_id,
      v_human.respondent_id,
      'auto_revisao',
      'pendente'
    WHERE EXISTS (
      SELECT 1
      FROM public.field_reviews AS review
      WHERE review.project_id = v_human.project_id
        AND review.document_id = v_human.document_id
        AND review.self_reviewer_id = v_human.respondent_id
        AND review.superseded_at IS NULL
        AND review.self_verdict IS NULL
    )
    ON CONFLICT (document_id, user_id, type, round_id) DO UPDATE
    SET status = 'pendente', completed_at = NULL;

    UPDATE public.assignments AS assignment
    SET status = 'concluido', completed_at = pg_catalog.now()
    WHERE assignment.project_id = v_human.project_id
      AND assignment.document_id = v_human.document_id
      AND assignment.user_id = v_human.respondent_id
      AND assignment.type = 'auto_revisao'
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS review
        WHERE review.project_id = assignment.project_id
          AND review.document_id = assignment.document_id
          AND review.self_reviewer_id = assignment.user_id
          AND review.superseded_at IS NULL
          AND review.self_verdict IS NULL
      );

    DELETE FROM public.assignments AS assignment
    WHERE assignment.project_id = v_human.project_id
      AND assignment.document_id = v_human.document_id
      AND assignment.type = 'arbitragem'
      AND assignment.status <> 'concluido'
      AND NOT EXISTS (
        SELECT 1
        FROM public.field_reviews AS review
        WHERE review.project_id = assignment.project_id
          AND review.document_id = assignment.document_id
          AND review.arbitrator_id = assignment.user_id
          AND review.superseded_at IS NULL
          AND review.final_verdict IS NULL
      );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'created', v_created,
    'superseded', v_superseded,
    'unchanged', v_unchanged
  );
END;
$function$;
