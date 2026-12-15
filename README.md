# coffee

Pedido de café em grupo. O mesmo app funciona online (com servidor) e como um arquivo só, sem internet.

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

- **Número do pedido** `AAAAMM` + sequência de 4 dígitos que recomeça todo mês, no horário de Brasília: `2026120001`, `2026120002`, …
- **PIN de 4 dígitos** por pedido, escolhido por quem cria. Sem ele não dá para ver nem editar o pedido; o PIN é pedido toda vez que alguém abre. Depois de 8 PINs errados, o pedido fica bloqueado por 15 minutos.
- **PIN de administrador** (`ADMIN_PIN`) para editar cardápio e preços. Sem ele, todo mundo vê, mas ninguém edita. Se a variável não estiver configurada, a edição fica desligada.
- **A lista de pedidos** mostra só número, nome, status, data e quantas pessoas.
- **Salva sozinho** alguns instantes depois de cada alteração. Se duas pessoas salvam ao mesmo tempo, quem salvou depois recebe a versão mais nova e um aviso para conferir.
- **Copiar convite** gera a mensagem com o link e o PIN para mandar no grupo.
- **Usar sem internet:** a aba Pedidos oferece a versão local com o cardápio e os preços atuais, e cada pedido pode ser baixado como arquivo.

### Rodar na sua máquina

Precisa do Node 20 ou mais novo.

```sh
ADMIN_PIN=1234 npm start   # http://localhost:3000, dados em ./data
npm test
```

Variáveis de ambiente: `PORT` (padrão 3000), `DATA_DIR` (padrão `./data`) e `ADMIN_PIN`. Os dados ficam em `DATA_DIR/catalog.json` (cardápio e preços) e `DATA_DIR/orders/<número>.json` (um por pedido), então o backup é copiar essa pasta.

### Publicar

Funciona em qualquer lugar que rode Node com um disco persistente. No Railway:

1. Novo serviço a partir deste repositório (ele detecta o Node e roda `npm start`).
2. Adicione um volume montado em `/data` e as variáveis `DATA_DIR=/data` e `ADMIN_PIN`.
3. Gere um domínio em Settings → Networking.

Sem o volume, os pedidos somem a cada deploy.

## Versão local

Abra o `coffee.html` direto no navegador (duplo clique). Tudo fica salvo no próprio navegador, sem PIN. Na aba Pedidos dá para baixar uma cópia atualizada do arquivo, duplicar pedidos e gerar um "arquivo para os amigos" preencherem e mandarem o pedido deles de volta ("Importar de um amigo", dentro do pedido).

## Contribuindo

O `main` é protegido: mudanças entram por pull request, com uma aprovação e o CI (`npm test`) passando.
