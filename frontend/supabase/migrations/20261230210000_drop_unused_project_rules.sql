-- `resolution_rule` e `allow_researcher_review` só eram lidas e gravadas pela
-- tela de Regras: nenhuma fila, comparação, exportação ou policy as consultava.
--
-- Aplicar só com o app que já não as usa no ar. O anterior pede as duas no
-- select da página de Regras, que falharia sem elas.
--
-- Sem CASCADE: se algo depender delas, a migration falha em vez de levar junto.

SET LOCAL lock_timeout = '10s';

ALTER TABLE public.projects
  DROP COLUMN resolution_rule,
  DROP COLUMN allow_researcher_review;
