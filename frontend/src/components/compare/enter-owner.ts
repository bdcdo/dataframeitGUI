/** Marca o botão que fica com o próprio Enter, em vez de confirmar o veredito. */
export const OWN_ENTER = { "data-own-enter": true };

/**
 * Se o Enter é do elemento em foco, e não do atalho que confirma. Só os botões
 * marcados e o que vive num diálogo ou numa lista de opções: depois de clicar num card, numa bolinha ou
 * num documento o foco fica ali, e o Enter seguinte tem de confirmar.
 */
export function ownsEnter(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      "[data-own-enter], [role=dialog], [role=alertdialog], [role=combobox], [role=listbox]",
    ) !== null
  );
}
