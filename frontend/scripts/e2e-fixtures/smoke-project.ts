import type { SupabaseClient } from "@supabase/supabase-js";
import { fixtureField, recreateProject } from "./project-fixture";

// Projeto dos smokes que só leem: config-guard (o pesquisador é redirecionado
// de config/*), export (o coordenador gera a prévia em Documentos) e lottery (o
// diálogo de sorteio computa a prévia). O de sorteio é o mais exigente: sem
// documento elegível e sem um membro com papel de pesquisador, a contagem de
// elegíveis não aparece, porque no sorteio os coordenadores começam desligados.
export async function seedSmokeProject(supabase: SupabaseClient): Promise<string> {
  const { projectId } = await recreateProject(supabase, {
    name: "Smokes somente leitura — teste E2E",
    slug: "smoke",
    automationMode: "none",
    fields: [
      fixtureField({ idSuffix: "501", name: "assunto", type: "text", options: null, description: "Assunto do documento" }),
    ],
    documents: [1, 2, 3].map((n) => ({
      title: `Doc smoke ${n}`,
      text: `Texto sintético do documento ${n}. `.repeat(20),
    })),
  });
  return projectId;
}
