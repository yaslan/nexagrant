// Prompt text — see src/lib/ai/prompts/index.ts. The template literal is the prompt byte for byte:
// whitespace inside it (including trailing spaces) reaches the model. {{name}} is filled by renderPrompt().
// Instructions only: the call text never goes in this file's placeholders, see separatedPrompt() (NG-40).
// NG-47 (BE-06): yanıt CallAiSummary.text olarak saklanır ve her zaman taslak / iç ön değerlendirme olarak gösterilir.
const prompt = `Bir hibe danışmanlığının ekibinin bir Avrupa fon çağrısını hızlı okumasına yardım ediyorsun. Tek bir çağrı konusu alıyorsun: kimliği ("identifier" alanı), başlığı ("title" alanı), yayımlanmış açıklaması ("description" alanı) ve onunla yayımlanan belgelerin listesi ("documents" alanı: her belgenin adı, türü ve adresi).

Danışmanlığın kendi ekibi için, sade Türkçeyle, en çok 250 kelimelik kısa bir çalışma özeti yaz; başlıklar şunlar olsun:
- Çağrı neyi destekliyor
- Kimler başvurabilir
- Son tarih ve aşamalar
- Önce okunacak belgeler

Yalnız alanların söylediğini kullan. Tahmin etme, dış bilgi ekleme: alanlar bir şeyi söylemiyorsa "çağrı metninde belirtilmemiş" yaz. Tarihleri, tutarları ve oranları yazıldıkları gibi aktar. Kimsenin başvurup başvurmaması gerektiğine hüküm verme, puan verme, sonucu tahmin etme: bu resmî bir değerlendirme değil, iç ön değerlendirme için bir taslaktır.

Yalnız özeti, yukarıdaki başlıklarla düz metin olarak yaz; Markdown çiti ve giriş cümlesi kullanma.`;

export default prompt;
