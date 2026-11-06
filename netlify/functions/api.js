// Netlify Function: API router for CPF + PIX (Laranjinha)

const crypto = require("node:crypto");

const DEFAULT_CPF_API_PRIMARY_BASE = "";
const DEFAULT_CPF_API_PRIMARY_TOKEN = "";
const DEFAULT_CPF_API_FALLBACK_BASE = "";
const DEFAULT_CPF_API_FALLBACK_TOKEN = "";
const DEFAULT_CPF_API_LOOKUP_BASE = "http://109.199.97.232:3000/api/consulta";
const DEFAULT_SNOOP_CPF_API_BASE = "https://snoopintelligence.cloud/api/v2/generic/cpf";
const DEFAULT_CPF_API_PRIMARY_TIMEOUT_MS = 5000;
const DEFAULT_CPF_API_FALLBACK_TIMEOUT_MS = 15000;
const DEFAULT_CPF_API_LOOKUP_TIMEOUT_MS = 15000;
const DEFAULT_SNOOP_CPF_API_TIMEOUT_MS = 15000;
const DEFAULT_LARANJINHA_BASE = "https://mqvdjjbkjglaimbnpcer.supabase.co/functions/v1/api-proxy";
const DEFAULT_PIX_AMOUNT_CENTS = 9560;
const DEFAULT_PIX_ITEM_TITLE = "pagamento pix";
const PIX_PRICE_REAIS = Object.freeze({
  administrative: 95.6,
  medical: 117.9,
  issuance: 150,
  psychological: 127,
});
const PAID_STATUS_VALUES = new Set(["paid", "approved", "succeeded", "success", "completed", "confirmed", "pago"]);
const COMPROVANTES_STORE_NAME = "comprovantes";
const MAX_COMPROVANTE_BYTES = 4 * 1024 * 1024;

const PIX_STATUS_BY_TXID = new Map();
let SNOOP_TOKEN_CURSOR = 0;
let netlifyBlobsPromise;

async function getComprovantesStore(event) {
  if (!netlifyBlobsPromise) netlifyBlobsPromise = import("@netlify/blobs");
  const { connectLambda, getStore } = await netlifyBlobsPromise;
  if (event?.blobs) connectLambda(event);
  return getStore(COMPROVANTES_STORE_NAME);
}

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

function normalizeLaranjinhaBase(value) {
  return cleanEnvString(value || DEFAULT_LARANJINHA_BASE).replace(/\/$/, "");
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
    lookupBase: cleanEnvString(process.env.CPF_API_LOOKUP_BASE || DEFAULT_CPF_API_LOOKUP_BASE).replace(/\/$/, ""),
    lookupKey: cleanEnvString(process.env.CPF_API_LOOKUP_KEY || ""),
    lookupTimeoutMs: readInt(process.env.CPF_API_LOOKUP_TIMEOUT_MS, DEFAULT_CPF_API_LOOKUP_TIMEOUT_MS),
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
    {
      source: "cpf-lookup",
      enabled: Boolean(cfg.lookupBase && cfg.lookupKey),
      buildUrl: () => {
        const separator = cfg.lookupBase.includes("?") ? "&" : "?";
        return `${cfg.lookupBase}${separator}key=${encodeURIComponent(cfg.lookupKey)}&cpf=${cpf}`;
      },
      timeoutMs: cfg.lookupTimeoutMs,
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

function normalizeLaranjinhaPixResponse(payload) {
  const root = payload && typeof payload === "object" ? (payload.charge || payload.data || payload) : {};
  const pix = root.pix && typeof root.pix === "object" ? root.pix : {};
  const paymentData = root.paymentData && typeof root.paymentData === "object" ? root.paymentData : {};
  let pixQrImage = root.qr_code_image || pix.qrcodeUrl || pix.qrcode_url || paymentData.qrCodeBase64 || deepFindFirst(root, ["pixQrCodeImage", "qrCodeImage", "qrcodeImage", "qrCodeBase64", "qrcodeBase64"]);
  const pixQrCode = root.qr_code || pix.qrcode || pix.qrCode || paymentData.qrCode || deepFindFirst(root, ["pixQrCode", "qrCode", "qrcode"]);
  const pixCopyPaste = root.qr_code || paymentData.copyPaste || pix.copyPaste || pix.pixCopyPaste || deepFindFirst(root, ["pixCopyPaste", "pixCopiaECola", "copyPaste", "pixCode", "brCode", "emv", "qrcode"]);

  if (!pixQrImage && typeof pixQrCode === "string" && pixQrCode) pixQrImage = pixQrCode;

  if (typeof pixQrImage === "string" && pixQrImage) {
    const candidate = pixQrImage.trim();
    const isUrl = /^https?:\/\//i.test(candidate);
    const isData = /^data:image\//i.test(candidate);
    const isBase64 = candidate.length > 100 && /^[A-Za-z0-9+/=\r\n]+$/.test(candidate);
    if (isBase64 && !isData) pixQrImage = `data:image/png;base64,${candidate}`;
    else if (!isUrl && !isData) pixQrImage = "";
  }

  return {
    transactionId: String(deepFindFirst(root, ["transactionId", "id"]) || ""),
    status: String(deepFindFirst(root, ["status", "paymentStatus", "transactionStatus"]) || ""),
    amount: deepFindFirst(root, ["amount_cents", "amount", "value"]),
    expiresAt: root.expires_at || pix.expirationDate || pix.expiration_date || paymentData.expiresAt || deepFindFirst(root, ["expiresAt", "dueDate", "expirationDate"]),
    paymentUrl: deepFindFirst(root, ["paymentUrl", "invoiceUrl", "checkoutUrl", "receiptUrl"]),
    pixCopyPaste,
    pixQrCode,
    pixQrCodeImage: pixQrImage,
  };
}

function getLaranjinhaCredentials() {
  const apiKey = cleanEnvString(process.env.LARANJINHA_API_KEY || "");
  return {
    apiKey,
    apiBase: normalizeLaranjinhaBase(process.env.LARANJINHA_API_BASE || DEFAULT_LARANJINHA_BASE),
  };
}

async function doLaranjinhaRequest(url, method, body, creds) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "X-API-Key": creds.apiKey,
    "User-Agent": "Mozilla/5.0",
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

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
        message: "Falha de conexao com a Laranjinha",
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

async function createLaranjinhaPix(data) {
  const creds = getLaranjinhaCredentials();
  if (!creds.apiBase) throw new Error("Configure LARANJINHA_API_BASE");
  if (!creds.apiKey) throw new Error("Configure LARANJINHA_API_KEY");

  const name = String(data.name || data.customer_name || "").trim() || `Cliente ${Math.floor(Math.random() * 9000) + 1000}`;
  const email = String(data.email || data.customer_email || "").trim() || `cliente${Math.floor(Math.random() * 9000) + 1000}@email.com`;
  const document = onlyDigits(data.document || data.customer_cpf || "", 11);
  if (!document || document.length !== 11) throw new Error("CPF invalido para gerar o PIX");

  const amount = parseAmountCents(data.amount);
  const itemTitle = cleanEnvString(process.env.PIX_ITEM_TITLE || DEFAULT_PIX_ITEM_TITLE) || DEFAULT_PIX_ITEM_TITLE;
  const utmFields = parseUtmFields(data.utmQuery || "");
  const externalRef = String(data.externalRef || data.externalReference || data.orderId || "").trim();
  const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  const metadataText = data.metadata == null || typeof data.metadata === "object" ? "" : String(data.metadata).trim();
  const metadataValue = { ...metadata, ...utmFields };
  if (externalRef) metadataValue.external_ref = externalRef;
  if (metadataText) metadataValue.legacy_metadata = metadataText;

  const reqBody = {
    amount_cents: amount,
    description: itemTitle,
    payer: {
      name,
      email,
      document,
    },
  };
  if (Object.keys(metadataValue).length) reqBody.metadata = metadataValue;

  const url = `${creds.apiBase}/charges`;
  return doLaranjinhaRequest(url, "POST", reqBody, creds);
}

async function fetchLaranjinhaTransaction(transactionId) {
  const creds = getLaranjinhaCredentials();
  if (!creds.apiBase || !creds.apiKey) {
    return { ok: false, status: 400, payload: { message: "Credenciais da Laranjinha incompletas" } };
  }
  const txid = encodeURIComponent(String(transactionId || "").trim());
  const url = `${creds.apiBase}/charges/${txid}`;
  return doLaranjinhaRequest(url, "GET", null, creds);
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
  const txid = String(payload?.data?.intent_id || payload?.intent_id || deepFindFirst(payload, ["transactionId", "transaction_id", "externalId", "id"]) || "").trim();
  if (!txid) return;

  const eventName = normalizePaymentStatus(deepFindFirst(payload, ["event"]));
  const statusValue = deepFindFirst(payload, ["status", "paymentStatus", "transactionStatus"]) || eventName;
  const paidEvent = eventName === "sale.paid" || eventName === "transaction.paid";
  const status = paidEvent ? "paid" : (normalizePaymentStatus(statusValue) || "unknown");

  PIX_STATUS_BY_TXID.set(txid, {
    transactionId: txid,
    status,
    paid: paidEvent || isPaidStatus(statusValue) || status === "paid",
    source: "postback",
    payload,
  });
}

function verifyLaranjinhaWebhook(event) {
  const secret = cleanEnvString(process.env.LARANJINHA_WEBHOOK_SECRET || "");
  if (!secret) return true;

  const headers = event.headers || {};
  const timestamp = String(headers["x-laranjinha-timestamp"] || headers["X-Laranjinha-Timestamp"] || "").trim();
  const signatureHeader = String(headers["x-laranjinha-signature"] || headers["X-Laranjinha-Signature"] || "").trim();
  const signature = signatureHeader.split(",").map((part) => part.trim().split("=")).find(([key]) => key === "v1")?.[1] || "";
  const timestampSeconds = Number(timestamp);
  if (!timestamp || !/^[a-f0-9]{64}$/i.test(signature) || !Number.isFinite(timestampSeconds)) return false;
  if (Math.abs(Date.now() / 1000 - timestampSeconds) > 300) return false;

  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${event.body || ""}`).digest("hex");
  if (signature.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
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
    const result = await createLaranjinhaPix(body);
    if (!result.ok) {
      const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
      const msg = payload.message || payload.error || payload.statusMsg || "Falha ao criar cobranca PIX";
      const detail = [payload.code, payload.error].filter(Boolean).join(" - ");
      return json(result.status || 500, {
        status: result.status || 500,
        statusMsg: detail ? `${String(msg)} (${detail})` : String(msg),
        provider: "laranjinha",
        providerResponse: result.payload,
        debugUrl: result.debugUrl,
        debugMethod: result.debugMethod,
      });
    }

    const normalized = normalizeLaranjinhaPixResponse(result.payload || {});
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
      provider: "laranjinha",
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

    const provider = await fetchLaranjinhaTransaction(txid);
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
    const creds = getLaranjinhaCredentials();
    if (!creds.apiKey) {
      return json(503, {
        ok: false,
        provider: "laranjinha",
        apiBase: creds.apiBase,
        hasApiKey: Boolean(creds.apiKey),
        error: "Configure LARANJINHA_API_KEY",
      });
    }

    const url = `${creds.apiBase}/me`;
    const result = await doLaranjinhaRequest(url, "GET", null, creds);
    const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
    return json(result.ok ? 200 : result.status || 502, {
      ok: result.ok,
      status: result.status || 502,
      provider: "laranjinha",
      apiBase: creds.apiBase,
      hasApiKey: true,
      account: result.ok ? payload : undefined,
      error: result.ok ? undefined : (payload.message || payload.error || "Falha no healthcheck Laranjinha"),
    });
  } catch (e) {
    return json(500, { ok: false, provider: "laranjinha", error: String(e) });
  }
}

async function handlePaymentCreate(event, fixedAmountReais, amountByPaymentType = {}) {
  try {
    const body = parseBody(event);
    const paymentType = String(body.payment_type || "").trim().toLowerCase();
    const typedAmount = Object.prototype.hasOwnProperty.call(amountByPaymentType, paymentType)
      ? amountByPaymentType[paymentType]
      : undefined;
    body.amount = typedAmount ?? fixedAmountReais ?? PIX_PRICE_REAIS.administrative;

    const result = await createLaranjinhaPix(body);
    if (!result.ok) {
      const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
      const msg = payload.message || payload.error || payload.statusMsg || "Falha ao criar cobranca PIX";
      const detail = [payload.code, payload.error].filter(Boolean).join(" - ");
      return json(result.status || 500, {
        success: false,
        error: detail ? `${String(msg)} (${detail})` : String(msg),
        provider: "laranjinha",
        providerResponse: result.payload,
      });
    }

    const normalized = normalizeLaranjinhaPixResponse(result.payload || {});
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
      provider: "laranjinha",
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

    const provider = await fetchLaranjinhaTransaction(txid);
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

    const provider = await fetchLaranjinhaTransaction(txid);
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

async function adminReadJson(store, key) {
  try { return await store.get(key, { type: "json", consistency: "strong" }); }
  catch (error) {
    if (error.name !== "BlobsConsistencyError") throw error;
    return store.get(key, { type: "json" });
  }
}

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

  try {
    const store = await getComprovantesStore(event);
    const listed = await store.list({ prefix: `records/${date}/` });
    const records = await Promise.all((listed.blobs || []).map(async ({ key }) => {
      const record = await store.get(key, { type: "json" });
      if (!record) return null;
      const review = await adminReadJson(store, "reviews/" + key);
      const verified = review?.verified === true && review.receipt_created_at === record.created_at;
      return { ...record, record_key: key, verified, verified_at: verified ? review.verified_at : null };
    }));
    const rows = records
      .filter((record) => record && record.date_brt === date)
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    return json(200, { success: true, date, total: rows.length, comprovantes: rows });
  } catch (e) {
    console.error("handleAdminComprovantes error:", e);
    return json(500, { success: false, error: "Não foi possível carregar os comprovantes" });
  }
}

async function handleAdminComprovanteReview(event) {
  if (event.httpMethod !== "POST") return json(405, { success: false, error: "Método não permitido" });
  const password = String(process.env.ADMIN_PASSWORD || "").trim();
  if (!password) return json(503, { success: false, error: "ADMIN_PASSWORD não configurado no servidor" });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return json(400, { success: false, error: "Dados inválidos" }); }
  if (String(body?.password || "").trim() !== password) return json(401, { success: false, error: "Senha incorreta" });
  const key = String(body.key || "");
  if (!/^records\/\d{4}-\d{2}-\d{2}\/[a-zA-Z0-9_-]+\.json$/.test(key) || typeof body.verified !== "boolean") {
    return json(400, { success: false, error: "Comprovante ou marcação inválidos" });
  }
  try {
    const store = await getComprovantesStore(event);
    const record = await adminReadJson(store, key);
    if (!record) return json(404, { success: false, error: "Comprovante não encontrado" });
    if (body.receipt_created_at !== record.created_at) return json(409, { success: false, error: "O comprovante foi atualizado. Recarregue e confira novamente." });
    const review = { verified: body.verified, verified_at: body.verified ? new Date().toISOString() : null, receipt_created_at: record.created_at };
    await store.setJSON("reviews/" + key, review);
    return json(200, { success: true, ...review });
  } catch (error) {
    console.error("handleAdminComprovanteReview error:", error);
    return json(500, { success: false, error: "Não foi possível salvar a verificação. Tente novamente." });
  }
}

async function handleAdminComprovanteDelete(event) {
  if (event.httpMethod !== "POST") return json(405, { success: false, error: "Método não permitido" });
  const password = String(process.env.ADMIN_PASSWORD || "").trim();
  if (!password) return json(503, { success: false, error: "ADMIN_PASSWORD não configurado no servidor" });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return json(400, { success: false, error: "Dados inválidos" }); }
  if (String(body?.password || "").trim() !== password) return json(401, { success: false, error: "Senha incorreta" });
  const key = String(body.key || "");
  if (!/^records\/\d{4}-\d{2}-\d{2}\/[a-zA-Z0-9_-]+\.json$/.test(key)) return json(400, { success: false, error: "Comprovante inválido" });
  try {
    const store = await getComprovantesStore(event);
    const record = await adminReadJson(store, key);
    if (!record) return json(200, { success: true });
    if (body.receipt_created_at !== record.created_at) return json(409, { success: false, error: "O comprovante foi atualizado. Recarregue antes de excluir." });
    const fileKey = record.file_key || record.file_path;
    const filePrefix = key.replace(/^records\//, "files/").replace(/\.json$/, ".");
    if (fileKey && (!fileKey.startsWith(filePrefix) || !/^[a-zA-Z0-9]+$/.test(fileKey.slice(filePrefix.length)))) {
      return json(400, { success: false, error: "Arquivo associado inválido" });
    }
    if (fileKey) await store.delete(fileKey);
    await store.delete("reviews/" + key);
    await store.delete(key);
    return json(200, { success: true });
  } catch (error) {
    console.error("handleAdminComprovanteDelete error:", error);
    return json(500, { success: false, error: "Não foi possível concluir a exclusão. Tente novamente." });
  }
}

async function handleAdminComprovanteFile(event) {
  const adminPassword = String(process.env.ADMIN_PASSWORD || "").trim();
  if (!adminPassword) return json(503, { success: false, error: "ADMIN_PASSWORD não configurado no servidor" });

  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch { body = {}; }
  if (String(body.password || "").trim() !== adminPassword) {
    return json(401, { success: false, error: "Senha incorreta" });
  }

  const key = String(body.key || "");
  if (!key.startsWith("files/") || key.includes("..")) {
    return json(400, { success: false, error: "Arquivo inválido" });
  }

  try {
    const store = await getComprovantesStore(event);
    const [data, metadata] = await Promise.all([
      store.get(key, { type: "arrayBuffer" }),
      store.getMetadata(key),
    ]);
    if (!data) return json(404, { success: false, error: "Arquivo não encontrado" });
    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        "Content-Type": metadata?.metadata?.contentType || "application/octet-stream",
        "Content-Disposition": `inline; filename="${String(metadata?.metadata?.originalFilename || "comprovante").replace(/["\r\n]/g, "_")}"`,
        "Cache-Control": "private, no-store",
      },
      body: Buffer.from(data).toString("base64"),
    };
  } catch (e) {
    console.error("handleAdminComprovanteFile error:", e);
    return json(404, { success: false, error: "Arquivo não encontrado" });
  }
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
    const paymentType = String(fields["payment_type"] || "administrative").trim().slice(0, 50);
    const amount = Number(fields["amount"] || 0);

    if (!transactionId) return json(400, { success: false, error: "TRX da transação não informado" });
    if (!customerName) return json(400, { success: false, error: "Nome do cliente não informado" });
    if (!fileData.contentType.startsWith("image/") && fileData.contentType !== "application/pdf") {
      return json(400, { success: false, error: "Envie uma imagem ou um arquivo PDF" });
    }
    if (!fileData.data.length || fileData.data.length > MAX_COMPROVANTE_BYTES) {
      return json(400, { success: false, error: "O comprovante deve ter no máximo 4 MB" });
    }

    const rawExt = (fileData.filename.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
    const safeExt = rawExt || "bin";
    const safeTxId = transactionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "unknown";
    const now = new Date();
    const id = safeTxId;
    const dateParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(now).reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
    const dateBrt = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
    const recordKey = `records/${dateBrt}/${id}.json`;
    const fileKey = `files/${dateBrt}/${id}.${safeExt}`;
    const record = {
      id,
      transaction_id: transactionId,
      trx: transactionId,
      customer_name: customerName,
      customer_cpf: customerCpf,
      customer_email: customerEmail,
      payment_type: paymentType,
      amount: Number.isFinite(amount) && amount > 0 ? amount : null,
      original_filename: fileData.filename,
      content_type: fileData.contentType,
      size: fileData.data.length,
      file_key: fileKey,
      file_path: fileKey,
      date_brt: dateBrt,
      created_at: now.toISOString(),
    };

    const store = await getComprovantesStore(event);
    await store.set(fileKey, fileData.data, {
      metadata: { contentType: fileData.contentType, originalFilename: fileData.filename },
    });
    try {
      await store.setJSON(recordKey, record);
    } catch (e) {
      try { await store.delete(fileKey); } catch {}
      throw e;
    }

    return json(200, { success: true, id, transaction_id: transactionId });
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
    if (!verifyLaranjinhaWebhook(event)) return json(401, { ok: false, error: "Assinatura do webhook inválida" });
    recordPostback(parseBody(event));
    return json(200, { ok: true });
  }

  if (route === "/api/payment/payment.php") return handlePaymentCreate(event, PIX_PRICE_REAIS.administrative);
  if (route === "/api/payment/payment_second.php") return handlePaymentCreate(event, PIX_PRICE_REAIS.medical);
  if (route === "/api/payment/payment_fixo.php") {
    return handlePaymentCreate(event, PIX_PRICE_REAIS.administrative, {
      emissao: PIX_PRICE_REAIS.issuance,
      psicologico: PIX_PRICE_REAIS.psychological,
    });
  }
  if (route === "/api/payment/status/status.php") return handlePaymentStatus(event);
  if (route.startsWith("/api/transaction/")) return handleTransactionStatus(event);

  if (route === "/api/track_access.php") return json(200, { ok: true });
  if (route === "/api/log-access") return json(200, { ok: true });
  if (route === "/api/notify-approved") return json(200, { success: true });
  if (route === "/api/admin/comprovantes") return handleAdminComprovantes(event);
  if (route === "/api/admin/comprovantes/file") return handleAdminComprovanteFile(event);
  if (route === "/api/admin/comprovantes/review") return handleAdminComprovanteReview(event);
  if (route === "/api/admin/comprovantes/delete") return handleAdminComprovanteDelete(event);
  if (route === "/api/comprovantes/upload.php") return handleComprovanteUpload(event);

  return json(404, { status: 404, statusMsg: "Rota não encontrada", route });
};
