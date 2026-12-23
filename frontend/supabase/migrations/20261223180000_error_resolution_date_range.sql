-- Data fora da faixa não vai ao Gabarito (#743).
--
-- `error_resolution_value_problem` aceitava como valor aprovado datas que a
-- tela recusa, como 32/01/2026, 01/13/2026 e 01/01/0999. Só chegava lá quem
-- chamasse `set_error_resolution` fora da interface. O ramo `date` passa a
-- usar o critério da tela (`isPartOutOfRange`, em date-parts.ts).
--
-- É a definição de 20260927140000_both_correct_common_value.sql com só a
-- expressão regular da data trocada; mensagem e SQLSTATE não mudam, e
-- `OR REPLACE` preserva o REVOKE. A função só roda na escrita: nenhum dado
-- gravado muda. As listas de datas de llm_error_decisions.test.sql, lidas
-- também por error-resolution.test.ts, cobram o mesmo dos dois lados.
--
-- Reverter: migration nova com o corpo da função de 20260927140000.

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.error_resolution_value_problem(p_field JSONB, p_value JSONB)
RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v_type TEXT := p_field->>'type';
  v_options JSONB := CASE WHEN pg_catalog.jsonb_typeof(p_field->'options') = 'array'
    THEN p_field->'options' ELSE '[]'::JSONB END;
  v_allow_other BOOLEAN := COALESCE((p_field->>'allow_other')::BOOLEAN, false);
  v_has_subfields BOOLEAN := pg_catalog.jsonb_typeof(p_field->'subfields') = 'array'
    AND pg_catalog.jsonb_array_length(p_field->'subfields') > 0;
BEGIN
  IF p_value IS NULL OR pg_catalog.jsonb_typeof(p_value) = 'null' THEN
    RETURN 'Escolha o valor que vai ao gabarito.';
  END IF;
  -- Fora das opcoes so entra o "Outro: <texto>" que o FieldRenderer grava,
  -- e so quando o campo permite; o prefixo sem complemento e resposta
  -- incompleta (other-option.ts, `isIncompleteOther`).
  IF v_type = 'single' THEN
    IF pg_catalog.jsonb_typeof(p_value) <> 'string' OR pg_catalog.btrim(p_value #>> '{}') = ''
      OR NOT (v_options @> pg_catalog.jsonb_build_array(p_value)
              OR (v_allow_other AND (p_value #>> '{}') ~ '^Outro: .*\S')) THEN
      RETURN 'O valor precisa ser uma das opções da pergunta.';
    END IF;
  ELSIF v_type = 'multi' THEN
    IF pg_catalog.jsonb_typeof(p_value) <> 'array' OR pg_catalog.jsonb_array_length(p_value) = 0
      OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(p_value) AS item
                 WHERE pg_catalog.jsonb_typeof(item) <> 'string'
                    OR NOT (v_options @> pg_catalog.jsonb_build_array(item)
                            OR (v_allow_other AND (item #>> '{}') ~ '^Outro: .*\S'))) THEN
      RETURN 'Marque ao menos uma opção da pergunta.';
    END IF;
  ELSIF v_type = 'text' AND v_has_subfields AND pg_catalog.jsonb_typeof(p_value) = 'object' THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_object_keys(p_value) AS object_key
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_array_elements(p_field->'subfields') AS subfield
        WHERE subfield->>'key' = object_key)
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_each(p_value) AS pair
      WHERE pg_catalog.jsonb_typeof(pair.value) = 'string' AND pg_catalog.btrim(pair.value #>> '{}') <> ''
    ) THEN
      RETURN 'Preencha ao menos um subcampo da pergunta, sem subcampo desconhecido.';
    END IF;
  ELSIF v_type = 'date' THEN
    -- O formato parcial de date-parts.ts (`DD/MM/AAAA`, com `XX`/`XXXX` no
    -- que o documento nao informa, e ao menos um digito), uma sentinela das
    -- opcoes do campo, ou a sentinela geral de sentinels.ts (copia
    -- deliberada). O controle de data mostra vazio o que nao parseia, entao
    -- uma string solta passaria invisivel sem esta fronteira. Parte completa
    -- fica na faixa de `isPartOutOfRange` (date-parts.ts): dia 01-31, mes
    -- 01-12, ano 1000-9999. Parte incompleta passa, como na tela.
    IF pg_catalog.jsonb_typeof(p_value) <> 'string'
      OR NOT (((p_value #>> '{}') ~ '^([0-9]|0[1-9]|[12][0-9]|3[01]|XX)/([0-9]|0[1-9]|1[0-2]|XX)/([0-9]{1,3}|[1-9][0-9]{3}|XXXX)$'
               AND (p_value #>> '{}') ~ '[0-9]')
              OR v_options @> pg_catalog.jsonb_build_array(p_value)
              OR (p_value #>> '{}') = 'Não informada') THEN
      RETURN 'Informe a data no formato DD/MM/AAAA ou uma das opções.';
    END IF;
  ELSIF pg_catalog.jsonb_typeof(p_value) <> 'string' OR pg_catalog.btrim(p_value #>> '{}') = '' THEN
    -- Texto simples e a sentinela textual de um grupo de subcampos.
    RETURN 'Informe o valor que vai ao gabarito.';
  END IF;
  RETURN NULL;
END;
$$;

COMMIT;
