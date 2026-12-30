// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { ConsensusNote } from "../ConsensusNote";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

describe("ConsensusNote", () => {
  it("diz quantas respostas o consenso decidiu e onde elas saem", () => {
    const { container } = render(<ConsensusNote count={2} />);
    expect(container.textContent).toContain("2 respostas decididas por consenso, sem veredito. Não aparecem");
    expect(container.textContent).toContain("origem_gabarito");
  });

  it("sem consenso, nada", () => {
    expect(render(<ConsensusNote count={0} />).container.textContent).toBe("");
  });
});
