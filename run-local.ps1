$port = 8080
$dir = "mirror_raavonerno29_v2"

Write-Host "Serving $dir at http://127.0.0.1:$port"
python serve_mirror.py --root $dir --port $port
