const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const vm = require("node:vm");

const objects = new Map();
const paymentRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.hostname === "mqvdjjbkjglaimbnpcer.supabase.co" && url.pathname.includes("/api-proxy/")) {
    assert.equal(init.headers["X-API-Key"], "test-key", "Laranjinha deve receber a chave secreta no servidor");
    if ((init.method || "GET").toUpperCase() === "POST") {
      const request = JSON.parse(init.body || "{}");
      paymentRequests.push(request);
      return Response.json({ ok: true, charge: { id: `PAY-${paymentRequests.length}`, status: "pending", qr_code: "PIX-COPIA-E-COLA", qr_code_image: "data:image/png;base64,dGVzdGU=" } }, { status: 201 });
    }
    return Response.json({ ok: true, charge: { id: url.pathname.split("/").at(-1), status: "paid" } });
  }
  const root = "/test-site/site:comprovantes";
  const key = decodeURIComponent(url.pathname.slice(root.length)).replace(/^\//, "");
  const method = (init.method || "GET").toUpperCase();

  if (method === "PUT") {
    let body = init.body;
    if (typeof body === "string") body = Buffer.from(body);
    else if (!Buffer.isBuffer(body)) body = Buffer.from(await new Response(body).arrayBuffer());
    objects.set(key, { body, metadata: init.headers["x-amz-meta-user"] || "" });
    return new Response("", { status: 200, headers: { etag: "test-etag" } });
  }
  if (!key && method === "GET") {
    const prefix = url.searchParams.get("prefix") || "";
    const blobs = [...objects.keys()].filter((item) => item.startsWith(prefix)).map((item) => ({ key: item, etag: "test-etag" }));
    return Response.json({ blobs });
  }
  const item = objects.get(key);
  if (!item) return new Response("", { status: 404 });
  const headers = { etag: "test-etag", "x-amz-meta-user": item.metadata };
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  if (method === "GET") return new Response(item.body, { status: 200, headers });
  if (method === "DELETE") {
    objects.delete(key);
    return new Response(null, { status: 204 });
  }
  return new Response("", { status: 405 });
};

process.env.ADMIN_PASSWORD = "senha-teste";
process.env.LARANJINHA_API_KEY = "test-key";
const { handler } = require("../netlify/functions/api.js");

const lambdaContext = {
  blobs: Buffer.from(JSON.stringify({ url: "https://blobs.test", token: "test-token" })).toString("base64"),
  headers: { "x-nf-site-id": "test-site", "x-nf-deploy-id": "test-deploy" },
};

function event(path, properties = {}) {
  return { ...lambdaContext, httpMethod: "POST", path, ...properties, headers: { ...lambdaContext.headers, ...(properties.headers || {}) } };
}

function multipart(fields, file) {
  const boundary = `----test-${Math.random().toString(36).slice(2)}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="comprovante"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  chunks.push(file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat(chunks).toString("base64"),
    isBase64Encoded: true,
  };
}

async function upload(fields, file) {
  return handler(event("/api/comprovantes/upload.php", multipart(fields, file)));
}

(async () => {
  const customer = { customer_name: "Cliente Teste", customer_cpf: "12345678901", customer_email: "cliente@example.com" };
  const paymentCases = [
    ["/api/payment/payment.php", {}, 95.6],
    ["/api/payment/payment_second.php", { payment_type: "medical" }, 117.9],
    ["/api/payment/payment_fixo.php", { payment_type: "emissao" }, 150],
    ["/api/payment/payment_fixo.php", { payment_type: "psicologico" }, 127],
  ];
  for (const [path, extra, expectedAmount] of paymentCases) {
    const response = await handler(event(path, { body: JSON.stringify({ ...customer, amount: 1, ...extra }) }));
    const body = JSON.parse(response.body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(body.amount, expectedAmount, `${path} deve gerar o valor correto`);
  }
  assert.deepEqual(paymentRequests.map(({ amount_cents }) => amount_cents), [9560, 11790, 15000, 12700]);
  assert.ok(paymentRequests.every(({ payer }) => payer?.name === customer.customer_name && payer?.document === customer.customer_cpf));
  const paid = await handler(event("/api/payment/status/status.php", { rawUrl: "https://site.test/api/payment/status/status.php?id=PAY-1" }));
  assert.equal(JSON.parse(paid.body).status, "paid", "consulta simulada deve reconhecer pagamento");

  process.env.LARANJINHA_WEBHOOK_SECRET = "webhook-secret-test";
  const webhookBody = JSON.stringify({ id: "DELIVERY-1", event: "sale.paid", data: { intent_id: "PAY-1", amount_cents: 9560 } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac("sha256", process.env.LARANJINHA_WEBHOOK_SECRET).update(`${timestamp}.${webhookBody}`).digest("hex");
  const webhookHeaders = { "x-laranjinha-timestamp": timestamp, "x-laranjinha-signature": `t=${timestamp},v1=${signature}` };
  const acceptedWebhook = await handler(event("/api/pix/postback", { body: webhookBody, headers: webhookHeaders }));
  assert.equal(acceptedWebhook.statusCode, 200, "webhook assinado da Laranjinha deve ser aceito");
  const rejectedWebhook = await handler(event("/api/pix/postback", { body: webhookBody, headers: { ...webhookHeaders, "x-laranjinha-signature": `t=${timestamp},v1=${"0".repeat(64)}` } }));
  assert.equal(rejectedWebhook.statusCode, 401, "webhook com assinatura inválida deve ser rejeitado");
  delete process.env.LARANJINHA_WEBHOOK_SECRET;

  const denied = await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "errada", date: "2026-09-10" }) }));
  assert.equal(denied.statusCode, 401, "painel deve rejeitar senha incorreta");

  const common = { transaction_id: "TRX-SEGUNDA-127", customer_name: "Cliente Teste", customer_cpf: "12345678901", customer_email: "cliente@example.com", payment_type: "issuance", amount: "127" };
  const png = await upload(common, { name: "comprovante.png", type: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
  assert.equal(png.statusCode, 200, png.body);

  const recordEntry = [...objects.entries()].find(([key]) => key.includes("records/") && key.endsWith("TRX-SEGUNDA-127.json"));
  assert.ok(recordEntry, "registro da segunda taxa deve ser salvo");
  const record = JSON.parse(recordEntry[1].body.toString());
  assert.equal(record.amount, 127);
  assert.equal(record.payment_type, "issuance");

  const list = await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "senha-teste", date: record.date_brt }) }));
  const listBody = JSON.parse(list.body);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(listBody.total, 1);
  assert.equal(listBody.comprovantes[0].transaction_id, common.transaction_id);

  const read = await handler(event("/api/admin/comprovantes/file", { body: JSON.stringify({ password: "senha-teste", key: record.file_key }) }));
  assert.equal(read.statusCode, 200);
  assert.equal(read.headers["Content-Type"], "image/png");
  assert.equal(read.isBase64Encoded, true);

  const reviewPath = "/api/admin/comprovantes/review";
  const reviewBody = { password: "senha-teste", key: recordEntry[0], receipt_created_at: record.created_at, verified: true };
  const reviewRequest = (overrides = {}) => handler(event(reviewPath, { body: JSON.stringify({ ...reviewBody, ...overrides }) }));
  assert.equal((await reviewRequest({ password: "errada" })).statusCode, 401);
  assert.equal((await reviewRequest({ key: "records/../../secret.json" })).statusCode, 400);
  assert.equal((await reviewRequest({ verified: "true" })).statusCode, 400);
  assert.equal((await reviewRequest({ key: "records/2026-01-01/MISSING.json" })).statusCode, 404);
  assert.equal((await reviewRequest({ receipt_created_at: "old" })).statusCode, 409);
  assert.equal((await handler(event(reviewPath, { httpMethod: "GET" }))).statusCode, 405);
  const marked = await reviewRequest();
  assert.equal(marked.statusCode, 200, marked.body);
  assert.equal(JSON.parse(marked.body).verified, true);
  const getReviewRows = async () => JSON.parse((await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "senha-teste", date: record.date_brt }) }))).body).comprovantes;
  assert.equal((await getReviewRows())[0].verified, true, "verificação deve persistir após nova listagem");
  assert.ok((await getReviewRows())[0].verified_at);
  assert.equal(objects.get(recordEntry[0]).body.toString(), recordEntry[1].body.toString(), "verificação não pode modificar o comprovante original");
  assert.equal((await reviewRequest({ verified: false })).statusCode, 200);
  assert.equal((await getReviewRows())[0].verified, false);
  await reviewRequest();

  const retry = await upload(common, { name: "comprovante.png", type: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]) });
  assert.equal(retry.statusCode, 200, retry.body);
  const afterRetry = await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "senha-teste", date: record.date_brt }) }));
  assert.equal(JSON.parse(afterRetry.body).total, 1, "reenvio do mesmo TRX não deve duplicar o registro");
  assert.equal(JSON.parse(afterRetry.body).comprovantes[0].verified, false, "novo envio deve exigir nova conferência");

  const proofCases = [
    [{ ...common, transaction_id: "TRX-ADMIN", payment_type: "administrative", amount: "95.6" }, { name: "admin.jpg", type: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]) }],
    [{ ...common, transaction_id: "TRX-MEDICAL", payment_type: "medical", amount: "127" }, { name: "medical.webp", type: "image/webp", data: Buffer.from("RIFFtestWEBP") }],
    [{ ...common, transaction_id: "TRX-PSYCHOLOGICAL", payment_type: "psychological", amount: "127" }, { name: "psychological.pdf", type: "application/pdf", data: Buffer.from("%PDF-1.4 test") }],
  ];
  for (const [fields, file] of proofCases) {
    const response = await upload(fields, file);
    assert.equal(response.statusCode, 200, response.body);
  }
  const allProofs = await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "senha-teste", date: record.date_brt }) }));
  const savedRows = JSON.parse(allProofs.body).comprovantes;
  assert.equal(savedRows.length, 4, "as quatro modalidades de comprovante devem aparecer no painel");
  assert.deepEqual(new Set(savedRows.map(({ payment_type }) => payment_type)), new Set(["administrative", "medical", "issuance", "psychological"]));
  const target = savedRows.find(row => row.transaction_id === "TRX-ADMIN");
  const deletePath = "/api/admin/comprovantes/delete";
  const deletion = overrides => handler(event(deletePath, { body: JSON.stringify({
    password: "senha-teste", key: target.record_key, receipt_created_at: target.created_at, ...overrides,
  }) }));
  await handler(event(reviewPath, { body: JSON.stringify({ password: "senha-teste", key: target.record_key, receipt_created_at: target.created_at, verified: true }) }));
  assert.equal((await deletion({ password: "incorrect" })).statusCode, 401);
  assert.equal((await deletion({ key: "records/../../secret" })).statusCode, 400);
  assert.equal((await deletion({ receipt_created_at: "stale" })).statusCode, 409);
  assert.equal((await handler(event(deletePath, { httpMethod: "GET" }))).statusCode, 405);
  assert.ok(objects.has(target.file_key), "requisições recusadas não podem excluir arquivo");
  const otherObjects = [...objects.entries()].filter(([key]) => ![target.record_key, target.file_key, "reviews/" + target.record_key].includes(key));
  const deleted = await deletion({});
  assert.equal(deleted.statusCode, 200, deleted.body);
  for (const key of [target.record_key, target.file_key, "reviews/" + target.record_key]) assert.equal(objects.has(key), false);
  for (const [key, value] of otherObjects) assert.deepEqual(objects.get(key), value, "exclusão não deve modificar outros comprovantes");
  assert.equal((await getReviewRows()).length, 3);
  assert.equal((await deletion({})).statusCode, 200, "repetir exclusão deve ser seguro");
  assert.equal(paymentRequests.length, 4, "excluir comprovante não pode chamar criação de pagamento");

  const invalid = await upload({ ...common, transaction_id: "TRX-TXT" }, { name: "arquivo.txt", type: "text/plain", data: Buffer.from("x") });
  assert.equal(invalid.statusCode, 400);

  const oversized = await upload({ ...common, transaction_id: "TRX-LARGE" }, { name: "grande.jpg", type: "image/jpeg", data: Buffer.alloc(4 * 1024 * 1024 + 1) });
  assert.equal(oversized.statusCode, 400);

  const bundlePath = "mirror_raavonerno29_v2/assets/assets/index-20260910-flowfix.js";
  const adminHtml = fs.readFileSync("mirror_raavonerno29_v2/pages/admin/index.html", "utf8");
  const adminScript = adminHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(adminScript);
  const filterSource = adminScript.slice(adminScript.indexOf("  function normalizeSearch"), adminScript.indexOf("    searchSummary.textContent")) + "return rows; }";
  const searchContext = { loadedRows: [
    { customer_name: "José Silva", customer_cpf: "12345678901", customer_email: "jose@example.com", transaction_id: "TRX-ONE", verified: true },
    { customer_name: "Ana", customer_cpf: "98765432100", transaction_id: "TRX-TWO", verified: false },
  ], searchInput: { value: "JOSE" }, reviewFilter: { value: "all" } };
  vm.createContext(searchContext);
  vm.runInContext(filterSource, searchContext);
  assert.equal(searchContext.applyFilters()[0].transaction_id, "TRX-ONE");
  searchContext.searchInput.value = "123.456.789-01";
  assert.equal(searchContext.applyFilters().length, 1);
  searchContext.searchInput.value = "trx-two";
  assert.equal(searchContext.applyFilters()[0].customer_name, "Ana");
  searchContext.reviewFilter.value = "verified";
  assert.equal(searchContext.applyFilters().length, 0);
  searchContext.searchInput.value = "";
  assert.equal(searchContext.applyFilters().length, 1);
  searchContext.reviewFilter.value = "pending";
  assert.equal(searchContext.applyFilters()[0].customer_name, "Ana");
  const bundle = fs.readFileSync(bundlePath, "utf8");
  const browserStorage = new Map();
  const browserContext = {
    localStorage: {
      getItem: (key) => browserStorage.has(key) ? browserStorage.get(key) : null,
      setItem: (key, value) => browserStorage.set(key, String(value)),
      removeItem: (key) => browserStorage.delete(key),
    },
    Zs: { toDataURL: async (pix) => `qr:${pix}` },
  };
  vm.createContext(browserContext);
  vm.runInContext(bundle.slice(bundle.indexOf("function paymentStageRead"), bundle.indexOf("function PaymentReceiptFallback")), browserContext);
  browserContext.paymentStageWrite("stage", { transaction_id: "TRX-RESTORE", pix_code: "PIX-RESTORE" }, "123.456.789-01");
  assert.equal(JSON.parse(browserStorage.get("stage"))._customer_cpf, "12345678901", "CPF salvo deve ser normalizado");
  let restoredPayment = null;
  let restoredQr = null;
  assert.equal(await browserContext.paymentStageRestore("stage", (value) => { restoredPayment = value; }, (value) => { restoredQr = value; }, "12345678901"), true, "retorno do banco deve restaurar o PIX existente");
  assert.equal(restoredPayment.transaction_id, "TRX-RESTORE");
  assert.equal(restoredQr, "qr:PIX-RESTORE");
  assert.equal(await browserContext.paymentStageRestore("stage", () => {}, () => {}, "99999999999"), false, "outro CPF não pode restaurar a transação");
  assert.equal(browserStorage.has("stage"), false, "transação de outro CPF deve ser removida");
  const chatFlow = bundle.indexOf("function OE()");
  const uploadCall = bundle.indexOf('fetch("/api/comprovantes/upload.php"', chatFlow);
  const successCheck = bundle.indexOf("if (!Y.ok || !ge.success)", uploadCall);
  const nextScreen = bundle.indexOf('e("/success")', uploadCall);
  assert.ok(uploadCall >= 0 && successCheck > uploadCall && nextScreen > successCheck, "a próxima taxa só deve abrir após o upload confirmado");

  assert.ok(bundle.includes("setTimeout(() => setFallbackReady(!0), 6e4)"), "primeiro comprovante deve aguardar 1 minuto");
  assert.ok(bundle.includes("setTimeout(() => a(!0), 105e3)"), "demais comprovantes devem aguardar 1 minuto e 45 segundos");
  assert.ok(bundle.includes('border-2 border-[#1351B4] rounded-xl p-4 bg-blue-50 shadow-md') && bundle.includes('bg-green-600 hover:bg-green-700'), "fallback das demais taxas deve ter destaque visual");
  assert.ok(bundle.includes('v.current = t === "paid"') && bundle.includes('if (!S || t === "paid" || !i) return null') && bundle.includes('v.current || (paymentStageClear(stageKey), o(n))'), "confirmação automática deve prevalecer durante o upload");
  assert.ok(bundle.includes('nextPath: "/pagamento-psicologico", paymentType: "medical", amount: 117.9'), "exame médico deve continuar para psicológico");
  assert.ok(bundle.includes('nextPath: "/pagamento-emissao", paymentType: "psychological", amount: 127'), "psicológico deve continuar para emissão");
  assert.ok(bundle.includes('nextPath: "/cadastro-concluido", paymentType: "issuance", amount: 150'), "emissão deve concluir o cadastro");

  const component = (start, end) => bundle.slice(bundle.indexOf(start), bundle.indexOf(end));
  const medicalFrontend = component("function gp()", "function gEmissao()");
  const issuanceFrontend = component("function gEmissao()", "function gPsicologico()");
  const psychologicalFrontend = component("function gPsicologico()", "function aj(");
  assert.ok(medicalFrontend.includes("amount: 117.9") && medicalFrontend.includes("R$ 117,90") && !medicalFrontend.includes("R$ 127,00"), "médico: tela e PIX devem usar 117,90");
  assert.ok(psychologicalFrontend.includes("amount: 127") && psychologicalFrontend.includes("R$ 127,00") && !psychologicalFrontend.includes("R$ 150,00"), "psicológico: tela e PIX devem usar 127");
  assert.ok(issuanceFrontend.includes("amount: 150") && issuanceFrontend.includes("R$ 150,00") && !issuanceFrontend.includes("R$ 127,00"), "emissão: tela e PIX devem usar 150");
  const chatFrontend = bundle.slice(chatFlow);
  assert.ok(chatFrontend.includes('W.append("amount", String((m == null ? void 0 : m.amount) || 95.6))') && chatFrontend.includes("R$ 95,60"), "administrativa: tela e comprovante devem usar 95,60");
  assert.ok(bundle.includes('e === "cnh_chat_flow_v2" ? localStorage.getItem(e) : sessionStorage.getItem(e)'), "etapa inicial deve ser recuperada do localStorage");
  assert.ok(bundle.includes('localStorage.setItem(e, t), sessionStorage.removeItem(e)'), "sessão antiga deve migrar para localStorage");
  assert.ok(chatFrontend.includes('ge(), B = setInterval(ge, 3e3)'), "status deve ser consultado imediatamente antes do polling");
  for (const eventName of ["visibilitychange", "focus", "pageshow", "online"]) {
    assert.ok(chatFrontend.includes(`addEventListener("${eventName}"`), `retorno deve consultar status em ${eventName}`);
    assert.ok(chatFrontend.includes(`removeEventListener("${eventName}"`), `listener ${eventName} deve ser removido`);
  }
  assert.ok(bundle.includes('localStorage.setItem(e, JSON.stringify({ ...t, _customer_cpf: String(n || "").replace(/\\D/g, "") }))'), "PIX das demais etapas deve ser salvo no localStorage e vinculado ao CPF");
  assert.ok(bundle.includes('if (s._customer_cpf !== String(r || "").replace(/\\D/g, "")) return paymentStageClear(e), !1'), "PIX persistido de outro CPF deve ser descartado");
  for (const [frontend, key] of [[medicalFrontend, "cnh_payment_medical_v1"], [psychologicalFrontend, "cnh_payment_psychological_v1"], [issuanceFrontend, "cnh_payment_issuance_v1"]]) {
    assert.ok(frontend.includes(`paymentStageRestore("${key}", n, d, b.cpf)`), `${key} deve restaurar a mesma transação ao retornar`);
    assert.ok(frontend.includes(`paymentStageWrite("${key}", j, b.cpf)`), `${key} deve persistir a transação antes de exibi-la`);
    assert.ok(frontend.includes(`storageKey: "${key}"`), `${key} deve ser limpo após confirmação ou comprovante`);
    assert.ok(frontend.includes(`return paymentStageClear("${key}"), c("Transação expirada ou cancelada.`), `${key} expirada deve ser descartada para permitir nova tentativa`);
  }
  const fallbackFrontend = component("function PaymentReceiptFallback", "function gp()");
  assert.ok(fallbackFrontend.includes("C(), b = setInterval(C, 5e3)"), "demais taxas devem consultar imediatamente e continuar consultando");
  for (const eventName of ["visibilitychange", "focus", "pageshow", "online"]) {
    assert.ok(fallbackFrontend.includes(`addEventListener("${eventName}"`), `demais taxas devem consultar no evento ${eventName}`);
    assert.ok(fallbackFrontend.includes(`removeEventListener("${eventName}"`), `listener secundário ${eventName} deve ser removido`);
  }

  const htmlFiles = fs.readdirSync("mirror_raavonerno29_v2/pages", { recursive: true }).filter((file) => file.endsWith(".html"));
  const allHtml = htmlFiles.map((file) => fs.readFileSync(`mirror_raavonerno29_v2/pages/${file}`, "utf8")).join("\n");
  assert.equal((allHtml.match(/index-20260910-flowfix\.js/g) || []).length, 13, "as 13 páginas do funil devem carregar o bundle novo");
  assert.ok(!allHtml.includes("index-20260329-aprfix.js"), "nenhuma página pode carregar o bundle antigo");

  console.log("All receipt checks passed: auth, PNG, second-fee metadata, admin list/read, retry, PDF, type, size and next-screen order");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
