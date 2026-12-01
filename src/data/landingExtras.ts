/**
 * Extra, page-specific copy for keyword landing pages (src/data/landings.ts):
 * what to do when a portal still rejects the file, and FAQs that only make sense for that exact page.
 * The size tables on each page are computed in src/lib/landingFacts.ts.
 */
import type { QA } from '../components/FAQ.astro';

export interface LandingExtra {
  /** "If it’s still rejected" / troubleshooting steps for this exact target */
  fixes: string[];
  faqs: QA[];
}

export const landingExtras: Record<string, LandingExtra> = {
  /* ---------------- Compress PDF ---------------- */
  'compress-pdf-to-50kb': {
    fixes: [
      'Upload one page per file if the portal allows it. 50KB is a realistic budget for a single page, rarely for three.',
      'Turn a colour scan into black and white with <a href="/grayscale-pdf">Grayscale PDF</a> before compressing. Colour photos of paper are the usual reason a page won’t fit.',
      'Crop to the document edge with <a href="/crop-pdf">Crop PDF</a>. A phone photo that includes the desk wastes most of the 50KB on the desk.',
    ],
    faqs: [
      { q: 'Why do some portals ask for 50KB PDFs?', a: 'Portals that collect many documents from thousands of applicants keep storage and upload times low with very small limits. They expect a single page, usually a certificate or ID card.' },
      { q: 'Is a 49KB file always accepted by a 50KB limit?', a: 'Almost always. PDFSherpa counts 1KB as 1024 bytes, like most portals. A few count 1000 bytes; if a file just under 50KB is refused, check the size the portal shows and compress once more.' },
    ],
  },
  'compress-pdf-to-100kb': {
    fixes: [
      'Check the page count first with <a href="/pdf-page-counter">PDF Page Counter</a>. More than two scanned pages in 100KB means each page gets very few bytes.',
      'If the portal rejects the file as “invalid”, it may not like the PDF structure rather than the size. Run it through <a href="/repair-pdf">Repair PDF</a> and compress again.',
      'Rotate sideways scans with <a href="/rotate-pdf">Rotate PDF</a> before uploading. Reviewers often reject documents they can’t read the right way up.',
    ],
    faqs: [
      { q: 'How many pages can fit in 100KB?', a: 'Typed pages: dozens. Black-and-white scans: usually 2–3. Colour scans or phone photos: often only one. The size budget table above shows what each page gets.' },
      { q: 'Does compressing remove my digital signature?', a: 'A digital (certificate) signature is invalidated by any change to the file, including compression. A scanned image of a handwritten signature is kept.' },
    ],
  },
  'compress-pdf-to-200kb': {
    fixes: [
      'If a CV is still over 200KB, the photo inside is usually the cause. Replace it with a smaller one, or compress again: only the photo is reduced.',
      'Embedded fonts can add size to designed CVs. <a href="/flatten-pdf">Flatten PDF</a> removes form fields and layers that some templates carry.',
      'Combining a CV and certificates? Compress each file separately first, then <a href="/merge-pdf">merge</a> and compress once more.',
    ],
    faqs: [
      { q: 'Why is my one-page CV bigger than 200KB?', a: 'CV templates often embed a full-resolution photo, decorative images or several full fonts. Compression reduces the images; the text stays as text.' },
      { q: 'Will a recruiter’s system still read my CV text?', a: 'Yes, in almost every case: text in a typed PDF stays selectable. Only if 200KB can’t be reached any other way are pages turned into images, and PDFSherpa warns you when that happens.' },
    ],
  },
  'compress-pdf-to-300kb': {
    fixes: [
      'Remove cover pages, instructions and blank backs with <a href="/delete-pdf-pages">Delete Pages</a>. Every scanned page you drop gives the others more bytes.',
      'Straighten tilted scans with <a href="/deskew-pdf">Deskew PDF</a>. Straight, clean pages compress better and are easier to read.',
      'If the form asks for separate documents, <a href="/extract-pdf-pages">extract</a> each one and compress it on its own.',
    ],
    faqs: [
      { q: 'Is 300KB enough for a marksheet and a certificate together?', a: 'Usually yes, as black-and-white scans. In colour, two pages fit at moderate quality. Check the result before uploading.' },
      { q: 'Why did my file get much smaller than 300KB?', a: 'Lossless clean-up alone was enough. PDFSherpa only lowers image quality when it has to, so it never makes a file worse than needed.' },
    ],
  },
  'compress-pdf-to-500kb': {
    fixes: [
      'Long bank statements are often generated with one embedded font per page. Compressing removes the duplicates, which is where most of the saving comes from.',
      'If a visa portal asks for one file per document type, <a href="/split-pdf">split</a> a combined scan rather than squeezing it all into 500KB.',
      'Some embassies require PDF/A. If the size is fine but the upload fails, convert with <a href="/pdf-to-pdfa">PDF to PDF/A</a>.',
    ],
    faqs: [
      { q: 'How many scanned pages fit in 500KB?', a: 'Roughly 4–8 black-and-white pages or 2–4 colour pages at good quality. Typed statements of 20+ pages usually fit easily.' },
      { q: 'Will the embassy notice the file was compressed?', a: 'No. Compression doesn’t add marks or watermarks. The document looks the same, with photos at a slightly lower resolution.' },
    ],
  },
  'compress-pdf-to-1mb': {
    fixes: [
      'For email, 1MB is comfortable. If an attachment still bounces, the limit is probably on the receiving side: share a link instead.',
      'Theses with hundreds of pages and photos may not reach 1MB. Split by chapter with <a href="/split-pdf-by-bookmarks">Split by Bookmarks</a>.',
      'Need a guaranteed maximum per part? <a href="/split-pdf-by-size">Split PDF by Size</a> cuts a file into 1MB pieces.',
    ],
    faqs: [
      { q: 'Is 1MB the same as 1000KB?', a: 'Most portals mean 1024KB, and that is what PDFSherpa targets. If a portal says “1000KB”, the result usually still fits, because compression rarely lands exactly on the limit; check the size before uploading.' },
      { q: 'Will charts in my report stay sharp?', a: 'Charts drawn as vectors (from Excel, Word or PowerPoint) are kept as they are. Pasted screenshots and photos are the parts that get recompressed.' },
    ],
  },
  'compress-pdf-to-2mb': {
    fixes: [
      'Scanned books are the hardest case. If 2MB isn’t reached, convert to black and white with <a href="/grayscale-pdf">Grayscale PDF</a> first.',
      'Presentations with many full-screen photos may need the <a href="/compress-pdf-to-1mb">1MB</a> page and a second pass.',
      'If the file is over 2MB because of many pages, <a href="/split-pdf-by-size">Split PDF by Size</a> makes 2MB parts.',
    ],
    faqs: [
      { q: 'Can I print a PDF compressed to 2MB?', a: 'Yes. For normal office printing, photos at the resolution kept for a 2MB target print cleanly. For professional print, keep the original.' },
      { q: 'Does it work on a 100MB file?', a: 'Yes, as long as your device has enough memory. Everything runs in your browser, so a laptop handles bigger files than an old phone.' },
    ],
  },

  /* ---------------- Compress image ---------------- */
  'compress-image-to-10kb': {
    fixes: [
      'Resize first: a signature at about 300×120 pixels fits 10KB easily. Use <a href="/resize-image">Resize Image</a> if the form gives pixel sizes.',
      'Clean the paper background with <a href="/signature-cleaner">Signature Cleaner</a>. Grey paper texture is what usually pushes a signature over 10KB.',
      'If the portal rejects a file that is under 10KB, it may want a minimum size too (often 4KB or 5KB). Check the notification.',
    ],
    faqs: [
      { q: 'What can realistically fit in 10KB?', a: 'A signature, a thumb impression or a small face photo of about 150–200 pixels wide. The pixel budget table above shows the rough limit.' },
      { q: 'Can I upload a 10KB signature as PNG?', a: 'Only if the form accepts PNG and the signature is pure black on white. JPG is used here because it is smaller and accepted almost everywhere.' },
    ],
  },
  'compress-image-to-20kb': {
    fixes: [
      'Most recruitment forms want the signature in a fixed box such as 140×60 pixels. Use <a href="/resize-image-to-140x60">Resize to 140×60</a> first, which also brings the KB down.',
      'Photos taken in dim light have noise that wastes bytes. Retake in daylight against a plain wall.',
      'If the upload fails with a “dimension” error, the size in KB was fine: the pixel width or height is wrong.',
    ],
    faqs: [
      { q: 'Is 20KB enough for a photo?', a: 'For a small passport-style photo of around 250×320 pixels, yes. Larger photos will be resized down to fit.' },
      { q: 'Why does the form say 10–20KB?', a: 'It sets a minimum so images aren’t unreadable and a maximum to keep uploads small. PDFSherpa aims just under 20KB, so it stays inside that range.' },
    ],
  },
  'compress-image-to-30kb': {
    fixes: [
      'For face photos, crop to head and shoulders with <a href="/crop-image">Crop Image</a>. A tighter crop looks sharper at 30KB.',
      'If the photo needs a white background, make it with <a href="/passport-photo-maker">Passport Photo Maker</a>, then compress here.',
      'iPhone HEIC photos must be converted first. <a href="/heic-to-jpg">HEIC to JPG</a> does this on your device.',
    ],
    faqs: [
      { q: 'What pixel size fits in 30KB?', a: 'A photo of roughly 300×400 pixels usually fits at good quality. Bigger images are reduced to fit.' },
      { q: 'Does 30KB mean 30,000 bytes?', a: 'Most portals mean 30 × 1024 bytes, which is what PDFSherpa uses. The exact size is shown next to each result, so you can check it against the form before uploading.' },
    ],
  },
  'compress-image-to-50kb': {
    fixes: [
      'If the form needs exact dimensions too, set them in <a href="/resize-image">Resize Image</a> together with a 50KB maximum.',
      'Remove location and camera data with <a href="/remove-exif">Remove EXIF</a> if you’re sharing the photo publicly. It also saves a few KB.',
      'Some forms check DPI as well. <a href="/change-image-dpi">Change Image DPI</a> sets it without changing the pixels or quality.',
    ],
    faqs: [
      { q: 'Will a 50KB photo print well?', a: 'At passport size (35×45 mm), yes. At postcard size or larger, it will look soft. Use a bigger target for prints.' },
      { q: 'Why did my photo come out at 48KB, not 50KB?', a: 'Compression works in quality steps, so the result lands somewhat under the limit rather than exactly on it. 48KB passes a 50KB limit.' },
    ],
  },
  'compress-image-to-100kb': {
    fixes: [
      'Screenshots with text compress better as WebP, if the site accepts it. Pick WebP in the options.',
      'For a photo that must be a specific shape, crop first with <a href="/crop-image">Crop Image</a>, then compress.',
      'If the site rejects the file type, convert with <a href="/image-converter">Image Converter</a> and compress again.',
    ],
    faqs: [
      { q: 'What resolution fits in 100KB?', a: 'Roughly 600×800 pixels for a typical photo at good quality. That is plenty for screens, forms and profiles.' },
      { q: 'Is 100KB good for a website image?', a: 'Yes, for content images it is a sensible size. Hero banners can be bigger; thumbnails should be much smaller.' },
    ],
  },
  'compress-image-to-200kb': {
    fixes: [
      'If a 12MP phone photo still looks soft, it was resized. Crop to the subject first so more pixels go to what matters.',
      'Very detailed photos (leaves, gravel, crowds) are the hardest to compress. WebP keeps more detail at 200KB than JPG.',
      'Rotated wrongly after upload? Fix it with <a href="/rotate-image">Rotate Image</a>, which keeps the quality.',
    ],
    faqs: [
      { q: 'What resolution fits in 200KB?', a: 'Around 850×1100 pixels for a typical photo at good quality, enough for most screens and social posts.' },
      { q: 'Can I compress PNG screenshots to 200KB?', a: 'Yes. They are saved as JPG or WebP, which are far smaller than PNG for screenshots with photos in them.' },
    ],
  },

  /* ---------------- Resize image ---------------- */
  'resize-image-to-600x600': {
    fixes: [
      'The US visa photo tool also checks the file is under 240KB. Set that maximum in the options before saving.',
      'If your face isn’t centred, crop it yourself first with <a href="/crop-image">Crop Image</a>; automatic cropping cuts from the centre.',
      'For a printed 2×2 inch photo with a white background, use <a href="/passport-photo-maker">Passport Photo Maker</a>.',
    ],
    faqs: [
      { q: 'Is 600×600 the US visa photo size?', a: 'It is the minimum the US visa photo upload accepts (up to 1200×1200), square, and the file must be 240KB or smaller.' },
      { q: 'Can I make it 600×600 without cropping?', a: 'Yes. Under “If the shape changes”, choose <strong>Add white border</strong> and the whole image is placed inside the square instead of being cropped.' },
    ],
  },
  'resize-image-to-35x45-mm': {
    fixes: [
      'Many official rules want your head to fill about 70–80% of the photo height (the UK asks for 29–34 mm of the 45 mm). Crop close before resizing.',
      'If an upload portal asks for pixels, use the values in the table above (413×531 at 300 DPI) and set the DPI with <a href="/change-image-dpi">Change Image DPI</a>.',
      'For a printable sheet with several copies, use <a href="/passport-photo-maker">Passport Photo Maker</a>.',
    ],
    faqs: [
      { q: 'Which countries use 35×45 mm photos?', a: 'The UK, EU countries, India, Pakistan, Australia and many others. Always check the current rules for the specific document.' },
      { q: 'Is 35×45 mm the same as 3.5×4.5 cm?', a: 'Yes, exactly the same size.' },
    ],
  },
  'resize-image-to-200x200': {
    fixes: [
      'If the site shows your picture in a circle, keep the face in the centre. <a href="/circle-crop-image">Circle Crop</a> previews the round shape.',
      'Need it under a KB limit too? A 200×200 JPG is usually 10–25KB; set a maximum if the form asks for less.',
      'Logos with text look sharper as PNG at this size. Choose PNG before saving.',
    ],
    faqs: [
      { q: 'Where is 200×200 used?', a: 'Forum and app avatars, product thumbnails, and some forms that ask for a small square photo.' },
      { q: 'Will a 200×200 avatar look blurry on high-resolution screens?', a: 'Sites usually show avatars smaller than 200 pixels, so it stays sharp. For very large profile displays, use 400×400.' },
    ],
  },
  'resize-image-to-1080x1080': {
    fixes: [
      'For portrait posts, 1080×1350 (4:5) shows larger in the feed. Set a custom size in <a href="/resize-image">Resize Image</a>.',
      'If text on the image looks soft after posting, save as PNG instead of JPG.',
      'iPhone photos in HEIC? Convert with <a href="/heic-to-jpg">HEIC to JPG</a> first.',
    ],
    faqs: [
      { q: 'Is 1080×1080 still the right Instagram size?', a: 'Square posts at 1080×1080 are still supported. Instagram also shows 4:5 portrait posts at 1080×1350.' },
      { q: 'What if my photo isn’t square?', a: 'By default it’s cropped from the centre to fill the square. Choose <strong>Add white border</strong> to keep the whole photo with white bars at the sides.' },
    ],
  },
  'resize-image-to-1280x720': {
    fixes: [
      'YouTube thumbnails must be under 2MB. A 1280×720 JPG is normally far below that.',
      'If important text is cut off, choose <strong>Add white border</strong> instead of <strong>Crop to fill</strong>, or crop the image to 16:9 yourself first.',
      'For a sharper result on large screens, start with an image at least 1280 pixels wide. Upscaling can’t add detail.',
    ],
    faqs: [
      { q: 'Is 1280×720 the YouTube thumbnail size?', a: 'Yes. YouTube recommends 1280×720 with a minimum width of 640 pixels.' },
      { q: 'Is 1280×720 the same as 720p?', a: 'Yes. 720p means 720 pixels tall at 16:9, which is 1280 pixels wide.' },
    ],
  },
  'resize-image-to-140x60': {
    fixes: [
      'Sign with a thick black pen on white paper. Thin blue lines almost disappear at 140×60 pixels.',
      'Clean the background with <a href="/signature-cleaner">Signature Cleaner</a> before resizing so the paper shows pure white.',
      'If the KB is too high, set a maximum (often 10–20KB) in the options. 140×60 JPGs are normally just a few KB.',
    ],
    faqs: [
      { q: 'What aspect ratio is 140×60?', a: '7:3, a wide box. Write your signature wide rather than tall so it fills the space.' },
      { q: 'How big is 140×60 pixels on paper?', a: 'About 3.5×1.5 cm at 100 DPI. On screen it is small, which is why a bold signature matters.' },
    ],
  },

  /* ---------------- Converters ---------------- */
  'pdf-to-png': {
    fixes: [
      'Text looks blurry when zoomed? Choose a higher resolution. 150 DPI suits screens; 300 DPI suits print.',
      'PNG files of photo-heavy pages can be large. Use <a href="/pdf-to-jpg">PDF to JPG</a> for those.',
      'Need just the pictures inside the PDF, not whole pages? Use <a href="/extract-images-from-pdf">Extract Images</a>.',
    ],
    faqs: [
      { q: 'What resolution should I choose?', a: '150 DPI for screens and slides, 300 DPI for printing or for zooming into small text. An A4 page at 300 DPI is 2480×3508 pixels.' },
      { q: 'Does PDF to PNG keep transparency?', a: 'Pages are rendered on white, the way they print and appear in PDF viewers.' },
    ],
  },
  'png-to-pdf': {
    fixes: [
      'Screenshots become long pages? Choose “fit to page” with A4 or Letter so each image fits one page.',
      'If the PDF is too large for upload, run it through <a href="/compress-pdf">Compress PDF</a>.',
      'Need searchable text from screenshots? Make the PDF searchable with <a href="/ocr-pdf">OCR PDF</a>.',
    ],
    faqs: [
      { q: 'Is image quality reduced?', a: 'No. PNG images are placed in the PDF without lossy compression.' },
      { q: 'Can I put several PNGs on one page?', a: 'Each image becomes its own page. To put several on one page, combine them first with <a href="/combine-images">Combine Images</a>.' },
    ],
  },
  'jpg-to-png': {
    fixes: [
      'Want a transparent background? Converting alone won’t remove it: the white stays white.',
      'If the PNG is too big to upload, keep JPG and use <a href="/compress-image">Compress Image</a> instead.',
      'For logos and icons, <a href="/image-to-svg">Image to SVG</a> gives a sharp, scalable version.',
    ],
    faqs: [
      { q: 'When should I convert JPG to PNG?', a: 'When you’ll edit the image several more times, or a site only accepts PNG. Each JPG re-save loses a little; PNG doesn’t.' },
      { q: 'Does it add transparency?', a: 'No. The image keeps its existing background.' },
    ],
  },
  'png-to-jpg': {
    fixes: [
      'Transparent logos turn into a white box. Keep PNG for logos that sit on coloured backgrounds.',
      'For the smallest JPG, lower the quality slider to around 75–80%. The difference is hard to see on photos.',
      'Screenshots with lots of text can look fuzzy as JPG. Keep quality at 90% or higher for those.',
    ],
    faqs: [
      { q: 'How much smaller is JPG than PNG?', a: 'For photos, often 5–10 times smaller. For screenshots of plain text, the difference is smaller.' },
      { q: 'Can I convert many PNGs at once?', a: 'Yes. Drop them all and save each converted JPG.' },
    ],
  },
  'webp-to-jpg': {
    fixes: [
      'Animated WebP files are saved as their first frame. For animation, use <a href="/gif-maker">GIF Maker</a>.',
      'If an editor still won’t open the file, check it wasn’t really an AVIF or HEIC with a .webp name.',
      'Need PNG instead? Pick PNG as the output format in the options.',
    ],
    faqs: [
      { q: 'Why can’t I open WebP images?', a: 'Older versions of Windows Photo Viewer, Photoshop and many upload forms don’t support WebP. JPG works everywhere.' },
      { q: 'Does converting WebP to JPG lose quality?', a: 'Slightly at lower quality settings. At 90% the result is visually the same.' },
    ],
  },
  'image-to-text': {
    fixes: [
      'Crop to just the text with <a href="/crop-image">Crop Image</a>. Pictures and margins confuse recognition.',
      'Rotate sideways photos first with <a href="/rotate-image">Rotate Image</a>. Text must be upright.',
      'For multi-page scanned PDFs, use <a href="/ocr-pdf">OCR PDF</a> to make the whole document searchable.',
    ],
    faqs: [
      { q: 'Can it read handwriting?', a: 'Neat block capitals sometimes work, but it is built for printed text. Expect mistakes with joined handwriting.' },
      { q: 'Can I copy text from a screenshot?', a: 'Yes. Screenshots are usually very sharp, so recognition is very accurate.' },
    ],
  },
};
