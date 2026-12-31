// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MemberRow } from "../member-list-utils";

const mocks = vi.hoisted(() => ({
  removeMember: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

// O módulo importa cinco actions; declarar só a testada quebraria o import.
vi.mock("@/actions/members", () => ({
  removeMember: mocks.removeMember,
  changeRole: vi.fn(),
  setCanArbitrate: vi.fn(),
  setCanResolve: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));

import { MemberList } from "../MemberList";
import { maskedServerError } from "@/test-utils/masked-server-error";

const targetMember: MemberRow = {
  id: "member-target",
  project_id: "project-1",
  user_id: "user-target",
  role: "pesquisador",
  can_arbitrate: false,
  can_resolve: false,
  accessState: "ready",
  profiles: {
    id: "user-target",
    email: "ana@example.com",
    first_name: "Ana",
    last_name: "Silva",
    created_at: "2026-01-01T00:00:00Z",
    activated_at: "2026-01-02T00:00:00Z",
  },
};

function renderList({
  member = targetMember,
  currentUserId = "coordinator-user",
}: { member?: MemberRow; currentUserId?: string } = {}) {
  return render(
    <MemberList
      projectId="project-1"
      members={[member]}
      currentUserId={currentUserId}
    />,
  );
}

// O gatilho e o botão de confirmação compartilham o rótulo "Remover"; dentro do
// diálogo a busca é escopada para não casar com o gatilho que segue montado.
// A busca espera, em vez de consultar uma vez: enquanto a remoção pende, o mesmo
// botão se chama "Removendo…", e o toast de erro é disparado de dentro da
// transição, antes do render que devolve `isPending` a false. Logo depois do
// `waitFor` do toast o botão ainda pode estar como "Removendo…"; sem carga o
// React comita antes da consulta, mas com a CPU disputada o render atrasa e um
// `getByRole` síncrono falha.
async function findConfirmButton() {
  const dialog = await screen.findByRole("alertdialog");
  return within(dialog).findByRole("button", { name: "Remover" });
}

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` zera as chamadas, mas não a fila de `mockResolvedValueOnce`.
  // Sem o reset, um teste que falha antes de consumir a fila deixa a resposta
  // seguinte para o próximo teste, e uma falha vira duas.
  mocks.removeMember.mockReset();
  mocks.removeMember.mockResolvedValue({});
});

describe("MemberList — confirmação de remoção (#177)", () => {
  it("abre um alertdialog identificado e não chama a action no clique inicial", async () => {
    const user = userEvent.setup();
    renderList();

    await user.click(screen.getByRole("button", { name: "Remover" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    expect(dialog.getAttribute("aria-describedby")).toBeTruthy();
    expect(dialog.textContent).toContain("Ana");
    expect(dialog.textContent).toContain("ana@example.com");
    // Achado 17: a tarefa em andamento também é liberada, e os votos ficam.
    expect(dialog.textContent).toMatch(/mesmo as já começadas, são liberadas.*votos já dados\s+ficam/);
    expect(screen.getByRole("button", { name: "Cancelar" })).toBe(
      document.activeElement,
    );
    expect(mocks.removeMember).not.toHaveBeenCalled();
  });

  it("cancela sem remover o membro", async () => {
    const user = userEvent.setup();
    renderList();

    await user.click(screen.getByRole("button", { name: "Remover" }));
    await user.click(await screen.findByRole("button", { name: "Cancelar" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.removeMember).not.toHaveBeenCalled();
  });

  it("confirma uma única vez com o membro e sinaliza o progresso", async () => {
    let finishRemoval: ((value: object) => void) | undefined;
    mocks.removeMember.mockReturnValue(
      new Promise<object>((resolve) => {
        finishRemoval = resolve;
      }),
    );
    const user = userEvent.setup();
    renderList();

    await user.click(screen.getByRole("button", { name: "Remover" }));
    await user.click(await findConfirmButton());

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Removendo…" }).hasAttribute("disabled"),
      ).toBe(true),
    );
    expect(mocks.removeMember).toHaveBeenCalledTimes(1);
    expect(mocks.removeMember).toHaveBeenCalledWith("member-target");

    finishRemoval?.({ retried: { assigned: 1, stillNoPool: 0 } });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Membro removido. 1 caso(s) realocado(s).");
  });

  it("mantém o diálogo aberto após erro e permite tentar novamente", async () => {
    mocks.removeMember
      .mockResolvedValueOnce({ error: "Falha ao remover" })
      .mockResolvedValueOnce({});
    const user = userEvent.setup();
    renderList();

    await user.click(screen.getByRole("button", { name: "Remover" }));
    await user.click(await findConfirmButton());

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Falha ao remover"),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    const retryButton = await findConfirmButton();
    expect(retryButton.hasAttribute("disabled")).toBe(false);
    await user.click(retryButton);

    await waitFor(() => expect(mocks.removeMember).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
  });

  it("mantém o diálogo aberto quando a action rejeita e permite tentar novamente", async () => {
    mocks.removeMember
      .mockRejectedValueOnce(maskedServerError())
      .mockResolvedValueOnce({});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    renderList();

    await user.click(screen.getByRole("button", { name: "Remover" }));
    await user.click(await findConfirmButton());

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Não foi possível remover o membro. Tente novamente. — código 1bkm1w6",
      ),
    );
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    const retryButton = await findConfirmButton();
    expect(retryButton.hasAttribute("disabled")).toBe(false);
    await user.click(retryButton);

    await waitFor(() => expect(mocks.removeMember).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it("não oferece remoção para a própria conta", () => {
    renderList({ currentUserId: targetMember.user_id });

    expect(screen.queryByRole("button", { name: "Remover" })).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("nomeia o membro sem perfil pelo fallback, sem quebrar a descrição", async () => {
    const user = userEvent.setup();
    renderList({ member: { ...targetMember, profiles: null } });

    await user.click(screen.getByRole("button", { name: "Remover" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Sem perfil");
  });
});
