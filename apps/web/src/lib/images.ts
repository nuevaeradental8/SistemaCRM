/** Achica una foto y la pasa a WebP en el navegador antes de subirla (12.4.6 y 12.4.7). */
export async function toWebp(file: File, maxSide: number, quality = 0.82): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
  if (!blob || blob.type !== 'image/webp') {
    // Safari viejo no genera WebP: JPEG como alternativa.
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo procesar la foto'))), 'image/jpeg', quality));
  }
  return blob;
}

/** Foto de 800 px y miniatura de 160 px, listas para el FormData. */
export async function productPhotoForm(file: File) {
  const [photo, thumb] = await Promise.all([toWebp(file, 800), toWebp(file, 160, 0.75)]);
  const form = new FormData();
  form.append('photo', photo, 'foto.webp');
  form.append('thumb', thumb, 'miniatura.webp');
  return form;
}
