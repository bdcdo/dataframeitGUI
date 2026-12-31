import { describe, it, expect } from "vitest";
import {
  mapReviewComments,
  mapNoteComments,
  mapSuggestionComments,
  mapDifficultyComments,
  mapDuvidaComments,
  mapProjectComments,
  buildOrderedComments,
  type ReviewCommentRow,
  type NoteResponseRow,
  type SuggestionRow,
  type LlmResponseRow,
  type VerdictQuestionRow,
  type ProjectCommentRow,
} from "@/lib/reviews/comments-mapper";
import type { PydanticField } from "@/lib/types";
import type { ReviewComment } from "@/components/stats/comment-card-utils";

const field: PydanticField = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "campo1",
  type: "text",
  options: null,
  description: "Descrição do campo",
  help_text: "Ajuda",
};
const fieldMap = new Map([[field.name, field]]);
const docMap = new Map([["doc1", "Documento 1"]]);

describe("mapReviewComments", () => {
  it("mapeia review para ReviewComment preservando reviewer e snapshot", () => {
    const review: ReviewCommentRow = {
      id: "r1",
      document_id: "doc1",
      field_name: "campo1",
      verdict: "correto",
      comment: "ok",
      chosen_response_id: "resp1",
      resolved_at: null,
      reviewer_id: "user1",
      created_at: "2026-01-01T00:00:00Z",
      response_snapshot: [{ id: "resp1", respondent_name: "Ana", respondent_type: "humano", answer: "x", justification: "longa" }],
      field_hash: null,
    };
    const reviewerMap = new Map([["user1", "ana"]]);

    const [result] = mapReviewComments([review], docMap, fieldMap, reviewerMap);

    expect(result.documentTitle).toBe("Documento 1");
    expect(result.fieldDescription).toBe("Descrição do campo");
    expect(result.reviewerName).toBe("ana");
    expect(result.source).toBe("review");
    // Sem a justificativa: nenhum card a mostra.
    expect(result.responseSnapshot).toEqual([{ id: "resp1", respondent_name: "Ana", respondent_type: "humano", answer: "x" }]);
  });

  it("usa 'Anônimo' quando reviewer_id não está no mapa", () => {
    const review: ReviewCommentRow = {
      id: "r2",
      document_id: "doc-desconhecido",
      field_name: "campo-desconhecido",
      verdict: "incorreto",
      comment: "falta contexto",
      chosen_response_id: null,
      resolved_at: null,
      reviewer_id: "user-fora-do-mapa",
      created_at: "2026-01-01T00:00:00Z",
      response_snapshot: null,
      field_hash: null,
    };

    const [result] = mapReviewComments([review], docMap, fieldMap, new Map());

    expect(result.reviewerName).toBe("Anônimo");
    expect(result.documentTitle).toBe("doc-desconhecido");
    expect(result.fieldDescription).toBe("campo-desconhecido");
  });
});

describe("mapReviewComments: veredito que perdeu a validade (#758)", () => {
  const hashed = { ...field, hash: "aaaaaaaaaaaa" };
  const row = (field_hash: string | null, field_name = "campo1"): ReviewCommentRow => ({
    id: "r3", document_id: "doc1", field_name, verdict: "x", comment: "comentário antigo",
    chosen_response_id: null, resolved_at: null, reviewer_id: null,
    created_at: "2026-01-01T00:00:00Z", response_snapshot: null, field_hash,
  });

  it.each([
    ["mesma pergunta", row("aaaaaaaaaaaa"), undefined],
    ["pergunta alterada", row("ffffffffffff"), "pergunta_alterada"],
    ["campo removido", row("aaaaaaaaaaaa", "sumiu"), "campo_removido"],
    ["fora das opções", { ...row(null), verdict: "Talvez" }, "fora_do_dominio"],
  ])("%s: o comentário continua, e o veredito é marcado com o motivo", (_label, review, reason) => {
    const single = { ...hashed, type: "single" as const, options: ["x"] };
    const [result] = mapReviewComments([review], docMap, new Map([["campo1", single]]), new Map());
    expect(result.comment).toBe("comentário antigo");
    expect(result.verdictInvalidReason).toBe(reason);
  });
});

describe("mapNoteComments", () => {
  it("filtra respostas sem _notes e mapeia as demais", () => {
    const rows: NoteResponseRow[] = [
      {
        id: "resp1",
        document_id: "doc1",
        respondent_name: "Ana",
        notes: "  nota relevante  ",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "resp2",
        document_id: "doc1",
        respondent_name: "Bia",
        notes: "   ",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "resp3",
        document_id: "doc1",
        respondent_name: "Caio",
        notes: null,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const result = mapNoteComments(rows, docMap, new Map());

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("nota-resp1");
    expect(result[0].comment).toBe("  nota relevante  ");
  });
});

describe("mapSuggestionComments", () => {
  it("mapeia mudancas sugeridas e status pendente", () => {
    const suggestion: SuggestionRow = {
      id: "s1",
      field_name: "campo1",
      suggested_changes: { description: "Nova descrição", help_text: null, options: ["a", "b"] },
      reason: "Motivo da sugestão",
      status: "pending",
      resolved_at: null,
      created_at: "2026-01-01T00:00:00Z",
      profiles: { email: "coordenador@example.com", first_name: null, last_name: null },
    };

    const [result] = mapSuggestionComments([suggestion], fieldMap);

    expect(result.suggestionStatus).toBe("pending");
    expect(result.reviewerName).toBe("coordenador");
    expect(result.suggestionChanges).toEqual({
      description: "Nova descrição",
      help_text: null,
      options: ["a", "b"],
    });
    expect(result.fieldSnapshot).toEqual({
      description: field.description,
      help_text: field.help_text,
      options: field.options,
    });
  });

  // As notas já mostravam o nome do perfil; a sugestão mostrava a parte local
  // do e-mail, na mesma tela.
  it("autor aparece pelo nome do perfil, e pelo e-mail só enquanto não tem nome", () => {
    const suggestion: SuggestionRow = {
      id: "s1",
      field_name: "campo1",
      suggested_changes: {},
      reason: null,
      status: "pending",
      resolved_at: null,
      created_at: "2026-01-01T00:00:00Z",
      profiles: { email: "ana.lima@example.com", first_name: "Ana", last_name: "Lima" },
    };

    const [named, unnamed, orphan] = mapSuggestionComments(
      [
        suggestion,
        { ...suggestion, profiles: { email: "ana.lima@example.com", first_name: null, last_name: null } },
        { ...suggestion, profiles: null },
      ],
      fieldMap,
    );

    expect(named.reviewerName).toBe("Ana Lima");
    expect(unnamed.reviewerName).toBe("ana.lima");
    expect(orphan.reviewerName).toBe("Anônimo");
  });
});

describe("mapDifficultyComments", () => {
  it("ignora respostas sem ambiguidade e mapeia as demais", () => {
    const rows: LlmResponseRow[] = [
      {
        id: "llm1",
        document_id: "doc1",
        llm_ambiguidades: "texto confuso",
        respondent_name: "LLM",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "llm2",
        document_id: "doc1",
        llm_ambiguidades: "   ",
        respondent_name: "LLM",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "llm3",
        document_id: "doc1",
        llm_ambiguidades: null,
        respondent_name: "LLM",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const result = mapDifficultyComments(rows, docMap, fieldMap, new Map());

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("dificuldade-llm1");
    expect(result[0].fieldName).toBe("(geral)");
  });

  it("usa o campo llm_ambiguidades quando presente no schema", () => {
    const ambiguitiesField: PydanticField = {
      id: "00000000-0000-4000-8000-000000000002",
      name: "llm_ambiguidades",
      type: "text",
      options: null,
      description: "Ambiguidades apontadas pelo LLM",
    };
    const rows: LlmResponseRow[] = [
      {
        id: "llm1",
        document_id: "doc1",
        llm_ambiguidades: "confuso",
        respondent_name: null,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const result = mapDifficultyComments(
      rows,
      docMap,
      new Map([[ambiguitiesField.name, ambiguitiesField]]),
      new Map(),
    );

    expect(result[0].fieldName).toBe("llm_ambiguidades");
    expect(result[0].reviewerName).toBe("LLM");
  });

  it("usa o fallback 'Dificuldade do LLM' quando llm_ambiguidades nao esta no schema", () => {
    const rows: LlmResponseRow[] = [
      {
        id: "llm1",
        document_id: "doc1",
        llm_ambiguidades: "confuso",
        respondent_name: "LLM",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const result = mapDifficultyComments(rows, docMap, fieldMap, new Map());

    expect(result[0].fieldName).toBe("(geral)");
    expect(result[0].fieldDescription).toBe("Dificuldade do LLM");
  });
});

describe("mapDuvidaComments", () => {
  it("mapeia dúvidas do gabarito a partir do review aninhado", () => {
    const row: VerdictQuestionRow = {
      review_id: "review1",
      respondent_id: "user1",
      comment: "por que isso está errado?",
      resolved_at: null,
      created_at: "2026-01-01T00:00:00Z",
      acknowledged_verdict: "incorreto",
      reviews: {
        id: "review1",
        document_id: "doc1",
        field_name: "campo1",
        verdict: "incorreto",
      },
    };
    const reviewerMap = new Map([["user1", "ana"]]);

    const [result] = mapDuvidaComments([row], docMap, fieldMap, reviewerMap);

    expect(result.id).toBe("duvida-review1-user1");
    expect(result.documentTitle).toBe("Documento 1");
    expect(result.reviewerName).toBe("ana");
  });

  // #758: a dúvida é sobre o veredito que o pesquisador viu. Rearbitrado o
  // veredito, ela não é mais dúvida sobre o veredito da célula.
  it("dúvida sobre veredito que mudou sai da lista", () => {
    const row: VerdictQuestionRow = {
      review_id: "review1", respondent_id: "user1", comment: "por quê?", resolved_at: null,
      created_at: "2026-01-01T00:00:00Z", acknowledged_verdict: "antigo",
      reviews: { id: "review1", document_id: "doc1", field_name: "campo1", verdict: "novo" },
    };
    expect(mapDuvidaComments([row], docMap, fieldMap, new Map())).toEqual([]);
  });
});

describe("mapProjectComments", () => {
  const baseRow: ProjectCommentRow = {
    id: "c1",
    document_id: "doc1",
    field_name: "campo1",
    body: "comentário livre",
    resolved_at: null,
    created_at: "2026-01-01T00:00:00Z",
    kind: "note",
    rejected_at: null,
    rejected_reason: null,
    profiles: { email: "pesquisador@example.com", first_name: null, last_name: null },
  };

  it("separa anotacoes de sugestoes de exclusao", () => {
    const exclusionRow: ProjectCommentRow = {
      ...baseRow,
      id: "c2",
      kind: "exclusion_request",
      field_name: null,
    };

    const { annotationComments, exclusionComments } = mapProjectComments(
      { exclusionRows: [exclusionRow], noteRows: [baseRow] },
      docMap,
      new Map(),
      fieldMap,
    );

    expect(annotationComments).toHaveLength(1);
    expect(annotationComments[0].source).toBe("anotacao");
    expect(exclusionComments).toHaveLength(1);
    expect(exclusionComments[0].source).toBe("exclusao");
    expect(exclusionComments[0].exclusionStatus).toBe("pending");
  });

  it("anotação e sugestão de exclusão mostram o nome do perfil do autor", () => {
    const named: ProjectCommentRow = {
      ...baseRow,
      profiles: { email: "pesquisador@example.com", first_name: "Bia", last_name: "Souza" },
    };

    const { annotationComments, exclusionComments } = mapProjectComments(
      {
        exclusionRows: [{ ...named, id: "c2", kind: "exclusion_request" }],
        noteRows: [named, { ...baseRow, id: "c3" }],
      },
      docMap,
      new Map(),
      fieldMap,
    );

    expect(annotationComments.map((c) => c.reviewerName)).toEqual([
      "Bia Souza",
      "pesquisador",
    ]);
    expect(exclusionComments[0].reviewerName).toBe("Bia Souza");
  });

  it("usa excludedDocTitles quando o documento não está mais no docMap", () => {
    const exclusionRow: ProjectCommentRow = {
      ...baseRow,
      id: "c3",
      document_id: "doc-excluido",
      kind: "exclusion_request",
      resolved_at: "2026-02-01T00:00:00Z",
    };

    const { exclusionComments } = mapProjectComments(
      { exclusionRows: [exclusionRow], noteRows: [] },
      docMap,
      new Map([["doc-excluido", "Título do doc excluído"]]),
      fieldMap,
    );

    expect(exclusionComments[0].documentTitle).toBe("Título do doc excluído");
    expect(exclusionComments[0].exclusionStatus).toBe("approved");
  });

  it("marca status 'rejected' quando rejected_at está presente", () => {
    const exclusionRow: ProjectCommentRow = {
      ...baseRow,
      id: "c4",
      kind: "exclusion_request",
      rejected_at: "2026-02-01T00:00:00Z",
      rejected_reason: "motivo",
    };

    const { exclusionComments } = mapProjectComments(
      { exclusionRows: [exclusionRow], noteRows: [] },
      docMap,
      new Map(),
      fieldMap,
    );

    expect(exclusionComments[0].exclusionStatus).toBe("rejected");
    expect(exclusionComments[0].exclusionRejectedReason).toBe("motivo");
  });

  // #680: a ambiguidade saía com o mesmo veredito das anotações e não dava
  // para isolá-la no filtro de tipo.
  it("dá a kind='ambiguity' veredito próprio, distinto da anotação", () => {
    const ambiguityRow: ProjectCommentRow = {
      ...baseRow,
      id: "c5",
      kind: "ambiguity",
      body: "Campo marcado como ambíguo na revisão (aba Comparar).",
    };

    const { annotationComments } = mapProjectComments(
      { exclusionRows: [], noteRows: [baseRow, ambiguityRow] },
      docMap,
      new Map(),
      fieldMap,
    );

    expect(annotationComments.map((c) => [c.id, c.verdict])).toEqual([
      ["anotacao-c1", "anotacao"],
      ["anotacao-c5", "ambiguidade"],
    ]);
    // Mesma tabela das anotações: resolve/reabre pelo mesmo caminho.
    expect(annotationComments[1].source).toBe("anotacao");
  });
});

function comment(overrides: Partial<ReviewComment>): ReviewComment {
  return {
    id: "id",
    documentId: "doc1",
    documentTitle: "Documento 1",
    fieldName: "campo1",
    fieldDescription: "desc",
    verdict: "correto",
    comment: "texto",
    reviewerName: "ana",
    resolvedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    chosenResponseId: null,
    source: "review",
    responseSnapshot: null,
    ...overrides,
  };
}

describe("buildOrderedComments", () => {
  it("coloca exclusões pendentes primeiro, depois sugestões pendentes, depois o resto por data desc", () => {
    const older = comment({ id: "old", source: "review", createdAt: "2026-01-01T00:00:00Z" });
    const newer = comment({ id: "new", source: "nota", createdAt: "2026-01-02T00:00:00Z" });
    const pendingSuggestion = comment({
      id: "sug",
      source: "sugestao",
      suggestionStatus: "pending",
      createdAt: "2025-01-01T00:00:00Z",
    });
    const pendingExclusion = comment({
      id: "exc",
      source: "exclusao",
      exclusionStatus: "pending",
      createdAt: "2025-01-01T00:00:00Z",
    });
    const resolvedSuggestion = comment({
      id: "sug-resolvida",
      source: "sugestao",
      suggestionStatus: "approved",
      createdAt: "2026-01-03T00:00:00Z",
    });

    const result = buildOrderedComments({
      reviewComments: [older],
      noteComments: [newer],
      difficultyComments: [],
      duvidaComments: [],
      annotationComments: [],
      suggestionComments: [pendingSuggestion, resolvedSuggestion],
      exclusionComments: [pendingExclusion],
    });

    expect(result.map((c) => c.id)).toEqual([
      "exc",
      "sug",
      "sug-resolvida",
      "new",
      "old",
    ]);
  });
});

describe("buildOrderedComments — veredito ambíguo e comentário de ambiguidade", () => {
  const base = comment({
    id: "r1",
    verdict: "ambiguo",
    comment: "a pergunta admite duas leituras",
  });
  const note = comment({
    id: "anotacao-a1",
    verdict: "ambiguidade",
    source: "anotacao",
    comment:
      "Campo marcado como ambíguo na revisão (aba Comparar): a pergunta admite duas leituras",
  });
  const build = (reviewComments: ReviewComment[], annotationComments: ReviewComment[]) =>
    buildOrderedComments({
      reviewComments,
      noteComments: [],
      difficultyComments: [],
      duvidaComments: [],
      annotationComments,
      suggestionComments: [],
      exclusionComments: [],
    });

  it("a célula aparece num card só: o da revisão, que responde pelos dois filtros", () => {
    const result = build([base], [note]);
    expect(result.map((c) => c.id)).toEqual(["r1"]);
    expect(result[0]).toMatchObject({ verdict: "ambiguo", coversAmbiguityComment: true });
  });

  it("revisores com a mesma nota seguem em cards próprios", () => {
    const second = { ...base, id: "r2", reviewerName: "bia" };
    expect(build([base, second], [note]).map((c) => c.id).sort()).toEqual(["r1", "r2"]);
  });

  it("comentário de ambiguidade com outro texto, de outra célula ou sem veredito ambíguo fica", () => {
    const otherText = { ...base, comment: "outra leitura" };
    const otherDoc = { ...base, documentId: "doc2" };
    const notAmbiguous = { ...base, verdict: "correto" };
    for (const review of [otherText, otherDoc, notAmbiguous]) {
      const ids = build([review], [note]).map((c) => c.id);
      expect(ids.sort()).toEqual(["anotacao-a1", "r1"]);
    }
  });

  // A resolução dos dois é separada: a do card da revisão em `reviews`, a do
  // comentário em `project_comments`, com permissões próprias (`can_resolve`).
  // A Comparação conta o comentário aberto na célula (`buildCountsByKey`), então
  // ele não pode sumir da aba enquanto o card que o cobria está resolvido.
  const RESOLVED = "2026-11-16T10:00:00Z";

  it("revisão resolvida não esconde o comentário de ambiguidade aberto", () => {
    const result = build([{ ...base, resolvedAt: RESOLVED }], [note]);
    expect(result.map((c) => c.id).sort()).toEqual(["anotacao-a1", "r1"]);
    expect(result.find((c) => c.id === "r1")?.coversAmbiguityComment).toBeUndefined();
    expect(result.find((c) => c.id === "anotacao-a1")?.resolvedAt).toBeNull();
  });

  it("comentário resolvido à parte não faz a revisão aberta responder por ele", () => {
    const result = build([base], [{ ...note, resolvedAt: RESOLVED }]);
    expect(result.map((c) => c.id).sort()).toEqual(["anotacao-a1", "r1"]);
    expect(result.find((c) => c.id === "r1")?.coversAmbiguityComment).toBeUndefined();
  });

  it("os dois resolvidos seguem num card só", () => {
    const result = build([{ ...base, resolvedAt: RESOLVED }], [{ ...note, resolvedAt: RESOLVED }]);
    expect(result.map((c) => c.id)).toEqual(["r1"]);
    expect(result[0].coversAmbiguityComment).toBe(true);
  });

  it("com a mesma nota, cobre só o revisor no mesmo estado do comentário", () => {
    const resolved = { ...base, id: "r2", resolvedAt: RESOLVED };
    const result = build([base, resolved], [note]);
    expect(result.map((c) => c.id).sort()).toEqual(["r1", "r2"]);
    expect(result.find((c) => c.id === "r1")?.coversAmbiguityComment).toBe(true);
    expect(result.find((c) => c.id === "r2")?.coversAmbiguityComment).toBeUndefined();
  });
});
