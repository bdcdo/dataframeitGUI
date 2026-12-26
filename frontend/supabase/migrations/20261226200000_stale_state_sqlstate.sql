-- "O que voce via mudou, recarregue" deixa de sair com SQLSTATE 40001.
--
-- 40001 (serialization_failure) promete que repetir a transacao pode dar certo,
-- e o PostgREST 14, o de producao, repete sozinho e sem limite. Estas recusas so
-- mudam quando alguem recarrega a pagina, entao a repeticao nunca converge: o
-- mesmo codigo saturou o banco em 20/08/2026, e a 20260820170000 trocou so as
-- duas funcoes daquele incidente.
-- https://supabase.com/docs/guides/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b
--
-- P0R02 segue o P0R01 daquela migration. O PT409 do PostgREST daria HTTP 409, mas
-- poe a mensagem, com acento, na linha de status. O app le o codigo em
-- STALE_STATE_SQLSTATE (frontend/src/lib/pg-errors.ts).
--
-- A troca parte da definicao viva de cada funcao, e nao de uma copia do corpo:
-- so o codigo muda, e dono, grants e atributos ficam. Quem recriar uma delas a
-- partir de migration antiga traz o 40001 de volta, e a suite `rls_audit` reprova.
DO $$
DECLARE
  v_function REGPROCEDURE;
  v_definition TEXT;
BEGIN
  FOREACH v_function IN ARRAY ARRAY[
    'public.apply_lottery_assignments(uuid,text,uuid,text,boolean,jsonb,jsonb,boolean)',
    'public.start_project_round(uuid,uuid,text,integer,integer,boolean,boolean)',
    'public.set_error_resolution(uuid,uuid,text,text,jsonb,uuid,timestamptz,text,jsonb)',
    'public.submit_auto_review(uuid,uuid,uuid,uuid,uuid,jsonb)',
    'public.assert_identity_write_proof(uuid,text,bigint)',
    'public.complete_clerk_access_snapshot(text,uuid,bigint,text[],text,text,boolean)',
    'public.enforce_verdict_acknowledgment_current()'
  ]::REGPROCEDURE[] LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_function);
    IF v_definition !~ 'ERRCODE = ''40001''' THEN
      RAISE EXCEPTION 'definicao inesperada: % nao usa 40001', v_function;
    END IF;
    v_definition := pg_catalog.replace(v_definition, 'ERRCODE = ''40001''', 'ERRCODE = ''P0R02''');
    -- O comentario que explica um dos RAISE de set_error_resolution.
    v_definition := pg_catalog.replace(v_definition, '-- 40001: com cliente', '-- P0R02: com cliente');
    EXECUTE v_definition;
  END LOOP;
END $$;
