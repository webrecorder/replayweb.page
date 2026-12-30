import path from "path";
import { type MessageEvent } from "electron";

import crypto from "crypto";
import http, { type IncomingMessage, type ServerResponse } from "http";

import { mkdir, readdir, readFile, rm, writeFile } from "fs/promises";

import WebTorrent, { type Torrent, type TorrentFile } from "webtorrent";
import type {
  TorrentDeleteData,
  TorrentInitData,
  TorrentUpdateData,
  TorrentOpts,
  TorrentAddData,
} from "./torrent-types";

import { announceList } from "create-torrent";
import parseTorrent, { type Instance } from "parse-torrent";
import { parseRangeRaw } from "./utils";
import { pipeline } from "stream/promises";
import { type AddressInfo } from "net";

const VERSION = __VERSION__;

type RealTorrentFile = TorrentFile & {
  stream: ({ start, end }: { start?: number; end?: number }) => ReadableStream;
};

type RealTorrent = Torrent & {
  destroyed: boolean;
  bitfield?: {
    buffer: Uint8Array;
  };
};

type TorrentSettings = {
  opts: TorrentOpts;
  magnetUrl: string;
  files: string[];

  bitfieldSave?: Date;
  saveTimeout?: NodeJS.Timeout;
};

const defaultTorrentOpts: TorrentOpts = {
  uploadLimit: -1,
  persist: false,
  fullDL: false,
};

// init default announce list
(
  globalThis as unknown as { WEBTORRENT_ANNOUNCE: string[] }
).WEBTORRENT_ANNOUNCE = (announceList as string[][]).map((x) => x[0]);

const TRACKER_LISTS = [
  "https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt",
  "https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_all_ws.txt",
];

const TORRENT_FILENAME = ".torrent";
const TORRENT_BITFIELD_FILENAME = ".torrent.bitfield";
const TORRENT_SETTINGS_FILENAME = ".torrent.settings.json";

const BITFIELD_SAVE_MIN_INTERVAL = 15000;
const BITFIELD_SAVE_WAIT_INTERVAL = 5000;

const README = `\
This directory is created automatically by ReplayWeb.page when loading a web archive over BitTorrent.
It contains partially downloaded torrent data necessarily for torrenting WACZ files.
Note: the file sizes reported by the OS may be incorrect as these are stored as sparse files.

Removing the torrent from ReplayWeb.page should remove the torrents.
It can be safely deleted if you no longer wish to store web archive torrents.

Future versions will allow moving this directory.
`;

// ============================================================================
class RWPTorrents {
  client: WebTorrent | null = null;

  loading = false;
  loadingFinished = false;
  shutdown = false;

  loadSkipList = new Set<string>();
  activeTorrents = new Map<string, TorrentSettings>();

  announceList: string[] | undefined = undefined;

  opts: TorrentOpts = defaultTorrentOpts;
  rootDir = "";

  server: http.Server;

  constructor() {
    void this.initAnnounceList();

    process.parentPort.on("message", async (event: MessageEvent) => {
      let type;
      try {
        type = event.data?.type;

        if (type === "torrent-init") {
          await this.loadTorrents(event.data as TorrentInitData);
        } else if (type === "torrent-update-config") {
          await this.onUpdateTorrentItem(event.data as TorrentUpdateData);
        } else if (type === "torrent-delete-item") {
          await this.onDeleteTorrentItem(event.data as TorrentDeleteData);
        } else if (type === "torrent-add-item") {
          await this.onAddTorrentItem(event.data as TorrentAddData);
        } else if (type === "quit") {
          await this.quit();
        }
      } catch (e) {
        console.warn("exception in torrent event handler", event.data, e);
        if (type === "quit") {
          console.log("Torrent process exiting with: exit code 1");
          process.exit(1);
        }
      }
    });

    this.server = http.createServer(async (req, resp) =>
      this.handleRequest(req, resp),
    );

    // Allow connections only from localhost
    this.server.listen(0, "127.0.0.1", () => {
      const { port } = this.server.address() as AddressInfo;
      if (port) {
        console.log("Torrent Server Started", port);
        process.parentPort.postMessage({
          type: "torrent-server-started",
          port,
        });
      }
    });
  }

  async initAnnounceList() {
    try {
      const all = new Set<string>();

      for (const tracker of TRACKER_LISTS) {
        const res = await fetch(tracker);
        const text = await res.text();
        text.split("\n").map((x) => {
          if (x) {
            all.add(x);
          }
        });
      }

      this.announceList = Array.from(all.values());
    } catch (e) {
      console.warn(
        "Error loading best announce lists, using default from create-torrent",
        e,
      );
    }
  }

  async loadTorrents({ torrentsDir, opts }: TorrentInitData) {
    this.opts = { ...defaultTorrentOpts, ...opts };

    if (this.loading) {
      return;
    }

    this.loading = true;
    this.rootDir = torrentsDir;
    console.log(`Checking persisted torrents, downloads dir: ${this.rootDir}`);

    let entries = null;

    try {
      entries = await readdir(this.rootDir, { withFileTypes: true });
    } catch (e) {
      // downloads dir likely doesn't exist yet, just return
      console.log("Done, no torrent downloads dir found");
      return;
    }

    let count = 0;
    let allCount = 0;

    const dirs = entries.filter((x) => x.isDirectory());

    for (const entry of dirs) {
      const infoHash = entry.name;

      // handle race condition if user quickly removes torrent before it had a chance to load
      if (this.loadSkipList.has(infoHash)) {
        console.log(`Torrent removed before it could be loaded ${entry.name}`);
        continue;
      }

      let loaded = false;

      console.log(
        `Initing torrent ${infoHash}, ${++allCount} of ${dirs.length}`,
      );

      try {
        loaded = await this.loadTorrent(infoHash);
        count++;
      } catch (e) {
        console.log(`error loading torrent ${infoHash}, will delete`, e);
      }

      if (!loaded) {
        console.log(`Removing unpersisted torrent: ${infoHash}`);
        await this.deleteTorrentDir(infoHash);
      }
    }

    console.log(`Done, ${count} persistent torrent(s) found`);
    this.loadingFinished = true;
    this.loadSkipList.clear();
  }

  async loadTorrent(infoHash: string) {
    const torrentDir = path.join(this.rootDir, infoHash);

    const torrentData = await readFile(path.join(torrentDir, TORRENT_FILENAME));

    const settingsStr = await readFile(
      path.join(torrentDir, TORRENT_SETTINGS_FILENAME),
      {
        encoding: "utf-8",
      },
    );

    const settings = JSON.parse(settingsStr) as TorrentSettings;

    // remove non-persistent torrents
    if (!settings.opts.persist) {
      return false;
    }

    let bitfield: Uint8Array | undefined;

    if (settings.bitfieldSave) {
      try {
        bitfield = await readFile(
          path.join(torrentDir, TORRENT_BITFIELD_FILENAME),
        );
        settings.bitfieldSave = new Date();
      } catch (e) {
        console.log(
          `Bitfield could not be loaded for ${infoHash}, will revalidated`,
        );
        settings.bitfieldSave = undefined;
      }
    }

    // add right away so can track that it's active
    this.activeTorrents.set(infoHash, settings);

    const { torrent, isNew } = await this.doAddTorrent(
      torrentDir,
      torrentData,
      settings.opts.uploadLimit,
      bitfield,
    );

    if (infoHash !== torrent.infoHash) {
      console.warn(
        `Infohash mismatch, expected ${infoHash}, found ${torrent.infoHash}, removing`,
      );
      await this.doRemoveTorrent(torrent, settings);
      return false;
    }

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

    return true;
  }

  private async doAddTorrent(
    torrentDir: string,
    torrentData: Uint8Array | Instance,
    uploadLimit: number,
    bitfield?: Uint8Array,
  ) {
    const opts = {
      path: torrentDir,
      uploadLimit,
      deselect: true,
      bitfield,
      announce: this.announceList,
    };

    const client = await this.initTorrentClient();

    const torrent =
      (await client.get(torrentData)) || client.add(torrentData, opts);

    if (torrent.ready) {
      return { torrent, isNew: false };
    }

    await new Promise<void>((resolve, reject) => {
      torrent.once("error", (err) => {
        torrent.destroy({ destroyStore: true });
        reject(err);
      });

      torrent.once("ready", () => {
        resolve();
      });

      torrent.on("noPeers", (announceType: string) => {
        if (
          announceType === "dht" &&
          torrent.numPeers === 0 &&
          !torrent.ready
        ) {
          torrent.destroy({ destroyStore: true });
          reject(new Error("timedout"));
        }
      });
    });

    torrent.removeAllListeners("noPeers");
    torrent.removeAllListeners("error");

    torrent.on(
      "verified",
      () => void this.saveTorrentBitfield(torrentDir, torrent as RealTorrent),
    );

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

    console.log(`torrent current defaults: ${JSON.stringify(this.opts)}`);

    this.client = new WebTorrent({
      peerId,
    });

    if (this.client.dht) {
      this.client.dht.on("error", (e: unknown) => {
        if ((e as NodeJS.ErrnoException).code === "EHOSTUNREACH") {
          return;
        }
      });
    }

    return this.client;
  }

  private async onUpdateTorrentItem({ magnetUrl, opts }: TorrentUpdateData) {
    if (!magnetUrl) {
      this.opts = opts;
      console.log(`Updated default config to ${JSON.stringify(opts)}`);
      return;
    }

    const parsed = await parseTorrent(magnetUrl);
    const settings = this.activeTorrents.get(parsed.infoHash);
    if (settings) {
      settings.opts = opts;
      console.log(`Updated ${parsed.infoHash} opts to ${JSON.stringify(opts)}`);
    } else {
      console.log(`No config/torrent found for ${magnetUrl}`);
    }
  }

  private async onAddTorrentItem({ magnetUrl }: TorrentAddData) {
    // torrent should have already been loaded, but can update/mark as persistent
    if (this.shutdown || !this.client) {
      return;
    }

    const torrent = await this.client.get(magnetUrl);

    if (!torrent) {
      console.warn(`No such torrent to make persistent: ${magnetUrl}`);
      return;
    }

    const infoHash = torrent.infoHash;

    const settings = this.activeTorrents.get(infoHash);

    if (!settings) {
      console.log(`No torrent settings for: ${infoHash}`);
      return;
    }

    if (!settings.opts.persist) {
      settings.opts.persist = true;
      const torrentDir = path.join(this.rootDir, infoHash);
      await this.saveTorrentSettings(
        torrentDir,
        torrent as RealTorrent,
        settings,
      );
      console.log(`Torrent item loaded in app, marked persistent: ${infoHash}`);
    }
  }

  private async onDeleteTorrentItem({ magnetUrl }: TorrentDeleteData) {
    if (this.shutdown || !this.client) {
      return;
    }

    const parsedTorrent = await parseTorrent(magnetUrl);

    const infoHash = parsedTorrent.infoHash;

    const torrent = this.client.torrents.find((t) => t.infoHash === infoHash);

    // ensure it's not loaded later
    if (!this.loadingFinished) {
      this.loadSkipList.add(infoHash);
    }

    if (!torrent) {
      await this.deleteTorrentDir(infoHash);
      return;
    }

    const settings = this.activeTorrents.get(torrent.infoHash);

    if (settings) {
      await this.doRemoveTorrent(torrent, settings);
    } else {
      console.log(`No settings found for ${torrent.infoHash}`);
    }
  }

  private async doRemoveTorrent(torrent: Torrent, settings: TorrentSettings) {
    console.log(
      `Deleting torrent for settings: ${JSON.stringify({
        ...settings,
        saveTimeout: undefined,
      })}`,
    );

    if ((torrent as RealTorrent).destroyed) {
      console.log("Already removed");
      return;
    }

    try {
      await this.client!.remove(torrent, { destroyStore: true });

      await this.deleteTorrentDir(torrent.infoHash);
    } catch (e) {
      console.warn("Error removing torrent", e);
    }
  }

  async deleteTorrentDir(infoHash: string) {
    const torrentDir = path.join(this.rootDir, infoHash);

    await rm(torrentDir, { recursive: true, force: true }).catch(() =>
      console.warn("Error removing torrent dir", torrentDir),
    );
    console.log("Removed!");
    this.activeTorrents.delete(infoHash);
  }

  errorResponse(
    resp: ServerResponse,
    msg: string,
    statusCode = 404,
    statusStr = "Not Found",
  ) {
    resp.setHeader("Content-Type", 'text/html; charset="utf-8"');
    resp.setHeader("Content-Length", msg.length + "");
    resp.writeHead(statusCode, statusStr);
    resp.end(msg);
  }

  async handleRequest(req: IncomingMessage, resp: ServerResponse) {
    if (req.headers.origin) {
      resp.setHeader("Access-Control-Allow-Origin", "*");
    }
    if (req.method === "OPTIONS") {
      resp.setHeader("Access-Control-Allow-Headers", "*");
      resp.setHeader("Access-Control-Allow-Methods", "HEAD, GET, POST");
      resp.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Length,Content-Range",
      );
      resp.end();
      return;
    }

    // shutting down, just return 500, may happen briefly during shutdown
    if (this.shutdown) {
      return this.errorResponse(
        resp,
        "Torrent Client Shutting Down",
        500,
        "Server Error",
      );
    }

    if (!req.url?.startsWith("/torrent?")) {
      return this.errorResponse(resp, "Invalid Torrent URL");
    }

    const url = new URL("http://localhost" + req.url);

    if (!url.search) {
      return this.errorResponse(resp, "Invalid 'magnet:' link");
    }

    try {
      const magnetUrl = "magnet:" + url.search;

      const parsedTorrent = await parseTorrent(magnetUrl);

      const infoHash = parsedTorrent.infoHash;

      const settings: TorrentSettings = this.activeTorrents.get(infoHash) || {
        opts: this.opts,
        magnetUrl,
        files: [],
      };

      const torrentDir = path.join(this.rootDir, infoHash);

      await mkdir(torrentDir, { recursive: true });

      await this.addReadme();

      const { torrent, isNew } = await this.doAddTorrent(
        torrentDir,
        parsedTorrent,
        settings.opts.uploadLimit,
      );

      let strict = true;
      let filename = url.searchParams.get("fp");
      if (!filename) {
        filename = url.searchParams.get("dn");
        strict = false;
      }

      const wacz = this.matchWACZ(torrent.files, filename, strict);

      if (!wacz) {
        console.log(torrent.files.map((x) => x.path, filename));
        await this.doRemoveTorrent(torrent, settings);
        return this.errorResponse(resp, "No .wacz file found in this torrent");
      }

      if (isNew) {
        console.log("Add Torrent", req.url);

        this.activeTorrents.set(infoHash, settings);
      }
      // check if this file is not yet in the list of files
      if (settings.files.indexOf(wacz.path) === -1) {
        console.log(`Using WACZ: ${infoHash}/${wacz.path}`);

        // download WACZ fully
        if (settings.opts.fullDL) {
          wacz.select();
        }

        settings.files.push(wacz.path);

        await this.saveTorrentSettings(
          torrentDir,
          torrent as RealTorrent,
          settings,
        );
      }

      const range = req.headers.range;

      const { status, start, end, contentLength, contentRange } = parseRangeRaw(
        range || "",
        wacz.length,
      );

      resp.statusCode = status;
      resp.setHeader("Content-Type", "application/octet-stream");
      if (contentRange !== undefined) {
        resp.setHeader("Content-Range", contentRange);
      }
      resp.setHeader("Content-Length", contentLength);
      if (req.method !== "HEAD") {
        await pipeline(
          wacz.createReadStream({ start: start || 0, end: end || -1 }),
          resp,
        );
      } else {
        resp.writeHead(resp.statusCode);
        resp.end();
      }
    } catch (e: unknown) {
      let msg;

      if (
        process.platform === "darwin" &&
        (e as NodeJS.ErrnoException).code === "EHOSTUNREACH"
      ) {
        msg =
          `Permissions error: ` +
          `If Local Network permissions are requested, click 'Allow' or enable Local Network access ` +
          `for ReplayWeb.page in System Settings and try again.`;
      } else {
        msg = `Torrent not found: ${(e as Error).toString()}`;
      }

      return this.errorResponse(resp, msg);
    }
  }

  async addReadme() {
    await writeFile(path.join(this.rootDir, "README.txt"), README, {
      encoding: "utf-8",
    });
  }

  async saveTorrentSettings(
    torrentDir: string,
    torrent: RealTorrent,
    settings: TorrentSettings,
    skipTorrent = false,
  ) {
    if (!skipTorrent) {
      await writeFile(
        path.join(torrentDir, TORRENT_FILENAME),
        torrent.torrentFile,
      );
    }
    if (torrent.bitfield) {
      const buffer = torrent.bitfield.buffer;
      await writeFile(path.join(torrentDir, TORRENT_BITFIELD_FILENAME), buffer);
      const date = new Date();
      console.log(
        `Updated settings with bitfield for ${
          torrent.infoHash
        } on ${date.toISOString()}`,
      );
      settings.bitfieldSave = date;
    }
    await writeFile(
      path.join(torrentDir, TORRENT_SETTINGS_FILENAME),
      JSON.stringify({ ...settings, saveTimeout: undefined }, null, 2),
    );
  }

  async saveTorrentBitfield(torrentDir: string, torrent: RealTorrent) {
    try {
      if (!torrent.ready) {
        return;
      }

      const infoHash = torrent.infoHash;
      const settings = this.activeTorrents.get(infoHash);
      if (!settings) {
        console.log(`no settings, not saving bitfield yet for: ${infoHash}`);
        return;
      }

      if (!torrent.bitfield) {
        console.log(`no bitfield yet for ${infoHash}`);
        return;
      }

      if (
        settings.bitfieldSave &&
        Date.now() - settings.bitfieldSave.getTime() <
          BITFIELD_SAVE_MIN_INTERVAL
      ) {
        if (settings.saveTimeout) {
          clearTimeout(settings.saveTimeout);
        }
        settings.saveTimeout = setTimeout(async () => {
          try {
            await this.saveTorrentSettings(torrentDir, torrent, settings, true);
          } catch (e) {
            // ignore
          } finally {
            settings.saveTimeout = undefined;
          }
        }, BITFIELD_SAVE_WAIT_INTERVAL);
        return;
      }

      await this.saveTorrentSettings(torrentDir, torrent, settings, true);
    } catch (e) {
      console.log(e);
    }
  }

  matchWACZ(files: TorrentFile[], filename: string | null, strict = false) {
    if (filename?.match(/.(warc|gz\.warc|wacz)/)) {
      for (const file of files) {
        if (file.path === filename) {
          return file as RealTorrentFile;
        }
      }

      // if strict, require exact match, or return null
      if (strict) {
        return null;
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

  private async quit() {
    const client = this.client;

    if (client) {
      console.log("starting torrent client shutdown");
      this.shutdown = true;

      for (const settings of this.activeTorrents.values()) {
        try {
          if (!settings.opts.persist) {
            const torrent = await client.get(settings.magnetUrl);
            if (torrent) {
              await this.doRemoveTorrent(torrent, settings);
            }
          } else if (settings.saveTimeout) {
            clearTimeout(settings.saveTimeout);
            const torrent = await client.get(settings.magnetUrl);
            if (torrent) {
              console.log(`Flushing bitfield for ${torrent.infoHash}`);
              const torrentDir = path.join(this.rootDir, torrent.infoHash);
              await this.saveTorrentSettings(
                torrentDir,
                torrent as RealTorrent,
                settings,
                true,
              );
            }
          }
        } catch (e) {
          console.warn("shutdown error", e);
        }
      }

      if (!client.destroyed) {
        const err = await new Promise((resolve) => {
          client.destroy((err: unknown) => {
            resolve(err);
          });
        });

        console.log("torrent client destroyed");
        if (err) {
          console.log(err);
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    console.log("Torrent process exiting");
    process.exit(0);
  }
}

// Running in standalone process
// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
if (process.parentPort) {
  new RWPTorrents();
}
