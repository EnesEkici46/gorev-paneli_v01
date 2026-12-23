# gorev-paneli

Claude masaüstü uygulamasında (Code sekmesi) istem kutusunun üstünde görev şeridi gösteren bir Claude Code modu.

- Adım listesi, ilerleme çizelgesi, adım süreleri ve tahmini kalan süre
- Canlı araç etkinliği ve takılma uyarısı
- Kısa sesler (adım bitti, hepsi bitti, takıldı)
- Renkler: yeşil bitti, mavi çalışıyor, kırmızı sorun, gri sırada

## Kurulum

```powershell
git clone https://github.com/EnesEkici46/gorev-paneli "$HOME\.claude\skills\gorev-paneli"
```

Yeni bir oturum açın. Claude görev listesini `gorev` aracına yazar; `/gorev` ayrıntıyı açıp kapatır.

## Gereksinimler ve sınırlar

- Mod (function hooks) desteği olan bir Claude Code sürümü gerekir.
- Sesler Windows'ta PowerShell ile çalınır (`-ExecutionPolicy Bypass`, arka planda bir oynatıcı süreç açık kalır).
- Arayüz Türkçedir.

## Test

```powershell
node test/run.mjs
```

Node 24 gerekir. Testlerin bir kısmı kodun gerisinde kaldı: 4a, 13a, 13c, 13d ve 14b şu an başarısız.
