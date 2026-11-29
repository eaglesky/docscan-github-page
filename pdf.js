// Minimal PDF writer: one JPEG image per page, embedded as-is (DCTDecode), no re-compression.
const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };

export async function buildPdf(images, { pageSize = 'a4', title = '' } = {}) {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let offset = 0;
  const push = (x) => {
    const b = typeof x === 'string' ? enc.encode(x) : x;
    parts.push(b);
    offset += b.byteLength;
  };
  const n = images.length;
  const total = 3 + n * 3; // 1 catalog, 2 pages, 3 info, then (page, content, image) per page
  const f = (v) => (Math.round(v * 100) / 100).toString();

  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  offsets[1] = offset;
  push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const kids = images.map((_, i) => `${4 + i * 3} 0 R`).join(' ');
  offsets[2] = offset;
  push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${n} >>\nendobj\n`);
  offsets[3] = offset;
  push(`3 0 obj\n<< /Producer (DocScan) /Title ${pdfString(title)} /CreationDate (D:${pdfDate()}) >>\nendobj\n`);

  for (let i = 0; i < n; i++) {
    const { blob, w, h } = images[i];
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let pw, ph;
    if (SIZES[pageSize]) {
      [pw, ph] = SIZES[pageSize];
      if (w > h) [pw, ph] = [ph, pw];
    } else {
      pw = 595.28; // same aspect as the image, A4 width
      ph = (pw * h) / w;
    }
    const s = Math.min(pw / w, ph / h);
    const dw = w * s, dh = h * s, dx = (pw - dw) / 2, dy = (ph - dh) / 2;
    const pageNo = 4 + i * 3, contNo = pageNo + 1, imgNo = pageNo + 2;
    offsets[pageNo] = offset;
    push(`${pageNo} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(pw)} ${f(ph)}] /Resources << /XObject << /Im0 ${imgNo} 0 R >> >> /Contents ${contNo} 0 R >>\nendobj\n`);
    const content = `q ${f(dw)} 0 0 ${f(dh)} ${f(dx)} ${f(dy)} cm /Im0 Do Q`;
    offsets[contNo] = offset;
    push(`${contNo} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);
    offsets[imgNo] = offset;
    push(`${imgNo} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.byteLength} >>\nstream\n`);
    push(bytes);
    push('\nendstream\nendobj\n');
  }

  const xref = offset;
  let x = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= total; i++) x += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(x);
  push(`trailer\n<< /Size ${total + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

function pdfString(s) {
  // Encode as UTF-16BE hex string so any characters are safe.
  let hex = 'FEFF';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c > 0xffff) {
      const v = c - 0x10000;
      hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0');
    } else hex += c.toString(16).padStart(4, '0');
  }
  return `<${hex.toUpperCase()}>`;
}

function pdfDate() {
  const d = new Date(), p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Read back the page images of a PDF made by buildPdf (one JPEG per page, in page order).
export async function extractPdfImages(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const text = new TextDecoder('latin1').decode(bytes); // 1 char per byte, so indices match
  const re = /\/Subtype \/Image \/Width (\d+) \/Height (\d+)[^>]*?\/Length (\d+) >>\nstream\n/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length, len = +m[3];
    out.push({ w: +m[1], h: +m[2], blob: new Blob([bytes.subarray(start, start + len)], { type: 'image/jpeg' }) });
    re.lastIndex = start + len;
  }
  return out;
}
