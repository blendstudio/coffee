# coffee

Café Texanos: pedido de café em grupo. O mesmo app funciona online (com servidor) e como um arquivo só, sem internet.

## Como o app é organizado

**Geral** — vale para todos os pedidos (abas do topo do site):

- **Pedidos:** lista, criar pedido e abrir pelo número.
- **Cardápio:** os cafés da torrefação e quais estão disponíveis nesta rodada.
- **Preços:** a tabela da torrefação (250g, 500g/1kg, faixas por kg) e o frete padrão dos pedidos novos.

**Pedido** — cada pedido é independente (abas dentro do pedido, com "← Pedidos" para voltar):

- **Pedido:** status, dados do pedido (nome, data, endereço, contato, frete, como dividir o frete, texto da cobrança/Pix, observações), as pessoas e seus cafés, e o resumo com pagamentos e entregas.
- **Para a torrefação:** a folha para mandar à torrefação (imagem, texto para WhatsApp, imprimir).

**Compartilhar e importar:** o botão de compartilhar (no pedido, no cardápio, nos preços e na lista de pedidos) copia uma mensagem com um código `CAFE:…`; quem recebe cola em "Importar" e vê uma prévia do que vai mudar antes de aplicar. Serve para o pedido de uma pessoa, um pedido inteiro, todos os pedidos (só na versão local), o cardápio e os preços (online, só com o PIN de administrador). Cada pedido e cada pessoa têm um código curto (`#B2XCE`), que identifica quem é quem ao importar: se chegar alguém com o mesmo nome e outro código, o app pergunta se é a mesma pessoa. Dá para pegar um pedido feito na versão local e importar dentro de um pedido online.

**Status do pedido:** Em aberto → Enviado → Aguardando resposta → Aguardando envio → Recebido. Ao sair de "Em aberto", o pedido guarda uma cópia dos cafés e preços daquele momento, então mudanças na tabela geral não alteram pedidos já enviados. Os itens ficam travados, mas ainda dá para marcar quem pagou e quem recebeu. Voltar para "Em aberto" destrava e passa a usar a tabela atual.

## Versão online

Um servidor pequeno (Node, sem dependências):

- **Conta:** cada pessoa cria uma conta com nome, apelido (para entrar) e senha. No perfil dá para cadastrar a chave Pix, que vai no fim das cobranças dos pedidos que ela criar.
- **Pedidos:** quem cria é o dono. Ele preenche o local de entrega (nome e endereço), o frete e o resto dos dados, e manda o convite no WhatsApp. O link é `/order/<UUID>`, impossível de adivinhar. Quem abre o link, entra na conta e clica em "Entrar no pedido" vira participante.
- **Quem mexe no quê:** o participante mexe só no próprio card (e nas pessoas do subgrupo dele). O dono mexe em tudo e cadastra quem não tem conta; quem tiver conta depois pode "assumir" esse card. O servidor confere cada mudança.
- **Meus pedidos:** a lista mostra só os pedidos de que a pessoa participa.
- **Conversa e alterações:** cada pedido tem uma conversa, junto com o histórico do que mudou (quem entrou, frete, status, itens). Se o dono altera o card de alguém, a pessoa vê o aviso no próprio card e na conversa.
- **Pedido feito:** quando o status sai de "Em aberto", ninguém muda mais os itens, e o pedido guarda os cafés e preços daquele momento. O dono ainda marca quem pagou e quem recebeu.
- **WhatsApp:** os botões abrem o WhatsApp com a mensagem pronta para você escolher o contato ou o grupo: convite, rateio do grupo, cobrança de cada pessoa (valor, o que pediu e a chave Pix) e a folha para a torrefação. Não guardamos o telefone de ninguém.
- **Número do pedido** `AAAAMM` + sequência de 4 dígitos que recomeça todo mês, no horário de Brasília, para conversar com a torrefação.
- **Pedidos antigos (número + PIN):** continuam lá. Quem abrir com o número e o PIN vira o dono (ou participante, se já tiver dono) e o pedido passa a aparecer na lista.
- **PIN de administrador** (`ADMIN_PIN`) para editar cardápio e preços. Sem ele, todo mundo vê, mas ninguém edita.
- **Do arquivo para o online:** dentro de um pedido online, "Importar" aceita um pedido feito na versão local; o participante só importa o próprio card. Também dá para baixar o pedido como arquivo.

### Rodar na sua máquina

Precisa do Node 20 ou mais novo.

```sh
ADMIN_PIN=1234 npm start   # http://localhost:3000, dados em ./data
npm test
```

Variáveis de ambiente: `PORT` (padrão 3000), `DATA_DIR` (padrão `./data`), `ADMIN_PIN` e, opcional, `SESSION_SECRET` (sem ela, a chave das sessões é criada em `DATA_DIR/secret`). Os dados ficam em `DATA_DIR/catalog.json` (cardápio e preços), `DATA_DIR/users.json` (contas, com senha em hash) e `DATA_DIR/orders/<uuid>.json` (um por pedido), então o backup é copiar essa pasta.

### Publicar

Funciona em qualquer lugar que rode Node com um disco persistente. No Railway:

1. Novo serviço a partir deste repositório (ele detecta o Node e roda `npm start`).
2. Adicione um volume montado em `/data` e as variáveis `DATA_DIR=/data` e `ADMIN_PIN`.
3. Gere um domínio em Settings → Networking.

Sem o volume, os pedidos somem a cada deploy.

## Versão local

Abra o `coffee.html` direto no navegador (duplo clique). Tudo fica salvo no próprio navegador, sem PIN. Na aba Pedidos dá para baixar uma cópia atualizada do arquivo, duplicar pedidos e gerar um "arquivo para os amigos" preencherem e mandarem o pedido deles de volta ("Importar de um amigo", dentro do pedido).

## Contribuindo

Rode `npm test` antes de subir.
