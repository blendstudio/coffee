# coffee

Pedido de café em grupo. O mesmo app funciona de dois jeitos:

## Versão local (sem servidor)

Abra o `coffee.html` direto no navegador (duplo clique). Tudo fica salvo no próprio navegador, e na aba **Preços** dá para baixar uma cópia atualizada do arquivo, com todos os pedidos dentro. Dá para ter vários pedidos e mandar um "arquivo para os amigos" preencherem.

## Versão online

Um servidor pequeno (Node, sem dependências) guarda cada pedido separado:

- **Número do pedido** no formato `AAAAMM` + sequência de 4 dígitos que recomeça todo mês, no horário de Brasília: `2026120001`, `2026120002`, …
- **PIN de 4 dígitos** escolhido por quem cria o pedido. Sem o PIN não dá para ver nem editar o pedido. Depois de 8 PINs errados, o pedido fica bloqueado por 15 minutos.
- **Página inicial** com a lista de pedidos (número, nome, status, data e quantas pessoas; nada além disso) e os formulários para criar e para abrir um pedido.
- **Status do pedido:** Em aberto → Enviado → Aguardando resposta → Aguardando envio → Recebido. Fora de "Em aberto" os itens ficam travados, mas ainda dá para marcar quem pagou e quem recebeu.
- **Entregue por pessoa:** cada pessoa (e cada pessoa de um subgrupo) tem "Marcar entregue", e o resumo mostra quem ainda não recebeu.
- **Endereço de entrega** direto na tela do pedido.
- **Salva sozinho** alguns instantes depois de cada alteração. Se duas pessoas salvam ao mesmo tempo, quem salvou depois recebe a versão mais nova e um aviso para conferir.
- **Copiar convite** gera a mensagem com o link e o PIN para mandar no grupo.
- **Exportar:** "Baixar cópia (.html)" na aba Preços gera a versão local com aquele pedido; a página inicial também tem o arquivo local em branco.

Um pedido novo herda o cardápio e os preços do último pedido salvo (menos a chave Pix).

### Rodar na sua máquina

Precisa do Node 20 ou mais novo.

```sh
npm start      # http://localhost:3000, dados em ./data
npm test
```

Variáveis de ambiente: `PORT` (padrão 3000) e `DATA_DIR` (padrão `./data`). Cada pedido é um arquivo `DATA_DIR/orders/<número>.json`, então o backup é copiar essa pasta.

### Publicar

Funciona em qualquer lugar que rode Node com um disco persistente. No Railway, por exemplo:

1. Novo projeto a partir deste repositório (ele detecta o Node e roda `npm start`).
2. Adicione um volume montado em `/data` e a variável `DATA_DIR=/data`.
3. Gere um domínio em Settings → Networking.

Sem o volume, os pedidos somem a cada deploy.

## Contribuindo

O `main` é protegido: mudanças entram por pull request, com uma aprovação e o CI (`npm test`) passando.
