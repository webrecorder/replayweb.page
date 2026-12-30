export const RWP_MAGNET_RX = /rwp:\/\/magnet:?[?].+/;

export function formatRwpLink(url: string) {
  if (url.search(RWP_MAGNET_RX) === 0) {
    url = "magnet:" + new URL(url).search;
  }
  return url;
}
