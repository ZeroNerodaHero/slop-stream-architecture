export type TakeFiles = (files: File[]) => void;

type Carrier = Pick<DataTransfer, 'types'> & { items?: DataTransferItemList | readonly Pick<DataTransferItem, 'kind' | 'type'>[] };

export function isFileDrag(data: Carrier | null | undefined): boolean {
  return !!data && [...data.types].includes('Files');
}

export function isMediaType(type: string): boolean {
  return type.startsWith('image/') || type.startsWith('video/');
}

function carries(data: Carrier | null | undefined, wanted: (type: string) => boolean): boolean {
  if (!isFileDrag(data)) return false;
  const items = data?.items ? [...data.items].filter((item) => item.kind === 'file') : [];
  if (items.length === 0 || items.some((item) => !item.type)) return true;
  return items.some((item) => wanted(item.type));
}

export function carriesMedia(data: Carrier | null | undefined): boolean {
  return carries(data, isMediaType);
}

export function carriesImages(data: Carrier | null | undefined): boolean {
  return carries(data, (type) => type.startsWith('image/'));
}

export function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || /\.(mp4|m4v|webm|mov|mkv|avi)$/i.test(file.name);
}

const PICTURE_NAME = /\.(heic|heif|hif|jpe?g|png|webp|gif|avif)$/i;

export function isPictureFile(file: File): boolean {
  return file.type.startsWith('image/') || (!file.type && PICTURE_NAME.test(file.name));
}

export function mediaFiles(files: readonly File[]): File[] {
  return files.filter((file) => isPictureFile(file) || isVideoFile(file));
}

export function imageFiles(files: readonly File[]): File[] {
  return files.filter(isPictureFile);
}

export function installDropGuard(target: Window = window): () => void {
  const over = (e: DragEvent) => {
    if (e.defaultPrevented || !isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
  };
  const drop = (e: DragEvent) => {
    if (e.defaultPrevented || !isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
  };
  target.addEventListener('dragover', over);
  target.addEventListener('drop', drop);
  return () => {
    target.removeEventListener('dragover', over);
    target.removeEventListener('drop', drop);
  };
}
