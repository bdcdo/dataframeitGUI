import { createSupabaseServer } from "@/lib/supabase/server";
import { requireProjectPageAccess } from "@/lib/auth/page-auth";
import { computeReviewedDocuments } from "@/lib/reviews/gabarito";
import { fetchReviewBaseData } from "@/lib/server/reviews/queries";
import { ConsensusNote } from "@/components/reviews/ConsensusNote";
import { GabaritoByDocument } from "@/components/reviews/GabaritoByDocument";

export default async function GabaritoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id, access }, supabase] = await Promise.all([
    requireProjectPageAccess(params),
    createSupabaseServer(),
  ]);

  const ctx = await fetchReviewBaseData(supabase, id);
  const reviewedDocuments = computeReviewedDocuments(ctx);

  return (
    <div className="mx-auto max-w-5xl p-6 space-y-4">
      {/* Só para a coordenação: é ela que exporta, e a RLS esconde dos demais
          as decisões de auto-revisão alheias, que a conta tomaria por consenso. */}
      {access.isCoordinator && <ConsensusNote count={ctx.consensusCells} />}
      {reviewedDocuments.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          Nenhuma revisão encontrada. Comece revisando documentos na aba
          Comparar.
        </p>
      ) : (
        <GabaritoByDocument
          reviewedDocuments={reviewedDocuments}
          fields={ctx.comparableFields}
          projectId={id}
        />
      )}
    </div>
  );
}
