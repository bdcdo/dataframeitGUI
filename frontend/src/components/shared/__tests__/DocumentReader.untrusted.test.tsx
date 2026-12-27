// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { DocumentReader } from "../DocumentReader";

// O texto do documento vem de fora. Aqui o Markdown é o de verdade, sem o dublê
// de `next/dynamic` do outro arquivo de teste.
beforeAll(async () => {
  await warmUpJsdom();
  await import("react-markdown");
}, 30_000);
afterEach(cleanup);

it("HTML e endereço de script no documento não viram elemento nem link", async () => {
  const { container } = render(
    <DocumentReader
      pdfUrl={null}
      text={[
        "**formatado**",
        '<script>window.x = 1</script><img src="x" onerror="alert(1)"><iframe src="https://example.test"></iframe>',
        "[um](javascript:alert(1)) [dois](JaVaScRiPt:alert(1)) [três](data:text/html,<script>1</script>) <javascript:alert(1)>",
        "![quatro](javascript:alert(1))",
        "[bom](https://example.test/a)",
      ].join("\n\n")}
    />,
  );
  expect((await screen.findByText("formatado")).tagName).toBe("STRONG");
  expect(container.querySelector("script, iframe, [onerror]")).toBeNull();
  const urls = [...container.querySelectorAll("a, img")].map(
    (element) => element.getAttribute("href") ?? element.getAttribute("src") ?? "",
  );
  expect(urls).toContain("https://example.test/a");
  expect(urls.filter((url) => /^(javascript|data):/i.test(url))).toEqual([]);
});
