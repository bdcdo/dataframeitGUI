import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";

/**
 * Lê e grava de novo, uma vez, quando o banco recusa (P0R02) porque o que o app
 * leu mudou antes da escrita. `attempt` refaz a leitura e lança
 * `PostgrestWriteError` na recusa. `scope` abre a linha do log, que dá a
 * frequência da corrida, como em saveResponse.
 */
export async function retryStaleWrite<T>(scope: string, attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof PostgrestWriteError && e.code === STALE_STATE_SQLSTATE)) throw e;
    console.warn(`${scope} os dados mudaram entre a leitura e a gravação; repetindo`);
    return attempt();
  }
}
