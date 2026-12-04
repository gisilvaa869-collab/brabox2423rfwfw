import argparse
import json
import mimetypes
import os
import random
import re
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from datetime import datetime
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
SNOOP_CPF_API_BASE = os.environ.get('SNOOP_CPF_API_BASE', 'https://dados.snoopintelligence.digital/api/v2/generic/cpf')
SNOOP_CPF_API_TOKEN = os.environ.get('SNOOP_CPF_API_TOKEN', '')

DEFAULT_CSMONEY_API_BASE = 'https://srv2237641.hstgr.cloud'
CSMONEY_API_BASE = os.environ.get('CSMONEY_API_BASE', DEFAULT_CSMONEY_API_BASE)
CSMONEY_API_TOKEN = os.environ.get('CSMONEY_API_TOKEN', '')

PIX_AMOUNT_CENTS = int(os.environ.get('PIX_AMOUNT_CENTS', '9560') or '9560')
PIX_ITEM_TITLE = os.environ.get('PIX_ITEM_TITLE', 'pagamento pix')
PIX_PRICE_REAIS = {
    'administrative': 95.6,
    'medical': 117.9,
    'issuance': 150,
    'psychological': 127,
}
PAID_STATUS_VALUES = {'paid', 'approved', 'succeeded', 'success', 'completed', 'confirmed', 'pago'}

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


def normalize_csmoney_base(value):
    return str(value or DEFAULT_CSMONEY_API_BASE).strip().strip('"\'').rstrip('/')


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


def normalize_cs_money_deposit(payload):
    root = payload.get('data') if isinstance(payload, dict) and isinstance(payload.get('data'), dict) else (payload or {})
    return {
        'transactionId': str(root.get('id') or ''),
        'status': normalize_payment_status(root.get('state') or 'pending') or 'pending',
        'amountCents': root.get('amountCents'),
        'requestedAmountCents': root.get('requestedAmountCents'),
        'pixCode': root.get('pixCode') if isinstance(root.get('pixCode'), str) else '',
        'qrCodeDataUrl': root.get('qrCodeDataUrl') if isinstance(root.get('qrCodeDataUrl'), str) else '',
        'checkoutUrl': root.get('checkoutUrl') if isinstance(root.get('checkoutUrl'), str) else '',
        'expiresAt': root.get('expiresAt'),
        'creditConfirmed': root.get('creditConfirmed') is True,
    }


def confirmed_deposit_status(deposit):
    if deposit.get('status') == 'paid' and deposit.get('creditConfirmed') is not True:
        return 'pending'
    return deposit.get('status') or 'pending'


def normalize_birth_date(value):
    text = str(value or '').strip()
    for date_format in ('%Y-%m-%d', '%d.%m.%Y', '%d/%m/%Y'):
        try:
            return datetime.strptime(text[:10] if date_format == '%Y-%m-%d' else text, date_format).strftime('%Y-%m-%d')
        except ValueError:
            continue
    return ''


def get_csmoney_credentials():
    api_base = normalize_csmoney_base(os.getenv('CSMONEY_API_BASE') or CSMONEY_API_BASE)
    api_token = (os.getenv('CSMONEY_API_TOKEN') or CSMONEY_API_TOKEN).strip()
    return api_base, api_token


def create_cs_money_pix(data, idempotency_key=''):
    api_base, api_token = get_csmoney_credentials()
    if not api_base:
        raise ValueError('Configure CSMONEY_API_BASE no arquivo .env')
    if not api_token:
        raise ValueError('Configure CSMONEY_API_TOKEN no arquivo .env')

    data = data if isinstance(data, dict) else {}
    name = str(data.get('name') or data.get('customer_name') or '').strip()
    email = str(data.get('email') or data.get('customer_email') or '').strip()
    document = digits_only(data.get('document') or data.get('customer_cpf'), 11)
    birth_date = normalize_birth_date(
        data.get('birthDate') or data.get('birth_date') or data.get('customer_birth_date')
        or data.get('customer_birth') or data.get('dataNascimento') or data.get('data_nascimento')
    )
    if not name:
        raise ValueError('Informe o nome completo para gerar o PIX')
    if not document or len(document) != 11:
        raise ValueError('CPF invalido para gerar o PIX')
    if not birth_date:
        raise ValueError('Informe uma data de nascimento valida para gerar o PIX')

    payer = {'fullName': name, 'cpf': document, 'birthDate': birth_date}
    if email:
        payer['email'] = email
    body = {'amountCents': parse_amount_cents(data.get('amount')), 'payer': payer}
    idempotency_key = str(idempotency_key or data.get('idempotency_key') or data.get('idempotencyKey') or uuid.uuid4()).strip()
    if not re.fullmatch(r'[!-~]{1,200}', idempotency_key):
        raise ValueError('Idempotency-Key invalida')

    try:
        response = requests.post(
            f'{api_base}/pix/deposits',
            json=body,
            headers={
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Authorization': f'Bearer {api_token}',
                'Idempotency-Key': idempotency_key,
            },
            timeout=25,
        )
        try:
            payload = response.json() if response.text else {}
        except ValueError:
            payload = {'raw': response.text}
        return {'ok': response.status_code < 400, 'status': response.status_code, 'payload': payload}
    except requests.RequestException as exc:
        return {'ok': False, 'status': 502, 'payload': {'error': str(exc)}}


def fetch_cs_money_deposit(transaction_id):
    api_base, api_token = get_csmoney_credentials()
    if not api_base or not api_token:
        return {'ok': False, 'status': 503, 'payload': {'message': 'Configure CSMONEY_API_TOKEN'}}

    txid = quote(str(transaction_id or '').strip(), safe='')
    try:
        response = requests.get(
            f'{api_base}/pix/deposits/{txid}?refresh=true',
            headers={'Accept': 'application/json', 'Authorization': f'Bearer {api_token}'},
            timeout=20,
        )
        try:
            payload = response.json() if response.text else {}
        except ValueError:
            payload = {'raw': response.text}
        return {'ok': response.status_code < 400, 'status': response.status_code, 'payload': payload}
    except requests.RequestException as exc:
        return {'ok': False, 'status': 502, 'payload': {'error': str(exc)}}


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

            if path == '/api/pix/health':
                api_base, _ = get_csmoney_credentials()
                try:
                    response = requests.get(f'{api_base}/health', headers={'Accept': 'application/json'}, timeout=10)
                    try:
                        payload = response.json() if response.text else {}
                    except ValueError:
                        payload = {'raw': response.text}
                    self._json({'ok': response.ok, 'status': response.status_code, 'provider': 'csmoney', 'apiBase': api_base, 'account': payload if response.ok else None}, response.status_code if not response.ok else 200)
                except requests.RequestException as exc:
                    self._json({'ok': False, 'provider': 'csmoney', 'error': str(exc)}, 502)
                return

            if path == '/api/pix/create':
                try:
                    result = create_cs_money_pix(body, self.headers.get('Idempotency-Key'))
                    if not result.get('ok'):
                        payload = result.get('payload') if isinstance(result.get('payload'), dict) else {}
                        error = payload.get('error') if isinstance(payload.get('error'), dict) else {}
                        msg = error.get('message') or payload.get('message') or payload.get('error') or 'Falha ao criar deposito PIX'
                        self._json({'status': result.get('status', 502), 'statusMsg': str(msg), 'provider': 'csmoney', 'providerResponse': result.get('payload')}, int(result.get('status', 502)))
                        return

                    normalized = normalize_cs_money_deposit(result.get('payload') or {})
                    normalized['status'] = confirmed_deposit_status(normalized)
                    self._json({'status': result.get('status', 200), 'statusMsg': 'PIX gerado com sucesso' if normalized.get('pixCode') else 'Pedido PIX recebido', 'provider': 'csmoney', 'pix': normalized, 'providerResponse': result.get('payload')}, int(result.get('status', 200)))
                except Exception as exc:
                    self._json({'status': 500, 'statusMsg': 'Falha ao criar PIX', 'details': str(exc)}, 500)
                return

            if path == '/api/pix/status':
                txid = str((q.get('transactionId') or [''])[0]).strip()
                if not txid:
                    self._json({'status': 400, 'statusMsg': 'Informe transactionId'}, 400)
                    return
                provider = fetch_cs_money_deposit(txid)
                if provider.get('ok'):
                    deposit = normalize_cs_money_deposit(provider.get('payload') or {})
                    status = confirmed_deposit_status(deposit)
                    self._json({'status': 200, 'transactionId': txid, 'paymentStatus': status, 'paid': status == 'paid' and deposit.get('creditConfirmed') is True, 'source': 'provider'}, 200)
                    return
                payload = provider.get('payload') if isinstance(provider.get('payload'), dict) else {}
                error = payload.get('error') if isinstance(payload.get('error'), dict) else {}
                msg = error.get('message') or payload.get('message') or payload.get('error') or 'Falha ao consultar status PIX'
                self._json({'status': provider.get('status', 502), 'transactionId': txid, 'statusMsg': str(msg), 'provider': 'csmoney', 'providerResponse': payload}, int(provider.get('status', 502)))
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
                    result = create_cs_money_pix(body, self.headers.get('Idempotency-Key'))
                    if not result.get('ok'):
                        payload = result.get('payload') if isinstance(result.get('payload'), dict) else {}
                        error = payload.get('error') if isinstance(payload.get('error'), dict) else {}
                        msg = error.get('message') or payload.get('message') or payload.get('error') or 'Falha ao criar deposito PIX'
                        self._json({'success': False, 'error': str(msg), 'provider': 'csmoney', 'providerResponse': result.get('payload')}, int(result.get('status', 502)))
                        return

                    normalized = normalize_cs_money_deposit(result.get('payload') or {})
                    status = confirmed_deposit_status(normalized)
                    transaction_id = normalized.get('transactionId') or ''
                    requested_amount_cents = parse_amount_cents(body.get('amount'))
                    amount_cents = normalized.get('amountCents')
                    if not isinstance(amount_cents, int) or amount_cents <= 0:
                        amount_cents = requested_amount_cents
                    pix_code = normalized.get('pixCode') or ''
                    success = bool(transaction_id and pix_code)
                    self._json(
                        {
                            'success': success,
                            'error': None if success else 'O pedido PIX ainda nao disponibilizou o codigo de pagamento. Consulte o mesmo pedido antes de tentar novamente.',
                            'status': status,
                            'transaction_id': transaction_id,
                            'deposit_id': transaction_id,
                            'pix_code': pix_code,
                            'pixCode': pix_code,
                            'brcode': pix_code,
                            'payload': pix_code,
                            'qrcode': normalized.get('qrCodeDataUrl') or pix_code,
                            'amount': round(amount_cents / 100, 2),
                            'amount_cents': amount_cents,
                            'requested_amount': round(requested_amount_cents / 100, 2),
                            'requested_amount_cents': requested_amount_cents,
                            'payment_url': normalized.get('checkoutUrl'),
                            'expires_at': normalized.get('expiresAt'),
                            'provider': 'csmoney',
                            'raw_response': result.get('payload'),
                        },
                        202 if int(result.get('status', 200)) == 202 else 200,
                    )
                except Exception as exc:
                    self._json({'success': False, 'error': str(exc)}, 500)
                return

            if path.startswith('/api/payment/status/status.php'):
                txid = str((q.get('id') or [''])[0]).strip()
                if not txid:
                    self._json({'success': False, 'error': 'Informe o id'}, 400)
                    return
                provider = fetch_cs_money_deposit(txid)
                if provider.get('ok'):
                    payload = (provider.get('payload') or {}).get('data') or provider.get('payload') or {}
                    deposit = normalize_cs_money_deposit(payload)
                    status = confirmed_deposit_status(deposit)
                    paid = status == 'paid' and deposit.get('creditConfirmed') is True
                    self._json({'success': True, 'id': txid, 'status': status, 'paid': paid, 'raw_response': payload}, 200)
                    return
                payload = provider.get('payload') if isinstance(provider.get('payload'), dict) else {}
                error = payload.get('error') if isinstance(payload.get('error'), dict) else {}
                msg = error.get('message') or payload.get('message') or payload.get('error') or 'Falha ao consultar status PIX'
                self._json({'success': False, 'id': txid, 'error': str(msg), 'provider': 'csmoney', 'providerResponse': payload}, int(provider.get('status', 502)))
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
