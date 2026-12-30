import { html } from "lit";
import rwpLogo from "~assets/brand/replaywebpage-icon-color.svg";

// ===========================================================================
export class SWManager {
  name: string;
  scope: string;
  appName: string;
  requireSubdomainIframe: boolean;

  errorMsg: string | null = null;

  constructor({
    name = "sw.js",
    scope = "./",
    appName = "ReplayWeb.page",
    requireSubdomainIframe = false,
  } = {}) {
    this.name = name;
    this.scope = scope;
    this.appName = appName;
    this.requireSubdomainIframe = requireSubdomainIframe;
  }

  setAppName(newAppName: string) {
    this.appName = newAppName;
  }

  async register(): Promise<void> {
    this.errorMsg = this.getSWErrorMsg();

    if (this.errorMsg) {
      console.error(this.errorMsg);
      throw this.errorMsg;
    }

    const handleError = (error: Error) => {
      console.error("Error during service worker registration:", error);
      this.errorMsg = this.getCrossOriginIframeMsg();
      if (!this.errorMsg) {
        this.errorMsg = `${
          this.appName
        } could not be loaded due to the following error:\n${error.toString()}`;
      }

      throw this.errorMsg;
    };

    const doRegister = async () => {
      try {
        const swContainer = getSWContainer();
        if (!swContainer) {
          handleError(new Error("Service Worker not available"));
          return;
        }
        await swContainer.register(this.scope + this.name, {
          scope: this.scope,
        });
        console.log("Service worker is registered");
      } catch (e) {
        handleError(e as Error);
      }
    };

    if (document.readyState === "complete") {
      await doRegister();
    } else {
      window.addEventListener("load", doRegister, { once: true });
    }
  }

  getCrossOriginIframeMsg() {
    if (this.isCrossOriginIframe()) {
      return `\
      Sorry, Service Workers can not be used in cross-origin iframes.
      This web archive embed is loaded from ${window.location.origin} but the top page is on a different origin.
      The embed must be loaded from the same origin or a subdomain.`;
    }

    return null;
  }

  isCrossOriginIframe() {
    if (window.parent === window) {
      return false;
    }

    try {
      // @ts-expect-error - TS2531 - Object is possibly 'null'.
      return window.top.location.href === "";
    } catch (e) {
      return true;
    }
  }

  getSWErrorMsg() {
    if (getSWContainer()) {
      // must be loaded from a cross-origin (eg. subdomain)
      if (this.requireSubdomainIframe && !this.isCrossOriginIframe()) {
        return `Sorry, due to security settings, this ${this.appName} embed only be viewed within a subdomain iframe.`;
      }

      return null;
    }

    // loaded from a cross-origin iframe that's *not* a subdomain
    const msg = this.getCrossOriginIframeMsg();
    if (msg) {
      return msg;
    }

    if (!window.isSecureContext) {
      return `
      Sorry, the ${this.appName} system must be loaded from an HTTPS URL (or localhost), but was loaded from: ${window.location.host}.
      Please try loading this page from an HTTPS URL`;
    }

    // Detect firefox private mode
    if ("MozAppearance" in document.documentElement.style) {
      return "Sorry, Service Workers are disabled in Firefox in Private Mode. Please try loading this page in regular mode instead.";
    }

    return `Sorry, ${this.appName} won't work in this browser as Service Workers are not supported in this window.
  Please try a different browser.`;
  }

  renderErrorReport(override = "") {
    const msg = this.errorMsg || override;

    if (!msg) {
      return "";
    }

    return html`
      <section class="is-fullwidth">
        <div class="has-text-centered">
          <fa-icon
            style="margin: 1em;flex-grow: 1;"
            id="wrlogo"
            size="2.5rem"
            .svg=${rwpLogo}
            aria-hidden="true"
          ></fa-icon>
        </div>
        <div style="white-space: pre-wrap; text-align: center">${msg}</div>
      </section>
    `;
  }
}

export async function serviceWorkerActivated() {
  if (getSWContainer()?.controller) {
    return;
  }

  await new Promise<void>((resolve) => {
    getSWContainer()?.addEventListener("controllerchange", () => {
      resolve();
    });
  });
}

function getSWContainer() {
  if (!("serviceWorker" in navigator)) {
    return null;
  }

  if (window.location.protocol === "about:") {
    try {
      return window.parent.navigator.serviceWorker;
    } catch (e) {
      // can't access parent
    }
  }
  return navigator.serviceWorker;
}
