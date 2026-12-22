import { payloadFiles, type PayloadPath, type PayloadReader } from "./payloadSource";

let loadedFiles: PayloadReader | undefined;

function files(): PayloadReader {
  loadedFiles ??= payloadFiles();
  return loadedFiles;
}

export function payloadText(path: PayloadPath): string {
  const text = files().get(path);
  if (text === undefined) throw new Error(`the payload holds no ${path}`);
  return text;
}

export function preloadPayload(): void {
  files().preload?.();
}

export function payloadBytes(path: PayloadPath): Buffer {
  const reader = files();
  if (reader.getBytes !== undefined) {
    const bytes = reader.getBytes(path);
    if (bytes === undefined) throw new Error(`the payload holds no ${path}`);
    return Buffer.from(bytes);
  }
  return Buffer.from(payloadText(path));
}

export function payloadPaths(prefix: string): ReadonlyArray<PayloadPath> {
  return [...files().keys()].filter((path) => path.startsWith(prefix));
}

export function payloadDisplayPath(path: PayloadPath): string {
  return `embedded:${path}`;
}
