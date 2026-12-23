// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

vi.mock("next/dynamic", () => ({
  default: () => ({ children }: { children: string }) => <div data-testid="text">{children}</div>,
}));

// A preferência vive no módulo: cada teste começa como uma página recém-aberta.
async function openPage() {
  vi.resetModules();
  return (await import("../DocumentReader")).DocumentReader;
}

const pdfUrl = "/api/projects/p/documents/d/pdf";
const isShown = (element: HTMLElement) => element.closest("[hidden], [data-state=inactive]") === null;
const pdf = () => screen.getByTitle("PDF do documento");

beforeAll(async () => {
  await warmUpJsdom();
  await import("../DocumentReader");
}, 30_000);
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("documento só de texto não oferece escolha", async () => {
  const DocumentReader = await openPage();
  render(<DocumentReader text="corpo" pdfUrl={null} />);
  expect(screen.getByTestId("text").textContent).toBe("corpo");
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByTitle("PDF do documento")).toBeNull();
});

it("abre no PDF, troca para o texto e lembra a escolha na próxima visita", async () => {
  const user = userEvent.setup();
  let DocumentReader = await openPage();
  const { unmount } = render(<DocumentReader text="corpo" pdfUrl={pdfUrl} />);
  expect(pdf().getAttribute("src")).toBe(pdfUrl);
  expect(isShown(pdf())).toBe(true);
  expect(screen.queryByTestId("text")).toBeNull();

  await user.click(screen.getByRole("tab", { name: "Texto" }));
  expect(screen.getByTestId("text").textContent).toBe("corpo");
  // Continua montado, para voltar na mesma página.
  expect(isShown(pdf())).toBe(false);
  unmount();

  DocumentReader = await openPage();
  render(<DocumentReader text="outro" pdfUrl={pdfUrl} />);
  expect(screen.getByTestId("text").textContent).toBe("outro");
});

it("a escolha funciona pelo teclado", async () => {
  const user = userEvent.setup();
  const DocumentReader = await openPage();
  render(<DocumentReader text="corpo" pdfUrl={pdfUrl} />);
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "PDF" }));
  await user.keyboard("{ArrowRight}");
  expect(screen.getByTestId("text").textContent).toBe("corpo");
});

it("PDF sem texto mostra o PDF mesmo para quem prefere texto, e diz por quê", async () => {
  localStorage.setItem("document-view", "text");
  const DocumentReader = await openPage();
  render(<DocumentReader text="" pdfUrl={pdfUrl} />);
  expect(isShown(pdf())).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("tab", { name: "Texto" }).disabled).toBe(true);
  expect(screen.getByText("Este PDF não tem texto extraído.")).toBeTruthy();
});
