// Lee un PDF armado con pdf-lib (fuentes estándar, un `drawText` por texto): devuelve cada texto dibujado, en
// orden, y cuántos rectángulos rellenados lleva. Sirve para comprobar qué dice un PDF sin un lector de PDF.

import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib";

/** Los bytes de WinAnsi que no son Latin-1 y que usan los PDF de acá. */
const WIN_ANSI_EXTRAS: Record<number, string> = { 0x96: "–", 0x97: "—", 0x95: "•" };

function decodeWinAnsi(hex: string): string {
  const pairs = hex.match(/../g) ?? [];
  return pairs
    .map((pair) => {
      const code = Number.parseInt(pair, 16);
      return WIN_ANSI_EXTRAS[code] ?? String.fromCharCode(code);
    })
    .join("");
}

export interface PdfContent {
  pages: number;
  /** Cada texto dibujado, en orden. */
  texts: string[];
  /** Cuántos rectángulos (caminos cerrados) hay en el contenido. */
  rectangles: number;
  /** El PDF entero como texto, para buscar lo que NO tiene que estar. */
  raw: string;
}

export async function readPdf(bytes: Uint8Array): Promise<PdfContent> {
  const doc = await PDFDocument.load(bytes);
  const texts: string[] = [];
  let rectangles = 0;
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
    for (const entry of streams) {
      const stream = page.node.context.lookup(entry);
      if (!(stream instanceof PDFRawStream)) continue;
      const source = Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1");
      for (const match of source.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) texts.push(decodeWinAnsi(match[1]));
      // pdf-lib dibuja cada rectángulo como un camino cerrado: `m l l l h`.
      rectangles += (source.match(/(^|\s)h(\s|$)/g) ?? []).length;
    }
  }
  return { pages: doc.getPageCount(), texts, rectangles, raw: Buffer.from(bytes).toString("latin1") };
}
