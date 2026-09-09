// Netlify Function: API router for CPF + PIX (AssetPay)

const DEFAULT_CPF_API_PRIMARY_BASE = "";
const DEFAULT_CPF_API_PRIMARY_TOKEN = "";
const DEFAULT_CPF_API_FALLBACK_BASE = "";
const DEFAULT_CPF_API_FALLBACK_TOKEN = "";
const DEFAULT_SNOOP_CPF_API_BASE = "https://snoopintelligence.cloud/api/v2/generic/cpf";
const DEFAULT_CPF_API_PRIMARY_TIMEOUT_MS = 5000;
const DEFAULT_CPF_API_FALLBACK_TIMEOUT_MS = 15000;
const DEFAULT_SNOOP_CPF_API_TIMEOUT_MS = 15000;
const DEFAULT_ASSETPAY_BASE = "https://api.assetpay.com.br/api/v1";
const DEFAULT_PIX_AMOUNT_CENTS = 9560;
const DEFAULT_PIX_EXPIRES_IN_DAYS = 1;
const DEFAULT_PIX_ITEM_TITLE = "pagamento pix";
const PAID_STATUS_VALUES = new Set(["paid", "approved", "succeeded", "success", "completed", "confirmed", "pago"]);

const PIX_STATUS_BY_TXID = new Map();
let SNOOP_TOKEN_CURSOR = 0;

function json(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(payload),
  };
}

function onlyDigits(value, maxLen) {
  const out = String(value || "").replace(/\D/g, "");
  return typeof maxLen === "number" ? out.slice(0, maxLen) : out;
}

function readInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function cleanEnvString(value) {
  return String(value || "").trim().replace(/^['"]|['"]$/g, "");
}

function normalizeAssetPayBase(value) {
  return cleanEnvString(value || DEFAULT_ASSETPAY_BASE).replace(/\/$/, "");
}

function parseAmountCents(raw) {
  if (raw == null) return readInt(process.env.PIX_AMOUNT_CENTS, DEFAULT_PIX_AMOUNT_CENTS);
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace("R$", "").replace(/\s+/g, "").replace(/\./g, "").replace(",", ".");
    const n = Number.parseFloat(cleaned);
    if (!Number.isFinite(n)) return readInt(process.env.PIX_AMOUNT_CENTS, DEFAULT_PIX_AMOUNT_CENTS);
    return Math.max(1, Math.round(n * 100));
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return readInt(process.env.PIX_AMOUNT_CENTS, DEFAULT_PIX_AMOUNT_CENTS);
  if (Number.isInteger(n) && n >= 1000) return n;
  return Math.max(1, Math.round(n * 100));
}

function parseUtmFields(query) {
  if (!query) return {};
  const params = new URLSearchParams(String(query));
  const out = {};
  ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].forEach((k) => {
    const v = params.get(k);
    if (v) out[k] = v;
  });
  return out;
}

function parseListEnv(value) {
  return String(value || "")
    .split(/[\s,;|]+/)
    .map((v) => cleanEnvString(v))
    .filter(Boolean);
}

function normalizePaymentStatus(value) {
  return String(value || "").trim().toLowerCase();
}

function isPaidStatus(value) {
  return PAID_STATUS_VALUES.has(normalizePaymentStatus(value));
}

function deepFindFirst(payload, keyNames) {
  const targets = new Set((keyNames || []).map((k) => String(k).toLowerCase()));
  const queue = [payload];
  while (queue.length) {
    const cur = queue.shift();
    if (Array.isArray(cur)) {
      cur.forEach((v) => {
        if (v && typeof v === "object") queue.push(v);
      });
      continue;
    }
    if (!cur || typeof cur !== "object") continue;
    for (const [k, v] of Object.entries(cur)) {
      if (targets.has(String(k).toLowerCase()) && v !== "" && v != null) return v;
      if (v && typeof v === "object") queue.push(v);
    }
  }
  return "";
}

function hasCpfProviderError(payload) {
  if (!payload || typeof payload !== "object") return true;
  if (payload.success === false) return true;
  const providerStatus = Number(payload.status);
  if (payload.status === false) return true;
  if (payload.erro || payload.error) return true;
  if (Number.isFinite(providerStatus) && providerStatus >= 400) return true;
  return false;
}

function extractCpfData(payload) {
  const root = payload || {};
  const base = root.DADOS || root.dados || root.data || root.body || root.result || root.results || root.Result || root.DadosBasicos || root.dadosBasicos || root.dados_basicos || root;
  const nome = base.nome || base.name || base.nome_da_pf || base.nome_pf || base.nomePessoaFisica || deepFindFirst(root, ["nome", "name", "nome_da_pf", "nome_pf", "nomePessoaFisica", "PacienteNome"]) || "";
  const dataNasc = base.data_nascimento || base.dataNascimento || base.data_de_nascimento || base.birth_date || base.saraiva?.birth_date || base.nascimento || base.dt_nascimento || base.dtNascimento || base.NASC || base.DATA_NASC || deepFindFirst(root, ["data_nascimento", "dataNascimento", "data_de_nascimento", "birth_date", "nascimento", "dt_nascimento", "dtNascimento", "PacienteDataNascimento"]) || "";
  const nomeMae = base.nome_mae || base.nomeMae || base.nome_da_mae || base.mae || base.mae_nome || base.mother_name || base.motherName || deepFindFirst(root, ["nome_mae", "nomeMae", "nome_da_mae", "mae", "mae_nome", "mother_name", "motherName", "PacienteNomeMae"]) || "";
  const sexo = base.sexo || base.genero || base.gender || deepFindFirst(root, ["sexo", "genero", "gender", "PacienteEnumSexoBiologico"]) || "";
  const cpf = base.cpf || base.documento || base.document || base.numero_de_cpf || base.cpf_number || deepFindFirst(root, ["cpf", "documento", "document", "numero_de_cpf", "cpf_number", "PacienteCpf"]) || "";
  return {
    cpf: onlyDigits(cpf, 11),
    nome,
    NOME: nome,
    nome_mae: nomeMae,
    data_nascimento: dataNasc,
    DATA_NASC: dataNasc,
    NASC: dataNasc,
    sexo,
  };
}

function hasUsefulCpfData(dados) {
  return Boolean(String(dados?.nome || "").trim());
}

function getCpfProviderConfigs() {
  const snoopTokens = [
    process.env.SNOOP_CPF_API_TOKEN_1,
    process.env.SNOOP_CPF_API_TOKEN_2,
    process.env.SNOOP_CPF_API_TOKEN_3,
    ...parseListEnv(process.env.SNOOP_CPF_API_TOKENS || ""),
    ...parseListEnv(process.env.SNOOP_CPF_API_TOKEN || ""),
  ]
    .map((token) => cleanEnvString(token))
    .filter((token, index, all) => token && all.indexOf(token) === index);

  return {
    snoopBase: cleanEnvString(process.env.SNOOP_CPF_API_BASE || DEFAULT_SNOOP_CPF_API_BASE).replace(/\/$/, ""),
    snoopTokens,
    snoopTimeoutMs: readInt(process.env.SNOOP_CPF_API_TIMEOUT_MS, DEFAULT_SNOOP_CPF_API_TIMEOUT_MS),
    primaryBase: String(process.env.CPF_API_PRIMARY_BASE || DEFAULT_CPF_API_PRIMARY_BASE).trim().replace(/\/$/, ""),
    primaryToken: String(process.env.CPF_API_PRIMARY_TOKEN || DEFAULT_CPF_API_PRIMARY_TOKEN).trim(),
    fallbackBase: String(process.env.CPF_API_FALLBACK_BASE || DEFAULT_CPF_API_FALLBACK_BASE).trim().replace(/\/$/, ""),
    fallbackToken: String(process.env.CPF_API_FALLBACK_TOKEN || DEFAULT_CPF_API_FALLBACK_TOKEN).trim(),
    primaryTimeoutMs: readInt(process.env.CPF_API_PRIMARY_TIMEOUT_MS, DEFAULT_CPF_API_PRIMARY_TIMEOUT_MS),
    fallbackTimeoutMs: readInt(process.env.CPF_API_FALLBACK_TIMEOUT_MS, DEFAULT_CPF_API_FALLBACK_TIMEOUT_MS),
  };
}

async function doCpfRequest(url, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: controller.signal,
    });
    const text = await resp.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }
    return { ok: resp.ok, status: resp.status, payload };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchCpfData(cpf) {
  const cfg = getCpfProviderConfigs();
  const snoopStart = cfg.snoopTokens.length ? SNOOP_TOKEN_CURSOR++ % cfg.snoopTokens.length : 0;
  const snoopProviders = cfg.snoopTokens.map((_, index) => {
    const token = cfg.snoopTokens[(snoopStart + index) % cfg.snoopTokens.length];
    return {
      source: "snoopintelligence",
      buildUrl: () => `${cfg.snoopBase}?cpf=${cpf}&token=${encodeURIComponent(token)}`,
      timeoutMs: cfg.snoopTimeoutMs,
    };
  });
  const providers = [
    ...snoopProviders,
    {
      source: "formulario-cliente-exclusivo",
      enabled: Boolean(cfg.fallbackBase),
      buildUrl: () => {
        const separator = cfg.fallbackBase.includes("?") ? "&" : "?";
        const tokenParam = cfg.fallbackToken ? `&token=${encodeURIComponent(cfg.fallbackToken)}` : "";
        return `${cfg.fallbackBase}${separator}cpf=${cpf}${tokenParam}`;
      },
      timeoutMs: cfg.fallbackTimeoutMs,
    },
    {
      source: "workbuscas",
      enabled: Boolean(cfg.primaryBase && cfg.primaryToken),
      buildUrl: () => `${cfg.primaryBase}?token=${encodeURIComponent(cfg.primaryToken)}&modulo=cpf&consulta=${cpf}`,
      timeoutMs: cfg.primaryTimeoutMs,
    },
  ];

  let lastFailure = null;
  for (const provider of providers) {
    if (provider.enabled === false) continue;
    if (!provider.buildUrl || !provider.source) continue;
    try {
      const result = await doCpfRequest(provider.buildUrl(), provider.timeoutMs);
      if (!result.ok || hasCpfProviderError(result.payload)) {
        lastFailure = { source: provider.source, status: result.status, payload: result.payload };
        continue;
      }

      const dados = extractCpfData(result.payload);
      if (!hasUsefulCpfData(dados)) {
        lastFailure = { source: provider.source, status: result.status, payload: result.payload };
        continue;
      }

      return { ok: true, source: provider.source, status: result.status, dados, raw: result.payload };
    } catch (error) {
      lastFailure = { source: provider.source, status: 502, payload: { error: String(error) } };
    }
  }

  return { ok: false, ...(lastFailure || { status: 502, payload: { error: "Falha ao consultar CPF" } }) };
}

function normalizeAssetPayPixResponse(payload) {
  const root = payload && typeof payload === "object" ? (payload.data || payload) : {};
  const transaction = root.transaction && typeof root.transaction === "object" ? root.transaction : {};
  const payment = root.payment && typeof root.payment === "object" ? root.payment : {};
  const pix = root.pix && typeof root.pix === "object" ? root.pix : (transaction.pix && typeof transaction.pix === "object" ? transaction.pix : {});
  const amountValue = deepFindFirst(root, ["amount", "valor", "value", "total_amount", "amount_cents"]);
  const pixCopyPaste = deepFindFirst(root, ["pix_copy_paste", "pixCopyPaste", "pixCode", "copy_paste", "copyPaste", "payload", "brCode", "brcode", "emv"]) || payment.pixCode || pix.copyPaste || pix.copy_paste || pix.payload || pix.code;
  const pixQrCode = deepFindFirst(root, ["pix_qr_code", "pixQrCode", "qr_code", "qrcode", "qrCode"]) || pix.qrCode || pix.qrcode || payment.qrCode || payment.qrcode;
  let pixQrImage = deepFindFirst(root, ["qr_code_image", "qrcode_url", "qrCodeUrl", "qrcodeUrl", "qr_code_url", "qrCodeImage", "qrcodeImage"]) || payment.qrCodeUrl || payment.qrcodeUrl || pix.qrCodeUrl || pix.qrcodeUrl || pix.qr_code_url || pix.qrcode_url;

  if (!pixQrImage && typeof pixQrCode === "string" && pixQrCode) pixQrImage = pixQrCode;

  if (typeof pixQrImage === "string" && pixQrImage) {
    const candidate = pixQrImage.trim();
    const isUrl = /^https?:\/\//i.test(candidate);
    const isData = /^data:image\//i.test(candidate);
    const isBase64 = candidate.length > 100 && /^[A-Za-z0-9+/=\r\n]+$/.test(candidate);
    if (isBase64 && !isData) pixQrImage = `data:image/png;base64,${candidate}`;
    else if (!isUrl && !isData) pixQrImage = "";
  }

  const txid = deepFindFirst(root, ["transaction_id", "transactionId", "id", "txid", "reference", "external_reference"]) || transaction.id || transaction.transaction_id || "";
  const status = deepFindFirst(root, ["status", "payment_status", "transaction_status", "state"]) || transaction.status || payment.status || "";

  return {
    transactionId: String(txid),
    status: String(status),
    amount: amountValue,
    expiresAt: deepFindFirst(root, ["expires_at", "expiresAt", "due_date", "dueDate", "expiration_date", "expirationDate"]) || payment.expiresAt || pix.expiresAt || transaction.expiresAt,
    paymentUrl: deepFindFirst(root, ["payment_url", "paymentUrl", "invoice_url", "invoiceUrl", "checkout_url", "checkoutUrl", "receipt_url", "receiptUrl"]) || transaction.paymentUrl || payment.paymentUrl,
    pixCopyPaste: pixCopyPaste || "",
    pixQrCode: pixQrCode || "",
    pixQrCodeImage: pixQrImage,
  };
}

function getAssetPayCredentials() {
  const secretKey = cleanEnvString(process.env.ASSETPAY_SECRET_KEY || process.env.ASSETPAY_API_KEY || "");
  const publicKey = cleanEnvString(process.env.ASSETPAY_PUBLIC_KEY || process.env.ASSETPAY_CLIENT_KEY || "");
  return {
    secretKey,
    publicKey,
    apiBase: normalizeAssetPayBase(process.env.ASSETPAY_API_BASE_URL || process.env.ASSETPAY_API_BASE || DEFAULT_ASSETPAY_BASE),
    timeoutMs: readInt(process.env.ASSETPAY_TIMEOUT_MS, 25000),
  };
}

async function doAssetPayRequest(url, method, body, creds) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0",
  };
  const authValue = Buffer.from(`${creds.secretKey}:${creds.publicKey}`).toString("base64");
  headers.Authorization = `Basic ${authValue}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), creds.timeoutMs || 25000);

  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }
    return { ok: resp.ok, status: resp.status, payload, debugUrl: url, debugMethod: method };
  } catch (error) {
    return {
      ok: false,
      status: 502,
      payload: {
        message: "Falha de conexao com a AssetPay",
        error: error.message,
        code: error.code || error.cause?.code || "",
      },
      debugUrl: url,
      debugMethod: method,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function createAssetPayPix(data) {
  const creds = getAssetPayCredentials();
  if (!creds.apiBase) throw new Error("Configure ASSETPAY_API_BASE_URL");
  if (!creds.secretKey || !creds.publicKey) throw new Error("Configure ASSETPAY_SECRET_KEY e ASSETPAY_PUBLIC_KEY");

  const name = String(data.name || data.customer_name || "").trim() || `Cliente ${Math.floor(Math.random() * 9000) + 1000}`;
  const email = String(data.email || data.customer_email || "").trim() || `cliente${Math.floor(Math.random() * 9000) + 1000}@email.com`;
  const phone = onlyDigits(data.phone || data.customer_phone || "11999999999", 11) || "11999999999";
  const document = onlyDigits(data.document || data.customer_cpf || "", 11);
  if (!document || document.length !== 11) throw new Error("CPF invalido para gerar o PIX");

  const amount = parseAmountCents(data.amount);
  const expiresInDays = Math.max(1, readInt(data.expiresInDays, readInt(process.env.PIX_EXPIRES_IN_DAYS, DEFAULT_PIX_EXPIRES_IN_DAYS)));
  const itemTitle = cleanEnvString(process.env.PIX_ITEM_TITLE || DEFAULT_PIX_ITEM_TITLE) || DEFAULT_PIX_ITEM_TITLE;
  const postbackUrl = cleanEnvString(data.postbackUrl || process.env.ASSETPAY_POSTBACK_URL || "");
  const utmFields = parseUtmFields(data.utmQuery || "");
  const externalRef = String(data.externalRef || data.externalReference || data.orderId || "").trim();
  const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata) ? data.metadata : {};
  const metadataValue = { ...metadata, ...utmFields };

  const reqBody = {
    amount,
    paymentMethod: "PIX",
    description: itemTitle,
    customer: {
      name,
      email,
      phone,
      document: { type: "CPF", number: document },
    },
    items: [{ title: itemTitle, description: itemTitle, unitPrice: amount, quantity: 1, type: "digital" }],
    pix: { expiresInDays },
  };
  if (postbackUrl) reqBody.postbackUrl = postbackUrl;
  if (externalRef) {
    reqBody.externalRef = externalRef;
    reqBody.items[0].externalRef = externalRef;
  }
  if (Object.keys(metadataValue).length) reqBody.metadata = metadataValue;

  const url = `${creds.apiBase}/transactions`;
  return doAssetPayRequest(url, "POST", reqBody, creds);
}

async function fetchAssetPayTransaction(transactionId) {
  const creds = getAssetPayCredentials();
  if (!creds.apiBase || !creds.secretKey || !creds.publicKey) {
    return { ok: false, status: 400, payload: { message: "Credenciais da AssetPay incompletas" } };
  }
  const txid = encodeURIComponent(String(transactionId || "").trim());
  const url = `${creds.apiBase}/transactions/${txid}`;
  return doAssetPayRequest(url, "GET", null, creds);
}

function getRoute(event) {
  const p = String(event.path || "");
  if (p.startsWith("/.netlify/functions/api")) {
    const r = p.replace("/.netlify/functions/api", "");
    return `/api${r.startsWith("/") ? r : `/${r}`}`;
  }
  if (p.startsWith("/api/")) return p;
  const u = new URL(event.rawUrl || "http://localhost/");
  return u.pathname || "/";
}

function parseBody(event) {
  if (!event.body) return {};
  const ct = String(event.headers?.["content-type"] || event.headers?.["Content-Type"] || "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    const out = {};
    const params = new URLSearchParams(event.body);
    params.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  try {
    return JSON.parse(event.body);
  } catch {
    return {};
  }
}

function recordPostback(payload) {
  const txid = String(deepFindFirst(payload, ["transactionId", "transaction_id", "id", "externalId"]) || "").trim();
  if (!txid) return;

  const eventName = normalizePaymentStatus(deepFindFirst(payload, ["event"]));
  const statusValue = deepFindFirst(payload, ["status", "paymentStatus", "transactionStatus"]) || eventName;
  const status = eventName === "transaction.paid" ? "paid" : (normalizePaymentStatus(statusValue) || "unknown");

  PIX_STATUS_BY_TXID.set(txid, {
    transactionId: txid,
    status,
    paid: eventName === "transaction.paid" || isPaidStatus(statusValue) || status === "paid",
    source: "postback",
    payload,
  });
}

async function handleCpf(event) {
  const url = new URL(event.rawUrl || "http://localhost/");
  const cpfFromQuery = event && event.queryStringParameters ? event.queryStringParameters.cpf : "";
  const cpf = onlyDigits(cpfFromQuery || url.searchParams.get("cpf") || "", 11);
  if (!cpf) return json(400, { status: 400, statusMsg: "Informe o CPF" });
  if (cpf.length !== 11) return json(400, { status: 400, statusMsg: "Informe um CPF com 11 digitos" });

  const result = await fetchCpfData(cpf);
  if (!result.ok) {
    return json(result.status || 502, {
      status: result.status || 502,
      statusMsg: "Falha ao consultar CPF",
      provider: result.source || "unknown",
      providerResponse: result.payload || {},
    });
  }

  return json(200, {
    resultado: { dados: result.dados },
    DADOS: result.dados,
    provider: result.source,
  });
}

async function handlePixCreate(event) {
  try {
    const body = parseBody(event);
    const result = await createAssetPayPix(body);
    if (!result.ok) {
      const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
      const msg = payload.message || payload.error || payload.statusMsg || "Falha ao criar cobranca PIX";
      const detail = [payload.code, payload.error].filter(Boolean).join(" - ");
      return json(result.status || 500, {
        status: result.status || 500,
        statusMsg: detail ? `${String(msg)} (${detail})` : String(msg),
        provider: "assetpay",
        providerResponse: result.payload,
        debugUrl: result.debugUrl,
        debugMethod: result.debugMethod,
      });
    }

    const normalized = normalizeAssetPayPixResponse(result.payload || {});
    const txid = String(normalized.transactionId || "").trim();
    if (txid) {
      PIX_STATUS_BY_TXID.set(txid, {
        transactionId: txid,
        status: normalizePaymentStatus(normalized.status || "pending"),
        paid: isPaidStatus(normalized.status),
        source: "create",
      });
    }

    return json(200, {
      status: 200,
      statusMsg: "PIX gerado com sucesso",
      provider: "assetpay",
      pix: normalized,
      providerResponse: result.payload,
    });
  } catch (e) {
    return json(500, { status: 500, statusMsg: "Falha ao criar PIX", details: String(e) });
  }
}

async function handlePixStatus(event) {
  try {
    const url = new URL(event.rawUrl || "http://localhost/");
    const txid = String(url.searchParams.get("transactionId") || "").trim();
    if (!txid) return json(400, { status: 400, statusMsg: "Informe transactionId" });

    const cached = PIX_STATUS_BY_TXID.get(txid) || {};
    if (cached.paid === true) {
      return json(200, {
        status: 200,
        transactionId: txid,
        paymentStatus: cached.status || "paid",
        paid: true,
        source: cached.source || "cache",
      });
    }

    const provider = await fetchAssetPayTransaction(txid);
    if (provider.ok) {
      const payload = provider.payload?.data || provider.payload || {};
      const providerStatus = deepFindFirst(payload, ["status", "paymentStatus", "transactionStatus"]);
      const normalized = normalizePaymentStatus(providerStatus) || "pending";
      const paid = isPaidStatus(providerStatus);
      PIX_STATUS_BY_TXID.set(txid, {
        transactionId: txid,
        status: normalized,
        paid,
        source: "provider",
      });
      return json(200, {
        status: 200,
        transactionId: txid,
        paymentStatus: normalized,
        paid,
        source: "provider",
      });
    }

    return json(200, {
      status: 200,
      transactionId: txid,
      paymentStatus: String(cached.status || "pending"),
      paid: Boolean(cached.paid),
      source: String(cached.source || "cache"),
    });
  } catch (e) {
    return json(500, { status: 500, statusMsg: "Falha ao consultar status PIX", details: String(e) });
  }
}

async function handlePixHealth() {
  try {
    const creds = getAssetPayCredentials();
    if (!creds.secretKey || !creds.publicKey) {
      return json(503, {
        ok: false,
        provider: "assetpay",
        apiBase: creds.apiBase,
        hasCredentials: Boolean(creds.secretKey && creds.publicKey),
        error: "Configure ASSETPAY_SECRET_KEY e ASSETPAY_PUBLIC_KEY",
      });
    }

    const url = `${creds.apiBase}/transactions?limit=1`;
    const result = await doAssetPayRequest(url, "GET", null, creds);
    const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
    return json(result.ok ? 200 : result.status || 502, {
      ok: result.ok,
      status: result.status || 502,
      provider: "assetpay",
      apiBase: creds.apiBase,
      hasCredentials: true,
      data: result.ok ? payload.data || payload : null,
      error: result.ok ? undefined : (payload.message || payload.error || "Falha no healthcheck AssetPay"),
    });
  } catch (e) {
    return json(500, { ok: false, provider: "assetpay", error: String(e) });
  }
}

async function handlePaymentCreate(event, fallbackAmountReais) {
  try {
    const body = parseBody(event);
    if (body.amount == null && String(body.payment_type || "").toLowerCase() === "emissao") body.amount = 127;
    if (body.amount == null && fallbackAmountReais != null) body.amount = fallbackAmountReais;

    const result = await createAssetPayPix(body);
    if (!result.ok) {
      const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
      const msg = payload.message || payload.error || payload.statusMsg || "Falha ao criar cobranca PIX";
      const detail = [payload.code, payload.error].filter(Boolean).join(" - ");
      return json(result.status || 500, {
        success: false,
        error: detail ? `${String(msg)} (${detail})` : String(msg),
        provider: "assetpay",
        providerResponse: result.payload,
      });
    }

    const normalized = normalizeAssetPayPixResponse(result.payload || {});
    const txid = String(normalized.transactionId || "").trim();
    const status = normalizePaymentStatus(normalized.status || "pending") || "pending";
    const amountCents = parseAmountCents(body.amount);

    if (txid) {
      PIX_STATUS_BY_TXID.set(txid, {
        transactionId: txid,
        status,
        paid: isPaidStatus(status),
        source: "create",
      });
    }

    return json(200, {
      success: true,
      status,
      transaction_id: txid,
      deposit_id: txid,
      pix_code: normalized.pixCopyPaste || normalized.pixQrCode || "",
      pixCode: normalized.pixCopyPaste || normalized.pixQrCode || "",
      brcode: normalized.pixCopyPaste || normalized.pixQrCode || "",
      payload: normalized.pixCopyPaste || normalized.pixQrCode || "",
      qrcode: normalized.pixQrCodeImage || normalized.pixQrCode || "",
      amount: Number((amountCents / 100).toFixed(2)),
      amount_cents: amountCents,
      provider: "assetpay",
      raw_response: result.payload,
    });
  } catch (e) {
    return json(500, { success: false, error: String(e) });
  }
}

async function handlePaymentStatus(event) {
  try {
    const url = new URL(event.rawUrl || "http://localhost/");
    const txid = String(url.searchParams.get("id") || "").trim();
    if (!txid) return json(400, { success: false, error: "Informe o id" });

    const provider = await fetchAssetPayTransaction(txid);
    if (provider.ok) {
      const payload = provider.payload?.data || provider.payload || {};
      const rawStatus = deepFindFirst(payload, ["status", "paymentStatus", "transactionStatus"]);
      const status = normalizePaymentStatus(rawStatus) || "pending";
      const paid = isPaidStatus(rawStatus);
      PIX_STATUS_BY_TXID.set(txid, { transactionId: txid, status, paid, source: "provider" });
      return json(200, {
        success: true,
        id: txid,
        status,
        paid,
        raw_response: payload,
      });
    }

    const cached = PIX_STATUS_BY_TXID.get(txid) || {};
    return json(200, {
      success: true,
      id: txid,
      status: String(cached.status || "pending"),
      paid: Boolean(cached.paid),
      source: String(cached.source || "cache"),
    });
  } catch (e) {
    return json(500, { success: false, error: String(e) });
  }
}

async function handleTransactionStatus(event) {
  try {
    const route = getRoute(event);
    const txid = decodeURIComponent(String(route).replace(/^\/api\/transaction\//i, "")).trim();
    if (!txid) return json(400, { success: false, error: "Informe o transaction id" });

    const provider = await fetchAssetPayTransaction(txid);
    if (provider.ok) {
      const payload = provider.payload?.data || provider.payload || {};
      const rawStatus = deepFindFirst(payload, ["status", "paymentStatus", "transactionStatus"]);
      const status = normalizePaymentStatus(rawStatus) || "pending";
      const paid = isPaidStatus(rawStatus);
      PIX_STATUS_BY_TXID.set(txid, { transactionId: txid, status, paid, source: "provider" });
      return json(200, {
        success: true,
        transaction_id: txid,
        id: txid,
        status,
        paid,
        raw_response: payload,
      });
    }

    const cached = PIX_STATUS_BY_TXID.get(txid) || {};
    return json(200, {
      success: true,
      transaction_id: txid,
      id: txid,
      status: String(cached.status || "pending"),
      paid: Boolean(cached.paid),
      source: String(cached.source || "cache"),
    });
  } catch (e) {
    return json(500, { success: false, error: String(e) });
  }
}

// ─── Admin ───────────────────────────────────────────────────────────────────

async function handleAdminComprovantes(event) {
  const adminPassword = String(process.env.ADMIN_PASSWORD || "").trim();
  if (!adminPassword) return json(503, { success: false, error: "ADMIN_PASSWORD não configurado no servidor" });

  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch { body = {}; }

  const sentPassword = String(body.password || "").trim();
  if (!sentPassword || sentPassword !== adminPassword) {
    return json(401, { success: false, error: "Senha incorreta" });
  }

  const date = String(body.date || "").trim(); // YYYY-MM-DD
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return json(400, { success: false, error: "Informe uma data válida no formato YYYY-MM-DD" });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const supabaseKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");

  if (!supabaseUrl || !supabaseKey) {
    return json(503, { success: false, error: "Supabase não configurado" });
  }

  const from = `${date}T00:00:00.000Z`;
  const to = `${date}T23:59:59.999Z`;

  const qs = new URLSearchParams({
    select: "*",
    created_at: `gte.${from}`,
    order: "created_at.desc",
  });
  // Add upper bound via additional filter
  const url = `${supabaseUrl}/rest/v1/comprovantes?select=*&created_at=gte.${encodeURIComponent(from)}&created_at=lte.${encodeURIComponent(to)}&order=created_at.desc`;

  const resp = await fetch(url, {
    method: "GET",
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      "Content-Type": "application/json",
    },
  });

  const text = await resp.text();
  let rows;
  try { rows = JSON.parse(text); } catch { rows = []; }

  if (!resp.ok) {
    const err = Array.isArray(rows) ? rows : (rows?.message || rows?.error || text);
    return json(502, { success: false, error: `Supabase error: ${JSON.stringify(err)}` });
  }

  return json(200, { success: true, date, total: Array.isArray(rows) ? rows.length : 0, comprovantes: Array.isArray(rows) ? rows : [] });
}

// ─── Comprovante Upload ──────────────────────────────────────────────────────

function indexOfBuffer(haystack, needle, start) {
  start = start || 0;
  for (let i = start; i <= haystack.length - needle.length; i++) {
    let found = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { found = false; break; }
    }
    if (found) return i;
  }
  return -1;
}

function splitBuffer(buffer, delimiter) {
  const parts = [];
  let offset = 0;
  while (offset < buffer.length) {
    const idx = indexOfBuffer(buffer, delimiter, offset);
    if (idx === -1) { parts.push(buffer.slice(offset)); break; }
    parts.push(buffer.slice(offset, idx));
    offset = idx + delimiter.length;
  }
  return parts;
}

function parseMultipartFormData(event) {
  const ct = String(event.headers?.["content-type"] || event.headers?.["Content-Type"] || "");
  const boundaryMatch = ct.match(/boundary=([^\s;]+)/);
  if (!boundaryMatch) return null;

  const boundary = boundaryMatch[1].replace(/^"(.*)"$/, "$1");
  let bodyBuffer;
  if (event.isBase64Encoded) {
    bodyBuffer = Buffer.from(event.body, "base64");
  } else {
    bodyBuffer = Buffer.from(event.body || "", "binary");
  }

  const delimiter = Buffer.from("--" + boundary);
  const parts = splitBuffer(bodyBuffer, delimiter);
  const fields = {};
  const files = {};
  const CRLF2 = Buffer.from("\r\n\r\n");

  for (const part of parts) {
    if (!part.length) continue;
    // Strip leading \r\n
    let data = (part[0] === 0x0d && part[1] === 0x0a) ? part.slice(2) : part;
    // Skip close boundary (--)
    if (data.length < 2) continue;
    if (data[0] === 0x2d && data[1] === 0x2d) continue;
    // Strip trailing \r\n
    if (data[data.length - 2] === 0x0d && data[data.length - 1] === 0x0a) {
      data = data.slice(0, -2);
    }

    const sep = indexOfBuffer(data, CRLF2, 0);
    if (sep === -1) continue;

    const headerStr = data.slice(0, sep).toString("utf8");
    const body = data.slice(sep + 4);

    const headers = {};
    for (const line of headerStr.split("\r\n")) {
      const ci = line.indexOf(":");
      if (ci < 0) continue;
      headers[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim();
    }

    const disposition = headers["content-disposition"] || "";
    const nameMatch = disposition.match(/name="([^"]+)"/);
    const filenameMatch = disposition.match(/filename="([^"]+)"/);
    if (!nameMatch) continue;
    const name = nameMatch[1];

    if (filenameMatch) {
      files[name] = {
        filename: filenameMatch[1],
        contentType: headers["content-type"] || "application/octet-stream",
        data: body,
      };
    } else {
      fields[name] = body.toString("utf8");
    }
  }

  return { fields, files };
}

async function uploadToSupabaseStorage(fileBuffer, filename, contentType) {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const supabaseKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");
  const bucket = String(process.env.SUPABASE_BUCKET || "uploads");

  const uploadUrl = `${supabaseUrl}/storage/v1/object/${bucket}/${encodeURIComponent(filename)}`;

  const resp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${supabaseKey}`,
      "Content-Type": contentType,
      "x-upsert": "true",
    },
    body: fileBuffer,
  });

  const text = await resp.text();
  let result;
  try { result = JSON.parse(text); } catch { result = { raw: text }; }

  if (!resp.ok) throw new Error(result?.message || result?.error || `Storage error ${resp.status}`);

  const publicUrl = `${supabaseUrl}/storage/v1/object/public/${bucket}/${encodeURIComponent(filename)}`;
  return { path: filename, publicUrl };
}

async function insertSupabaseComprovante(record) {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const supabaseKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");

  const resp = await fetch(`${supabaseUrl}/rest/v1/comprovantes`, {
    method: "POST",
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(record),
  });

  if (!resp.ok) {
    const text = await resp.text();
    let err;
    try { err = JSON.parse(text); } catch { err = { raw: text }; }
    throw new Error(err?.message || err?.error || `DB insert error ${resp.status}`);
  }
}

async function handleComprovanteUpload(event) {
  try {
    const parsed = parseMultipartFormData(event);
    if (!parsed) return json(400, { success: false, error: "Formato de dados inválido (multipart esperado)" });

    const { fields, files } = parsed;
    const fileData = files["comprovante"];
    if (!fileData) return json(400, { success: false, error: "Arquivo 'comprovante' não encontrado no formulário" });

    const transactionId = String(fields["transaction_id"] || "").trim();
    const customerName = String(fields["customer_name"] || "").trim();
    const customerCpf = onlyDigits(fields["customer_cpf"] || "", 11);
    const customerEmail = String(fields["customer_email"] || "").trim();

    const rawExt = (fileData.filename.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
    const safeExt = rawExt || "bin";
    const safeTxId = transactionId.replace(/[^a-zA-Z0-9_-]/g, "_") || "unknown";
    const filename = `${safeTxId}_${Date.now()}.${safeExt}`;

    const { publicUrl } = await uploadToSupabaseStorage(fileData.data, filename, fileData.contentType);

    await insertSupabaseComprovante({
      transaction_id: transactionId,
      customer_name: customerName,
      customer_cpf: customerCpf,
      customer_email: customerEmail,
      file_url: publicUrl,
      file_path: filename,
      created_at: new Date().toISOString(),
    });

    return json(200, { success: true, file_url: publicUrl });
  } catch (e) {
    console.error("handleComprovanteUpload error:", e);
    return json(500, { success: false, error: String(e.message || e) });
  }
}

// ─────────────────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return json(204, {});

  const route = getRoute(event).toLowerCase();

  if (route === "/consulta.php" || route === "/api/consulta.php" || route === "/cpf" || route === "/api/cpf") return handleCpf(event);

  if (route === "/api/pix/create") return handlePixCreate(event);
  if (route === "/api/pix/status") return handlePixStatus(event);
  if (route === "/api/pix/health") return handlePixHealth(event);
  if (route === "/api/pix/postback") {
    recordPostback(parseBody(event));
    return json(200, { ok: true });
  }

  if (route === "/api/payment/payment.php") return handlePaymentCreate(event, null);
  if (route === "/api/payment/payment_second.php") return handlePaymentCreate(event, 127);
  if (route === "/api/payment/payment_fixo.php") return handlePaymentCreate(event, 95.6);
  if (route === "/api/payment/status/status.php") return handlePaymentStatus(event);
  if (route.startsWith("/api/transaction/")) return handleTransactionStatus(event);

  if (route === "/api/track_access.php") return json(200, { ok: true });
  if (route === "/api/log-access") return json(200, { ok: true });
  if (route === "/api/notify-approved") return json(200, { success: true });
  if (route === "/api/admin/comprovantes") return handleAdminComprovantes(event);
  if (route === "/api/comprovantes/upload.php") return handleComprovanteUpload(event);

  return json(404, { status: 404, statusMsg: "Rota não encontrada", route });
};
