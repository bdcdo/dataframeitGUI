import { cn } from "@/lib/utils";

/**
 * O aviso de que a lista ainda se completa (`useProgressiveCount`), na altura dos
 * itens que faltam. Acompanha a rolagem: quem desce depressa cai no espaço
 * reservado, e sem o aviso ali veria só uma página em branco.
 */
export function ListFillNotice({ height, className }: { height: number; className?: string }) {
  return (
    // Fora da ancoragem de rolagem: o espaço encolhe enquanto a lista cresce, e
    // ancorar nele arrastaria a página.
    <div className={cn("[overflow-anchor:none]", className)} style={{ height }}>
      <p role="status" className="sticky top-1/2 py-3 text-center text-sm text-muted-foreground">
        Carregando o restante da lista…
      </p>
    </div>
  );
}
