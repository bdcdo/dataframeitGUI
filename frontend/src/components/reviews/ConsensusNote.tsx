import { plural } from "@/lib/utils";

/** O que o arquivo exportado dá por decidido e esta tela, que só lista vereditos, não mostra. */
export function ConsensusNote({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <p className="text-sm text-muted-foreground">
      <span className="font-medium text-foreground">
        {plural(count, "resposta decidida", "respostas decididas")} por consenso
      </span>
      , sem veredito. Não {count === 1 ? "aparece" : "aparecem"} na lista desta tela, mas{" "}
      {count === 1 ? "sai" : "saem"} no Gabarito do arquivo exportado, com a marca “consenso” na
      coluna “origem_gabarito”.
    </p>
  );
}
