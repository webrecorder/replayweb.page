export type TorrentOpts = {
  uploadLimit: number;
  persist: boolean;
  fullDL: boolean;
};

export type TorrentInitData = {
  type: "torrent-init";
  opts: TorrentOpts;
  torrentsDir: string;
};

export type TorrentUpdateData = {
  type: "torrent-update-config";
  opts: TorrentOpts;
  magnetUrl: string;
};

export type TorrentDeleteData = {
  type: "torrent-delete-item";
  magnetUrl: string;
};

export type TorrentAddData = {
  type: "torrent-add-item";
  magnetUrl: string;
};
