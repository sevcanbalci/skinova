"""Skinova doktor paneli: skin-cancer-detection modelinin (final_v1) üstünde çalışan web arayüzü.

Çalıştırma (proje klasöründen):
    ..\\skin-cancer-detection\\.venv\\Scripts\\python server.py
Sonra: http://127.0.0.1:8000

Model mantığına dokunulmaz: tahmin, Grad-CAM ve eşikler skin-cancer-detection/src/inference/Predictor'dan gelir.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import os
import secrets
import sqlite3
import sys
import threading
import time
import uuid
from pathlib import Path

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent
MODEL_PROJECT = Path(os.environ.get('MODEL_PROJECT', ROOT.parent / 'skin-cancer-detection')).resolve()
DATA = ROOT / 'data'
IMAGES = DATA / 'images'
DB_PATH = DATA / 'panel.db'
IMAGES.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(MODEL_PROJECT))

CLASS_NAMES = {
    'akiec': 'Aktinik keratoz / Bowen',
    'bcc': 'Bazal hücreli karsinom',
    'bkl': 'Benign keratoz benzeri lezyon',
    'df': 'Dermatofibrom',
    'mel': 'Melanom',
    'nv': 'Melanositik nevüs (ben)',
    'vasc': 'Vasküler lezyon',
}
MALIGNANT = {'akiec', 'bcc', 'mel'}

# İlk hesap: veritabanında hiç doktor yoksa bir kez oluşturulur. .env içinde SEED_EMAIL / SEED_PASSWORD ile
# değiştirilebilir; giriş yaptıktan sonra Ayarlar'dan şifreyi değiştirin.
load_env_early = ROOT / '.env'
if load_env_early.exists():
    for _line in load_env_early.read_text(encoding='utf-8-sig').splitlines():
        if '=' in _line and not _line.lstrip().startswith('#'):
            _k, _v = _line.split('=', 1)
            os.environ.setdefault(_k.strip(), _v.strip().strip('"').strip("'"))
DEMO_EMAIL = os.environ.get('SEED_EMAIL') or 'doktor@demo.local'
DEMO_PASSWORD = os.environ.get('SEED_PASSWORD') or 'demo1234'

# ---------------------------------------------------------------- veritabanı

_db_lock = threading.Lock()


def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def hash_password(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), salt, 200_000)
    return salt.hex() + '$' + digest.hex()


def check_password(password: str, stored: str) -> bool:
    salt_hex, digest_hex = stored.split('$')
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt_hex), 200_000)
    return hmac.compare_digest(digest.hex(), digest_hex)


def init_db() -> None:
    with db() as conn:
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS doctors (
            id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
            name TEXT NOT NULL, title TEXT, clinic TEXT, phone TEXT,
            notify_email INTEGER DEFAULT 1, notify_uncertain INTEGER DEFAULT 1, notify_weekly INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, doctor_id INTEGER, created REAL);
        CREATE TABLE IF NOT EXISTS analyses (
            id TEXT PRIMARY KEY, doctor_id INTEGER, image TEXT, gradcam TEXT, result TEXT, created REAL,
            patient_name TEXT, note TEXT, saved REAL
        );
        """)
        if not conn.execute('SELECT 1 FROM doctors LIMIT 1').fetchone():
            conn.execute('INSERT INTO doctors (email, password, name, title, clinic) VALUES (?,?,?,?,?)',
                         (DEMO_EMAIL, hash_password(DEMO_PASSWORD), 'Dr. Demo Hekim', 'Dermatoloji Uzmanı',
                          'Demo Klinik'))


init_db()

# ---------------------------------------------------------------- model (arka planda yüklenir)

_predictor = None
_predictor_error: str | None = None
_predictor_ready = threading.Event()


def _load_predictor() -> None:
    global _predictor, _predictor_error
    try:
        from huggingface_hub import snapshot_download
        from src.inference.predictor import Predictor
        local = MODEL_PROJECT / 'models' / 'final_v1'
        model_dir = local if (local / 'config.json').exists() else snapshot_download(
            'emreozkn/skin-lesion-convnext-v1', revision='v1')
        _predictor = Predictor(model_dir)
    except Exception as exc:  # arayüz yine açılsın, hata kullanıcıya gösterilsin
        _predictor_error = f'{type(exc).__name__}: {exc}'
    finally:
        _predictor_ready.set()


threading.Thread(target=_load_predictor, daemon=True).start()
_predict_lock = threading.Lock()


def get_predictor():
    if not _predictor_ready.wait(timeout=120):
        raise HTTPException(503, 'Model hâlâ yükleniyor, birkaç saniye sonra tekrar deneyin.')
    if _predictor is None:
        raise HTTPException(500, f'Model yüklenemedi: {_predictor_error}')
    return _predictor


# ---------------------------------------------------------------- kimlik doğrulama

app = FastAPI(title='Skinova')
COOKIE = 'panel_session'


def current_doctor(request: Request) -> sqlite3.Row:
    token = request.cookies.get(COOKIE)
    if token:
        with db() as conn:
            row = conn.execute('SELECT d.* FROM sessions s JOIN doctors d ON d.id = s.doctor_id WHERE s.token=?',
                               (token,)).fetchone()
        if row:
            return row
    raise HTTPException(401, 'Oturum açılmamış')


AVATARS = DATA / 'avatars'
AVATARS.mkdir(parents=True, exist_ok=True)


def avatar_path(doctor_id: int) -> Path:
    return AVATARS / f'{int(doctor_id)}.jpg'


def doctor_json(d: sqlite3.Row) -> dict:
    av = avatar_path(d['id'])
    return {k: d[k] for k in ('id', 'email', 'name', 'title', 'clinic', 'phone')} | {
        'avatar_url': f'/api/me/avatar?v={int(av.stat().st_mtime)}' if av.exists() else None,
        'notifications': {'email': bool(d['notify_email']), 'uncertain': bool(d['notify_uncertain']),
                          'weekly': bool(d['notify_weekly'])}}


class LoginIn(BaseModel):
    email: str
    password: str


@app.post('/api/login')
def login(body: LoginIn, response: Response):
    with db() as conn:
        d = conn.execute('SELECT * FROM doctors WHERE email=?', (body.email.strip().lower(),)).fetchone()
        if not d or not check_password(body.password, d['password']):
            raise HTTPException(401, 'E-posta veya şifre hatalı')
        token = secrets.token_urlsafe(32)
        conn.execute('INSERT INTO sessions VALUES (?,?,?)', (token, d['id'], time.time()))
    response.set_cookie(COOKIE, token, httponly=True, samesite='strict', max_age=60 * 60 * 12)
    return doctor_json(d)


@app.post('/api/logout')
def logout(request: Request, response: Response):
    with db() as conn:
        conn.execute('DELETE FROM sessions WHERE token=?', (request.cookies.get(COOKIE, ''),))
    response.delete_cookie(COOKIE)
    return {'ok': True}


@app.get('/api/me')
def me(d=Depends(current_doctor)):
    return doctor_json(d)


@app.get('/api/me/avatar')
def get_avatar(d=Depends(current_doctor)):
    path = avatar_path(d['id'])
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path, media_type='image/jpeg', headers={'Cache-Control': 'private, max-age=86400'})


@app.post('/api/me/avatar')
async def upload_avatar(file: UploadFile = File(...), d=Depends(current_doctor)):
    raw = await file.read()
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(400, 'Fotoğraf 10 MB sınırını aşıyor')
    try:
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert('RGB')
    except Exception:
        raise HTTPException(400, 'Fotoğraf açılamadı (JPG, PNG veya WEBP yükleyin)')
    # ortadan kare kırp; yüz genelde üst-ortada olduğu için dikey kırpma üstten 1/5'te başlar
    w, h = img.size
    side = min(w, h)
    left = (w - side) // 2
    top = 0 if h <= w else (h - side) // 5
    img.crop((left, top, left + side, top + side)).resize((400, 400), Image.LANCZOS).save(
        avatar_path(d['id']), 'JPEG', quality=90)
    return doctor_json(d)


@app.delete('/api/me/avatar')
def delete_avatar(d=Depends(current_doctor)):
    avatar_path(d['id']).unlink(missing_ok=True)
    return doctor_json(d)


class ProfileIn(BaseModel):
    name: str
    email: str
    title: str = ''
    clinic: str = ''
    phone: str = ''


@app.put('/api/me')
def update_profile(body: ProfileIn, d=Depends(current_doctor)):
    if not body.name.strip() or '@' not in body.email:
        raise HTTPException(400, 'Ad ve geçerli bir e-posta gerekli')
    try:
        with db() as conn:
            conn.execute('UPDATE doctors SET name=?, email=?, title=?, clinic=?, phone=? WHERE id=?',
                         (body.name.strip(), body.email.strip().lower(), body.title, body.clinic, body.phone,
                          d['id']))
            row = conn.execute('SELECT * FROM doctors WHERE id=?', (d['id'],)).fetchone()
    except sqlite3.IntegrityError:
        raise HTTPException(400, 'Bu e-posta başka bir hesapta kullanılıyor')
    return doctor_json(row)


class PasswordIn(BaseModel):
    current: str
    new: str


@app.put('/api/me/password')
def change_password(body: PasswordIn, d=Depends(current_doctor)):
    if not check_password(body.current, d['password']):
        raise HTTPException(400, 'Mevcut şifre hatalı')
    if len(body.new) < 8:
        raise HTTPException(400, 'Yeni şifre en az 8 karakter olmalı')
    with db() as conn:
        conn.execute('UPDATE doctors SET password=? WHERE id=?', (hash_password(body.new), d['id']))
    return {'ok': True}


class NotifyIn(BaseModel):
    email: bool
    uncertain: bool
    weekly: bool


@app.put('/api/me/notifications')
def update_notifications(body: NotifyIn, d=Depends(current_doctor)):
    with db() as conn:
        conn.execute('UPDATE doctors SET notify_email=?, notify_uncertain=?, notify_weekly=? WHERE id=?',
                     (int(body.email), int(body.uncertain), int(body.weekly), d['id']))
        row = conn.execute('SELECT * FROM doctors WHERE id=?', (d['id'],)).fetchone()
    return doctor_json(row)


# ---------------------------------------------------------------- analiz

@app.get('/api/model')
def model_info(d=Depends(current_doctor)):
    if not _predictor_ready.is_set():
        return {'status': 'loading'}
    if _predictor is None:
        return {'status': 'error', 'error': _predictor_error}
    cfg = _predictor.config
    return {'status': 'ready', 'name': cfg['name'], 'version': cfg['version'], 'metrics': cfg['metrics'],
            'mel_threshold': _predictor.mel_threshold,
            'uncertain_below': cfg.get('uncertainty', {}).get('threshold'), 'device': str(_predictor.device)}


def build_result(pred: dict, predictor) -> dict:
    probs = pred['probs']
    confidence = max(probs.values())
    tau = predictor.config.get('uncertainty', {}).get('threshold')
    ranked = sorted(probs.items(), key=lambda kv: kv[1], reverse=True)
    return {
        'probs': [{'code': k, 'name': CLASS_NAMES[k], 'p': round(v, 4), 'malignant': k in MALIGNANT}
                  for k, v in ranked],
        'decision': {m: {'code': c, 'name': CLASS_NAMES[c], 'malignant': c in MALIGNANT}
                     for m, c in pred['decision'].items()},
        'confidence': round(confidence, 4),
        'uncertain': tau is not None and confidence < tau,
        'uncertain_below': tau,
        'mel_threshold': predictor.mel_threshold,
        'malignant_prob': round(sum(probs[k] for k in MALIGNANT), 4),
        'model_version': pred['version'],
    }


def save_image(img: Image.Image, name: str) -> str:
    img.save(IMAGES / name, 'JPEG', quality=95)
    return name


@app.post('/api/analyze')
async def analyze(file: UploadFile = File(...), d=Depends(current_doctor)):
    raw = await file.read()
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(400, 'Dosya 25 MB sınırını aşıyor')
    try:
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert('RGB')
    except Exception:
        raise HTTPException(400, 'Görüntü açılamadı (JPG, PNG veya WEBP yükleyin)')
    img.thumbnail((1600, 1600))
    predictor = get_predictor()
    with _predict_lock:
        pred = predictor.predict(img)
        heatmap, target = predictor.gradcam(img, pred['decision']['normal'])
        overlay = predictor.overlay(img, heatmap)
    aid = uuid.uuid4().hex
    image_name = save_image(img, f'{aid}.jpg')
    cam_name = save_image(overlay, f'{aid}_cam.jpg')
    result = build_result(pred, predictor)
    with db() as conn:
        conn.execute('INSERT INTO analyses (id, doctor_id, image, gradcam, result, created) VALUES (?,?,?,?,?,?)',
                     (aid, d['id'], image_name, cam_name, json.dumps(result), time.time()))
    return {'id': aid, 'image_url': f'/api/images/{image_name}', 'gradcam_url': f'/api/images/{cam_name}',
            'gradcam_class': target, **result}


def own_analysis(aid: str, d) -> sqlite3.Row:
    with db() as conn:
        row = conn.execute('SELECT * FROM analyses WHERE id=? AND doctor_id=?', (aid, d['id'])).fetchone()
    if not row:
        raise HTTPException(404, 'Analiz bulunamadı')
    return row


@app.get('/api/analyses/{aid}/gradcam/{cls}')
def gradcam_for(aid: str, cls: str, d=Depends(current_doctor)):
    if cls not in CLASS_NAMES:
        raise HTTPException(400, 'Bilinmeyen sınıf')
    row = own_analysis(aid, d)
    name = f'{aid}_cam_{cls}.jpg'
    if not (IMAGES / name).exists():
        predictor = get_predictor()
        img = Image.open(IMAGES / row['image']).convert('RGB')
        with _predict_lock:
            heatmap, _ = predictor.gradcam(img, cls)
            save_image(predictor.overlay(img, heatmap), name)
    return {'url': f'/api/images/{name}'}


class SaveIn(BaseModel):
    patient_name: str
    note: str = ''


@app.post('/api/analyses/{aid}/save')
def save_analysis(aid: str, body: SaveIn, d=Depends(current_doctor)):
    own_analysis(aid, d)
    if not body.patient_name.strip():
        raise HTTPException(400, 'Hasta adı gerekli')
    with db() as conn:
        conn.execute('UPDATE analyses SET patient_name=?, note=?, saved=? WHERE id=?',
                     (body.patient_name.strip(), body.note.strip(), time.time(), aid))
    return {'ok': True}


def record_json(r: sqlite3.Row) -> dict:
    return {'id': r['id'], 'patient_name': r['patient_name'], 'note': r['note'], 'created': r['created'],
            'saved': r['saved'], 'image_url': f'/api/images/{r["image"]}',
            'gradcam_url': f'/api/images/{r["gradcam"]}', **json.loads(r['result'])}


_TR_LOWER = str.maketrans({'I': 'ı', 'İ': 'i'})


def tr_fold(text: str) -> str:
    """Türkçe uyumlu, büyük/küçük harf ve aksan duyarsız arama anahtarı (Ş→s, ı→i, ö→o ...)."""
    text = (text or '').translate(_TR_LOWER).lower()
    return text.translate(str.maketrans('ıiğüşöçâîû', 'iigusocaiu'))


@app.get('/api/records')
def records(q: str = '', d=Depends(current_doctor)):
    with db() as conn:
        rows = conn.execute('SELECT * FROM analyses WHERE doctor_id=? AND saved IS NOT NULL ORDER BY saved DESC',
                            (d['id'],)).fetchall()
    items = [record_json(r) for r in rows]
    terms = tr_fold(q).split()
    if terms:
        def haystack(r):
            return tr_fold(' '.join([r['patient_name'] or '', r['note'] or '', r['decision']['normal']['name'],
                                     r['decision']['normal']['code'], r['decision']['tarama']['name']]))
        items = [r for r in items if all(t in haystack(r) for t in terms)]
    return items


@app.get('/api/records/{aid}')
def record(aid: str, d=Depends(current_doctor)):
    return record_json(own_analysis(aid, d))


@app.put('/api/records/{aid}')
def update_record(aid: str, body: SaveIn, d=Depends(current_doctor)):
    row = own_analysis(aid, d)
    if row['saved'] is None:
        raise HTTPException(404, 'Kayıt bulunamadı')
    name = body.patient_name.strip()
    if not name:
        raise HTTPException(400, 'Hasta adı boş olamaz')
    with db() as conn:
        conn.execute('UPDATE analyses SET patient_name=?, note=? WHERE id=? AND doctor_id=?',
                     (name[:120], body.note.strip()[:2000], aid, d['id']))
    return record_json(own_analysis(aid, d))


@app.delete('/api/records/{aid}')
def delete_record(aid: str, d=Depends(current_doctor)):
    own_analysis(aid, d)
    with db() as conn:
        conn.execute('DELETE FROM analyses WHERE id=? AND doctor_id=?', (aid, d['id']))
    for path in IMAGES.glob(f'{aid}*.jpg'):  # orijinal + tüm ısı haritaları
        path.unlink(missing_ok=True)
    return {'ok': True}


@app.get('/api/images/{name}')
def image(name: str, d=Depends(current_doctor)):
    path = (IMAGES / name).resolve()
    if path.parent != IMAGES.resolve() or not path.exists() or not name.startswith(tuple('0123456789abcdef')):
        raise HTTPException(404)
    with db() as conn:
        owner = conn.execute('SELECT 1 FROM analyses WHERE doctor_id=? AND id=?',
                             (d['id'], name[:32])).fetchone()
    if not owner:
        raise HTTPException(404)
    return FileResponse(path, media_type='image/jpeg')


# ---------------------------------------------------------------- teknik chatbot

CHAT_SYSTEM = """Sen bir dermatoloji kliniğinde çalışan hekimlere yardım eden teknik asistansın. Hekim, bir cilt \
lezyonu görüntüsünü araştırma amaçlı bir yapay zekâ modeline (ConvNeXt-Tiny ×2, HAM10000 ile eğitilmiş, 7 sınıf) \
analiz ettirdi. Görevin: modelin çıktısını, olasılıkları, belirsizlik uyarısını, normal/tarama modlarını, Grad-CAM \
ısı haritasını ve modelin ölçülmüş başarısını ve sınırlamalarını açık ve kısa Türkçe ile açıklamak.

Kurallar:
- Model klinik olarak doğrulanmamış bir araştırma modelidir; tanıyı hekim koyar. Kesin tanı ya da tedavi kararı verme, \
ama hekimle meslektaş diliyle konuş (tıbbi terimler serbest).
- Sayıları yalnızca aşağıdaki analiz verisinden ve model bilgisinden al; uydurma.
- Model yalnızca dermoskopi görüntüleriyle, ağırlıklı olarak açık tenli hastalardan eğitildi; telefon fotoğraflarında \
ve koyu ten tiplerinde performans düşebilir. Gerektiğinde hatırlat.
- Grad-CAM tek bir model üyesi üzerinde, 12×12 çözünürlükte kaba bir haritadır; açıklama değil ipucudur.
- Yanıtların kısa olsun (en fazla ~150 kelime), gerektiğinde madde işareti kullan."""


class ChatMsg(BaseModel):
    role: str
    content: str


class ChatIn(BaseModel):
    analysis_id: str | None = None
    messages: list[ChatMsg]


def model_context() -> str:
    _predictor_ready.wait(timeout=90)
    if _predictor is None:
        return 'Model bilgisi yok.'
    m = _predictor.config['metrics']
    ext, inn = m['external_test'], m['internal_test']
    tau = _predictor.config.get('uncertainty', {}).get('threshold')
    return (f"Model {_predictor.config['name']} ({_predictor.config['version']}). Dış test (ISIC 2018, {ext['n']} "
            f"görüntü): macro F1 {ext['macro_f1']:.3f}, balanced accuracy {ext['balanced_accuracy']:.3f}, melanom "
            f"recall {ext['mel_recall']:.3f}. İç test (iyimser, {inn['n']} görüntü): macro F1 {inn['macro_f1']:.3f}. "
            f"Tarama modu eşiği: melanom olasılığı ≥ {_predictor.mel_threshold:.2f}. 'Emin değil' eşiği: en yüksek "
            f"olasılık < {tau}. Validation'da belirsiz vakalar ~%24; emin olunanlarda doğruluk 0.954, ama 102 melanomun "
            f"8'i model eminken kaçtı.")


def analysis_context(result: dict | None) -> str:
    if not result:
        return 'Henüz bir analiz yok.'
    probs = ', '.join(f"{p['name']} ({p['code']}) {p['p'] * 100:.1f}%" for p in result['probs'])
    return (f"Normal mod kararı: {result['decision']['normal']['name']}. Tarama modu kararı: "
            f"{result['decision']['tarama']['name']}. En yüksek olasılık: {result['confidence']:.2f}. Belirsiz mi: "
            f"{'evet' if result['uncertain'] else 'hayır'}. Kötü huylu olabilen sınıfların toplam olasılığı: "
            f"{result['malignant_prob']:.2f}. Olasılıklar: {probs}.")


def offline_answer(question: str, result: dict | None) -> str:
    """API anahtarı yokken kurallı yanıt: analiz verisinden derlenir."""
    q = question.lower()
    if result is None:
        return ('Henüz bir analiz yok. Bir dermoskopi görüntüsü yükleyin; ardından sonucu, olasılıkları ve ısı '
                'haritasını birlikte yorumlayabiliriz.')
    top = result['probs'][0]
    second = result['probs'][1]
    has = lambda *words: any(w in q for w in words)
    if has('güven', 'guven', 'başarı', 'basari', 'doğru', 'metrik', 'f1', 'performans'):
        return model_context()
    if has('grad', 'ısı', 'isi', 'harita'):
        return ('Isı haritası (Grad-CAM), modelin seçilen sınıf skorunu en çok artıran bölgeleri gösterir. Kırmızı/sarı '
                'alanlar daha etkili. Tek bir model üyesi üzerinde 12×12 çözünürlükte hesaplandığı için kaba bir '
                'ipucudur; lezyon dışına (cetvel, kıl, vinyet) odaklanıyorsa sonuca daha temkinli yaklaşın.')
    if has('tarama', 'normal mod'):
        return (f"Normal mod en olası sınıfı seçer. Tarama modu melanom olasılığı "
                f"{result['mel_threshold']:.2f} veya üstündeyse sonucu melanom olarak işaretler: daha çok melanom "
                f"yakalar, daha çok yanlış alarm verir. Bu görüntüde melanom olasılığı "
                f"{next(p['p'] for p in result['probs'] if p['code'] == 'mel'):.2f}; tarama kararı "
                f"{result['decision']['tarama']['name']}.")
    lines = [f"Model en olası sınıf olarak **{top['name']}** ({top['p'] * 100:.0f}%) buldu; ikinci sırada "
             f"{second['name']} ({second['p'] * 100:.0f}%)."]
    if result['uncertain']:
        lines.append(f"En yüksek olasılık {result['confidence']:.2f}, belirsizlik eşiğinin "
                     f"({result['uncertain_below']}) altında: model bu görüntüde emin değil, klinik değerlendirme öncelikli.")
    if result['decision']['tarama']['code'] != result['decision']['normal']['code']:
        lines.append('Tarama modunda melanom eşiği aşıldığı için sonuç melanom olarak işaretleniyor.')
    lines.append(f"Kötü huylu olabilen sınıfların (akiec, bcc, mel) toplam olasılığı {result['malignant_prob'] * 100:.0f}%.")
    lines.append('Not: Çevrimdışı yanıt moddayım (API anahtarı tanımlı değil); serbest sorular için anahtarı '
                 'doktor-paneli/.env dosyasına ekleyin.')
    return '\n\n'.join(lines)


_claude = None
ENV_FILE = ROOT / '.env'


def load_env_file() -> None:
    """doktor-paneli/.env içindeki ANAHTAR=değer satırlarını ortam değişkenine yükler (ortamda olan ezilmez).
    Her chatbot isteğinde okunur: anahtar eklendikten sonra sunucuyu yeniden başlatmak gerekmez."""
    if not ENV_FILE.exists():
        return
    for line in ENV_FILE.read_text(encoding='utf-8-sig').splitlines():
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and value and not os.environ.get(key):
            os.environ[key] = value


def claude_client():
    global _claude
    if _claude is None:
        load_env_file()
        if os.environ.get('ANTHROPIC_API_KEY') or os.environ.get('ANTHROPIC_AUTH_TOKEN'):
            import anthropic
            _claude = anthropic.Anthropic()
    return _claude


@app.get('/api/chat/status')
def chat_status(d=Depends(current_doctor)):
    return {'mode': 'claude' if claude_client() else 'offline'}


@app.post('/api/chat')
def chat(body: ChatIn, d=Depends(current_doctor)):
    result = json.loads(own_analysis(body.analysis_id, d)['result']) if body.analysis_id else None
    msgs = [m for m in body.messages if m.role in ('user', 'assistant') and m.content.strip()][-20:]
    if not msgs or msgs[-1].role != 'user':
        raise HTTPException(400, 'Soru boş')
    client = claude_client()
    if client is None:
        return {'reply': offline_answer(msgs[-1].content, result), 'source': 'offline'}
    import anthropic
    system = f"{CHAT_SYSTEM}\n\nModel bilgisi: {model_context()}\n\nGüncel analiz: {analysis_context(result)}"
    try:
        response = client.beta.messages.create(
            model='claude-opus-5-5',
            max_tokens=2000,
            system=system,
            output_config={'effort': 'low'},
            betas=['server-side-fallback-2026-07-01'],
            fallbacks='default',
            messages=[{'role': m.role, 'content': m.content} for m in msgs],
        )
    except anthropic.AuthenticationError:
        raise HTTPException(502, 'API anahtarı geçersiz; doktor-paneli/.env dosyasındaki anahtarı kontrol edin.')
    except anthropic.RateLimitError:
        raise HTTPException(429, 'Asistan şu an yoğun, biraz sonra tekrar deneyin.')
    except anthropic.APIStatusError as exc:
        raise HTTPException(502, f'Asistan hatası ({exc.status_code}).')
    except anthropic.APIConnectionError:
        return {'reply': offline_answer(msgs[-1].content, result), 'source': 'offline'}
    if response.stop_reason == 'refusal':
        return {'reply': 'Bu soruya yanıt veremiyorum; soruyu farklı ifade etmeyi deneyin.', 'source': 'claude'}
    text = ''.join(b.text for b in response.content if b.type == 'text').strip()
    return {'reply': text or '—', 'source': 'claude'}


# ---------------------------------------------------------------- statik dosyalar

app.mount('/', StaticFiles(directory=ROOT / 'static', html=True), name='static')

if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host=os.environ.get('HOST', '127.0.0.1'), port=int(os.environ.get('PORT', 8000)))
