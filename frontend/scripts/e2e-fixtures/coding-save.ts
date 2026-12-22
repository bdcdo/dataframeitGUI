import type { SupabaseClient } from "@supabase/supabase-js";
import { fixtureField, insertRows, recreateProject } from "./project-fixture";
import { TEST_USERS } from "./test-users";

const TEXT =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.\n\n" +
  "Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.\n\n" +
  "Curabitur pretium tincidunt lacus, at facilisis mi porta vitae. Nulla facilisi. Integer lacinia sollicitudin massa, non tristique sapien dictum quis. Cras ornare arcu sed viverra placerat.";

// Projeto do smoke de salvamento de codificação
// (e2e/coding-save.smoke.spec.ts), com automation_mode "none": o smoke testa só
// o par responses×assignments, sem automação.
export async function seedCodingSave(supabase: SupabaseClient): Promise<string> {
  const { projectId, documentIds } = await recreateProject(supabase, {
    name: "Codificação (save path) — teste E2E",
    slug: "coding-save",
    automationMode: "none",
    fields: [
      fixtureField({ idSuffix: "1", name: "resumo", type: "text", options: null, description: "Resumo do documento" }),
      fixtureField({ idSuffix: "2", name: "observacao", type: "text", options: null, description: "Observação livre" }),
    ],
    // O "Doc E2E save 2" é deliberado e não duplica a pergunta na tela (a "via
    // 1" da #540, nunca reproduzida): só o doc 1 tem assignment, a fila do modo
    // Atribuídos vem dos assignments do membro, e a view renderiza um documento
    // por vez. A pergunta em dobro observada era a cópia órfã do segmento de
    // Suspense, que `visivel()` filtra (#798, #806).
    documents: [1, 2].map((n) => ({ title: `Doc E2E save ${n}`, text: TEXT })),
  });
  await insertRows(supabase, "assignments", [
    {
      project_id: projectId,
      document_id: documentIds[0],
      user_id: TEST_USERS.member.id,
      type: "codificacao",
      status: "pendente",
    },
  ]);
  return projectId;
}
