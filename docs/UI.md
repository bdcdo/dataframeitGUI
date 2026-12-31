# Decisões de UI

Este arquivo registra **decisões de interface e os motivos delas** — o que foi escolhido deliberadamente e por quê, incluindo alternativas que já foram tentadas e abandonadas. É o tipo de informação que não se recupera lendo o código: quem abre `QuestionsPanel.tsx` vê *o que* a tela faz, nunca *por que* ela deixou de fazer outra coisa.

O que este arquivo **não** é: não descreve telas, não cataloga componentes, não fixa medidas em pixels e não enumera atalhos. Regra de manutenção, em uma frase: **se uma afirmação pode ser conferida abrindo um componente, ela não pertence aqui**. Descrição de tela envelhece a cada PR e não há gate automático que detecte prosa divergindo de implementação — foi assim que os antigos `UI_SPEC.md`, `COMPONENTS.md` e `ARCHITECTURE.md` chegaram a descrever uma interface que não existia mais, e por isso foram aposentados (ver [#611](https://github.com/bdcdo/dataframeitGUI/issues/611)).

Princípios gerais de interface (alvo desktop/mouse sem mínimo de toque de 44px, densidade de informação sobre espaçamento, brand color teal, shadcn/ui como única biblioteca de componentes) vivem no `CLAUDE.md` e não são repetidos aqui.

## Codificação é uma lista vertical de todos os campos

A tela de codificação apresenta todas as perguntas de uma vez, em lista rolável ao lado do texto do documento. O modelo focado — uma pergunta por vez, com banner na parte inferior e navegação por setas — existiu até `ec0f63fb` (16/03/2026) e foi abandonado deliberadamente.

O motivo é a natureza do material: a ordem em que as informações aparecem varia de documento para documento, então quem codifica precisa pular entre perguntas conforme encontra cada trecho, e não avançar numa sequência fixa. Há feedback de pesquisadores contra o modo focado. A decisão foi reafirmada em 27/07/2026, durante a investigação que originou a [#611](https://github.com/bdcdo/dataframeitGUI/issues/611) — onde a documentação desatualizada quase levou a "consertar" a tela de volta ao modelo abandonado.

Não reabrir sem novo levantamento com os pesquisadores que usam a plataforma.

## O formulário envia o que está na tela, ou não envia

A data que não existe (dia 32, 31/02, 29/02 fora de ano bissexto) ou está pela metade fica na tela, não conta como resposta e barra o envio, também na pergunta opcional. Antes, o campo guardava a última data válida e era ela que ia para o banco. A data parcial é permitida, porque o documento pode não informar o dia, e a tela a escreve por extenso ("março de 2024, sem dia") para quem deixou uma parte de fora sem querer.

Trocar a opção que abre uma condicional esconde a pergunta, mas não apaga o que foi digitado nela: se a opção volta, o texto volta. O mesmo vale para "Outro", "Não informada" e as respostas prontas. O que está escondido não vai para o rascunho nem para o banco, e se perde no envio.

## Duas abas no mesmo documento: a segunda é avisada, e a pessoa decide

O envio leva a versão da resposta que o formulário abriu, e a gravação o recusa se a gravada já for outra, inclusive quando o formulário abriu sem resposta nenhuma. Antes, a segunda aba apagava a primeira sem avisar. A tela mostra, só nas perguntas que diferem, a resposta de cada lado, e nada muda até a escolha: "Manter as minhas" não envia, só libera o próximo envio, para a pessoa ainda poder copiar algo da outra coluna; "Usar as gravadas" descarta o formulário. Juntar as duas por pergunta ficou de fora: a mesma pessoa sabe qual das suas abas vale, e a mistura faria uma codificação que ninguém conferiu inteira.

O rascunho local retomado parte da resposta que está na tela, que é a comparada na oferta dele. Se ela mudar depois disso, o envio também é recusado.

## O schema só tem o editor visual

A aba Schema não mostra código Pydantic. Até dezembro de 2026 havia um modo "Código", somente leitura desde o PR [#197](https://github.com/bdcdo/dataframeitGUI/pull/197), que exibia um texto gerado dos campos. Ninguém o editava nem o executava: a fonte de verdade é o JSON do schema (`projects.pydantic_fields`), e o modelo do LLM é montado dele. Manter o texto obrigava cada propriedade nova de pergunta a ser emitida em dois formatos.

Aceitar código Python escrito pelo usuário continua fora de questão, por segurança.

## O veredito da Comparação exige confirmação em dois passos

Escolher uma resposta na tela de comparação não grava o veredito: a escolha fica pendente e só é efetivada por uma confirmação explícita. O modelo anterior gravava e avançava no mesmo gesto.

A mudança veio de perda silenciosa observada em produção ([#417](https://github.com/bdcdo/dataframeitGUI/issues/417), [#430](https://github.com/bdcdo/dataframeitGUI/issues/430), corrigida no PR [#434](https://github.com/bdcdo/dataframeitGUI/pull/434)): com gravação implícita, uma navegação que acontecesse antes de a escrita concluir descartava o veredito sem que nada na tela indicasse a falha. O passo de confirmação existe para que o gesto de decidir e o de gravar sejam o mesmo evento, observável pelo usuário.

### Na múltipla escolha, a opção em disputa começa sem valor

A grade vinha preenchida com a maioria, e o Enter gravava tudo de uma vez: num documento com três respostas, o revisor confirmava a contagem sem decidir nada, e o veredito dele valia como arbitragem. Agora só a opção em que todos concordam vem marcada. A opção em disputa tem "Sim" e "Não" sem valor inicial, porque a caixa vazia não distingue "não" de "ainda não decidi". A confirmação só libera quando não falta nenhuma, e a tela lista as que faltam. Quem viu a pergunta e não respondeu conta como quem não marcou, como na regra de divergência.

Como agora são mais cliques, a decisão ainda não confirmada segura a navegação, como o rascunho dos outros tipos: antes, trocar de campo a perdia sem aviso. "Descartar" devolve a grade ao começo.

"Ambíguo" e "Pular", pelas teclas `a` e `s`, passam pela mesma confirmação dos outros tipos: gravavam direto só neste. Os vereditos gravados antes continuam como estão.

## Na Comparação, cada pessoa conta uma vez, com a resposta mais recente

O banco aceita uma resposta vigente da mesma pessoa em cada rodada. Iniciar uma rodada arquiva as da anterior, mas quando sobra mais de uma a Comparação, a auto-revisão e o Gabarito usam só a última enviada. As outras continuam no banco e no arquivo exportado. Antes disso, uma pessoa sozinha divergia dela mesma, ou formava com ela mesma o consenso que devia vir de duas.

A mais recente é a última criada, e corrigir a resposta de uma rodada antiga não a faz voltar a valer. Rascunho não substitui resposta enviada. Restringir tudo à rodada corrente foi descartado, porque tiraria da Comparação quem só tem resposta na anterior.

## Quando duas respostas concordam

Respostas que só diferem em acento, maiúscula ou espaço são a mesma, em todos os tipos de pergunta e também no "Outro" da múltipla escolha. O Gabarito mostra a grafia que está nas opções da pergunta e, fora delas, a que tem acentos, porque a sem acentos costuma ser a digitada às pressas. Resposta apagada e pergunta nunca tocada são as duas em branco e concordam: a diferença entre elas é de como a pessoa chegou ao branco, e a Comparação trata do que ela respondeu.

Pergunta "Apenas humano" é comparada entre os pesquisadores. O LLM não a recebe, então não conta nem como resposta nem como ausência.

## Veredito do coordenador prevalece, e a divergência aparece

Quando mais de um revisor deu veredito na mesma célula, vale o do coordenador e, entre revisores do mesmo papel, a decisão mais recente, inclusive uma rearbitragem ([#489](https://github.com/bdcdo/dataframeitGUI/issues/489)). O papel que conta é o do momento da decisão: promover ou rebaixar alguém depois não muda o Gabarito. Os vereditos anteriores à migration `20261223105000_reviews_decision_stamp.sql` são a exceção, porque o papel não era guardado: usam o que o revisor tinha quando ela foi aplicada.

"Pular" é a exceção à precedência: só vale quando ninguém deu outro veredito na célula, seja quem for que pulou e quando. Quem pula não diz qual é a resposta, e deixar o "Pular" do coordenador prevalecer apagaria do Gabarito a resposta de quem decidiu. O aviso de divergência continua mostrando quem pulou.

O Gabarito e o export mostram o veredito que vale e avisam quando outro revisor decidiu diferente, com autor, papel e data. A alternativa de só aplicar a regra foi descartada: a plataforma existe para expor divergência, e antes dela um veredito podia substituir outro sem que nenhuma tela o dissesse. Vereditos marcados como equivalentes ("=") não contam como divergência. "Ambos corretos", do LLM Insights, é sobre um veredito: se passa a valer outro, a decisão perde a validade e o caso volta à triagem, porque ninguém comparou o novo com o LLM.

## O arquivo exportado diz de onde saiu cada resposta do Gabarito

Dois pesquisadores que concordam já são gabarito no arquivo, sem que ninguém compare, e um pesquisador que concorda com o LLM também. A coluna `source` diz "comparacao" em toda linha de Gabarito e ficou assim de propósito: há scripts que filtram por ela. Quem separa é `origem_gabarito`, no fim da linha, com a origem de cada campo na forma `[campo] consenso | [campo] veredito`: "veredito" (Comparação ou decisão em Erros LLM), "auto-revisão", "consenso", "um pesquisador" (só ele respondeu o campo, e não há com quem concordar) e "LLM" (a opção de preencher com o LLM). A tela Gabarito lista só vereditos e mostra à coordenação o total por consenso, contado pela montagem do próprio arquivo.

O mínimo de codificações de Configurações > Regras vale para entrar na fila e no sorteio de comparação, só no modo que compara pessoas. Dois pesquisadores que concordam bastam para o gabarito com qualquer mínimo; o que um mínimo maior ainda barra é o consenso de um pesquisador só com o LLM. Os controles "Regra de resolução" e "Permitir revisão por pesquisadores" saíram em dezembro de 2026 porque nada os lia. Implementar a maioria mudaria de uma vez o gabarito de todos os projetos, que estavam nela por ser o valor inicial.

## Texto acima do limite do Excel continua em outra coluna

O Excel recusa o XLSX que tem célula acima de 32.767 caracteres: avisa que há um problema no conteúdo e oferece recuperá-lo. Os dois exports em XLSX dividem esse texto em colunas "(continuação 2)", "(continuação 3)" etc., no fim da aba, e a tela diz quantas células foram divididas. A regra está em `lib/export/xlsx-cell-limit.ts`.

Cortar no limite, com aviso, foi descartado porque o texto não teria outra saída: o inteiro teor só vai no XLSX, e o export de vereditos não tem CSV. As colunas novas só existem quando alguma célula passa do limite, e as demais ficam na mesma posição.

## A equivalência "=" é de valor, e desfazê-la não apaga veredito

Marcar respostas como equivalentes grava que, naquele campo e na versão atual da pergunta, os **valores** são a mesma resposta, no projeto inteiro. A equivalência ligava duas respostas até a migration `20261112120000_value_equivalences.sql`. Nesse modelo, uma execução nova do LLM apagava todas as equivalências do projeto, mesmo quando o LLM repetia os valores, e as mesmas fusões tinham de ser refeitas documento a documento. O hash do campo cobre enunciado, opções, tipo e revisão da pergunta, mas não o `help_text`, como nos demais julgamentos presos à versão.

Desfazer uma equivalência **não apaga veredito nenhum**. É uma inversão deliberada da regra do [#545](https://github.com/bdcdo/dataframeitGUI/issues/545) para pares de resposta. Por valor, um clique alcança centenas de documentos (no Zolgensma, uma equivalência sozinha cobria ~313), e o voto num valor continua válido depois que ele se separa do outro. Desfazer só muda o agrupamento daqui em diante, e documento sem veredito que volta a divergir reaparece na fila. A aba "Equivalências", em Revisões, lista as equivalências por campo, mostra onde cada classe funde respostas e permite desfazer.

O gabarito escolhido ao marcar na Comparação é o **rótulo** do grupo. Ele não tem coluna própria: é o veredito de quem marcou, no documento em que marcou, e acompanha esse veredito se a pessoa o mudar. Se o veredito novo é de fora do grupo (por exemplo, porque ela marcou outro grupo na mesma pergunta do mesmo documento), o grupo fica sem rótulo e volta a exportar cada valor como foi dado. No arquivo exportado, sai em todo documento que tem um dos valores, inclusive onde um veredito escolheu outro deles. Antes, só o documento da marcação o trazia, e a mesma categoria aparecia dividida na tabulação.

- Quando dois grupos com rótulos diferentes se juntam, vale a escolha mais recente, que quem juntou fez para o grupo inteiro.
- Desfeita a equivalência, o rótulo dela sai junto, e o mesmo acontece se o documento em que foi marcada for apagado. Cada parte fica com a escolha mais recente que sobrou nela ou, sem nenhuma, com o próprio valor.
- A tela do Gabarito e a coluna `vereditos_divergentes` mostram o veredito como foi dado, sem o rótulo.
- Marcar em Erros LLM ou na auto-revisão não define rótulo, porque ali ninguém escolhe entre os valores. As equivalências anteriores a essa regra (`LABELS_SINCE`, em `lib/export/equivalence-labels.ts`) também não têm, e exportam como antes. Para dar rótulo a uma delas, é preciso desfazê-la e marcar de novo na Comparação.
- A condição de uma pergunta filha se avalia com o valor respondido, não com o rótulo: trocar um pelo outro descartaria respostas que os pesquisadores deram. O custo é que, se as opções equivalentes levam a perguntas filhas diferentes, a linha mostra o rótulo na pergunta mãe e a filha de acordo com a resposta original.

## A arbitragem é um voto só, e a tela não diz quem é o LLM

O árbitro vê as duas respostas e as duas justificativas como A e B e decide uma vez. Até dezembro de 2026 eram duas fases: um voto cego sem as justificativas e, depois da revelação, um veredito final. A segunda fase desfazia a primeira, porque os botões "Humano acertou" e "LLM acertou" identificavam os lados, e das 170 arbitragens só 4 mudaram de voto entre uma fase e outra.

A sugestão de melhoria da pergunta é opcional e igual para os dois votos. Ela era obrigatória quando o LLM ganhava, e exigi-la só de um lado diria ao árbitro quem ele é. Os limites conhecidos são três. O texto das justificativas às vezes entrega a autoria, e a plataforma não o reescreve, só pede ao pesquisador que não cite o LLM. A justificativa que falta é quase sempre a do LLM, porque a do pesquisador é obrigatória; esconder as duas nesse caso tiraria do árbitro o argumento que existe. E a nota de discussão criada a partir da sugestão diz quem respondeu o quê, para quem vai rever a pergunta.

## Autocomparação é exceção por atribuição, não configuração do projeto

Por padrão quem codificou um documento não recebe a comparação dele, e o banco impõe isso. O coordenador pode liberar a exceção numa atribuição específica, na tabela de atribuições, depois de confirmar num diálogo. Os sorteios de comparação, automático e manual, continuam excluindo codificadores.

A alternativa descartada foi uma opção do projeto em Configurações > Regras que deixasse os sorteios usarem o codificador quando não houvesse revisor neutro. A exceção por atribuição venceu porque o caso de uso é pontual (pesquisador comparando a própria codificação com a do LLM muito tempo depois, ou equipe pequena demais), porque cada liberação fica registrada com quem a deu e quando, e porque não muda o comportamento dos sorteios. Os vereditos de autocomparação contam no gabarito e nas métricas como os demais. O export apenas os marca na coluna `autocomparacao`.

## Mudar o formulário não tira documento da Comparação

Salvar o formulário nunca esvazia a fila. O que envelhece é a resposta à pergunta que mudou, e ela continua na comparação com a marca "respondida antes da mudança da pergunta". Só publicar uma versão MAJOR, gesto explícito do coordenador, tira da fila as respostas anteriores, e o diálogo de publicação diz isso.

Até dezembro de 2026, num projeto 0.x, a fila só contava respostas da MINOR corrente, e todo save que mexe em opção sobe a MINOR. A regra veio da [#247](https://github.com/bdcdo/dataframeitGUI/issues/247), para não misturar versões. No projeto do pembrolizumabe, acrescentar uma opção a duas perguntas tirou da fila as 200 respostas do LLM e, com elas, as 199 comparações atribuídas, e a tela só dizia que nada atendia aos filtros. O custo da regra atual é conhecido: opção que não existia quando o LLM respondeu aparece como divergência, e a marca é o que permite ao revisor distinguir isso de erro.

Pelo mesmo motivo, documento atribuído que não está na fila é contado na tela com a razão, e salvar uma pergunta alterada avisa antes quantas respostas, vereditos e comparações ela alcança.

## Pergunta alterada volta a ficar em aberto só ela

Salvar uma pergunta alterada pede nova resposta a quem já codificou, só naquela pergunta. O documento volta à fila da pessoa com a resposta anterior à vista, e as outras respostas ficam a um clique, sem refazer o formulário ([#1128](https://github.com/bdcdo/dataframeitGUI/issues/1128)). Pedir é o padrão porque a resposta dada a outra versão da pergunta não prova nada sobre a atual. A coordenação pode desmarcar no aviso do save, para a correção de texto que não muda o que se pergunta, e o histórico do schema registra a escolha.

Manter a resposta exige um gesto por pergunta: "Confirmar resposta". Reenviar o formulário com o mesmo valor não conta como revisar ([#529](https://github.com/bdcdo/dataframeitGUI/issues/529)), senão um envio feito por outro motivo daria por revista uma pergunta que a pessoa nem notou. Trocar a resposta dispensa a confirmação.

Na Comparação, a pergunta reaberta sai da fila até que todos os codificadores a tenham respondido de novo, porque o voto cairia sobre respostas que vão mudar. As outras perguntas do documento seguem na fila, e o documento que só tem perguntas nessa espera é contado com o motivo.

Mudança anterior a essa regra não reabre sozinha. Em Schema, "Perguntas alteradas" lista o que mudou depois de respondido. Só vem marcado o que já foi pedido, porque a equipe já conviveu com as outras respostas, e desmarcar retira o pedido. O pedido alcança o documento atribuído: codificação feita pelo Explorar não tem tarefa a reabrir, e a resposta segue marcada como anterior à mudança.

## Documento em que todos concordam não vira comparação

O sorteio de comparação deixa de fora o documento sem o que comparar (as respostas concordam, ou faltam duas na versão atual) e diz na prévia quantos ficaram. Na tabela de atribuições, o clique que promoveria a codificação pendente a comparação a remove, com aviso. Se a divergência acaba depois, por um envio ou uma equivalência, a tarefa aberta conclui sozinha, desde que ninguém ainda esteja codificando o documento: a resposta que falta pode divergir. A que concluiu assim, sem voto, reabre se um envio trouxer divergência, porque ninguém chegou a decidir nada. A que concluiu com voto não reabre com resposta nova, salvo a resposta a uma pergunta alterada que a coordenação pediu de novo.

Até dezembro de 2026 o sorteio só contava respostas. Num projeto de uma pergunta só, 100 das 144 comparações nasceram sem nada a resolver: o documento não entra na fila, o voto que a fecharia nunca chega, e o progresso mostrava trabalho que não existia. A alternativa descartada foi criar a tarefa já concluída, que registraria como conferido um documento que ninguém abriu.

## A plataforma não dispara o LLM

A aba "Configurar LLM" guarda o prompt complementar e o modelo do projeto, mas não tem botão de executar, e os botões "Rodar LLM" da Codificação e da Comparação saíram. A execução roda fora da plataforma, pelo CLI local do backend, que lê a mesma configuração e publica as respostas pelas mesmas RPCs. As telas que leem respostas do LLM (Comparação, Auto-revisão, Gabarito, LLM Insights, Execuções e Respostas) não mudaram.

O motivo é reduzir o que se mantém: só o coordenador principal roda LLM, e a API FastAPI no Fly existia para servir esse disparo, com autenticação, limite de taxa, keepalive de Machine e polling de progresso. Com ela saíram o cartão de progresso ao vivo e a prévia do prompt final. A prévia não foi portada para TypeScript porque seria uma segunda cópia da montagem do prompt do runner, sujeita a divergir; o CLI mostra o prompt montado. O desenvolvimento ligado a LLM pode trazer o disparo de volta depois, sem a camada HTTP atual.

## O documento com PDF pode ser lido em PDF ou em texto

Quem lê escolhe entre o PDF original e o texto extraído, em toda tela que mostra o documento. Começa no PDF, que tem paginação, tabelas e carimbos, e a última escolha fica lembrada no navegador. O LLM lê sempre o texto (#1100).

O PDF abre no visualizador do próprio navegador, e não numa biblioteca: ele já traz busca, zoom, impressão e leitor de tela. O preço é que, com o foco dentro do PDF, os atalhos de teclado da tela não respondem até a pessoa clicar fora dele.

Documento só de texto não mostra a escolha. PDF sem texto extraído (digitalização) mostra "Texto" desativado e diz por quê.

## Lista longa se completa sozinha

Os erros do LLM e a tabela de atribuições abrem com os primeiros itens e acrescentam os outros em seguida, sem rolagem nem clique, com um aviso enquanto faltam. Com CPU 4x mais lenta, desenhar tudo de uma vez deixava a tela mais de três segundos sem aceitar clique. Busca, filtros, totais e contadores usam sempre a lista inteira.

Foram descartadas as alternativas que nunca põem a lista inteira na página: paginação, "carregar mais" e desenhar só o que está na área visível. Com elas, o Ctrl+F do navegador e o leitor de tela não achariam o que está fora da tela. `content-visibility: auto` foi o maior ganho medido, mas o Chrome também tira da árvore de acessibilidade os cards fora da tela.

## Onde procurar o que este arquivo não descreve

- **Mapeamento entre tipo de campo e controle de formulário** (incluindo campos de data, grupos de subcampos e a opção "Outro"): `frontend/src/components/shared/FieldRenderer.tsx` — é a fonte única, e reproduzi-lo em prosa apenas criaria uma cópia para divergir.
- **Atalhos de teclado da Comparação**: implementados em `frontend/src/components/compare/useCompareKeyboard.ts` (o caminho de campo `multi` tem tratamento próprio em `MultiOptionReview.tsx`). `KeyboardHints.tsx` é a ajuda exibida ao usuário; as duas listas não são mantidas em sincronia por nenhum gate, então a implementação é que decide.
- **Mapa de telas**: a árvore de rotas em `frontend/src/app/(app)/projects/[id]/`, agrupada por área (`analyze/`, `config/`, `llm/`, `reviews/`).
- **Arquitetura, fluxos de dados e responsabilidades de cada camada**: `CLAUDE.md`.
