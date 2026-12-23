-- A Comparação passou a nascer só do sorteio ou de atribuição manual da
-- coordenação. Saem as duas RPCs que só o gatilho automático chamava: a que
-- atribuía a comparação e a que ligava "pode comparar" e soltava as pendentes.
-- Aplicar depois do deploy do app que deixou de chamá-las.
--
-- As colunas project_members.can_compare e projects.comparison_includes_llm
-- ficam, sem leitor no app: apagá-las não tem volta, e a primeira está no tipo
-- de retorno de uma função de identidade.

DROP FUNCTION public.assign_comparison_if_eligible(uuid, uuid, uuid);
DROP FUNCTION public.set_member_comparison_permission(uuid, boolean);
