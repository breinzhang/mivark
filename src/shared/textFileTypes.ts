import textFileTypes from './textFileTypes.json';

export function fileNameAndExtension(path: string) {
  const name = (path.split(/[\\/]/).pop() ?? '').replace(/[A-Z]/g, (letter) =>
    letter.toLowerCase(),
  );
  const dot = name.lastIndexOf('.');
  return { name, extension: dot > 0 ? name.slice(dot + 1) : '' };
}

export function textFileTypeForPath(path: string) {
  const { name, extension } = fileNameAndExtension(path);
  return (
    textFileTypes.find((type) => type.names?.includes(name)) ??
    textFileTypes.find(
      (type) =>
        type.prefixes?.some((prefix) => name.startsWith(prefix)) ||
        type.suffixes?.some((suffix) => name.endsWith(suffix)),
    ) ??
    textFileTypes.find((type) => type.extensions?.includes(extension))
  );
}
