-- Toda tarefa de codificação criada por RPC, no sorteio ou à mão, passa pela
-- conferência da leitura. A 20261227000000 pulava a linha sem `response_id`, para
-- o app anterior seguir funcionando até o deploy. O deploy saiu, e a exceção só
-- deixaria gravar status sem conferir a leitura.
--
-- Sem a chave, a linha agora diz "não havia resposta". É o caso da rodada nova,
-- em que o app não manda a leitura porque a rodada ainda não tem resposta.
-- Só a leitura é conferida: a regra que faz dela um status segue no TypeScript.
--
-- O sorteio de comparação usa a mesma RPC, e nele a leitura não se aplica: quem
-- codificou o documento é barrado por `enforce_comparison_assignment_actor`.
--
-- Ordem: o app no ar já manda a leitura e funciona antes e depois desta migration.

BEGIN;

-- As duas partem da definição viva, como a 20261227000000: só o trecho muda, e
-- dono, grants e atributos ficam.
DO $$
DECLARE
  v_definition text := pg_catalog.pg_get_functiondef(
    'public.assert_coding_reads_current(uuid,uuid,jsonb)'::regprocedure);
  v_patched text := pg_catalog.replace(v_definition,
    'WHERE proposed.entry ? ''response_id''' || E'\n' ||
    '      AND ((proposed.entry ->> ''response_id'')::uuid IS DISTINCT FROM response.id' || E'\n' ||
    '        OR (proposed.entry ->> ''response_updated_at'')::timestamptz IS DISTINCT FROM response.updated_at)',
    'WHERE (proposed.entry ->> ''response_id'')::uuid IS DISTINCT FROM response.id' || E'\n' ||
    '       OR (proposed.entry ->> ''response_updated_at'')::timestamptz IS DISTINCT FROM response.updated_at');
BEGIN
  IF v_patched = v_definition THEN
    RAISE EXCEPTION 'definicao inesperada de assert_coding_reads_current';
  END IF;
  EXECUTE v_patched;
END $$;

DO $$
DECLARE
  v_definition text := pg_catalog.pg_get_functiondef(
    'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)'::regprocedure);
  v_call text := '  PERFORM public.assert_coding_reads_current(p_project_id, v_target_round_id, p_assignments);';
  v_patched text := pg_catalog.replace(v_definition, v_call,
    '  IF p_type = ''codificacao'' THEN' || E'\n' ||
    '  ' || v_call || E'\n' ||
    '  END IF;');
BEGIN
  IF v_patched = v_definition THEN
    RAISE EXCEPTION 'definicao inesperada de apply_lottery_assignments';
  END IF;
  EXECUTE v_patched;
END $$;

COMMIT;
