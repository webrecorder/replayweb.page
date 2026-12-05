import { app, ipcMain } from "electron";

import path from "path";

import crypto from "crypto";

import { mkdir, readdir, readFile, rm, writeFile } from "fs/promises";

import WebTorrent, { type Torrent, type TorrentFile } from "webtorrent";

import { announceList } from "create-torrent";
import parseTorrent, { type Instance } from "parse-torrent";
import { notFound, parseRange } from "./utils";

const VERSION = __VERSION__;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).WEBTORRENT_ANNOUNCE = (announceList as string[][]).map(
  (x) => x[0],
);

type RealTorrentFile = TorrentFile & {
  stream: ({ start, end }: { start?: number; end?: number }) => ReadableStream;
};

type TorrentOpts = {
  uploadLimit: number;
  persist: boolean;
  fullDL: boolean;
};

type TorrentSettings = {
  opts: TorrentOpts;
  magnetUrl: string;
  files: string[];
};

const defaultTorrentOpts: TorrentOpts = {
  uploadLimit: -1,
  persist: false,
  fullDL: false,
};

// ============================================================================
export class RWPTorrents {
  client: WebTorrent | null = null;

  loaded = false;
  shutdown = false;

  activeTorrents = new Map<string, TorrentSettings>();

  opts: TorrentOpts = defaultTorrentOpts;
  rootDir = "";

  discoverTimeout = 60000;

  constructor() {
    ipcMain.on(
      "torrent-init",
      async (event, torrentsDir: string, opts: TorrentOpts) => {
        this.rootDir = path.join(
          app.getPath("downloads"),
          torrentsDir || "rwp-torrents",
        );
        this.opts = { ...defaultTorrentOpts, ...opts };

        await this.loadTorrents();
      },
    );
  }

  async loadTorrents() {
    if (this.loaded) {
      return;
    }

    this.loaded = true;
    console.log("Checking for persisted torrents...");
    const entries = await readdir(this.rootDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const curr = path.join(this.rootDir, entry.name);

      let loaded = false;

      try {
        loaded = await this.loadTorrent(curr);
      } catch (e) {
        console.log(`error loading torrent ${entry.name}, will delete`, e);
      }

      if (!loaded) {
        console.log(`Removing unpersisted torrent: ${entry.name}`);
        this.activeTorrents.delete(entry.name);
        await rm(curr, { recursive: true, force: true });
      }
    }
  }

  async loadTorrent(torrentDir: string) {
    const torrentData = await readFile(path.join(torrentDir, ".torrent"));

    const settingsStr = await readFile(
      path.join(torrentDir, ".torrent.settings.json"),
      {
        encoding: "utf-8",
      },
    );

    const settings = JSON.parse(settingsStr) as TorrentSettings;

    // remove non-persistent torrents
    if (!settings.opts.persist) {
      return false;
    }

    const { torrent, isNew } = await this.doAddTorrent(
      torrentDir,
      torrentData,
      settings.opts.uploadLimit,
    );

    if (isNew && settings.opts.fullDL) {
      for (const file of settings.files) {
        const wacz = this.matchWACZ(torrent.files, file);
        if (wacz) {
          wacz.select();
          console.log(
            `Fulling Loading WACZ: ${torrent.infoHash}/${wacz.path} from ${settings.magnetUrl}`,
          );
        } else {
          console.warn(
            `WACZ not found: ${file}, but torrent loaded ${settings.magnetUrl}`,
          );
        }
      }
    } else if (isNew) {
      console.log(`Loaded torrent ${settings.magnetUrl}`);
    }

    this.activeTorrents.set(torrent.infoHash, settings);

    return true;
  }

  private async doAddTorrent(
    torrentDir: string,
    torrentData: Uint8Array | Instance,
    uploadLimit: number,
  ) {
    const opts = {
      path: torrentDir,
      uploadLimit,
      deselect: true,
    };

    const client = await this.initTorrentClient();

    let torrent = await client.get(torrentData);

    if (!torrent) {
      torrent = client.add(torrentData, opts);
    }

    if (torrent.ready) {
      return { torrent, isNew: false };
    }

    await new Promise<void>((resolve, reject) => {
      const cancel = setTimeout(() => {
        torrent!.destroy({ destroyStore: true });
        reject("timedout");
      }, this.discoverTimeout);

      torrent!.on("error", () => {
        clearTimeout(cancel);
        torrent!.destroy({ destroyStore: true });
        reject("errored");
      });

      torrent!.on("metadata", async () => {
        clearTimeout(cancel);
      });

      torrent!.on("ready", () => {
        resolve();
      });
    });

    return { torrent, isNew: true };
  }

  async initTorrentClient() {
    if (this.client) {
      return this.client;
    }

    const peerId = Buffer.from(
      `-RW${VERSION.replace(/[^\d]/g, "").slice(0, 3)}0-` +
        crypto.randomBytes(8).toString("base64"),
    );

    console.log(
      `create torrent client, peerId: ${new TextDecoder().decode(peerId)}`,
    );

    console.log(`torrent downloads dir: ${this.rootDir}`);
    console.log(`torrent current defaults: ${JSON.stringify(this.opts)}`);

    this.client = new WebTorrent({
      peerId,
    });

    ipcMain.on("torrent-delete-item", async (event, magnetUrl: string) => {
      if (!this.client || this.shutdown) {
        return;
      }

      const torrent = await this.client.get(magnetUrl);

      if (!torrent) {
        console.log(`No such torrent to remove: ${magnetUrl}`);
        return;
      }

      const settings = this.activeTorrents.get(torrent.infoHash);

      if (settings) {
        await this.doRemoveTorrent(torrent, settings);
      } else {
        console.log(`No settings found for ${torrent.infoHash}`);
      }
    });

    ipcMain.on(
      "torrent-update-config",
      async (event, magnetUrl: string, opts: TorrentOpts) => {
        if (!magnetUrl) {
          this.opts = opts;
          console.log(`Updated default config to ${JSON.stringify(opts)}`);
          return;
        }

        const parsed = await parseTorrent(magnetUrl);
        const settings = this.activeTorrents.get(parsed.infoHash);
        if (settings) {
          settings.opts = opts;
          console.log(
            `Updated ${parsed.infoHash} opts to ${JSON.stringify(opts)}`,
          );
        } else {
          console.log(`No config/torrent found for ${magnetUrl}`);
        }
      },
    );

    return this.client;
  }

  private async doRemoveTorrent(torrent: Torrent, settings: TorrentSettings) {
    console.log(`Deleting torrent for settings: ${JSON.stringify(settings)}`);

    const torrentDir = path.join(this.rootDir, torrent.infoHash);

    try {
      await this.client!.remove(torrent, { destroyStore: true });

      await rm(torrentDir, { recursive: true, force: true }).catch(() =>
        console.warn("Error removing torrent dir", torrentDir),
      );
      console.log("Removed!");
      this.activeTorrents.delete(torrent.infoHash);
    } catch (e) {
      console.warn("Error removing torrent", e);
    }
  }

  async doHandleBT(request: Request): Promise<Response> {
    // special ping from wabac.js to ensure the scheme works
    if (request.url === "magnet://localhost" && request.method === "HEAD") {
      return new Response();
    }

    // shutting down, just return 500, may happen briefly during shutdown
    if (this.shutdown) {
      return new Response("", { status: 500 });
    }

    const url = new URL(request.url);

    if (!url.search) {
      return notFound("invalid 'magnet:' link");
    }

    try {
      const magnetUrl = "magnet:" + url.search;

      const parsedTorrent = await parseTorrent(magnetUrl);

      let settings: TorrentSettings = { opts: this.opts, magnetUrl, files: [] };

      const torrentDir = path.join(this.rootDir, parsedTorrent.infoHash);

      await mkdir(torrentDir, { recursive: true });

      const { torrent, isNew } = await this.doAddTorrent(
        torrentDir,
        parsedTorrent,
        settings.opts.uploadLimit,
      );

      const filename = url.searchParams.get("dn");

      const wacz = this.matchWACZ(torrent.files, filename);

      if (!wacz) {
        console.log(torrent.files.map((x) => x.path, filename));
        return notFound("No WACZ found in torrent");
      }

      if (isNew) {
        console.log("Add Torrent", request.url);
      } else {
        settings = this.activeTorrents.get(torrent.infoHash) || settings;
      }

      // check if this file is not yet in the list of files
      if (settings.files.indexOf(wacz.path) === -1) {
        console.log(`Using WACZ: ${torrent.infoHash}/${wacz.path}`);

        // download WACZ fully
        if (settings.opts.fullDL) {
          wacz.select();
        }

        settings.files.push(wacz.path);
      }

      // save torrent and settings
      try {
        await writeFile(path.join(torrentDir, ".torrent"), torrent.torrentFile);
        await writeFile(
          path.join(torrentDir, ".torrent.settings.json"),
          JSON.stringify(settings, null, 2),
        );
        this.activeTorrents.set(torrent.infoHash, settings);
      } catch (e) {
        console.warn(
          `Could not persist torrent file for ${torrent.infoHash}`,
          e,
        );
      }

      const headers = new Headers({
        "Content-Type": "application/octet-stream",
      });
      const reqHeaders = new Headers(request.headers);

      const { status, start, end } = parseRange(
        reqHeaders,
        headers,
        wacz.length,
      );

      const data =
        request.method === "HEAD" ? null : wacz.stream({ start, end });

      return new Response(data, { status, headers });
    } catch (e: unknown) {
      return notFound("Torrent not found: " + (e as Error).toString());
    }
  }

  matchWACZ(files: TorrentFile[], filename: string | null) {
    if (filename) {
      for (const file of files) {
        if (file.path === filename) {
          return file as RealTorrentFile;
        }
      }

      // try one more time ending in just the name
      for (const file of files) {
        if (file.path.endsWith("/" + filename)) {
          return file as RealTorrentFile;
        }
      }

      // try matching path
      for (const file of files) {
        if (file.path.indexOf(filename) > 0 && file.path.endsWith(".wacz")) {
          return file as RealTorrentFile;
        }
      }
    }

    // finally check any .wacz file in the torrent
    for (const file of files) {
      if (file.path.endsWith(".wacz")) {
        return file as RealTorrentFile;
      }
    }

    return null;
  }

  onQuit() {
    const client = this.client;

    if (!client) {
      app.exit();
      return;
    }

    void (async () => {
      console.log("starting torrent client shutdown");
      this.shutdown = true;

      for (const settings of this.activeTorrents.values()) {
        if (!settings.opts.persist) {
          const torrent = await client.get(settings.magnetUrl);
          if (torrent) {
            await this.doRemoveTorrent(torrent, settings);
          }
        }
      }

      const err = await new Promise((resolve) => {
        client.destroy((err: unknown) => {
          resolve(err);
        });
      });

      console.log("torrent client destroyed");
      if (err) {
        console.log(err);
      }

      await new Promise((resolve) => setTimeout(resolve, 200));

      app.exit();
    })();
  }
}
