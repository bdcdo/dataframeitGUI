import { describe, expect, it } from "vitest";
import { byUploadOrder } from "@/lib/document-order";

const doc = (id: string, created_at: string, external_id: string | null, title: string | null = null) => ({
  id, created_at, external_id, title,
});

describe("byUploadOrder", () => {
  it("ordena por envio e, no mesmo envio, pelo identificador do CSV lido como número", () => {
    const first = "2026-01-01T00:00:00.12+00:00";
    const second = "2026-01-01T00:00:00.123+00:00";
    const docs = [
      doc("a", second, "1"),
      doc("b", first, "10"),
      doc("c", first, "9"),
      doc("d", first, null, "8 sem id externo"),
    ];
    expect(docs.toSorted(byUploadOrder).map((d) => d.id)).toEqual(["d", "c", "b", "a"]);
  });

  it("sem nada que diferencie, desempata pelo id", () => {
    const at = "2026-01-01T00:00:00+00:00";
    expect([doc("b", at, null), doc("a", at, null)].toSorted(byUploadOrder).map((d) => d.id)).toEqual(["a", "b"]);
  });
});
