import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingSelfReview } from "@/lib/auto-review-computed";

const loadAutoReviewQueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/auto-review-queue", () => ({ loadAutoReviewQueue }));

import {
  breakDownPendingAutoReviews,
  summarizePendingAutoReviews,
} from "@/lib/auto-review-pending";
import { fetchPendingAutoReviews } from "@/lib/server/auto-review-pending";

// #681: o coordenador não via quantas auto-revisões estavam pendentes nem com
// quem.

const pendingItem = (reviewer: string | null, documentId: string) =>
  ({ documentId, human: reviewer && { respondent_id: reviewer } }) as PendingSelfReview;

describe("summarizePendingAutoReviews", () => {
  it("conta campos e documentos, no projeto e por revisor", () => {
    expect(
      summarizePendingAutoReviews([
        pendingItem("ana", "d1"),
        pendingItem("ana", "d1"),
        pendingItem("ana", "d2"),
        // d1 dividido entre dois revisores conta uma vez no projeto.
        pendingItem("bia", "d1"),
      ]),
    ).toEqual({
      fields: 4,
      documents: 2,
      byReviewer: new Map([
        ["ana", { fields: 3, documents: 2 }],
        ["bia", { fields: 1, documents: 1 }],
      ]),
    });
  });

  it("pendência sem dono entra no total e em nenhum revisor", () => {
    const pending = summarizePendingAutoReviews([pendingItem(null, "d1"), pendingItem("ana", "d1")]);
    expect(pending.fields).toBe(2);
    expect([...pending.byReviewer.keys()]).toEqual(["ana"]);
    expect(breakDownPendingAutoReviews(pending, [{ user_id: "ana" }]).outsideMemberList).toBe(1);
  });
});

describe("fetchPendingAutoReviews", () => {
  beforeEach(() => {
    loadAutoReviewQueue.mockReset();
  });

  it("resume a fila do projeto", async () => {
    loadAutoReviewQueue.mockResolvedValue({ pending: [pendingItem("ana", "d1")] });
    const { data } = await fetchPendingAutoReviews("cliente" as never, "p1");
    expect(loadAutoReviewQueue).toHaveBeenCalledWith("cliente", "p1");
    expect(data?.fields).toBe(1);
  });

  it("devolve o erro da leitura em vez de zero, sem rejeitar", async () => {
    loadAutoReviewQueue.mockRejectedValue(new Error("boom"));
    expect(await fetchPendingAutoReviews("cliente" as never, "p1")).toEqual({ data: null, error: { message: "boom" } });
  });
});

describe("breakDownPendingAutoReviews", () => {
  const load = (fields: number) => ({ fields, documents: 1 });
  const pending = {
    fields: 6,
    documents: 3,
    byReviewer: new Map([
      ["ana", load(1)],
      ["bia", load(3)],
      ["caio", load(2)],
    ]),
  };
  const member = (userId: string) => ({ user_id: userId });

  it("ordena os membros do mais carregado para o menos", () => {
    expect(
      breakDownPendingAutoReviews(
        pending,
        ["ana", "bia", "caio", "dora"].map(member),
      ),
    ).toEqual({
      reviewers: [
        { member: member("bia"), load: load(3) },
        { member: member("caio"), load: load(2) },
        { member: member("ana"), load: load(1) },
      ],
      outsideMemberList: 0,
    });
  });

  it("separa a pendência de quem não está na lista de membros", () => {
    expect(breakDownPendingAutoReviews(pending, [member("ana")])).toEqual({
      reviewers: [{ member: member("ana"), load: load(1) }],
      outsideMemberList: 5,
    });
  });
});
