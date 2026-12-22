// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from "vitest";
import { warmUpJsdom, type WarmUpPhase } from "@/test-utils/jsdom-warm-up";

const STUBBED = ["scrollIntoView", "hasPointerCapture", "setPointerCapture", "releasePointerCapture"];

// O que o jsdom traz sozinho muda de versão para versão (a 31.1 passou a ter a
// captura de ponteiro), então a referência é o estado de antes, e não a ausência.
function stubbedApis(): unknown[] {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  return [...STUBBED.map((name) => proto[name]), (globalThis as Record<string, unknown>).ResizeObserver];
}

let before: unknown[] = [];
let ran: WarmUpPhase[] = [];
beforeAll(async () => {
  before = stubbedApis();
  ran = await warmUpJsdom({ select: true });
}, 30_000);

// warmUpJsdom instala stubs de Radix só enquanto roda; se algum sobrevivesse,
// um arquivo que renderiza Radix sem declarar os stubs passaria por acaso.
describe("aquecimento de arquivo jsdom", () => {
  it("percorre o Dialog e o Select", () => {
    expect(ran).toEqual(["dialog", "select"]);
  });

  it("não deixa stubs de jsdom instalados", () => {
    // Sem nenhuma API ausente, o aquecimento não instalaria nada e o teste
    // passaria sem provar a remoção.
    expect(before).toContain(undefined);
    stubbedApis().forEach((api, i) => expect(api).toBe(before[i]));
  });

  it("não deixa nada montado nem trava o body", () => {
    expect(document.body.innerHTML).toBe("");
    expect(document.body.getAttribute("style") ?? "").not.toContain("pointer-events");
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
  });
});
