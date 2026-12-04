(() => {
  const originalFetch = window.fetch.bind(window);
  const paymentPaths = new Set([
    "/api/payment/payment.php",
    "/api/payment/payment_second.php",
    "/api/payment/payment_fixo.php",
  ]);

  async function fingerprint(value) {
    const bytes = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  window.fetch = async (input, init = {}) => {
    const inputUrl = input instanceof Request ? input.url : String(input);
    const url = new URL(inputUrl, window.location.href);
    const method = String(init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!paymentPaths.has(url.pathname) || method !== "POST" || typeof init.body !== "string") {
      return originalFetch(input, init);
    }

    const payload = JSON.parse(init.body);
    const userData = JSON.parse(localStorage.getItem("userData") || "{}");
    const birthDate = userData.dataNascimento || userData.data_nascimento || userData.birthDate || userData.birth_date;
    if (!payload.birthDate && birthDate) payload.birthDate = birthDate;

    const body = JSON.stringify(payload);
    const keyName = `pix-idempotency:${url.pathname}:${await fingerprint(body)}`;
    const idempotencyKey = sessionStorage.getItem(keyName) || crypto.randomUUID();
    sessionStorage.setItem(keyName, idempotencyKey);

    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers || {}).forEach((value, key) => headers.set(key, value));
    headers.set("Content-Type", "application/json");
    headers.set("Idempotency-Key", idempotencyKey);

    const requestInit = { ...init, headers, body };
    const response = input instanceof Request
      ? await originalFetch(new Request(input, requestInit))
      : await originalFetch(input, requestInit);

    if (response.ok) {
      const result = await response.clone().json();
      if (result?.pix_code) sessionStorage.removeItem(keyName);
    } else if (response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 422) {
      sessionStorage.removeItem(keyName);
    }

    return response;
  };
})();
