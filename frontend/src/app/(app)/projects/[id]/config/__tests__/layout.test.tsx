import { expect, it, vi } from "vitest";
import ConfigLayout from "../layout";

const access = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/page-auth", () => ({ requireProjectPageAccess: access }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw new Error(path); },
}));

const props = { params: Promise.resolve({ id: "p1" }), children: "Configurações" };

it("redireciona o pesquisador que acessa uma URL de configuração diretamente", async () => {
  access.mockResolvedValue({ id: "p1", access: { isCoordinator: false } });
  await expect(ConfigLayout(props)).rejects.toThrow("/projects/p1/analyze/code");
});

it("permite o acesso do coordenador", async () => {
  access.mockResolvedValue({ id: "p1", access: { isCoordinator: true } });
  await expect(ConfigLayout(props)).resolves.toBeDefined();
});
