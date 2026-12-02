/* eslint-env node */

import {
  app,
  session,
  BrowserWindow,
  type Event,
  ipcMain,
  protocol,
  screen,
  shell,
} from "electron";

import path from "path";
import fs from "fs";

import { ArchiveRequest, ArchiveResponse, Rewriter } from "@webrecorder/wabac";

import { announceList } from "create-torrent";
import parseTorrent from "parse-torrent";

import { Readable } from "stream";

import { autoUpdater } from "electron-updater";
import log from "electron-log";

import WebTorrent, { type TorrentFile, type Torrent } from "webtorrent";

import crypto from "crypto";

import mime from "mime-types";
import url from "url";

import minimist from "minimist";
import { mkdir, readFile, rm, writeFile } from "fs/promises";

//global.Headers = Headers;
//global.fetch = fetch;

const STATIC_PREFIX = "http://localhost:5471/";

const REPLAY_PREFIX = STATIC_PREFIX + "w/";

const FILE_PROTO = "file2";
const MAGNET_PROTO = "magnet";

const URL_RX = /([^/]+)\/([\d]+)(?:\w\w_)?\/(.*)$/;

const VERSION = __VERSION__;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).WEBTORRENT_ANNOUNCE = (announceList as string[][]).map(
  (x) => x[0],
);

type RealTorrentFile = TorrentFile & {
  stream: ({ start, end }: { start?: number; end?: number }) => ReadableStream;
};

enum PeerMode {
  LEECH = 0,
  PARTIAL_PEER = 1,
  PERSISTENT_PARTIAL_PEER = 2,
  FULL_PEER = 3,
}

const defaultPeerMode = PeerMode.PARTIAL_PEER;

// ============================================================================
class ElectronReplayApp {
  pluginPath = "";

  torrentClient: WebTorrent | null = null;
  torrentClientShutdown = false;
  peerMode: PeerMode = defaultPeerMode;

  appPath = app.getAppPath();

  projPath = path.join(this.appPath, "../");

  staticContentPath = "./";

  profileName = "";

  proxyColl: string | null = null;

  proxyTS: string | null = null;

  mainWindow: BrowserWindow | null = null;

  openNextFile: string | null = null;

  screenSize = { width: 1024, height: 768 };

  origUA: string | null = null;

  torrentDownloads = "";

  constructor({ staticPath = "./", profileName = "" } = {}) {
    this.staticContentPath = staticPath;
    this.profileName = profileName;
  }

  get mainWindowWebPreferences() {
    return {
      plugins: true,
      preload: path.join(__dirname, "preload.js"),
      nativeWindowOpen: true,
      contextIsolation: true,
      enableRemoteModule: false,
      sandbox: false,
      nodeIntegration: false,
    };
  }

  get mainWindowUrl() {
    return "index.html";
  }

  init() {
    // Single instance check
    const gotTheLock = app.requestSingleInstanceLock();

    if (!gotTheLock) {
      console.log(
        "App already running, opening new window in first instance and quitting",
      );
      app.quit();
    } else {
      app.on("second-instance", (_, commandLine) => {
        // Just create a new window in case of second instance request
        this.createMainWindow(commandLine);
      });
    }

    console.log("dir name", __dirname);
    console.log("app path", this.appPath);
    console.log("proj path", this.projPath);

    console.log("app data", app.getPath("appData"));
    console.log("user data", app.getPath("userData"));

    // possible workaround for GTK issue on Linux
    // https://github.com/webrecorder/replayweb.page/issues/430
    // https://github.com/electron/electron/issues/46538#issuecomment-2808806722
    if (process.env.APPIMAGE) {
      app.commandLine.appendSwitch("--gtk-version", "3");
    }

    app.commandLine.appendSwitch("log-level", "3");

    if (this.profileName) {
      app.setPath(
        "userData",
        path.join(app.getPath("appData"), this.profileName),
      );
    }

    void this.loadConfig();

    protocol.registerSchemesAsPrivileged([
      {
        scheme: FILE_PROTO,
        privileges: {
          standard: false,
          secure: true,
          bypassCSP: true,
          allowServiceWorkers: true,
          supportFetchAPI: true,
          corsEnabled: true,
          stream: true,
        },
      },
      {
        scheme: MAGNET_PROTO,
        privileges: {
          standard: false,
          secure: true,
          bypassCSP: true,
          allowServiceWorkers: true,
          supportFetchAPI: true,
          corsEnabled: true,
          stream: true,
        },
      },
    ]);

    app.on("will-finish-launching", () => {
      app.on("open-file", (event, filePath) => {
        this.openNextFile = filePath;
        if (this.mainWindow) {
          this.createMainWindow(process.argv);
        }
      });
    });

    app.on("activate", () => {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) {
        this.mainWindow = this.createMainWindow(process.argv);
      }
    });

    void app.whenReady().then(() => this.onAppReady());

    // Quit when all windows are closed.
    app.on("window-all-closed", () => {
      app.quit();
    });

    app.on("before-quit", (event: Event) => {
      if (this.torrentClient) {
        event.preventDefault();

        const torrentClient = this.torrentClient;

        void (async () => {
          console.log("starting torrent client shutdown");
          this.torrentClientShutdown = true;

          const err = await new Promise((resolve) => {
            torrentClient.destroy((err: unknown) => {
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
    });
  }

  async loadConfig() {
    try {
      const configFile = path.join(app.getPath("userData"), "config.json");
      console.log("Loading config: ", configFile);
      const data = await fs.promises.readFile(configFile, {
        encoding: "utf-8",
      });
      const config = JSON.parse(data);
      if (config) {
        this.peerMode = config["peerMode"] ?? defaultPeerMode;
      }
      console.log("Config file read", config);
    } catch (e) {
      console.log("Config file not found");
    }
  }

  checkUpdates() {
    const version = app.getVersion();
    const isPrerelease = /-(alpha|beta|rc)/i.test(version);

    log.transports.file.level = "info";
    autoUpdater.logger = log;

    log.info(`Current Version: ${version} - Prerelease? ${isPrerelease}`);

    if (isPrerelease) {
      autoUpdater.allowPrerelease = true;
    }
    autoUpdater.allowDowngrade = false;

    autoUpdater.checkForUpdatesAndNotify().catch((err) => {
      log.warn("Auto-update check failed:", err);
    });
  }

  onAppReady() {
    this.checkUpdates();

    this.screenSize = screen.getPrimaryDisplay().workAreaSize;

    app.on("web-contents-created", (event, contents) => {
      contents.setWindowOpenHandler(({ url }) => {
        // load docs in native browser for now
        if (url === STATIC_PREFIX + "docs") {
          void shell.openExternal("https://replayweb.page/docs/");
          return { action: "deny" };
        }

        // load external URLs in native browser
        if (!url.startsWith(STATIC_PREFIX)) {
          void shell.openExternal(url);
          return { action: "deny" };
        }

        return { action: "allow" };
      });
    });

    const sesh = session.defaultSession;

    sesh.protocol.handle("http", async (request: Request) =>
      this.doIntercept(request),
    );

    protocol.handle(FILE_PROTO, async (request: Request) =>
      this.doHandleFile(request),
    );

    protocol.handle(MAGNET_PROTO, async (request: Request) =>
      this.doHandleBT(request),
    );

    this.origUA = sesh.getUserAgent();

    this.mainWindow = this.createMainWindow(process.argv);
  }

  async doHandleFile(request: Request): Promise<Response> {
    //const parsedUrl = new URL(request.url);
    //const filename = parsedUrl.searchParams.get("filename");

    if (request.url === FILE_PROTO + "://localhost") {
      return new Response("", { status: 200 });
    }

    let urlStr = request.url.replace(FILE_PROTO, "file");
    if (path.sep !== "/") {
      urlStr = urlStr.replace(/(\/\/\w)(\/\/)/, "$1:/");
      urlStr = urlStr.replaceAll("/", path.sep);
    }

    const filename = url.fileURLToPath(urlStr);

    const headers = new Headers({ "Content-Type": "application/octet-stream" });
    const reqHeaders = new Headers(request.headers);

    if (filename) {
      const stat = await fs.promises.lstat(filename);

      if (!stat.isFile()) {
        return this.notFound(filename);
      }

      const size = stat.size;

      const { status, start, end } = this.parseRange(reqHeaders, headers, size);

      const data =
        request.method === "HEAD"
          ? null
          : Readable.toWeb(fs.createReadStream(filename, { start, end }));

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      return new Response(data as any, { status, headers });
    } else {
      return this.notFound("No Resource Specified");
    }
  }

  async doIntercept(request: Request): Promise<Response> {
    //console.log(`${request.method} ${request.url} from ${request.referrer}`);

    // if local server
    if (request.url.startsWith(STATIC_PREFIX)) {
      //if replay prefix
      if (request.url.startsWith(REPLAY_PREFIX)) {
        const m = request.url.slice(REPLAY_PREFIX.length).match(URL_RX);
        if (m) {
          this.proxyColl = m[1];
          this.proxyTS = m[2];

          //request.url = m[3];
          return await this.resolveArchiveResponse(request, m[3]);
        }
      } else {
        // try serve static file from app dir
        let filename = request.url.slice(STATIC_PREFIX.length).split("?", 1)[0];
        filename = filename.split("#", 1)[0];

        if (filename === "") {
          filename = "index.html";
        } else if (filename === "docs") {
          filename = "docs/index.html";
        }

        let ext = path.extname(filename);
        if (!ext) {
          ext = ".html";
          filename += ext;
        }

        const mimeType = mime.contentType(ext);

        if (mimeType) {
          const fullPath = path.join(this.staticContentPath, filename);

          //console.log("fullPath: " + fullPath);

          const data = fs.createReadStream(fullPath);

          // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
          return new Response(Readable.toWeb(data) as any, {
            headers: { "content-type": mimeType },
            status: 200,
          });
        }
      }

      return this.notFound(request.url);
    }

    // possible 'live leak' attempt, return archived version, if any
    if (request.referrer.startsWith(REPLAY_PREFIX)) {
      return await this.resolveArchiveResponse(request);
    }

    return await this.proxyLive(request);
  }

  async proxyLive(request: Request): Promise<Response> {
    let headers = request.headers;
    const { method, url, body } = request;

    // const body = uploadData
    //   ? Readable.from(readBody(uploadData, session.defaultSession))
    //   : null;

    if (this.origUA) {
      headers = new Headers(headers);
      headers.set("User-Agent", this.origUA);
    }

    let response;

    try {
      response = await fetch(url, { method, headers, body });
    } catch (e) {
      console.warn("fetch failed for: " + url);
      return new Response("", { status: 502 });
    }
    const data = method === "HEAD" ? null : response.body;
    const status = response.status;

    return new Response(data, { status, headers: response.headers });
  }

  notFound(url: string) {
    console.log("not found: " + url);
    const headers = { "Content-Type": 'text/html; charset="utf-8"' };
    return new Response(
      `Sorry, the url <b>${url}</b> could not be found in this archive.`,
      { status: 404, headers },
    );
  }

  async resolveArchiveResponse(
    request: Request,
    urlOverride?: string,
  ): Promise<Response> {
    const url = urlOverride || request.url;
    const channel = `req:${new Date().getTime()}:${url}`;

    let resolve: (r: Response) => void;

    const p = new Promise<Response>((r) => (resolve = r));
    ipcMain.once(
      channel,
      async (
        event,
        status: number,
        reqHeaders: Record<string, string>,
        payload,
      ) => {
        if (status === 404 && !payload) {
          return this.notFound(url);
        } else {
          console.log("got response for: " + url);
        }

        let headers = new Headers(reqHeaders);
        const date = new Date();

        let response: ArchiveResponse = new ArchiveResponse({
          payload,
          headers,
          status,
          date,
          url,
        });

        const rewriter = new Rewriter({
          baseUrl: url,
          prefix: "",
          urlRewrite: false,
          contentRewrite: true,
          decode: true,
          useBaseRules: true,
        });

        const arRequest = new ArchiveRequest(url, request);

        try {
          response = await rewriter.rewrite(response, arRequest);

          headers = response.headers;

          let data = await response.getBuffer();
          if (!data) {
            data = new Uint8Array();
          }

          if (status === 206 || status === 200) {
            headers = new Headers(response.headers);
            const res = this.parseRange(request.headers, headers, data.length);
            const { start, end } = res;
            status = res.status;
            if (start !== undefined) {
              data = data.slice(start, end);
            }
          }

          resolve(new Response(data as BodyInit, { status, headers }));
        } catch (e) {
          console.warn(e);
        }
      },
    );

    if (this.mainWindow) {
      this.mainWindow.webContents.send(
        "getresponse",
        request,
        this.proxyColl,
        this.proxyTS,
        channel,
      );
    }

    return p;
  }

  parseRange(reqHeaders: Headers, headers: Headers, size: number) {
    let status = 200;
    const range = reqHeaders.get("range");

    if (!range) {
      headers.set("content-length", "" + size);
      return { status };
    }

    const m = range.match(/bytes=(-?[\d]+)(?:-([\d]+))?/);
    if (!m) {
      return { status };
    }

    let start = Number(m[1]);
    if (start < 0) {
      start = size + start;
    }
    const end = m[2] ? Number(m[2]) : size - 1;
    status = 206;
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
    headers.set("content-length", `${end - start + 1}`);
    return { status, start, end };
  }

  async doHandleBT(request: Request) {
    // special ping from wabac.js to ensure the scheme works
    if (request.url === "magnet://localhost" && request.method === "HEAD") {
      return new Response();
    }

    // shutting down, just return 500, may happen briefly during shutdown
    if (this.torrentClientShutdown) {
      return new Response("", { status: 500 });
    }

    const url = new URL(request.url);

    const magnet = "magnet:" + url.search;

    if (!url.search) {
      return this.notFound("invalid 'magnet:' link");
    }

    const matchWACZ = (files: TorrentFile[], filename: string | null) => {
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
    };

    const awaitTorrent = async (
      torrentClient: WebTorrent,
      magnetUrl: string,
      timeout: number,
    ): Promise<{ torrent: Torrent; isNew: boolean }> => {
      let torrent = await torrentClient.get(magnetUrl);

      const parsedTorrent = await parseTorrent(magnetUrl);
      const torrentDir = path.join(
        this.torrentDownloads,
        parsedTorrent.infoHash,
      );
      const torrentFile = path.join(torrentDir, ".torrent");

      await mkdir(torrentDir, { recursive: true });

      let rawFile = null;

      if (this.peerMode >= PeerMode.PERSISTENT_PARTIAL_PEER) {
        try {
          rawFile = await readFile(torrentFile);
        } catch (e) {
          //
        }
      }

      const opts = {
        path: torrentDir,
        uploadLimit: this.peerMode === PeerMode.LEECH ? 0 : -1,
        destroyStoreOnDestroy: this.peerMode < PeerMode.PERSISTENT_PARTIAL_PEER,
        deselect: true,
      };

      if (!torrent) {
        torrent = torrentClient.add(rawFile || parsedTorrent, opts);
      }

      if (torrent.ready) {
        return { torrent, isNew: false };
      }

      await new Promise<void>((resolve, reject) => {
        const cancel = setTimeout(() => {
          torrent!.destroy({ destroyStore: true });
          reject("timedout");
        }, timeout);

        torrent!.on("error", () => {
          clearTimeout(cancel);
          torrent!.destroy({ destroyStore: true });
          reject("errored");
        });

        torrent!.on("metadata", async () => {
          clearTimeout(cancel);
          if (this.peerMode >= PeerMode.PERSISTENT_PARTIAL_PEER) {
            try {
              await writeFile(torrentFile, torrent!.torrentFile);
            } catch (e) {
              console.warn("Could not persist torrent file", torrentFile, e);
            }
          }
        });

        torrent!.on("ready", () => {
          resolve();
        });
      });

      console.log("Add Torrent", request.url);
      return { torrent, isNew: true };
    };

    if (!this.torrentClient) {
      this.torrentDownloads = path.join(
        app.getPath("downloads"),
        "rwp-torrents",
      );

      const peerId = Buffer.from(
        `-RW${VERSION.replace(/[^\d]/g, "").slice(0, 3)}0-` +
          crypto.randomBytes(8).toString("base64"),
      );

      console.log(
        `create torrent client, peerId: ${new TextDecoder().decode(peerId)}`,
      );

      console.log(`torrent downloads dir: ${this.torrentDownloads}`);
      console.log(`torrent peer mode: ${this.peerMode}`);

      this.torrentClient = new WebTorrent({
        peerId,
      });

      ipcMain.on("delete-item", async (event, magnetUrl: string) => {
        if (this.torrentClient && !this.torrentClientShutdown) {
          console.log(`Removing torrent for: ${magnetUrl}`);

          const torrent = await this.torrentClient.get(magnetUrl);
          if (!torrent) {
            console.log(`No such torrent to remove: ${magnetUrl}`);
            return;
          }

          const torrentDir = path.join(this.torrentDownloads, torrent.infoHash);

          await this.torrentClient.remove(torrent, (err) => {
            if (err) {
              console.warn("Error removing torrent", err);
            } else {
              rm(torrentDir, { recursive: true, force: true }).catch(() =>
                console.warn("Error removing torrent dir", torrentDir),
              );
              console.log("Removed!");
            }
          });
        }
      });
    }

    try {
      const { torrent, isNew } = await awaitTorrent(
        this.torrentClient,
        magnet,
        60000,
      );

      const filename = url.searchParams.get("dn");

      const wacz = matchWACZ(torrent.files, filename);

      if (!wacz) {
        console.log(torrent.files.map((x) => x.path, filename));
        return this.notFound("No WACZ found in torrent");
      }

      if (isNew) {
        console.log(`Using WACZ: ${torrent.infoHash}/${wacz.path}`);
      }

      // enable this to download full WACZ in the background
      if (isNew && this.peerMode === PeerMode.FULL_PEER) {
        wacz.select();
      }

      const headers = new Headers({
        "Content-Type": "application/octet-stream",
      });
      const reqHeaders = new Headers(request.headers);

      const { status, start, end } = this.parseRange(
        reqHeaders,
        headers,
        wacz.length,
      );

      const data =
        request.method === "HEAD" ? null : wacz.stream({ start, end });

      return new Response(data, { status, headers });
    } catch (e: unknown) {
      return this.notFound("Torrent not found: " + (e as Error).toString());
    }
  }

  createMainWindow(argv: string[]) {
    const sourceString = this.getOpenUrl(argv);

    // Create the browser window.
    const theWindow = new BrowserWindow({
      width: this.screenSize.width,
      height: this.screenSize.height,
      show: false,
      webPreferences: this.mainWindowWebPreferences,
    }).once("ready-to-show", () => {
      theWindow.show();
      theWindow.maximize();
    });

    void theWindow.loadURL(STATIC_PREFIX + this.mainWindowUrl + sourceString);
    if (process.env.NODE_ENV === "development") {
      theWindow.webContents.openDevTools();
    }

    return theWindow;
  }

  getOpenUrl(argv: string[]) {
    const parsed = minimist(argv.slice(process.defaultApp ? 2 : 1));

    const filename: string =
      this.openNextFile ||
      parsed.filename ||
      parsed.f ||
      (parsed._.length && parsed._[0]);

    this.openNextFile = null;

    let sourceString = "";

    if (filename) {
      const sourceParams = new URLSearchParams();
      const source = filename.match(/^(https?:\/\/|file:\/\/|magnet:)/)
        ? filename
        : "file://" + filename;
      sourceParams.set("source", source);
      sourceString = "?" + sourceParams.toString();

      const urlParams = new URLSearchParams();

      const openUrl = parsed.url as string | undefined;

      const openTS = (parsed.ts || parsed.timestamp) as string | undefined;

      if (openUrl) {
        urlParams.set("url", openUrl);
      }

      if (openTS) {
        urlParams.set("ts", openTS);
      }

      sourceString += "#" + urlParams.toString();

      console.log(`Opening Source: ${sourceString}`);
    }

    return sourceString;
  }
}

// async function* readBody(body, session) {
//   for (const chunk of body) {
//     if (chunk.bytes) {
//       yield await Promise.resolve(chunk.bytes);
//     } else if (chunk.blobUUID) {
//       yield await session.getBlobData(chunk.blobUUID);
//     }
//   }
// }

export { ElectronReplayApp, STATIC_PREFIX };
