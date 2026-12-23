import { NextResponse } from "next/server";
import { z } from "zod";
import { PDF_BUCKET, pdfObjectPath } from "@/lib/document-pdf";
import { createSupabaseServer } from "@/lib/supabase/server";

// Cobre uma sessão de leitura: o visualizador pede partes do arquivo ao rolar.
const SIGNED_URL_SECONDS = 60 * 60;

const routeParams = z.object({ id: z.guid(), documentId: z.guid() });

const plain = (message: string, status: number) =>
  new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * O endereço fixo do PDF: confere o acesso a cada abertura e redireciona para
 * um endereço assinado de vida curta. Quem autoriza é a policy de SELECT do
 * bucket, conferida ao assinar com o token da pessoa; sem acesso, o Storage
 * responde como se o arquivo não existisse.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; documentId: string }> },
): Promise<Response> {
  const parsed = routeParams.safeParse(await params);
  if (!parsed.success) return plain("PDF não encontrado.", 404);
  const { id: projectId, documentId } = parsed.data;

  const supabase = await createSupabaseServer();
  const { data, error } = await supabase.storage
    .from(PDF_BUCKET)
    .createSignedUrl(pdfObjectPath(projectId, documentId), SIGNED_URL_SECONDS);
  if (error) {
    console.error("[document-pdf] assinatura da leitura falhou", { projectId, documentId, error });
    return plain("Não foi possível abrir o PDF.", 404);
  }
  return NextResponse.redirect(data.signedUrl, { headers: { "cache-control": "no-store" } });
}
