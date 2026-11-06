# Mapa de taxas e fluxos

## Taxas encontradas

### 1. Taxa administrativa principal

- Valor: `R$ 95,60`
- Composição exibida no frontend:
  - `TED`: `R$ 38,57`
  - `TSA`: `R$ 28,51`
  - `TPE`: `R$ 28,52`
- Total: `R$ 95,60`

### 2. Exame medico obrigatorio

- Valor: `R$ 127,00`
- Descricao de fluxo: exame medico obrigatorio antes da etapa de emissao.

### 3. Emissao / expedicao

- Valor: `R$ 127,00`
- Descricao de fluxo: emissao e expedicao do documento.

### 4. Exame psicologico

- Valor: `R$ 150,00`
- Descricao de fluxo: avaliacao psicologica obrigatoria na etapa final.

## Fluxos por rota

### Fluxo geral de pagamento unico

- Tela: `/pagamento`
- Tela PIX: `/pix-payment`
- Endpoint usado para gerar cobranca: `/api/payment/payment.php`
- Valor enviado pelo frontend: `95.6`
- Redirecionamento apos pagamento: `/success`

Arquivos relevantes:

- `mirror_raavonerno29_v2/assets/assets/index-20260329-aprfix.js`
- `netlify/functions/api.js`
- `serve_mirror.py`

### Fluxo em etapas

#### Etapa 1: exame medico

- Tela: `/success`
- Endpoint: `/api/payment/payment_second.php`
- Valor enviado pelo frontend: `127`
- Fallback do backend: `127`
- Proximo passo apos pagamento aprovado: `/pagamento-emissao`

#### Etapa 2: emissao / expedicao

- Tela: `/pagamento-emissao`
- Endpoint: `/api/payment/payment_fixo.php`
- Valor enviado pelo frontend: `127`
- Fallback do backend para `payment_type: emissao`: `127`
- Proximo passo apos pagamento aprovado: `/pagamento-psicologico`

Observacao:

- A taxa de emissao e expedicao e `R$ 127,00`.

#### Etapa 3: psicologico

- Tela: `/pagamento-psicologico`
- Endpoint: `/api/payment/payment_fixo.php`
- Valor enviado pelo frontend: `150`
- Valor fixado pelo backend para `payment_type: psicologico`: `150`
- Proximo passo apos pagamento aprovado: `/cadastro-concluido`

## Backends que definem valor padrao

Provedor PIX atual: Laranjinha.

Variaveis de ambiente:

- `LARANJINHA_API_BASE`: `https://mqvdjjbkjglaimbnpcer.supabase.co/functions/v1/api-proxy`
- `LARANJINHA_API_KEY`: chave secreta `sk_live_...`
- `LARANJINHA_WEBHOOK_SECRET`: secret exibido ao cadastrar `https://seu-dominio.com/api/pix/postback`

A autenticação usa o header `X-API-Key`.

### Netlify function

- Arquivo: `netlify/functions/api.js`
- Rotas:
  - `/api/payment/payment.php`: valor fixo `95.6`
  - `/api/payment/payment_second.php`: valor fixo `127`
  - `/api/payment/payment_fixo.php`: `127` para emissao, `150` para psicologico; fallback geral `95.6`

### Servidor local espelho

- Arquivo: `serve_mirror.py`
- Rotas:
  - `/api/payment/payment.php`: valor fixo `95.6`
  - `/api/payment/payment_second.php`: valor fixo `127`
  - `/api/payment/payment_fixo.php`: `127` para emissao, `150` para psicologico; fallback geral `95.6`

## Pontos de atencao

- O endpoint `payment_fixo.php` e reutilizado em mais de uma etapa e resolve o valor pelo `payment_type`.
- Os valores sao fixados novamente no backend; alterar o `amount` no navegador nao muda o preco cobrado.
- Valores como `R$ 89,75`, `R$ 122,17` e `R$ 144,12` aparecem apenas em conteudo informativo sobre variacoes estaduais e nao geram cobranca.
- As parcelas `TED`, `TSA` e `TPE` sao apenas a composicao visual do total administrativo de `R$ 95,60`.
