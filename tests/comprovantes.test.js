const assert = require("node:assert/strict");
const fs = require("node:fs");

const objects = new Map();
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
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
    return new Response("", { status: 204 });
  }
  return new Response("", { status: 405 });
};

process.env.ADMIN_PASSWORD = "senha-teste";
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

  const retry = await upload(common, { name: "comprovante.png", type: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]) });
  assert.equal(retry.statusCode, 200, retry.body);
  const afterRetry = await handler(event("/api/admin/comprovantes", { body: JSON.stringify({ password: "senha-teste", date: record.date_brt }) }));
  assert.equal(JSON.parse(afterRetry.body).total, 1, "reenvio do mesmo TRX não deve duplicar o registro");

  const pdf = await upload({ ...common, transaction_id: "TRX-PDF" }, { name: "comprovante.pdf", type: "application/pdf", data: Buffer.from("%PDF-1.4 test") });
  assert.equal(pdf.statusCode, 200, pdf.body);

  const invalid = await upload({ ...common, transaction_id: "TRX-TXT" }, { name: "arquivo.txt", type: "text/plain", data: Buffer.from("x") });
  assert.equal(invalid.statusCode, 400);

  const oversized = await upload({ ...common, transaction_id: "TRX-LARGE" }, { name: "grande.jpg", type: "image/jpeg", data: Buffer.alloc(4 * 1024 * 1024 + 1) });
  assert.equal(oversized.statusCode, 400);

  const bundle = fs.readFileSync("mirror_raavonerno29_v2/assets/assets/index-20260329-aprfix.js", "utf8");
  const uploadCall = bundle.indexOf('fetch("/api/comprovantes/upload.php"');
  const successCheck = bundle.indexOf("if (!Y.ok || !ge.success)", uploadCall);
  const nextScreen = bundle.indexOf('e("/pagamento-emissao")', uploadCall);
  assert.ok(uploadCall >= 0 && successCheck > uploadCall && nextScreen > successCheck, "a próxima taxa só deve abrir após o upload confirmado");

  console.log("All receipt checks passed: auth, PNG, second-fee metadata, admin list/read, retry, PDF, type, size and next-screen order");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
