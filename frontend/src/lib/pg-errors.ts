// SQLSTATE das RPCs para "o que a tela mostrava mudou, recarregue". Não é 40001:
// o PostgREST 14 repete sem limite a transação que falha com ele, e esta recusa
// só muda quando alguém recarrega a página. Fonte: a migration
// 20261226200000_stale_state_sqlstate.sql.
export const STALE_STATE_SQLSTATE = "P0R02";
