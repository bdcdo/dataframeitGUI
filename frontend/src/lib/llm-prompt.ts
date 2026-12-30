import { stripLikePython } from "@/lib/pydantic-field";

/**
 * O prompt que o CLI manda ao modelo, para a tela LLM > Configurar mostrar.
 *
 * Cópia de `_build_prompt` (backend/services/llm_runner.py), que é quem monta o
 * prompt da execução. Os dois são conferidos contra o mesmo arquivo,
 * `backend/tests/prompt_cases.json`: mudar uma frase só aqui, ou só lá, reprova
 * o teste do lado que mudou.
 */
export function buildLlmPrompt(
  projectDescription: string | null,
  promptTemplate: string | null,
): string {
  const parts = [
    "Voce e um assistente de pesquisa especializado em analise de conteudo.",
    "Analise o documento fornecido e responda as perguntas de classificacao.",
    "",
    "## Instrucoes gerais",
    "- Leia o documento completo antes de classificar.",
    "- Baseie suas respostas exclusivamente no conteudo do documento.",
    "- Se houver ambiguidade, escolha a opcao mais conservadora.",
    "- Para campos de texto, seja conciso e objetivo.",
  ];
  const description = stripLikePython(projectDescription ?? "");
  if (description) parts.push("", "## Contexto do estudo", description);
  const template = stripLikePython(promptTemplate ?? "");
  if (template) parts.push("", "## Instrucoes adicionais", template);

  const prompt = parts.join("\n");
  return prompt.includes("{texto}")
    ? prompt
    : `${prompt}\n\nTexto a analisar:\n{texto}`;
}
