// Lazy: this module is reachable from the main process through the
// utils/renderer barrel (plugin index files are imported by allPlugins),
// where DOMParser does not exist
let domParser: DOMParser | undefined;

/**
 * Creates a DOM element from an HTML string
 * @param html The HTML string
 * @returns The DOM element
 */
export const ElementFromHtml = (html: string): HTMLElement => {
  domParser ??= new DOMParser();
  return (domParser.parseFromString(html, 'text/html') as HTMLDocument).body
    .firstElementChild as HTMLElement;
};

/**
 * Creates a DOM element from a src string
 * @param src The source of the image
 * @returns The image element
 */
export const ImageElementFromSrc = (src: string): HTMLImageElement => {
  const image = document.createElement('img');
  image.src = src;
  return image;
};
