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

- Tela: `/pagamento`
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
- Valor enviado pelo frontend: nenhum valor explicito
- Fallback do backend: `95.6`
- Proximo passo apos pagamento aprovado: `/cadastro-concluido`

## Backends que definem valor padrao

Provedor PIX atual: BlackCat.

Variaveis de ambiente:

- `BLACKCAT_API_BASE`: `https://api.blackcatoficial.com/api`
- `BLACKCAT_API_KEY`: API Key da BlackCat
- `BLACKCAT_POSTBACK_URL`: URL opcional de postback (por exemplo, `https://seu-dominio.com/api/pix/postback`)

A autenticação usa o header `X-API-Key`.

### Netlify function

- Arquivo: `netlify/functions/api.js`
- Rotas:
  - `/api/payment/payment.php`: sem fallback, depende do body
  - `/api/payment/payment_second.php`: fallback `127`
  - `/api/payment/payment_fixo.php`: `127` para emissao; fallback geral `95.6`

### Servidor local espelho

- Arquivo: `serve_mirror.py`
- Rotas:
  - `/api/payment/payment.php`: sem fallback fixo
  - `/api/payment/payment_second.php`: fallback `127`
  - `/api/payment/payment_fixo.php`: `127` para emissao; fallback geral `95.6`

## Pontos de atencao

- O endpoint `payment_fixo.php` e reutilizado em mais de uma etapa.
- A tela `/pagamento-emissao` tinha copia desatualizada em relacao ao valor real da cobranca.
- O fluxo geral (`/pix-payment`) e o fluxo em etapas convergem para o mesmo valor administrativo de `R$ 95,60`, mas por caminhos diferentes.
