import argparse
import json
import mimetypes
import os
import random
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import requests

ENV_PATH = Path(__file__).with_name('.env')


def load_env_file(env_path: Path):
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding='utf-8').splitlines():
        line = raw_line.lstrip('\ufeff').strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        key = key.strip()
        value = value.strip()
        if key and not os.environ.get(key):
            os.environ[key] = value


load_env_file(ENV_PATH)

CPF_API_PRIMARY_BASE = os.environ.get('CPF_API_PRIMARY_BASE', '')
CPF_API_PRIMARY_TOKEN = os.environ.get('CPF_API_PRIMARY_TOKEN', '')
CPF_API_FALLBACK_BASE = os.environ.get('CPF_API_FALLBACK_BASE', '')
CPF_API_FALLBACK_TOKEN = os.environ.get('CPF_API_FALLBACK_TOKEN', '')
CPF_API_LOOKUP_BASE = os.environ.get('CPF_API_LOOKUP_BASE', 'http://109.199.97.232:3000/api/consulta')
CPF_API_LOOKUP_KEY = os.environ.get('CPF_API_LOOKUP_KEY', '')
SNOOP_CPF_API_BASE = os.environ.get('SNOOP_CPF_API_BASE', 'https://snoopintelligence.cloud/api/v2/generic/cpf')
SNOOP_CPF_API_TOKEN = os.environ.get('SNOOP_CPF_API_TOKEN', '')

BLACKCAT_API_BASE = os.environ.get('BLACKCAT_API_BASE', 'https://api.blackcatoficial.com/api')
BLACKCAT_API_KEY = os.environ.get('BLACKCAT_API_KEY', '')
BLACKCAT_POSTBACK_URL = os.environ.get('BLACKCAT_POSTBACK_URL', '')
DEFAULT_BLACKCAT_API_BASE = 'https://api.blackcatoficial.com/api'

PIX_AMOUNT_CENTS = int(os.environ.get('PIX_AMOUNT_CENTS', '9560') or '9560')
PIX_EXPIRES_IN_DAYS = int(os.environ.get('PIX_EXPIRES_IN_DAYS', '1') or '1')
PIX_ITEM_TITLE = os.environ.get('PIX_ITEM_TITLE', 'pagamento pix')
PIX_PRICE_REAIS = {
    'administrative': 95.6,
    'medical': 117.9,
    'issuance': 127,
    'psychological': 150,
}
PAID_STATUS_VALUES = {'paid', 'approved', 'succeeded', 'success', 'completed', 'confirmed', 'pago'}

PIX_STATUS_BY_TXID = {}
SNOOP_TOKEN_CURSOR = 0


def read_int(value, fallback):
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


CPF_API_PRIMARY_TIMEOUT = read_int(os.environ.get('CPF_API_PRIMARY_TIMEOUT_MS'), 5000) / 1000
CPF_API_FALLBACK_TIMEOUT = read_int(os.environ.get('CPF_API_FALLBACK_TIMEOUT_MS'), 15000) / 1000
CPF_API_LOOKUP_TIMEOUT = read_int(os.environ.get('CPF_API_LOOKUP_TIMEOUT_MS'), 15000) / 1000
SNOOP_CPF_API_TIMEOUT = read_int(os.environ.get('SNOOP_CPF_API_TIMEOUT_MS'), 15000) / 1000


def digits_only(value, max_len=None):
    text = ''.join(ch for ch in str(value or '') if ch.isdigit())
    return text[:max_len] if max_len else text


def parse_amount_cents(raw_amount):
    if raw_amount is None:
        return PIX_AMOUNT_CENTS
    if isinstance(raw_amount, str):
        cleaned = raw_amount.strip().replace('R$', '').replace(' ', '').replace('.', '').replace(',', '.')
        try:
            return max(1, int(round(float(cleaned) * 100)))
        except Exception:
            return PIX_AMOUNT_CENTS
    try:
        value = float(raw_amount)
    except Exception:
        return PIX_AMOUNT_CENTS
    if value >= 1000 and float(value).is_integer():
        return int(value)
    return max(1, int(round(value * 100)))


def parse_utm_fields(query):
    result = {}
    if not query:
        return result
    params = parse_qs(str(query), keep_blank_values=False)
    for key in ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']:
        values = params.get(key)
        if values and values[0]:
            result[key] = values[0]
    return result


def parse_list_env(value):
    normalized = str(value or '').replace(';', ',').replace('|', ',').replace('\n', ',').replace('\r', ',')
    return [item.strip().strip('"\'') for item in normalized.split(',') if item.strip()]


def normalize_payment_status(value):
    return str(value or '').strip().lower()


def normalize_blackcat_base(value):
    return str(value or DEFAULT_BLACKCAT_API_BASE).strip().strip('"\'').rstrip('/')


def is_paid_status(value):
    return normalize_payment_status(value) in PAID_STATUS_VALUES


def deep_find_first(payload, key_names):
    search_keys = {str(name).lower() for name in (key_names or [])}
    queue = [payload]

    while queue:
        current = queue.pop(0)
        if isinstance(current, dict):
            for key, value in current.items():
                if str(key).lower() in search_keys and value not in (None, ''):
                    return value
                if isinstance(value, (dict, list)):
                    queue.append(value)
        elif isinstance(current, list):
            for value in current:
                if isinstance(value, (dict, list)):
                    queue.append(value)
    return ''


def has_cpf_provider_error(payload):
    if not isinstance(payload, dict):
        return True
    if payload.get('success') is False:
        return True
    if payload.get('status') is False:
        return True
    if payload.get('erro') or payload.get('error'):
        return True
    try:
        provider_status = int(payload.get('status'))
        if provider_status >= 400:
            return True
    except (TypeError, ValueError):
        pass
    return False


def extract_cpf_data(payload):
    root = payload or {}
    base = (
        root.get('DADOS')
        or root.get('dados')
        or root.get('data')
        or root.get('body')
        or root.get('result')
        or root.get('results')
        or root.get('Result')
        or root.get('DadosBasicos')
        or root.get('dadosBasicos')
        or root.get('dados_basicos')
        or root
    )
    saraiva = base.get('saraiva') if isinstance(base.get('saraiva'), dict) else {}
    nome = (
        base.get('nome')
        or base.get('name')
        or base.get('nome_da_pf')
        or base.get('nome_pf')
        or base.get('nomePessoaFisica')
        or deep_find_first(root, ['nome', 'name', 'nome_da_pf', 'nome_pf', 'nomePessoaFisica', 'PacienteNome'])
        or ''
    )
    data_nasc = (
        base.get('data_nascimento')
        or base.get('dataNascimento')
        or base.get('data_de_nascimento')
        or base.get('birth_date')
        or saraiva.get('birth_date')
        or base.get('nascimento')
        or base.get('dt_nascimento')
        or base.get('dtNascimento')
        or base.get('NASC')
        or base.get('DATA_NASC')
        or deep_find_first(root, ['data_nascimento', 'dataNascimento', 'data_de_nascimento', 'birth_date', 'nascimento', 'dt_nascimento', 'dtNascimento', 'PacienteDataNascimento'])
        or ''
    )
    nome_mae = (
        base.get('nome_mae')
        or base.get('nomeMae')
        or base.get('nome_da_mae')
        or base.get('mae')
        or base.get('mae_nome')
        or base.get('mother_name')
        or base.get('motherName')
        or deep_find_first(root, ['nome_mae', 'nomeMae', 'nome_da_mae', 'mae', 'mae_nome', 'mother_name', 'motherName', 'PacienteNomeMae'])
        or ''
    )
    sexo = base.get('sexo') or base.get('genero') or base.get('gender') or deep_find_first(root, ['sexo', 'genero', 'gender', 'PacienteEnumSexoBiologico']) or ''
    cpf = (
        base.get('cpf')
        or base.get('documento')
        or base.get('document')
        or base.get('numero_de_cpf')
        or base.get('cpf_number')
        or deep_find_first(root, ['cpf', 'documento', 'document', 'numero_de_cpf', 'cpf_number', 'PacienteCpf'])
        or ''
    )
    return {
        'cpf': digits_only(cpf, 11),
        'nome': nome,
        'NOME': nome,
        'nome_mae': nome_mae,
        'data_nascimento': data_nasc,
        'DATA_NASC': data_nasc,
        'NASC': data_nasc,
        'sexo': sexo,
    }


def has_useful_cpf_data(dados):
    return bool(str((dados or {}).get('nome') or '').strip())


def do_cpf_request(url, timeout):
    try:
        resp = requests.get(url, headers={'User-Agent': 'Mozilla/5.0'}, timeout=timeout)
        try:
            payload = resp.json() if resp.text else {}
        except Exception:
            payload = {'raw': resp.text}
        return {'ok': resp.ok, 'status': resp.status_code, 'payload': payload}
    except Exception as exc:
        return {'ok': False, 'status': 502, 'payload': {'error': str(exc)}}


def fetch_cpf_data(cpf):
    global SNOOP_TOKEN_CURSOR
    raw_snoop_tokens = [
        os.environ.get('SNOOP_CPF_API_TOKEN_1', ''),
        os.environ.get('SNOOP_CPF_API_TOKEN_2', ''),
        os.environ.get('SNOOP_CPF_API_TOKEN_3', ''),
    ] + parse_list_env(os.environ.get('SNOOP_CPF_API_TOKENS') or '') + parse_list_env(SNOOP_CPF_API_TOKEN)
    snoop_tokens = []
    for token in raw_snoop_tokens:
        cleaned_token = str(token or '').strip().strip('"\'')
        if cleaned_token and cleaned_token not in snoop_tokens:
            snoop_tokens.append(cleaned_token)
    snoop_start = SNOOP_TOKEN_CURSOR % len(snoop_tokens) if snoop_tokens else 0
    if snoop_tokens:
        SNOOP_TOKEN_CURSOR += 1
    snoop_providers = [
        {
            'source': 'snoopintelligence',
            'url': f'{SNOOP_CPF_API_BASE.rstrip("/")}?cpf={quote(cpf, safe="")}&token={quote(snoop_tokens[(snoop_start + index) % len(snoop_tokens)], safe="")}',
            'timeout': SNOOP_CPF_API_TIMEOUT,
        }
        for index in range(len(snoop_tokens))
    ]
    providers = [
        {
            'source': 'cpf-lookup',
            'enabled': bool(CPF_API_LOOKUP_BASE and CPF_API_LOOKUP_KEY),
            'url': (
                f'{CPF_API_LOOKUP_BASE.rstrip("/")}'
                f'{"&" if "?" in CPF_API_LOOKUP_BASE else "?"}key={quote(CPF_API_LOOKUP_KEY, safe="")}'
                f'&cpf={quote(cpf, safe="")}'
            ),
            'timeout': CPF_API_LOOKUP_TIMEOUT,
        },
        *snoop_providers,
        {
            'source': 'formulario-cliente-exclusivo',
            'enabled': bool(CPF_API_FALLBACK_BASE),
            'url': (
                f'{CPF_API_FALLBACK_BASE.rstrip("/")}'
                f'{"&" if "?" in CPF_API_FALLBACK_BASE else "?"}cpf={quote(cpf, safe="")}'
                f'{"&token=" + quote(CPF_API_FALLBACK_TOKEN, safe="") if CPF_API_FALLBACK_TOKEN else ""}'
            ),
            'timeout': CPF_API_FALLBACK_TIMEOUT,
        },
        {
            'source': 'workbuscas',
            'enabled': bool(CPF_API_PRIMARY_BASE and CPF_API_PRIMARY_TOKEN),
            'url': f'{CPF_API_PRIMARY_BASE.rstrip("/")}?token={quote(CPF_API_PRIMARY_TOKEN, safe="")}&modulo=cpf&consulta={quote(cpf, safe="")}',
            'timeout': CPF_API_PRIMARY_TIMEOUT,
        },
    ]

    last_failure = None
    for provider in providers:
        if provider.get('enabled') is False:
            continue
        result = do_cpf_request(provider['url'], provider['timeout'])
        if not result.get('ok') or has_cpf_provider_error(result.get('payload')):
            last_failure = {'source': provider['source'], 'status': result.get('status', 502), 'payload': result.get('payload') or {}}
            continue

        dados = extract_cpf_data(result.get('payload') or {})
        if not has_useful_cpf_data(dados):
            last_failure = {'source': provider['source'], 'status': result.get('status', 502), 'payload': result.get('payload') or {}}
            continue

        return {
            'ok': True,
            'source': provider['source'],
            'status': result.get('status', 200),
            'dados': dados,
            'raw': result.get('payload') or {},
        }

    return {'ok': False, **(last_failure or {'status': 502, 'payload': {'error': 'Falha ao consultar CPF'}})}


def normalize_asset_pix_response(payload):
    root = payload.get('data') if isinstance(payload, dict) and isinstance(payload.get('data'), dict) else (payload or {})
    pix = root.get('pix') if isinstance(root.get('pix'), dict) else {}
    payment_data = root.get('paymentData') if isinstance(root.get('paymentData'), dict) else {}
    pix_copy = (
        payment_data.get('copyPaste')
        or pix.get('copyPaste')
        or pix.get('pixCopyPaste')
        or deep_find_first(root, ['pixCopyPaste', 'pixCopiaECola', 'copyPaste', 'pixCode', 'brCode', 'emv', 'qrcode'])
    )
    pix_qr_code = pix.get('qrcode') or pix.get('qrCode') or payment_data.get('qrCode') or deep_find_first(root, ['pixQrCode', 'qrCode', 'qrcode'])
    pix_qr_image = deep_find_first(
        root,
        ['pixQrCodeImage', 'qrCodeImage', 'qrcodeImage', 'qrCodeBase64', 'qrcodeBase64'],
    ) or pix.get('qrcodeUrl') or pix.get('qrcode_url') or payment_data.get('qrCodeBase64')

    if not pix_qr_image and isinstance(pix_qr_code, str) and pix_qr_code:
        pix_qr_image = pix_qr_code

    if isinstance(pix_qr_image, str) and pix_qr_image:
        candidate = pix_qr_image.strip()
        is_url = candidate.lower().startswith(('http://', 'https://'))
        is_data_url = candidate.lower().startswith('data:image/')
        is_base64 = (
            len(candidate) > 100
            and len(candidate) % 4 == 0
            and all(ch.isalnum() or ch in '+/=\r\n' for ch in candidate)
        )
        if is_base64:
            pix_qr_image = f'data:image/png;base64,{candidate}'
        elif not is_url and not is_data_url:
            pix_qr_image = ''

    return {
        'transactionId': deep_find_first(root, ['transactionId', 'id']),
        'status': deep_find_first(root, ['status', 'paymentStatus', 'transactionStatus']),
        'amount': deep_find_first(root, ['amount', 'value']),
        'expiresAt': pix.get('expirationDate') or pix.get('expiration_date') or payment_data.get('expiresAt') or deep_find_first(root, ['expiresAt', 'dueDate', 'expirationDate']),
        'paymentUrl': deep_find_first(root, ['paymentUrl', 'invoiceUrl', 'checkoutUrl', 'receiptUrl']),
        'pixCopyPaste': pix_copy,
        'pixQrCode': pix_qr_code,
        'pixQrCodeImage': pix_qr_image,
    }


def get_blackcat_credentials():
    api_base = normalize_blackcat_base(os.getenv('BLACKCAT_API_BASE') or BLACKCAT_API_BASE)
    api_key = (os.getenv('BLACKCAT_API_KEY') or BLACKCAT_API_KEY).strip()
    return api_base, api_key


def create_blackcat_pix(data):
    api_base, api_key = get_blackcat_credentials()

    if not api_base:
        raise ValueError('Configure BLACKCAT_API_BASE no arquivo .env')
    if not api_key:
        raise ValueError('Configure BLACKCAT_API_KEY no arquivo .env')

    name = str((data or {}).get('name') or (data or {}).get('customer_name') or '').strip()
    email = str((data or {}).get('email') or (data or {}).get('customer_email') or '').strip()
    phone = digits_only((data or {}).get('phone') or (data or {}).get('customer_phone'), 11)
    document = digits_only((data or {}).get('document') or (data or {}).get('customer_cpf'), 11)
    utm_query = str((data or {}).get('utmQuery') or '').strip()
    utm_fields = parse_utm_fields(utm_query)

    amount = parse_amount_cents((data or {}).get('amount'))
    expires_in_days = read_int((data or {}).get('expiresInDays'), PIX_EXPIRES_IN_DAYS)
    item_title = str(PIX_ITEM_TITLE).strip() or 'pagamento pix'
    postback_url = str((data or {}).get('postbackUrl') or BLACKCAT_POSTBACK_URL or '').strip()
    external_ref = str((data or {}).get('externalRef') or (data or {}).get('externalReference') or (data or {}).get('orderId') or '').strip()
    raw_metadata = (data or {}).get('metadata')
    metadata = raw_metadata if isinstance(raw_metadata, dict) else {}
    metadata_text = '' if raw_metadata is None or isinstance(raw_metadata, dict) else str(raw_metadata).strip()
    metadata_value = metadata_text or (json.dumps(metadata, ensure_ascii=False) if metadata else '')

    if not name:
        name = f'Cliente {random.randint(1000,9999)}'
    if not email:
        email = f'cliente{random.randint(1000,9999)}@email.com'
    if not phone:
        phone = '11999999999'
    if not document or len(document) != 11:
        raise ValueError('CPF invalido para gerar o PIX')
    if amount <= 0:
        amount = PIX_AMOUNT_CENTS
    if expires_in_days <= 0:
        expires_in_days = PIX_EXPIRES_IN_DAYS

    body = {
        'amount': amount,
        'currency': 'BRL',
        'paymentMethod': 'pix',
        'items': [{'title': item_title, 'quantity': 1, 'unitPrice': amount, 'tangible': False}],
        'customer': {
            'name': name,
            'email': email,
            'phone': phone,
            'document': {'number': document, 'type': 'cpf'},
        },
        'pix': {'expiresInDays': expires_in_days},
    }
    if postback_url:
        body['postbackUrl'] = postback_url
    if external_ref:
        body['externalRef'] = external_ref
    if metadata_value:
        body['metadata'] = metadata_value
    body.update(utm_fields)

    url = f'{api_base}/sales/create-sale'

    def do_request():
        try:
            resp = requests.post(
                url,
                json=body,
                headers={'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0', 'X-API-Key': api_key},
                timeout=25,
            )
            try:
                payload = resp.json() if resp.text else {}
            except Exception:
                payload = {'raw': resp.text}
            return {'ok': resp.status_code < 400, 'status': resp.status_code, 'payload': payload}
        except Exception as exc:
            return {'ok': False, 'status': 500, 'payload': {'error': str(exc)}}

    return do_request()


def fetch_blackcat_transaction(transaction_id):
    api_base, api_key = get_blackcat_credentials()

    if not api_base or not api_key:
        return {'ok': False, 'status': 400, 'payload': {'message': 'Credenciais da BlackCat incompletas'}}

    txid = quote(str(transaction_id or '').strip(), safe='')
    url = f'{api_base}/sales/{txid}/status'

    def do_request():
        try:
            resp = requests.get(
                url,
                headers={'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0', 'X-API-Key': api_key},
                timeout=20,
            )
            try:
                payload = resp.json() if resp.text else {}
            except Exception:
                payload = {'raw': resp.text}
            return {'ok': resp.status_code < 400, 'status': resp.status_code, 'payload': payload}
        except Exception as exc:
            return {'ok': False, 'status': 500, 'payload': {'error': str(exc)}}

    return do_request()


def make_handler(root: Path):
    class Handler(BaseHTTPRequestHandler):
        def _write(self, status: int, body: bytes, content_type: str = 'text/plain; charset=utf-8'):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header(
                'Content-Security-Policy',
                "default-src 'self' data: blob:; "
                "script-src 'self' 'unsafe-inline'; "
                "style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob:; "
                "font-src 'self' data:; "
                "connect-src 'self'; "
                "frame-src 'self'; "
                "object-src 'none'; "
                "base-uri 'self';",
            )
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
            self.send_header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
            self.end_headers()
            self.wfile.write(body)

        def _json(self, payload: dict, status: int = 200):
            self._write(status, json.dumps(payload, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')

        def _parse_json_body(self):
            content_length = int(self.headers.get('Content-Length', '0') or '0')
            raw = self.rfile.read(content_length) if content_length > 0 else b''
            if not raw:
                return {}
            try:
                data = json.loads(raw.decode('utf-8', errors='ignore'))
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}

        def _serve_file(self, p: Path):
            if not p.exists() or not p.is_file():
                return False
            ctype, _ = mimetypes.guess_type(str(p))
            if not ctype:
                ctype = 'application/octet-stream'
            self._write(200, p.read_bytes(), ctype)
            return True

        def _resolve_static(self, req_path: str):
            clean = unquote(req_path.split('?', 1)[0]).split('#', 1)[0]
            if clean.startswith('/'):
                clean = clean[1:]
            p = (root / clean).resolve()
            try:
                p.relative_to(root.resolve())
            except Exception:
                return None
            if p.exists() and p.is_file():
                return p
            if p.exists() and p.is_dir():
                idx = p / 'index.html'
                if idx.exists():
                    return idx
            return None

        def _serve_spa(self):
            parsed = urlparse(self.path)
            path = parsed.path

            if path == '/favicon.ico':
                self._write(204, b'', 'image/x-icon')
                return

            if path.rstrip('/') == '/pages':
                self.send_response(302)
                self.send_header('Location', '/')
                self.end_headers()
                return

            if path.startswith('/api/'):
                self._handle_api(path, parsed.query)
                return

            if path == '/':
                if self._serve_file(root / 'pages' / 'index.html'):
                    return

            static_file = self._resolve_static(path)
            if static_file and self._serve_file(static_file):
                return

            route = path.strip('/')
            if route:
                route_file = root / 'pages' / route / 'index.html'
                if route_file.exists():
                    self._serve_file(route_file)
                    return

            if self._serve_file(root / 'pages' / 'index.html'):
                return
            self._write(404, b'Not Found')

        def _handle_api(self, path: str, query: str):
            q = parse_qs(query or '')
            body = self._parse_json_body() if self.command == 'POST' else {}

            if path == '/api/pix/create':
                try:
                    result = create_blackcat_pix(body)
                    if not result.get('ok'):
                        payload = result.get('payload') if isinstance(result.get('payload'), dict) else {}
                        msg = payload.get('message') or payload.get('error') or payload.get('statusMsg') or 'Falha ao criar cobranca PIX'
                        self._json({'status': result.get('status', 500), 'statusMsg': str(msg), 'provider': 'blackcat', 'providerResponse': result.get('payload')}, int(result.get('status', 500)))
                        return

                    normalized = normalize_asset_pix_response(result.get('payload') or {})
                    txid = str(normalized.get('transactionId') or '').strip()
                    if txid:
                        PIX_STATUS_BY_TXID[txid] = {
                            'transactionId': txid,
                            'status': normalize_payment_status(normalized.get('status') or 'pending'),
                            'paid': is_paid_status(normalized.get('status')),
                            'source': 'create',
                        }
                    self._json({'status': 200, 'statusMsg': 'PIX gerado com sucesso', 'provider': 'blackcat', 'pix': normalized, 'providerResponse': result.get('payload')}, 200)
                except Exception as exc:
                    self._json({'status': 500, 'statusMsg': 'Falha ao criar PIX', 'details': str(exc)}, 500)
                return

            if path == '/api/pix/postback':
                txid = str(deep_find_first(body, ['transactionId', 'transaction_id', 'id', 'externalId'])).strip()
                event_name = normalize_payment_status(deep_find_first(body, ['event']))
                status_value = deep_find_first(body, ['status', 'paymentStatus', 'transactionStatus']) or event_name
                if txid:
                    PIX_STATUS_BY_TXID[txid] = {
                        'transactionId': txid,
                        'status': 'paid' if event_name == 'transaction.paid' else (normalize_payment_status(status_value) or 'unknown'),
                        'paid': event_name == 'transaction.paid' or is_paid_status(status_value),
                        'source': 'postback',
                        'payload': body,
                    }
                self._json({'ok': True}, 200)
                return

            if path == '/api/pix/status':
                txid = str((q.get('transactionId') or [''])[0]).strip()
                if not txid:
                    self._json({'status': 400, 'statusMsg': 'Informe transactionId'}, 400)
                    return
                cached = PIX_STATUS_BY_TXID.get(txid) or {}
                if cached.get('paid') is True:
                    self._json({'status': 200, 'transactionId': txid, 'paymentStatus': cached.get('status') or 'paid', 'paid': True, 'source': cached.get('source') or 'cache'}, 200)
                    return
                provider = fetch_blackcat_transaction(txid)
                if provider.get('ok'):
                    provider_payload = (provider.get('payload') or {}).get('data') or provider.get('payload') or {}
                    provider_status = deep_find_first(provider_payload, ['status', 'paymentStatus', 'transactionStatus'])
                    normalized = normalize_payment_status(provider_status) or 'pending'
                    paid = is_paid_status(provider_status)
                    PIX_STATUS_BY_TXID[txid] = {'transactionId': txid, 'status': normalized, 'paid': paid, 'source': 'provider'}
                    self._json({'status': 200, 'transactionId': txid, 'paymentStatus': normalized, 'paid': paid, 'source': 'provider'}, 200)
                    return
                self._json({'status': 200, 'transactionId': txid, 'paymentStatus': str(cached.get('status') or 'pending'), 'paid': bool(cached.get('paid')), 'source': str(cached.get('source') or 'cache')}, 200)
                return

            if path.startswith('/api/payment/payment.php') or path.startswith('/api/payment/payment_second.php') or path.startswith('/api/payment/payment_fixo.php'):
                try:
                    payment_type = str(body.get('payment_type') or '').strip().lower()
                    if path.endswith('payment.php'):
                        body['amount'] = PIX_PRICE_REAIS['administrative']
                    elif path.endswith('payment_second.php'):
                        body['amount'] = PIX_PRICE_REAIS['medical']
                    elif payment_type == 'emissao':
                        body['amount'] = PIX_PRICE_REAIS['issuance']
                    elif payment_type == 'psicologico':
                        body['amount'] = PIX_PRICE_REAIS['psychological']
                    else:
                        body['amount'] = PIX_PRICE_REAIS['administrative']
                    result = create_blackcat_pix(body)
                    if not result.get('ok'):
                        payload = result.get('payload') if isinstance(result.get('payload'), dict) else {}
                        msg = payload.get('message') or payload.get('error') or payload.get('statusMsg') or 'Falha ao criar cobranca PIX'
                        self._json({'success': False, 'error': str(msg), 'provider': 'blackcat', 'providerResponse': result.get('payload')}, int(result.get('status', 500)))
                        return

                    normalized = normalize_asset_pix_response(result.get('payload') or {})
                    txid = str(normalized.get('transactionId') or '').strip()
                    status = normalize_payment_status(normalized.get('status') or 'pending')
                    amount_cents = parse_amount_cents(body.get('amount'))
                    amount = round(amount_cents / 100, 2)

                    if txid:
                        PIX_STATUS_BY_TXID[txid] = {'transactionId': txid, 'status': status, 'paid': is_paid_status(status), 'source': 'create'}

                    self._json(
                        {
                            'success': True,
                            'status': status or 'pending',
                            'transaction_id': txid,
                            'deposit_id': txid,
                            'pix_code': normalized.get('pixCopyPaste') or normalized.get('pixQrCode') or '',
                            'pixCode': normalized.get('pixCopyPaste') or normalized.get('pixQrCode') or '',
                            'brcode': normalized.get('pixCopyPaste') or normalized.get('pixQrCode') or '',
                            'payload': normalized.get('pixCopyPaste') or normalized.get('pixQrCode') or '',
                            'qrcode': normalized.get('pixQrCodeImage') or normalized.get('pixQrCode') or '',
                            'amount': amount,
                            'amount_cents': amount_cents,
                            'provider': 'blackcat',
                            'raw_response': result.get('payload'),
                        },
                        200,
                    )
                except Exception as exc:
                    self._json({'success': False, 'error': str(exc)}, 500)
                return

            if path.startswith('/api/payment/status/status.php'):
                txid = str((q.get('id') or [''])[0]).strip()
                if not txid:
                    self._json({'success': False, 'error': 'Informe o id'}, 400)
                    return
                try:
                    provider = fetch_blackcat_transaction(txid)
                    if provider.get('ok'):
                        payload = (provider.get('payload') or {}).get('data') or provider.get('payload') or {}
                        status_value = deep_find_first(payload, ['status', 'paymentStatus', 'transactionStatus'])
                        status = normalize_payment_status(status_value) or 'pending'
                        paid = is_paid_status(status)
                        PIX_STATUS_BY_TXID[txid] = {'transactionId': txid, 'status': status, 'paid': paid, 'source': 'provider'}
                        self._json({'success': True, 'id': txid, 'status': status, 'paid': paid, 'raw_response': payload}, 200)
                        return

                    cached = PIX_STATUS_BY_TXID.get(txid) or {}
                    status = str(cached.get('status') or 'pending')
                    self._json({'success': True, 'id': txid, 'status': status, 'paid': bool(cached.get('paid')), 'source': str(cached.get('source') or 'cache')}, 200)
                except Exception as exc:
                    self._json({'success': False, 'error': str(exc)}, 500)
                return

            if path.endswith('/consulta.php'):
                cpf_raw = (q.get('cpf', [''])[0] or '').strip()
                cpf = ''.join(ch for ch in cpf_raw if ch.isdigit())[:11]
                if not cpf:
                    self._json({'status': 400, 'statusMsg': 'Informe o CPF'}, 400)
                    return
                if len(cpf) != 11:
                    self._json({'status': 400, 'statusMsg': 'Informe um CPF com 11 digitos'}, 400)
                    return

                result = fetch_cpf_data(cpf)
                if not result.get('ok'):
                    self._json(
                        {
                            'status': result.get('status', 502),
                            'statusMsg': 'Falha ao consultar CPF',
                            'provider': result.get('source', 'unknown'),
                            'providerResponse': result.get('payload') or {},
                        },
                        int(result.get('status', 502)),
                    )
                    return

                dados = result.get('dados') or {}
                self._json({'resultado': {'dados': dados}, 'DADOS': dados, 'provider': result.get('source')}, 200)
                return

            if path.endswith('/track_access.php'):
                self._json({'ok': True, 'page': q.get('page', [''])[0]})
                return
            if path.endswith('/log-access'):
                self._json({'ok': True})
                return
            if path.endswith('/notify-approved'):
                self._json({'success': True})
                return
            if path.endswith('/comprovantes/upload.php'):
                self._json({'success': True})
                return

            self._json({'ok': True, 'offline': True})

        def do_OPTIONS(self):
            self._write(204, b'')

        def do_GET(self):
            self._serve_spa()

        def do_POST(self):
            if self.path.startswith('/api/'):
                self._handle_api(urlparse(self.path).path, urlparse(self.path).query)
                return
            self._serve_spa()

        def log_message(self, fmt, *args):
            return

    return Handler


def main():
    parser = argparse.ArgumentParser(description='Serve mirrored site with SPA routing and local API stubs.')
    parser.add_argument('--root', default='mirror_raavonerno29_v2')
    parser.add_argument('--port', type=int, default=8080)
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not root.exists():
        raise SystemExit(f'Mirror folder not found: {root}')

    server = ThreadingHTTPServer(('127.0.0.1', args.port), make_handler(root))
    print(f'Serving {root} at http://127.0.0.1:{args.port}')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
