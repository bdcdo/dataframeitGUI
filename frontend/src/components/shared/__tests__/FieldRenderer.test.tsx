// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { FieldRenderer } from "@/components/shared/FieldRenderer";
import type { PydanticField } from "@/lib/types";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

const dateField: PydanticField = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "data_evento",
  type: "date",
  options: null,
  description: "Data do evento",
};

function lastOnChangeCall(onChange: ReturnType<typeof vi.fn>): unknown {
  const calls = onChange.mock.calls;
  return calls[calls.length - 1]?.[0];
}

describe("FieldRenderer (date) — race condition regression", () => {
  it("preserves both digits when typing '12' in the day field (PR #92)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <FieldRenderer field={dateField} value="" onChange={onChange} />,
    );

    const dayInput = screen.getByLabelText("Dia") as HTMLInputElement;
    const monthInput = screen.getByLabelText("Mês") as HTMLInputElement;

    // Simulate the controlled-input loop: each onChange call updates the value prop.
    onChange.mockImplementation((v: string) => {
      rerender(<FieldRenderer field={dateField} value={v} onChange={onChange} />);
    });

    await user.click(dayInput);
    await user.keyboard("12");

    // The bug produced "01" because handleBlur padded stale parts before
    // setParts({day: "12"}) committed. After the fix, the day must be "12".
    expect(dayInput.value).toBe("12");
    expect(lastOnChangeCall(onChange)).toBe("12/XX/XXXX");
    expect(document.activeElement).toBe(monthInput);
  });

  it("auto-pads single-digit day on blur (PR #90)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <FieldRenderer field={dateField} value="" onChange={onChange} />,
    );

    const dayInput = screen.getByLabelText("Dia") as HTMLInputElement;

    onChange.mockImplementation((v: string) => {
      rerender(<FieldRenderer field={dateField} value={v} onChange={onChange} />);
    });

    await user.click(dayInput);
    await user.keyboard("5");
    await user.tab();

    expect(dayInput.value).toBe("05");
    expect(lastOnChangeCall(onChange)).toBe("05/XX/XXXX");
  });

  it("selects pre-filled content on focus so typing overwrites (PR #91)", () => {
    const onChange = vi.fn();

    render(
      <FieldRenderer
        field={dateField}
        value="05/XX/XXXX"
        onChange={onChange}
      />,
    );

    const dayInput = screen.getByLabelText("Dia") as HTMLInputElement;
    expect(dayInput.value).toBe("05");

    // Focusing must trigger the onFocus={select()} handler so the next
    // keystroke replaces "05" instead of appending. We assert the selection
    // directly instead of relying on userEvent's keystroke-vs-selection
    // semantics in jsdom, which are not faithful to real browsers.
    dayInput.focus();
    expect(dayInput.selectionStart).toBe(0);
    expect(dayInput.selectionEnd).toBe(2);
  });
});

// Campo que era `text` simples, ganhou subcampos depois, e cujas respostas
// antigas continuam gravadas como string. 182 casos medidos em produção
// (#607). A régua de completude anistia esse valor de propósito
// (`coding-completeness.ts`, fronteira do #606), então a pergunta aparece com
// ✓ — e o renderizador precisa concordar com esse ✓ em vez de exibir vazio.
const LEGACY_TEXT = "18 anos e 6 meses";

const grupo: PydanticField = {
  id: "00000000-0000-4000-8000-000000000002",
  name: "q7_idade_paciente",
  type: "text",
  options: null,
  description: "Idade do paciente",
  subfields: [
    { key: "anos", label: "Anos" },
    { key: "meses", label: "Meses" },
  ],
  subfield_rule: "at_least_one",
};

describe("FieldRenderer (grupo de subcampos) — valor legado em texto (#607)", () => {
  it("exibe na tela o valor coletado antes de o campo virar grupo", () => {
    render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={vi.fn()} />,
    );

    expect(screen.getByText(LEGACY_TEXT)).toBeTruthy();
  });

  // Asserção deliberadamente agnóstica ao mecanismo: não exige que o input
  // seja `readOnly`, só que nenhum valor emitido pela digitação tenha perdido
  // o texto legado. Amarrar o teste ao mecanismo o tornaria vácuo no dia em
  // que a via de escrita mudasse.
  it("digitar em um subcampo não descarta o valor legado", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={onChange} />,
    );

    await user.type(screen.getByRole("textbox", { name: /Meses/ }) as HTMLInputElement, "6");

    const perdeuOLegado = onChange.mock.calls.some(
      ([emitido]) => !JSON.stringify(emitido ?? null).includes(LEGACY_TEXT),
    );
    expect(perdeuOLegado).toBe(false);
    // Sem esta linha o caso passaria com ZERO chamadas — `[].some()` é `false`,
    // e "nenhuma emissão ruim" não distingue "nada se perdeu" de "nada
    // aconteceu". A sobrevivência é afirmada, não inferida da ausência.
    expect(screen.getByText(LEGACY_TEXT)).toBeTruthy();
  });

  it("mantém os subcampos inertes enquanto o valor for legado", () => {
    render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={vi.fn()} />,
    );

    const meses = screen.getByRole("textbox", { name: /Meses/ }) as HTMLInputElement;
    expect(meses.readOnly).toBe(true);
  });

  it("só converte por clique, e o destino é o subcampo escolhido", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={onChange} />,
    );

    await user.click(screen.getByRole("button", { name: /Mover para Anos/i }));

    expect(lastOnChangeCall(onChange)).toEqual({ anos: LEGACY_TEXT });
  });

  // O mesmo botão que antes trocava o texto legado pela sentinela em um clique
  // silencioso. Dentro do aviso, ele fica sob o mesmo enquadramento de ato
  // consciente que os botões de destino.
  it("põe o botão 'Não informada' dentro do aviso, junto das outras substituições", () => {
    render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={vi.fn()} />,
    );

    const aviso = screen.getByRole("note");
    const naoInformada = screen.getByRole("button", { name: "Não informada" });
    expect(aviso.contains(naoInformada)).toBe(true);
  });

  // A substituição pela sentinela é o único caminho irreversível que sobrou:
  // "Mover para" deixa o texto num input à vista, este apaga a resposta.
  // `pointerEventsCheck: 0` porque o overlay do Radix confunde o userEvent.
  describe("substituir pela sentinela exige confirmação", () => {
    const abrirConfirmacao = async () => {
      const user = userEvent.setup({ pointerEventsCheck: 0 });
      const onChange = vi.fn();
      render(
        <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={onChange} />,
      );
      await user.click(screen.getByRole("button", { name: "Não informada" }));
      return { user, onChange };
    };

    // Enquanto o diálogo está em cena o Radix marca o resto da página como
    // `aria-hidden`, então o aviso sai da árvore de acessibilidade e não dá
    // para consultá-lo por papel aqui — a sobrevivência do texto é afirmada no
    // caso do Cancelar, com o diálogo já fechado. O que este caso sustenta é o
    // essencial: o clique abriu uma pergunta em vez de gravar.
    it("o clique no botão não descarta o texto sozinho", async () => {
      const { onChange } = await abrirConfirmacao();

      expect(onChange).not.toHaveBeenCalled();
      expect(await screen.findByRole("alertdialog")).toBeTruthy();
    });

    it("a confirmação cita o texto que será perdido", async () => {
      await abrirConfirmacao();

      const dialogo = await screen.findByRole("alertdialog");
      expect(dialogo.textContent).toContain(LEGACY_TEXT);
    });

    it("só depois de confirmar a sentinela é gravada", async () => {
      const { user, onChange } = await abrirConfirmacao();

      await user.click(await screen.findByRole("button", { name: "Descartar" }));

      expect(lastOnChangeCall(onChange)).toBe("Não informada");
    });

    it("cancelar preserva a resposta anterior", async () => {
      const { user, onChange } = await abrirConfirmacao();

      await user.click(await screen.findByRole("button", { name: "Cancelar" }));

      expect(onChange).not.toHaveBeenCalled();
      expect(
        within(screen.getByRole("note")).getByText(LEGACY_TEXT),
      ).toBeTruthy();
    });
  });

  it("depois de mover, o subcampo seguinte se soma ao que já foi movido", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <FieldRenderer field={grupo} value={LEGACY_TEXT} onChange={onChange} />,
    );
    onChange.mockImplementation((v: unknown) => {
      rerender(<FieldRenderer field={grupo} value={v} onChange={onChange} />);
    });

    await user.click(screen.getByRole("button", { name: /Mover para Anos/i }));
    await user.type(screen.getByRole("textbox", { name: /Meses/ }), "6");

    expect(lastOnChangeCall(onChange)).toEqual({
      anos: LEGACY_TEXT,
      meses: "6",
    });
  });

  it("anuncia a pendência antes do clique quando a regra é 'all'", () => {
    const grupoAll: PydanticField = {
      ...grupo,
      subfield_rule: "all",
      subfields: [
        { key: "anos", label: "Anos", required: true },
        { key: "meses", label: "Meses", required: true },
      ],
    };

    render(
      <FieldRenderer field={grupoAll} value={LEGACY_TEXT} onChange={vi.fn()} />,
    );

    expect(screen.getByRole("note").textContent).toContain("Meses");
  });
});

// O aviso é para quem tem valor legado. Aparecer para os demais viraria ruído
// permanente na tela de codificação — e o guard do ramo de subcampos precisa
// continuar sendo o primeiro a decidir, senão um campo sem subcampos deixa de
// cair no textarea que hoje exibe o texto corretamente.
describe("FieldRenderer (grupo de subcampos) — quem não vê o aviso (#607)", () => {
  it("registro genuíno renderiza normalmente, sem aviso", () => {
    render(
      <FieldRenderer field={grupo} value={{ anos: "18" }} onChange={vi.fn()} />,
    );

    expect(screen.queryByRole("note")).toBeNull();
    const anos = screen.getByRole("textbox", { name: /Anos/ }) as HTMLInputElement;
    expect(anos.value).toBe("18");
    expect(anos.readOnly).toBe(false);
  });

  it("a sentinela continua sendo a sentinela, não um valor legado", () => {
    render(
      <FieldRenderer field={grupo} value="Não informada" onChange={vi.fn()} />,
    );

    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByRole("textbox", { name: /Anos/ })).toBeNull();
  });

  it("campo sem subcampos exibe a string no textarea, como sempre", () => {
    const semSubcampos: PydanticField = {
      id: "00000000-0000-4000-8000-000000000003",
      name: "q7",
      type: "text",
      options: null,
      description: "Idade",
    };

    render(
      <FieldRenderer
        field={semSubcampos}
        value={LEGACY_TEXT}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("note")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      LEGACY_TEXT,
    );
  });

  // Valor fora da forma do grupo e sem texto a mostrar: a régua o anistia, mas
  // não há evidência para exibir verbatim. Comportamento de hoje preservado.
  it("valor sem texto legível não fabrica aviso", () => {
    render(<FieldRenderer field={grupo} value={42} onChange={vi.fn()} />);

    expect(screen.queryByRole("note")).toBeNull();
    const anos = screen.getByRole("textbox", { name: /Anos/ }) as HTMLInputElement;
    expect(anos.value).toBe("");
    expect(anos.readOnly).toBe(false);
  });
});

// O valor que a tela mandou por último, com o campo controlado como no formulário.
function Controlled({ field, initial }: { field: PydanticField; initial: unknown }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <FieldRenderer field={field} value={value} onChange={setValue} />
      <output>{JSON.stringify(value)}</output>
    </>
  );
}

const value = () => JSON.parse(document.querySelector("output")!.textContent!);

describe("FieldRenderer (date) — o valor é sempre o que está na tela", () => {
  it("trocar o dia por 32 não mantém a data anterior, e o campo diz o que há de errado", async () => {
    render(<Controlled field={dateField} initial="12/03/2024" />);
    const day = screen.getByLabelText("Dia");
    await userEvent.clear(day);
    await userEvent.type(day, "32");
    expect(value()).toBe("32/03/2024");
    expect(day.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(day.getAttribute("aria-describedby")!)!.textContent).toContain("Dia inválido");
  });

  it("29/02 fora de ano bissexto é apontado", async () => {
    render(<Controlled field={dateField} initial="29/02/2024" />);
    expect(screen.getByLabelText("Dia").getAttribute("aria-invalid")).toBe("false");
    const year = screen.getByLabelText("Ano");
    await userEvent.clear(year);
    await userEvent.type(year, "2023");
    expect(value()).toBe("29/02/2023");
    expect(screen.getByText(/fevereiro de 2023 só vai até o dia 28/)).toBeTruthy();
  });

  it("ano pela metade só é apontado ao sair do campo", async () => {
    render(<Controlled field={dateField} initial="" />);
    const year = screen.getByLabelText("Ano");
    await userEvent.type(year, "20");
    expect(year.getAttribute("aria-invalid")).toBe("false");
    await userEvent.click(document.body);
    expect(year.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/quatro dígitos/)).toBeTruthy();
  });

  it("data parcial aparece por extenso", () => {
    render(<Controlled field={dateField} initial="XX/03/2024" />);
    expect(screen.getByText("Data parcial: março de 2024, sem dia.")).toBeTruthy();
  });
});

describe("FieldRenderer — desfazer a troca traz o texto de volta", () => {
  const base = { id: "x", name: "q", description: "Pergunta" };

  it("'Outro' da escolha única", async () => {
    const field = { ...base, type: "single", options: ["a"], allow_other: true } as PydanticField;
    render(<Controlled field={field} initial="Outro: texto" />);
    await userEvent.click(screen.getByLabelText("a"));
    expect(value()).toBe("a");
    await userEvent.click(screen.getByLabelText("Outro:"));
    expect(value()).toBe("Outro: texto");
  });

  it("'Outro' da múltipla escolha", async () => {
    const field = { ...base, type: "multi", options: ["a"], allow_other: true } as PydanticField;
    render(<Controlled field={field} initial={["a", "Outro: texto"]} />);
    await userEvent.click(screen.getByLabelText("Outro:"));
    expect(value()).toEqual(["a"]);
    await userEvent.click(screen.getByLabelText("Outro:"));
    expect(value()).toEqual(["a", "Outro: texto"]);
  });

  it.each<[string, Partial<PydanticField>, unknown, string]>([
    ["data", { type: "date", options: null }, "12/03/2024", "Não informada"],
    ["subcampos", { type: "text", options: null, subfields: [{ key: "k", label: "K" }] }, { k: "x" }, "Não informada"],
    ["resposta pronta", { type: "text", options: ["Não se aplica"] }, "texto", "Não se aplica"],
  ])("%s", async (_name, extra, initial, button) => {
    render(<Controlled field={{ ...base, ...extra } as PydanticField} initial={initial} />);
    await userEvent.click(screen.getByRole("button", { name: button }));
    expect(value()).toBe(button);
    await userEvent.click(screen.getByRole("button", { name: button }));
    expect(value()).toEqual(initial);
  });
});
