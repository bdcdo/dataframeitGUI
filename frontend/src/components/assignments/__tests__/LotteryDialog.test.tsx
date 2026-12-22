// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { LotteryDialog } from "../LotteryDialog";

const actions = vi.hoisted(() => ({
  getLotteryDocStats: vi.fn(),
  previewLottery: vi.fn(),
  smartRandomize: vi.fn(),
}));
vi.mock("@/actions/assignments", () => actions);

beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

function openLottery() {
  actions.getLotteryDocStats.mockResolvedValue({
    currentRoundId: "r1",
    docs: [{
      id: "d1", externalId: null, title: "Documento", humanCodingCount: 0,
      hasLlmResponse: false, activeAssignments: { codificacao: 0, comparacao: 0 },
      hasAssignmentInCurrentRound: false, batchIds: [],
    }],
  });
  actions.previewLottery.mockResolvedValue({
    preview: {
      participants: [{ userId: "u1", existing: 0, newDocs: 1 }],
      totalNew: 1, totalPreserved: 0, eligibleDocs: 1, unfilledSlots: 1, seed: 42,
    },
  });
  render(<LotteryDialog projectId="p1" members={[{ userId: "u1", name: "Ana", role: "pesquisador" }]} />);
  fireEvent.click(screen.getByText("Sortear"));
}

// Aquece também o primeiro clique no Dialog com os controles reais do Radix.
beforeAll(async () => {
  openLottery();
  await screen.findByText(/1 documentos elegíveis/);
  cleanup();
  vi.clearAllMocks();
}, 30_000);

it("abre com os modos padrão e mostra a prévia sem efetivar o sorteio", async () => {
  openLottery();
  for (const name of ["Documentos elegíveis", "Atribuições pendentes", "Distribuição", "Participantes"]) {
    expect(screen.getByText(name)).toBeTruthy();
  }
  for (const name of ["Acrescentar ao existente", "Equilibrar só esta rodada"]) {
    expect(screen.getByLabelText(name).getAttribute("aria-checked")).toBe("true");
  }
  expect(await screen.findByText(/1 documentos elegíveis/)).toBeTruthy();
  fireEvent.click(screen.getByText("Visualizar prévia"));
  expect(await screen.findByText(/1 novas atribuições/)).toBeTruthy();
  expect(screen.getByText("Participante", { selector: "th" })).toBeTruthy();
  expect(screen.queryByText("Prazo")).toBeNull();
  expect(actions.smartRandomize).not.toHaveBeenCalled();
});
