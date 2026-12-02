import { t } from '../../shared/i18n/locale';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const rasterType = /^image\/(?:png|jpeg|gif|webp|bmp)$/i;
const rasterData = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/i;

export function isEmbeddedImage(src: string): boolean {
  return src.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 32 && rasterData.test(src);
}

export async function embedImage(file: File): Promise<string> {
  const type = file.type === 'image/x-ms-bmp' ? 'image/bmp' : file.type;
  if (!rasterType.test(type) || !file.size) {
    throw new Error(t('imageSupportedFormats'));
  }
  if (file.size > MAX_IMAGE_BYTES) throw new Error(t('embeddedImageLimit'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(t('imageReadFailed')));
    reader.readAsDataURL(file.slice(0, file.size, type));
  });
}
