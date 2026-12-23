# gorev-paneli

Claude masaüstü uygulamasında (Code sekmesi) istem kutusunun üstünde canlı bir görev şeridi gösteren bir Claude Code modu. Claude'un ne yaptığını, kaçıncı adımda olduğunu ve takılıp takılmadığını sohbeti kaydırmadan görürsünüz.

*A Claude Code mod that shows a live task band above the prompt box: steps, timings, tool activity and stall warnings. The interface is in Turkish.*

## Neden var

Uygulamanın kendi görev kutusu bazen takılıp canlı güncellenmiyordu. Bu panel adım listesini kendisi tutar ve her saniye yenilenir.

## Neler gösterir

**Şerit**

- Çalışan adımın adı ve o adımda geçen süre
- Zaman çizelgesi: her adım bir kutu; uzun süren (ya da sürmesi beklenen) adım daha geniş
- Durum cümlesi ("Devam ediyor", "Yarıya geldik", "Son düzlük", "Sessiz…", "Takıldı mı?", "Bitti"), biten/toplam adım, toplam süre ve tahmini kalan süre
- Çalışırken kalemle çizilen canlılık çizgisi
- **Ses** (sesleri kapatır) ve **Ayrıntı** (adım listesini açar) düğmeleri

**Ayrıntı görünümü** (`/gorev` ya da **Ayrıntı**)

- Tüm adımlar, adım süreleri ve tahminler
- Son üç araç çağrısı; hata verenler kırmızı

**Semboller:** Adım metnindeki sözcüklere göre (Türkçe ve İngilizce) simge seçilir: test, arama, yayın, git, silme, ses, video ve daha fazlası.

**Renkler:** yeşil bitti · mavi çalışıyor · kırmızı sorun · sarı durdu · gri sırada

## Takılma takibi

| Durum | Ne olur |
| --- | --- |
| 45 sn hareket yok, çalışan araç yok | "Sessiz…" yazar |
| 2 dk hareket yok | Uyarı bildirimi ve ses; çalışan araç yoksa şerit kırmızıya döner |
| 5 dk hareket yok, çalışan araç yok | Panel çalışmayı bitmiş sayar ve durur |
| Kullanım limiti ya da API hatası | Panel durur ve nedenini yazar |

Liste ve araç çağrısı hiç yoksa panel 30 sn sonra dinlenmeye geçer.

## Süre tahmini

Biten her adımın süresi adımın adıyla yerelde saklanır. Aynı adlı adım tekrar gelince eski ortalama %60, yeni süre %40 ağırlıkla birleştirilir. Kaydı olmayan adımlar için o listede biten adımların ortalaması kullanılır.

## Kurulum

```powershell
git clone https://github.com/EnesEkici46/gorev-paneli_v01 "$HOME\.claude\skills\gorev-paneli"
```

Sonra yeni bir oturum açın. Güncellemek için:

```powershell
git -C "$HOME\.claude\skills\gorev-paneli" pull
```

Kaldırmak için `gorev-paneli` klasörünü silin.

## Kullanım

Ek bir şey yapmanız gerekmez: mod, Claude'a görev listesini kendi aracına yazmasını söyler. Araç çağrıları şöyledir:

| Çağrı | Etkisi |
| --- | --- |
| `{ items: [{ content, status }] }` | Listeyi baştan kurar (`pending`, `in_progress`, `completed`) |
| `{ advance: true }` | Çalışan adımı bitirir, sıradakini başlatır |
| `{ done: [1, 3] }` | Verilen adımları bitirir (1'den başlar) |
| `{ start: 2 }` | Verilen adımı başlatır |

Liste en çok 12 adım tutar. Uygulamanın `update_plan` ve `TodoWrite` çağrıları da panele yansır.

## Kurmadan önce bilmeniz gerekenler

Mod, Claude Code'un içinde kod çalıştırır. Kurmadan önce `hooks/register.tsx` dosyasına göz atmanız iyi olur. Yaptıkları:

- Sistem istemine, görev listesini bu panele yazmasını söyleyen kısa bir bölüm ekler.
- Olayları dinler: mesaj gönderme, araç çağrısı, tur başlangıcı ve bitişi, kullanım limiti.
- Sesler için PowerShell'i `-ExecutionPolicy Bypass` ile başlatır; oturum boyunca arka planda bir ses oynatıcı süreci açık kalır.
- Kendi klasörüne `events.log` (son 80 olay, tanı için) ve `sounds/play.txt` yazar.
- Adım süresi geçmişini modun yerel deposunda tutar. Adım adları burada kalır.
- Kodunda ağ isteği yoktur.

## Gereksinimler ve sınırlar

- Mod (function hooks) desteği olan bir Claude Code sürümü gerekir. Bu özellik yeni olduğu için uygulama güncellemeleri modu bozabilir.
- Sesler Windows için yazıldı. Diğer sistemlerde denenmedi.
- Çizimli görünüm masaüstü uygulaması gibi SVG çizebilen yüzeylerde çıkar; terminalde yerine basit işaretler gösterilir (terminalde denenmedi).

## Dosyalar

| Yol | İçerik |
| --- | --- |
| `hooks/register.tsx` | Modun tamamı: durum, olaylar, çizim |
| `types/index.d.ts` | Panel durumunun tipleri |
| `sounds/` | Üç kısa ses: adım bitti, hepsi bitti, takıldı |
| `test/` | Durum makinesi testleri (çizim hariç) |

## Test

```powershell
node test/run.mjs
```

Node 24 gerekir. `$env:MUT=1` ile çalıştırınca düzeltmeler geri alınır ve testlerin kırmızı çıkması gerekir.

## Lisans

[MIT](LICENSE)

## İletişim

Enes Ekici · ekicitech404@gmail.com
