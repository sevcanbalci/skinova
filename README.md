# Skinova — doktor paneli

Dermoskopi görüntüsünden cilt lezyonu analizi için doktor arayüzü. Fotoğraf yüklenir, model 7 lezyon sınıfı
için olasılık ve ısı haritası (Grad-CAM) üretir, sonuç hasta adıyla kayıtlara eklenir; teknik asistan sonucu açıklar.

> **Araştırma ve eğitim amaçlıdır, tanı aracı değildir.** Model klinik olarak doğrulanmamıştır.

Model [yunus345/skin-cancer-detection](https://github.com/yunus345/skin-cancer-detection) projesinden gelir
(ConvNeXt-Tiny ×2, HAM10000, dış test ISIC 2018 macro F1 0.795). Skinova model mantığına dokunmaz; tahmin,
Grad-CAM ve eşikler o projedeki `Predictor` sınıfından alınır.

## Özellikler

- E-posta + şifre ile giriş; profil, şifre, bildirim tercihleri ve profil fotoğrafı (Ayarlar)
- **Yeni Analiz:** sürükle-bırak, dosya seç veya kamera/telefon ile yükleme; normal ve melanom tarama modu,
  "model emin değil" uyarısı, sınıf seçilebilir ısı haritası
- **Hasta Kayıtları:** Türkçe karakter uyumlu arama, filtreler, kayıt düzenleme (ad, not) ve silme
- **Teknik asistan:** Claude API anahtarı varsa serbest soru-cevap, yoksa çevrimdışı kurallı yanıtlar
- Mobil uyumlu (telefonda alt menü)

## Kurulum

İki depoyu yan yana klonlayın (Skinova modeli `../skin-cancer-detection` klasöründe arar):

```bash
git clone https://github.com/yunus345/skin-cancer-detection.git
git clone https://github.com/sevcanbalci/skinova.git

cd skin-cancer-detection
python -m venv .venv
# Windows: .venv\Scripts\activate   ·   macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
pip install -r ../skinova/requirements.txt
```

Başlatma:

```bash
cd ../skinova
python server.py        # http://127.0.0.1:8000
```

- Model ağırlıkları ilk açılışta Hugging Face'ten (`emreozkn/skin-lesion-convnext-v1`, `v1`) iner; yükleme ~15 sn.
- Model projesi başka bir yerdeyse: `MODEL_PROJECT=/yol/skin-cancer-detection`.
- Aynı ağdaki telefondan açmak için `HOST=0.0.0.0` ile başlatın.

**İlk giriş:** `doktor@demo.local` / `demo1234` (veritabanı boşken bir kez oluşturulur). Kendi bilgilerinizle
başlamak için `.env` içinde `SEED_EMAIL` / `SEED_PASSWORD` verin; girişten sonra şifreyi Ayarlar'dan değiştirin.

## Teknik asistan (Claude)

`.env.example` dosyasını `.env` adıyla kopyalayıp `ANTHROPIC_API_KEY=` satırına anahtarınızı yazın. Sunucuyu
yeniden başlatmak gerekmez. Sohbet başlığında "Claude bağlı" / "Çevrimdışı mod" görünür. `.env` git'e girmez.

## Renkler (60 / 30 / 10)

- `#F4F1EA` krem: sayfa zemini · `#0B1F3B` lacivert: metin, menü, birincil butonlar · `#BFD3E6` buz mavisi: vurgular
- Kartlar beyaz; kırmızı/sarı/yeşil yalnızca risk, belirsizlik ve başarı durumlarında

## Yapı

- `server.py`: FastAPI — giriş/oturum, analiz, Grad-CAM, kayıtlar, ayarlar, chatbot
- `static/`: tek sayfalık arayüz (`index.html`, `app.css`, `app.js`), derleme gerektirmez
- `data/`: SQLite veritabanı, görüntüler ve profil fotoğrafları — çalışınca oluşur, **git'e girmez**

## Veri ve gizlilik

Hasta verisi yalnızca yerelde `data/` klasöründe tutulur. Gerçek hasta verisiyle kullanmadan önce yerel mevzuatı
(ör. KVKK) ve kurumunuzun kurallarını kontrol edin. Model ağırlıkları ve örnek görüntüler kendi lisanslarına tabidir
(HAM10000: CC BY-NC 4.0).
