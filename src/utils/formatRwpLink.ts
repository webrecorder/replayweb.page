export function formatRwpLink(url: string) {
  if (url.match(/^rwp:\/\/magnet:?[?]/)) {
    url = "magnet:" + new URL(url).search;
  }
  return url;
}
