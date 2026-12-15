// QR codes as SVG, drawn on the Worker (the uqr library, MIT, no dependencies),
// so the page loads no QR library. One path, one module per unit; a few KB.

import { encode } from "uqr";

export function qrSvg(text: string): string {
  const { size, data } = encode(text, { ecc: "M", border: 2 });
  let d = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[y][x]) d += `M${x},${y}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
