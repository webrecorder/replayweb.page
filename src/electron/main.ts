/*eslint-env node */

import { ElectronReplayApp } from "./replay-app";
import path from "path";

// ============================================================================
const replayApp = new ElectronReplayApp({
  staticPath: path.join(__dirname, "../"),
  profileName: "replaywebpage",
  enableTorrents: true,
});

replayApp.init();
