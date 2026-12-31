import { describe, it, expect } from "vitest";
import { buildRetriableToggleMessage } from "../useTogglePermission";

describe("buildRetriableToggleMessage", () => {
  it("sem retried, retorna só o verbo", () => {
    expect(buildRetriableToggleMessage("Arbitragem habilitada")).toBe(
      "Arbitragem habilitada."
    );
  });

  it("com casos realocados e ainda sem pool, detalha os dois números", () => {
    const msg = buildRetriableToggleMessage("Arbitragem habilitada", {
      assigned: 2,
      stillNoPool: 1,
    });
    expect(msg).toBe(
      "Arbitragem habilitada. 2 caso(s) realocado(s); 1 ainda sem árbitro elegível."
    );
  });

  it("com casos realocados e nenhum restante sem pool, omite a segunda parte", () => {
    const msg = buildRetriableToggleMessage("Arbitragem habilitada", {
      assigned: 3,
      stillNoPool: 0,
    });
    expect(msg).toBe("Arbitragem habilitada. 3 caso(s) realocado(s).");
  });

  it("sem ninguém para receber os casos, diz quantos ficaram sem árbitro", () => {
    expect(buildRetriableToggleMessage("Membro removido", { assigned: 0, stillNoPool: 5 }))
      .toBe("Membro removido. 5 caso(s) ainda sem árbitro elegível.");
  });

  it("com retried mas os dois zerados, degrada para a mensagem simples", () => {
    const msg = buildRetriableToggleMessage("Arbitragem desabilitada", {
      assigned: 0,
      stillNoPool: 0,
    });
    expect(msg).toBe("Arbitragem desabilitada.");
  });
});
