import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { Keyboard } from "../behavior/keyboard";
import { getSharedMouse, HumanMouse } from "../behavior/mouse";
import { buildEvasionSource, screenLayout } from "../stealth/evasions";
import { buildUserAgentMetadata, defaultWebglForPlatform, platformFromUA, type GeoProfile } from "../stealth/persona";
import { CDPClient, CDPError } from "./cdp-client";
import { Element } from "./element";
import { Network } from "./network";
import { treeToMarkdown, type MarkdownOptions, type MarkdownResult } from "../content/markdown";
import { treeMetadata, type PageMetadata } from "../content/metadata";
import { renderSnapshot, type AXFrame, type SnapshotOptions, type SnapshotRef } from "../content/snapshot";
import { findFirst, fromCdpNode, textOf, type ContentElement } from "../content/tree";

export type WaitUntil = "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
export type WaitForSelectorState = "attached" | "visible" | "hidden" | "ready";

// One rendered Turnstile widget: its OOP iframe target, the owner <iframe> node in
// the host page, and that widget's own cf-turnstile-response value (solveTurnstile).
type TurnstileWidget = { targetId: string; backendNodeId: number; inViewport: boolean; hasResponseField: boolean; response: string | null };

type ProtocolLifecycleEvent = "load" | "DOMContentLoaded" | "networkIdle" | "networkAlmostIdle";

const WAIT_UNTIL_TO_PROTOCOL_EVENT: Record<WaitUntil, ProtocolLifecycleEvent> = {
  load: "load",
  domcontentloaded: "DOMContentLoaded",
  networkidle0: "networkIdle",
  networkidle2: "networkAlmostIdle",
};

// Per-tab stealth configuration, derived as a coherent whole by the Browser from
// one resolved User-Agent so the layers cannot contradict each other.
export type TabStealth = {
  userAgent?: string | null;
  fullVersion?: string | null;
  proxyAuth?: [string, string] | null;
  webgl?: { vendor: string; renderer: string } | null;
  // True when `webgl` was derived from the UA platform (spoofWebGL default), so
  // a later setUserAgent that changes the OS must re-derive it.
  webglAuto?: boolean;
  geo?: Partial<GeoProfile> | null;
  hardwareConcurrency?: number | null;
  screen?: { width: number; height: number } | null;
  evasions?: boolean;
  // True when the binary is chrome-headless-shell: apply the shell-specific JS
  // shims (window.chrome, navigator.connection.rtt) that a real headful Chrome
  // exposes natively but the shell binary lacks.
  shellMode?: boolean;
  // OPT-IN MouseEvent.screenX/screenY offset (Chromium bug 40280325). Off unless
  // an explicit, verified offset is supplied. See Browser.screenCoordOffset.
  screenCoordOffset?: { x: number; y: number } | null;
};

// A request in flight longer than this no longer blocks "network idle".
const INFLIGHT_STALE_MS = 15_000;

export class Tab {
  ws_url: string;
  target_info: Record<string, any>;
  target_id: string;

  private _cdp: CDPClient;
  private _frame_id: string | null = null;
  private _execution_context_id: number | null = null;
  // Per-tab random isolated-world name. A FIXED magic string (the old constant
  // "util", also Playwright's "__playwright_utility_world__") is a static,
  // cross-session signature a detector can pin if it ever leaks (e.g. via an
  // Error stack frame). Isolated worlds are not directly enumerable from the
  // page, so this is cheap hardening, not a load-bearing defense — but a random
  // per-tab name removes the constant at no cost.
  private readonly _world_name = `u${randomBytes(8).toString("hex")}`;
  private _oop_frame_sessions = new Map<string, string>();
  private _snapshot_refs = new Map<string, SnapshotRef>();
  // Stable refs: element (session:backendNodeId) -> ref, kept across snapshots
  // of the same document; the counter never goes back, so a ref is never reused
  // for another element.
  private _stable_refs = new Map<string, string>();
  private _ref_counter = 0;
  // Bumped on every main-frame navigation: a diff snapshot must not compare a
  // new document against the previous one (identical lines, gone refs).
  private _document_generation = 0;
  // In-flight network requests of this page, for waitForNetworkIdle().
  // requestId -> start time. Requests older than INFLIGHT_STALE_MS stop
  // counting (long-polls, websockets, requests that never get a response).
  private _inflight = new Map<string, number>();
  private _last_network_activity = Date.now();
  private _network: Network | null = null;
  private _proxy_auth: [string, string] | null;
  private _user_agent: string | null;
  private _full_version: string | null;
  private _webgl: { vendor: string; renderer: string } | null;
  private _webgl_auto: boolean;
  private _webgl_script_id: string | null = null;
  // True when the WebGL spoof was skipped because no WebGL context is available
  // (GPU-less host without software-GL flags). Keeps later re-pins from
  // installing an inert/incoherent override that claims an absent GPU.
  private _webgl_skipped = false;
  private _stealth: TabStealth;
  private _shell_mode: boolean;
  // Real GREASE brand read once from the running browser; threaded into every
  // userAgentMetadata so the rotating GREASE token is never a stale guess.
  private _grease: { brand: string; version: string } | null = null;

  constructor(ws_url: string, target_info: Record<string, any>, stealth: TabStealth = {}) {
    this.ws_url = ws_url;
    this.target_info = target_info;
    this.target_id = String(target_info.id ?? "");
    this._cdp = new CDPClient(ws_url);
    this._stealth = stealth;
    this._proxy_auth = stealth.proxyAuth ?? null;
    this._user_agent = stealth.userAgent ?? null;
    this._full_version = stealth.fullVersion ?? null;
    this._webgl = stealth.webgl ?? null;
    this._webgl_auto = stealth.webglAuto ?? false;
    this._shell_mode = stealth.shellMode ?? false;
  }

  async connect(): Promise<void> {
    await this._cdp.connect();
    await this._cdp.send("Page.enable");
    await this._cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
    await this._cdp.send("DOM.enable");
    await this._cdp.send("Network.enable");
    // Force the page to always report focus + "visible". Without a window
    // manager (e.g. headful under Xvfb) the OS never grants focus, so
    // document.hasFocus() is false and document.visibilityState can be
    // "hidden". Invisible reCAPTCHA and other focus-gated widgets stall in that
    // state. setFocusEmulationEnabled makes the renderer behave as if the page
    // is always focused/foreground. Best-effort: ignore if unsupported.
    await this._cdp
      .send("Emulation.setFocusEmulationEnabled", { enabled: true })
      .catch(() => {});
    // NOTE: Runtime.enable is intentionally NOT called. Anti-bot vendors
    // (Cloudflare, DataDome, Kasada) detect its use as an automation signal.
    // All JS runs through Page.createIsolatedWorld + Runtime.evaluate(contextId),
    // which are plain commands that do not require the Runtime domain to be
    // enabled. Context invalidation is handled via Page.frameNavigated and
    // stale-context-error retries instead of Runtime.executionContext* events.

    const settle = (params: Record<string, any>): void => {
      this._inflight.delete(String(params.requestId));
      this._last_network_activity = Date.now();
    };
    this._cdp.on("Network.requestWillBeSent", (params) => {
      const id = String((params as Record<string, any>).requestId);
      // A redirect re-uses the requestId: keep the original start time.
      if (!this._inflight.has(id)) {
        this._inflight.set(id, Date.now());
      }
      this._last_network_activity = Date.now();
    });
    this._cdp.on("Network.loadingFinished", (params) => settle(params as Record<string, any>));
    this._cdp.on("Network.loadingFailed", (params) => settle(params as Record<string, any>));

    this._cdp.on("Page.frameNavigated", (params) => {
      this._on_frame_navigated(params as Record<string, any>);
    });

    this._cdp.on("Page.frameDetached", (params) => {
      this._on_frame_detached(params as Record<string, any>);
    });

    await this._capture_grease();
    await this._apply_user_agent_override();
    await this._apply_geo();
    await this._apply_hardware_override();
    await this._apply_webgl_override();
    await this._apply_evasions();
    await this._apply_screen_metrics();

    if (this._proxy_auth) {
      // Route proxy credential handling through the Network's Fetch ownership so
      // it coexists with request interception: one Fetch.enable carries both the
      // auth handling and any block patterns, and one requestPaused handler owns
      // every paused request. (Previously this enabled Fetch inline, which a
      // later network.intercept() would override — dropping handleAuthRequests
      // and racing a second requestPaused handler.)
      await this.network.setProxyAuth(this._proxy_auth);
    }

    try {
      await this._cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });

      this._cdp.on("Target.attachedToTarget", (params) => {
        this._on_frame_attached(params as Record<string, any>);
      });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }

    await this._refresh_main_frame_id();
  }

  async close(): Promise<void> {
    await this._cdp.disconnect();
  }

  private _on_frame_attached(params: Record<string, any>): void {
    const target_info = (params.targetInfo ?? {}) as Record<string, any>;
    const session_id = typeof params.sessionId === "string" ? params.sessionId : null;
    const target_id = typeof target_info.targetId === "string" ? target_info.targetId : null;
    const target_type = typeof target_info.type === "string" ? target_info.type : null;

    if (target_type === "iframe" && session_id && target_id) {
      this._oop_frame_sessions.set(target_id, session_id);
      void this._init_oop_frame(session_id);
      return;
    }

    if (!session_id) {
      return;
    }

    // Workers/worklets auto-attach PAUSED because we pass waitForDebuggerOnStart:
    // true (so OOP iframes are set up before they run). Unlike an iframe we inject
    // nothing into a worker — we just MUST resume it, or it hangs at start forever:
    // the page's Web Worker never executes, which both breaks the target site's
    // functionality AND is a detectable anomaly (a real browser runs its workers;
    // navigator.hardwareConcurrency reads coherently inside them via the
    // engine-level Emulation.setHardwareConcurrencyOverride). _init_worker also
    // re-issues that override on the worker's own session, then resumes it.
    if (target_type === "worker" || target_type === "shared_worker" || target_type === "service_worker" || target_type === "worklet") {
      void this._init_worker(session_id);
      return;
    }

    // Any OTHER auto-attached target would ALSO hang paused under
    // waitForDebuggerOnStart — most notably a window.open()/target=_blank popup,
    // which attaches as a 'page' target. We don't drive it as a managed Tab, but a
    // permanently-paused popup both breaks the site flow and is a detectable
    // anomaly, so resume it. runIfWaitingForDebugger is a harmless no-op if the
    // target wasn't actually waiting.
    void this._resume_target(session_id);
  }

  // Sets up a freshly-attached (paused) worker, then resumes it. The page-session
  // Emulation.setHardwareConcurrencyOverride does NOT reach worker targets (they
  // are separate CDP targets), so a hardwareConcurrency spoof would otherwise leave
  // navigator.hardwareConcurrency at the REAL value inside workers — a main-vs-worker
  // mismatch that CreepJS-class detectors read off WorkerNavigator. Re-issue the
  // override on the WORKER's own session while it is still paused so the worker
  // reports the same value natively. (deviceMemory is deliberately NOT spoofed
  // anywhere, so it stays coherent main↔worker on its own.)
  private async _init_worker(session_id: string): Promise<void> {
    const cores = this._stealth.hardwareConcurrency;
    if (typeof cores === "number" && cores > 0) {
      try {
        await this._cdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: cores }, session_id);
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }
    }
    await this._resume_target(session_id);
  }

  // Resumes a target paused by waitForDebuggerOnStart (best-effort; a worker that
  // finished/detached before we resume just errors harmlessly).
  private async _resume_target(session_id: string): Promise<void> {
    try {
      await this._cdp.send("Runtime.runIfWaitingForDebugger", {}, session_id);
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Sets up a freshly-attached (paused) OOP iframe, then resumes it. The page
  // session's UA / client-hint override does NOT reach out-of-process iframes —
  // they are separate targets — so without re-issuing it here a cross-site frame
  // (Cloudflare Turnstile's challenges.cloudflare.com widget, most notably) reads
  // the REAL navigator.userAgent, i.e. "HeadlessChrome/…" under headless, and
  // sends it on its own requests. Same for the hardwareConcurrency override.
  private async _init_oop_frame(session_id: string): Promise<void> {
    try {
      if (this._user_agent) {
        await this._cdp.send(
          "Emulation.setUserAgentOverride",
          {
            userAgent: this._user_agent,
            userAgentMetadata: buildUserAgentMetadata(this._user_agent, this._full_version, this._grease),
          },
          session_id,
        );
      }
      const cores = this._stealth.hardwareConcurrency;
      if (typeof cores === "number" && cores > 0) {
        await this._cdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: cores }, session_id);
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
    try {
      await this._cdp.send("DOM.enable", {}, session_id);
      await this._cdp.send("Runtime.runIfWaitingForDebugger", {}, session_id);
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  private _invalidate_execution_context(): void {
    this._execution_context_id = null;
  }

  // Surfaces an unexpected CDP-transport death (mid-run Chrome crash) as a typed
  // error so a caller can fail THIS run gracefully. The CDP client rejects every
  // in-flight command on the same event, so awaited operations reject fast
  // instead of hanging to their 30s timeout.
  onDisconnect(handler: (error: CDPError) => void): void {
    this._cdp.onDisconnect(handler);
  }

  // Reads the REAL GREASE brand (the "Not...Brand" entry) from the running
  // browser's navigator.userAgentData ONCE, before any UA override is applied,
  // so the rotating GREASE token threaded into userAgentMetadata matches the
  // actual Chromium build instead of a stale hard-coded guess. Uses a one-off
  // Runtime.evaluate in the default context (this is NOT Runtime.enable, which is
  // the automation tell we avoid). Best-effort; falls back to the persona default.
  private async _capture_grease(): Promise<void> {
    try {
      const result = await this._cdp.send("Runtime.evaluate", {
        expression:
          "(()=>{try{return JSON.stringify((navigator.userAgentData&&navigator.userAgentData.brands)||[])}catch(e){return '[]'}})()",
        returnByValue: true,
      });
      const raw = result?.result?.value;
      const brands = typeof raw === "string" ? JSON.parse(raw) : [];
      const known = /chromium|google chrome|microsoft edge|opera|brave/i;
      for (const entry of Array.isArray(brands) ? brands : []) {
        if (entry && typeof entry.brand === "string" && !known.test(entry.brand)) {
          this._grease = { brand: entry.brand, version: String(entry.version ?? "") };
          break;
        }
      }
    } catch {
      // No grease captured — buildUserAgentMetadata uses its fallback.
    }
  }

  // Applies a cleaned User-Agent together with matching client-hint metadata.
  // Overriding the UA string alone leaves sec-ch-ua headers reporting
  // "HeadlessChrome"; supplying userAgentMetadata keeps both in sync. Runs
  // UNCONDITIONALLY: if no UA was threaded in (e.g. /json/version failed at
  // launch), it recovers the real UA via Browser.getVersion so the CH override
  // is never silently skipped (which would leave HeadlessChrome on the wire).
  private async _apply_user_agent_override(): Promise<void> {
    if (!this._user_agent) {
      try {
        const version = await this._cdp.send("Browser.getVersion");
        if (typeof version.userAgent === "string") {
          this._user_agent = strip_headless(version.userAgent);
        }
        if (!this._full_version && typeof version.product === "string") {
          this._full_version = version.product.match(/\d+\.[\d.]+/)?.[0] ?? null;
        }
      } catch {
        // Fall through: nothing to override if we can't learn the UA.
      }
    }

    if (!this._user_agent) {
      return;
    }

    try {
      await this._cdp.send("Network.setUserAgentOverride", {
        userAgent: this._user_agent,
        userAgentMetadata: buildUserAgentMetadata(this._user_agent, this._full_version, this._grease),
      });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Spoofs the WebGL UNMASKED vendor/renderer reported to the page. The Proxy
  // preserves getParameter.toString() so the override doesn't itself read as a
  // patched ("lying") function. NOTE: this is string-only — on a GPU-less host
  // the extension list and rendered pixel hash still come from SwiftShader, so a
  // discrete-GPU identity is only safe for soft targets (see README "GPU").
  private async _apply_webgl_override(): Promise<void> {
    if (!this._webgl) {
      return;
    }

    // A getParameter override is INERT — and worse, INCOHERENT (it claims a GPU
    // the page can't instantiate) — when no WebGL context can be created. On a
    // GPU-less host without the SwiftShader flags, getContext('webgl') is null.
    // Probe first and skip the spoof (with a warning) instead of installing a lie
    // nothing backs. With channel:'headless-shell' the lib adds the software-GL
    // flags, so a SwiftShader context exists and this passes.
    const has_context = await this._webgl_context_available();
    if (!has_context) {
      // Mark skipped so a later setUserAgent OS-switch re-pin doesn't re-install
      // the inert/incoherent override (context availability is renderer-level and
      // does not change with the UA).
      this._webgl_skipped = true;
      console.warn(
        "[browser-scraper] WebGL spoof skipped: no WebGL context is available (GPU-less host without software-WebGL flags). The getParameter override would be inert and would claim a GPU the renderer can't instantiate. Use channel:'headless-shell' (or add --enable-unsafe-swiftshader), or drop the WebGL spoof.",
      );
      return;
    }
    this._webgl_skipped = false;

    const { vendor, renderer } = this._webgl;
    const source = build_webgl_override_source(vendor, renderer);
    try {
      this._webgl_script_id = await this.addInitScript({ source });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Probes whether a WebGL rendering context can be created in the current
  // default context. One-off Runtime.evaluate (this is NOT Runtime.enable).
  private async _webgl_context_available(): Promise<boolean> {
    try {
      const result = await this._cdp.send("Runtime.evaluate", {
        expression:
          "(()=>{try{const c=document.createElement('canvas');return !!(c.getContext('webgl')||c.getContext('experimental-webgl'));}catch(e){return false}})()",
        returnByValue: true,
      });
      return Boolean(result?.result?.value);
    } catch {
      // If the probe itself fails, don't block the override.
      return true;
    }
  }

  // Aligns timezone + locale + Accept-Language with the (proxy) exit region so
  // IP-geo, Intl timezone and navigator.languages agree — a cross-layer mismatch
  // here (e.g. UTC clock on a foreign IP) is a documented hard tell. Re-issues
  // the UA override with acceptLanguage so Chrome regenerates navigator.languages
  // coherently rather than leaving a header-vs-JS divergence.
  private async _apply_geo(): Promise<void> {
    const geo = this._stealth.geo;
    if (!geo) {
      return;
    }

    try {
      if (geo.timezone) {
        await this._cdp.send("Emulation.setTimezoneOverride", { timezoneId: geo.timezone });
      }
      if (geo.locale) {
        await this._cdp.send("Emulation.setLocaleOverride", { locale: geo.locale });
      }
      if (geo.acceptLanguage && this._user_agent) {
        await this._cdp.send("Network.setUserAgentOverride", {
          userAgent: this._user_agent,
          acceptLanguage: geo.acceptLanguage,
          userAgentMetadata: buildUserAgentMetadata(this._user_agent, this._full_version, this._grease),
        });
      } else if (geo.acceptLanguage) {
        await this._cdp.send("Network.setExtraHTTPHeaders", { headers: { "Accept-Language": geo.acceptLanguage } });
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Pins navigator.hardwareConcurrency via Emulation.setHardwareConcurrencyOverride
  // on the page session. NOTE: this override does NOT automatically reach worker
  // targets — verified on current Chrome, a page-session override leaves
  // navigator.hardwareConcurrency at the REAL value inside workers — so _init_worker
  // re-issues it on each worker's own session to keep main↔worker coherent (a
  // main-vs-worker mismatch is a stronger tell than the value itself). deviceMemory
  // has no CDP override and is deliberately NOT spoofed — it stays real and so is
  // coherent across main and workers on its own.
  private async _apply_hardware_override(): Promise<void> {
    const cores = this._stealth.hardwareConcurrency;
    if (typeof cores !== "number" || cores <= 0) {
      return;
    }

    try {
      await this._cdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: cores });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Injects the defense-in-depth JS patches (webdriver getter, Notification ↔
  // permissions reconcile, screen geometry) before any page script runs. Each
  // patch is conditional/defensive — see stealth/evasions.ts.
  private async _apply_evasions(): Promise<void> {
    if (this._stealth.evasions === false) {
      return;
    }

    const source = buildEvasionSource({
      webdriver: true,
      notifications: true,
      screen: this._stealth.screen ?? null,
      // chrome-headless-shell lacks window.chrome and reports connection.rtt===0;
      // shim both (conditionally) so the shell binary matches a real headful Chrome.
      windowChrome: this._shell_mode,
      connection: this._shell_mode,
      screenCoordOffset: this._stealth.screenCoordOffset ?? null,
    });

    if (!source.trim()) {
      return;
    }

    try {
      await this.addInitScript({ source });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Sets a realistic viewport/screen via device metrics so headless doesn't
  // report a 0-sized or mismatched screen. Only applied when an explicit screen
  // is configured (the evasion init script aligns window.screen.* / outerWidth).
  private async _apply_screen_metrics(): Promise<void> {
    const screen = this._stealth.screen;
    if (!screen) {
      return;
    }

    const layout = screenLayout(screen.width, screen.height);
    try {
      await this._cdp.send("Emulation.setDeviceMetricsOverride", {
        // Inner viewport = screen minus OS taskbar and browser chrome, so
        // innerHeight < outerHeight (set by the screen evasion) < screen height,
        // matching a real maximized window instead of inner == outer.
        width: layout.viewportWidth,
        height: layout.viewportHeight,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: layout.screenWidth,
        screenHeight: layout.screenHeight,
      });
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
  }

  // Sets the WebGL identity for subsequent navigations in this tab.
  async spoofWebGL({ vendor, renderer }: { vendor: string; renderer: string }): Promise<void> {
    this._webgl = { vendor, renderer };
    this._webgl_auto = false; // explicit identity — do not auto-track UA changes
    if (this._webgl_script_id) {
      try {
        await this.removeInitScript({ identifier: this._webgl_script_id });
      } catch {
        // Best effort: a stale identifier just means the old script stays.
      }
    }
    this._webgl_script_id = await this.addInitScript({ source: build_webgl_override_source(vendor, renderer) });
  }

  private async _refresh_main_frame_id(): Promise<string> {
    const frame_tree = await this._cdp.send("Page.getFrameTree");
    const frame_id = String(frame_tree.frameTree?.frame?.id ?? "");

    if (!frame_id) {
      throw new Error("Failed to resolve main frame id");
    }

    this._frame_id = frame_id;
    return frame_id;
  }

  private _on_frame_navigated(params: Record<string, any>): void {
    const frame = (params.frame ?? {}) as Record<string, any>;
    const frame_id = typeof frame.id === "string" ? frame.id : null;
    const parent_id = typeof frame.parentId === "string" ? frame.parentId : null;

    if (!frame_id || parent_id) {
      return;
    }

    this._frame_id = frame_id;
    this._invalidate_execution_context();
    // A new document: its nodes are new elements.
    this._stable_refs.clear();
    this._document_generation += 1;
  }

  // Increases with every main-frame navigation of this tab.
  get documentGeneration(): number {
    return this._document_generation;
  }

  private _on_frame_detached(params: Record<string, any>): void {
    const frame_id = typeof params.frameId === "string" ? params.frameId : null;

    if (!frame_id || frame_id !== this._frame_id) {
      return;
    }

    this._frame_id = null;
    this._invalidate_execution_context();
  }

  private _is_stale_execution_context_error(error: unknown): boolean {
    if (!(error instanceof CDPError)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return (
      message.includes("cannot find context with specified id")
      || message.includes("execution context was destroyed")
      || message.includes("inspected target navigated or closed")
      || message.includes("cannot find default execution context")
    );
  }

  private _is_stale_frame_error(error: unknown): boolean {
    if (!(error instanceof CDPError)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return message.includes("no frame with given id") || message.includes("cannot find frame with given id");
  }

  private async _ensure_execution_context(): Promise<number> {
    if (this._execution_context_id) {
      return this._execution_context_id;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const frame_id = this._frame_id ?? (await this._refresh_main_frame_id());

      try {
        const result = await this._cdp.send("Page.createIsolatedWorld", {
          frameId: frame_id,
          worldName: this._world_name,
        });

        const execution_context_id = Number(result.executionContextId ?? 0);
        if (!execution_context_id) {
          throw new Error("Failed to create isolated execution context");
        }

        this._execution_context_id = execution_context_id;
        return execution_context_id;
      } catch (error) {
        if (attempt === 0 && this._is_stale_frame_error(error)) {
          this._frame_id = null;
          continue;
        }

        throw error;
      }
    }

    throw new Error("Failed to create isolated execution context");
  }

  private _normalize_wait_until(wait_until: string): WaitUntil {
    if (wait_until in WAIT_UNTIL_TO_PROTOCOL_EVENT) {
      return wait_until as WaitUntil;
    }

    throw new Error(
      `Unknown wait_until value: ${wait_until}. Expected one of load, domcontentloaded, networkidle0, networkidle2`,
    );
  }

  async goto({
    url,
    waitUntil = "load",
    timeout = 30_000,
  }: {
    url: string;
    waitUntil?: WaitUntil;
    timeout?: number;
  }): Promise<void> {
    const normalized_wait_until = this._normalize_wait_until(waitUntil);
    this._invalidate_execution_context();

    // Aborting drops the pending waiter (lifecycle listener + timer) on every
    // path that does not consume it: same-document, failed or rejected navigate.
    const waiter = new AbortController();
    try {
      const navigation = this._wait_lifecycle(normalized_wait_until, timeout, waiter);
      void navigation.catch(() => undefined);
      const result = await this._cdp.send("Page.navigate", { url });

      if (result.errorText) {
        throw new Error(`Navigation failed: ${String(result.errorText)}`);
      }

      this._frame_id = String(result.frameId ?? this._frame_id ?? "");
      // No loaderId = same-document navigation (only the #hash changed): no new
      // document loads, so the lifecycle event never comes. Only a document that
      // was still loading when the hash changed has one left to wait for.
      if (!result.loaderId && (await this._same_document_ready(normalized_wait_until, timeout))) {
        return;
      }
      await navigation;
    } finally {
      waiter.abort();
    }
  }

  // Whether the current document already passed the `wait_until` milestone.
  private async _same_document_ready(wait_until: WaitUntil, timeout: number): Promise<boolean> {
    if (wait_until === "networkidle0" || wait_until === "networkidle2") {
      await this.waitForNetworkIdle({ maxInflight: wait_until === "networkidle2" ? 2 : 0, timeout });
      return true;
    }
    const state = await this.evaluate({ expression: "document.readyState" });
    return state === "complete" || (state === "interactive" && wait_until === "domcontentloaded");
  }

  async waitForNavigation({
    waitUntil = "load",
    timeout = 30_000,
  }: {
    waitUntil?: WaitUntil;
    timeout?: number;
  } = {}): Promise<void> {
    await this._wait_lifecycle(this._normalize_wait_until(waitUntil), timeout);
  }

  // `timer` is cancelled once navigation settles (a dangling 30s timer would
  // otherwise keep the Node process alive after the work is done); a caller that
  // no longer needs the event aborts it to drop the listener and the timer.
  private async _wait_lifecycle(normalized_wait_until: WaitUntil, timeout: number, timer = new AbortController()): Promise<void> {
    const expected_event = WAIT_UNTIL_TO_PROTOCOL_EVENT[normalized_wait_until];
    const main_frame_id = this._frame_id ?? (await this._refresh_main_frame_id());

    let event_handler: ((params: Record<string, unknown>) => void) | null = null;
    const navigation_event = new Promise<void>((resolve) => {
      event_handler = (params) => {
        const frame_id = typeof params.frameId === "string" ? params.frameId : null;
        const name = typeof params.name === "string" ? params.name : null;

        if (frame_id !== main_frame_id || name !== expected_event) {
          return;
        }

        resolve();
      };
    });

    if (event_handler) {
      this._cdp.on("Page.lifecycleEvent", event_handler);
    }

    try {
      await Promise.race([
        navigation_event,
        delay(timeout, undefined, { signal: timer.signal }).then(() => {
          throw new Error(`Timeout waiting for navigation: ${normalized_wait_until}`);
        }),
      ]);
    } finally {
      timer.abort();
      if (event_handler) {
        this._cdp.off("Page.lifecycleEvent", event_handler);
      }
    }
  }

  // Resolves once the page has had at most `maxInflight` requests in flight for
  // `idleMs` straight (networkidle0 = 0, networkidle2 = 2). Throws on timeout.
  async waitForNetworkIdle({
    idleMs = 500,
    maxInflight = 0,
    timeout = 30_000,
  }: { idleMs?: number; maxInflight?: number; timeout?: number } = {}): Promise<void> {
    const deadline = Date.now() + timeout;
    let quiet_since = 0;
    while (Date.now() < deadline) {
      if (this._active_requests() <= maxInflight) {
        quiet_since = quiet_since || Math.max(Date.now() - 100, maxInflight === 0 ? this._last_network_activity : 0);
        if (Date.now() - quiet_since >= idleMs) {
          return;
        }
      } else {
        quiet_since = 0;
      }
      await delay(100);
    }
    throw new Error(`Timeout waiting for network idle (${this._active_requests()} requests still in flight)`);
  }

  // In-flight requests younger than INFLIGHT_STALE_MS; older entries are
  // dropped so the map cannot grow without bound on a long-lived page.
  private _active_requests(): number {
    const cutoff = Date.now() - INFLIGHT_STALE_MS;
    for (const [id, started] of this._inflight) {
      if (started < cutoff) {
        this._inflight.delete(id);
      }
    }
    return this._inflight.size;
  }

  // Raw CDP client of this page, for advanced callers (downloads, DOMStorage…).
  get cdp(): CDPClient {
    return this._cdp;
  }

  async reload({ timeout = 30_000 }: { timeout?: number } = {}): Promise<void> {
    this._invalidate_execution_context();
    await this._cdp.send("Page.reload");
    await this._wait_document_ready(timeout);
  }

  async back({ timeout = 30_000 }: { timeout?: number } = {}): Promise<void> {
    await this._navigate_history(-1, timeout);
  }

  async forward({ timeout = 30_000 }: { timeout?: number } = {}): Promise<void> {
    await this._navigate_history(1, timeout);
  }

  private async _navigate_history(offset: number, timeout: number): Promise<void> {
    const history = await this._cdp.send("Page.getNavigationHistory");
    const entries = (history.entries ?? []) as Array<Record<string, any>>;
    const current_index = Number(history.currentIndex ?? 0);
    const target_index = current_index + offset;

    if (target_index < 0 || target_index >= entries.length) {
      return;
    }

    const entry_id = entries[target_index]?.id;
    if (entry_id === undefined) {
      return;
    }

    const previous_url = await this._current_url_safe();
    this._invalidate_execution_context();
    await this._cdp.send("Page.navigateToHistoryEntry", { entryId: entry_id });
    // History restores (including bfcache) may not re-fire the "load" lifecycle
    // for the original frame id, so settle by polling URL + readyState instead.
    await this._wait_document_ready(timeout, previous_url);
  }

  private async _current_url_safe(): Promise<string | null> {
    try {
      return String(await this.evaluate({ expression: "location.href" }) ?? "");
    } catch {
      return null;
    }
  }

  // Waits until the document is interactive/complete and, when a previous URL is
  // given, until the URL actually changed. Frame-id and bfcache agnostic.
  private async _wait_document_ready(timeout: number, previous_url: string | null = null): Promise<void> {
    const started_at = Date.now();

    while (Date.now() - started_at < timeout) {
      try {
        const state = await this.evaluate({
          expression: "location.href + '|' + document.readyState",
        });

        if (typeof state === "string") {
          const separator = state.lastIndexOf("|");
          const url = state.slice(0, separator);
          const ready_state = state.slice(separator + 1);
          const url_changed = previous_url === null || url !== previous_url;
          if (url_changed && (ready_state === "interactive" || ready_state === "complete")) {
            return;
          }
        }
      } catch {
        this._invalidate_execution_context();
      }

      await delay(100);
    }
  }

  async waitForSelector({
    selector,
    state = "attached",
    timeout = 30_000,
  }: {
    selector: string;
    state?: WaitForSelectorState;
    timeout?: number;
  }): Promise<Element | null> {
    const started_at = Date.now();

    while (Date.now() - started_at < timeout) {
      const element = await this.find({ selector });

      if (state === "hidden") {
        if (element === null) {
          return null;
        }

        const is_visible = await element.isVisible();
        if (!is_visible) {
          return null;
        }
      } else if (element !== null) {
        if (state === "visible") {
          const is_visible = await element.isVisible();
          if (!is_visible) {
            await delay(100);
            continue;
          }
        }

        if (state === "ready") {
          const is_ready = await element.isReady();
          if (!is_ready) {
            await delay(100);
            continue;
          }
        }

        return element;
      }

      await delay(100);
    }

    if (state !== "hidden") {
      throw new Error(`Timeout waiting for selector: ${selector}`);
    }

    return null;
  }

  async waitForFunction({
    expression,
    timeout = 30_000,
    pollInterval = 100,
  }: {
    expression: string;
    timeout?: number;
    pollInterval?: number;
  }): Promise<any> {
    const started_at = Date.now();

    while (Date.now() - started_at < timeout) {
      const result = await this.evaluate({ expression });
      if (result) {
        return result;
      }
      await delay(pollInterval);
    }

    throw new Error(`Timeout waiting for function: ${expression.slice(0, 50)}...`);
  }

  async race({
    selectors = [],
    jsFunctions = [],
    visible = false,
    timeout = 30_000,
  }: {
    selectors?: string[];
    jsFunctions?: string[];
    visible?: boolean;
    timeout?: number;
  } = {}): Promise<[string, any]> {
    if (selectors.length === 0 && jsFunctions.length === 0) {
      throw new Error("At least one selector or js_function required");
    }

    const started_at = Date.now();

    while (Date.now() - started_at < timeout) {
      for (const selector of selectors) {
        const element = await this.find({ selector });
        if (element) {
          if (visible) {
            const is_ready = await element.isReady();
            if (is_ready) {
              return [selector, element];
            }
          } else {
            return [selector, element];
          }
        }
      }

      for (const jsFunction of jsFunctions) {
        const result = await this.evaluate({ expression: jsFunction });
        if (result) {
          return [jsFunction, result];
        }
      }

      await delay(100);
    }

    throw new Error("Timeout waiting for conditions");
  }

  async content(): Promise<string> {
    const result = await this._cdp.send("DOM.getDocument", { depth: -1 });
    const root_id = Number(result.root?.nodeId ?? 0);
    const html = await this._cdp.send("DOM.getOuterHTML", { nodeId: root_id });
    return String(html.outerHTML ?? "");
  }

  async evaluate({ expression, world = "isolated" }: { expression: string; world?: "isolated" | "main" }): Promise<any> {
    if (world === "main") {
      return this._evaluate_main_world(expression);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const context_id = await this._ensure_execution_context();

      try {
        const result = await this._cdp.send("Runtime.evaluate", {
          expression,
          contextId: context_id,
          returnByValue: true,
          awaitPromise: true,
        });

        if (result.exceptionDetails) {
          throw new Error(`JavaScript error: ${js_exception_message(result.exceptionDetails)}`);
        }

        return result.result?.value;
      } catch (error) {
        if (attempt === 0 && this._is_stale_execution_context_error(error)) {
          this._invalidate_execution_context();
          this._frame_id = null;
          continue;
        }

        throw error;
      }
    }

    throw new Error("Failed to evaluate JavaScript in the active execution context");
  }

  // Runs JS in the page's MAIN world (its own global scope) instead of the
  // isolated world, so it can read what the page's own scripts put on `window`
  // (app/framework state, the live `turnstile` / `grecaptcha` objects, etc.) that
  // an isolated world cannot see. Uses Runtime.evaluate with NO contextId, which
  // targets the top frame's DEFAULT (main-world) context — so it needs neither
  // Runtime.enable (the CDP automation tell we deliberately avoid; see connect())
  // nor the addBinding handshake rebrowser-patches uses: a raw-CDP driver reaches
  // the main world directly, unlike Puppeteer/Playwright which only learn the
  // context id from Runtime.executionContextCreated (gated behind Runtime.enable).
  // This is the SAME primitive _capture_grease / _webgl_context_available already
  // rely on. NOTE: main-world execution IS observable by the page (a page can trap
  // its own globals), so the isolated world stays the default — opt into "main"
  // only when you must read page JS state.
  private async _evaluate_main_world(expression: string): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this._cdp.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });

        if (result.exceptionDetails) {
          throw new Error(`JavaScript error: ${js_exception_message(result.exceptionDetails)}`);
        }

        return result.result?.value;
      } catch (error) {
        // Mid-navigation the default context can be momentarily torn down/recreated.
        // There is no contextId to invalidate here (Chrome re-resolves the default
        // context on the next call), so just retry once — matching the isolated path.
        if (attempt === 0 && this._is_stale_execution_context_error(error)) {
          await delay(50);
          continue;
        }
        throw error;
      }
    }

    throw new Error("Failed to evaluate JavaScript in the main world");
  }

  async find({ selector, timeout = 5_000 }: { selector: string; timeout?: number }): Promise<Element | null> {
    const started_at = Date.now();

    while (Date.now() - started_at < timeout) {
      try {
        const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
        const element = await this._unified_query_selector(doc.root ?? {}, selector);
        if (element) {
          return element;
        }

        const iframe_element = await this._search_in_iframes(selector);
        if (iframe_element) {
          return iframe_element;
        }
      } catch (error) {
        if (!(error instanceof CDPError) || !String(error.message).includes("No node with given id")) {
          throw error;
        }
      }

      await delay(100);
    }

    return null;
  }

  private async _search_in_iframes(selector: string): Promise<Element | null> {
    try {
      const targets_result = await this._cdp.send("Target.getTargets");
      const iframe_targets = (targets_result.targetInfos ?? []).filter((target: Record<string, any>) => target.type === "iframe");

      for (const target of iframe_targets) {
        const target_id = target.targetId;
        if (!target_id) {
          continue;
        }

        const element = await this._search_in_oop_iframe(String(target_id), selector);
        if (element) {
          return element;
        }
      }

      const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
      const iframes = this._find_all_iframes(doc.root ?? {});

      for (const iframe_info of iframes) {
        const backend_id = Number(iframe_info.backendNodeId ?? 0);
        if (!backend_id) {
          continue;
        }

        const element = await this._search_iframe_content(backend_id, selector);
        if (element) {
          return element;
        }
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }

    return null;
  }

  private async _search_in_oop_iframe(target_id: string, selector: string): Promise<Element | null> {
    try {
      let session_id = this._oop_frame_sessions.get(target_id) ?? null;

      if (!session_id) {
        const attach_result = await this._cdp.send("Target.attachToTarget", {
          targetId: target_id,
          flatten: true,
        });

        session_id = attach_result.sessionId ?? null;
        if (session_id) {
          this._oop_frame_sessions.set(target_id, session_id);
          await this._init_oop_frame(session_id);
        }
      }

      if (!session_id) {
        return null;
      }

      const iframe_offset = await this._get_iframe_offset_for_target(target_id);
      await this._cdp.send("DOM.enable", {}, session_id);

      const doc_result = await this._cdp.send(
        "DOM.getDocument",
        {
          depth: -1,
          pierce: true,
        },
        session_id,
      );

      const root_id = Number(doc_result.root?.nodeId ?? 0);
      if (!root_id) {
        return null;
      }

      try {
        const query_result = await this._cdp.send(
          "DOM.querySelector",
          {
            nodeId: root_id,
            selector,
          },
          session_id,
        );

        const node_id = Number(query_result.nodeId ?? 0);
        if (node_id) {
          return new Element(this._cdp, node_id, selector, session_id, iframe_offset);
        }
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }

      const closed_srs = this._collect_all_shadow_roots(doc_result.root ?? {});
      for (const shadow_info of closed_srs) {
        if (shadow_info.type !== "closed") {
          continue;
        }

        const backend_id = Number(shadow_info.backendNodeId ?? 0);
        try {
          const resolved = await this._cdp.send(
            "DOM.resolveNode",
            {
              backendNodeId: backend_id,
            },
            session_id,
          );

          const shadow_object_id = resolved.object?.objectId;
          if (!shadow_object_id) {
            continue;
          }

          const query_result = await this._cdp.send(
            "Runtime.callFunctionOn",
            {
              objectId: shadow_object_id,
              functionDeclaration: `
                function() {
                    return this.querySelector(${JSON.stringify(selector)});
                }
              `,
              returnByValue: false,
            },
            session_id,
          );

          const element_object_id = query_result.result?.objectId;
          if (!element_object_id) {
            continue;
          }

          const node_result = await this._cdp.send(
            "DOM.requestNode",
            {
              objectId: element_object_id,
            },
            session_id,
          );

          const node_id = Number(node_result.nodeId ?? 0);
          if (node_id) {
            return new Element(this._cdp, node_id, selector, session_id, iframe_offset);
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }

    return null;
  }

  private async _get_iframe_offset_for_target(_target_id: string): Promise<[number, number]> {
    try {
      const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
      let matching: number | null = null;

      const find_iframes = (node: Record<string, any>): number[] => {
        const results: number[] = [];

        if (String(node.nodeName ?? "").toUpperCase() === "IFRAME") {
          const backend_id = Number(node.backendNodeId ?? 0);
          if (backend_id) {
            results.push(backend_id);
          }
          // The iframe hosting THIS target (an OOPIF's frameId is its targetId)
          // is remembered so its offset wins over unrelated iframes.
          if (backend_id && String(node.frameId ?? "") === _target_id) {
            matching = backend_id;
          }
        }

        for (const child of node.children ?? []) {
          results.push(...find_iframes(child));
        }

        for (const shadow_root of node.shadowRoots ?? []) {
          results.push(...find_iframes(shadow_root));
        }

        return results;
      };

      const all_iframes = find_iframes(doc.root ?? {});
      const ordered = matching ? [matching, ...all_iframes.filter((id) => id !== matching)] : all_iframes;
      for (const backend_id of ordered) {
        try {
          const quads = await this._cdp.send("DOM.getContentQuads", {
            backendNodeId: backend_id,
          });

          const quads_list = quads.quads ?? [];
          if (quads_list.length > 0 && quads_list[0].length >= 2) {
            return [quads_list[0][0], quads_list[0][1]];
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }

    return [0, 0];
  }

  private _find_all_iframes(node: Record<string, any>, results: Record<string, any>[] = []): Record<string, any>[] {
    if (String(node.nodeName ?? "").toUpperCase() === "IFRAME") {
      results.push({
        backendNodeId: node.backendNodeId,
        frameId: node.frameId,
      });
    }

    for (const child of node.children ?? []) {
      this._find_all_iframes(child, results);
    }

    for (const shadow_root of node.shadowRoots ?? []) {
      this._find_all_iframes(shadow_root, results);
    }

    return results;
  }

  private _collect_child_frames(frame_tree: Record<string, any>, results: Record<string, any>[] = []): Record<string, any>[] {
    for (const child of frame_tree.childFrames ?? []) {
      if (child.frame) {
        results.push(child.frame);
      }
      this._collect_child_frames(child, results);
    }

    return results;
  }

  private async _find_iframe_by_url(node: Record<string, any>, url: string): Promise<number[]> {
    const results: number[] = [];
    if (String(node.nodeName ?? "").toUpperCase() === "IFRAME") {
      const attrs = (node.attributes ?? []) as string[];
      for (let index = 0; index < attrs.length; index += 2) {
        if (attrs[index] === "src") {
          const src = attrs[index + 1] ?? "";
          if (url.includes(src) || src.includes(url) || this._urls_match(src, url)) {
            const backend_id = Number(node.backendNodeId ?? 0);
            if (backend_id) {
              results.push(backend_id);
            }
          }
        }
      }
    }

    for (const child of node.children ?? []) {
      results.push(...(await this._find_iframe_by_url(child, url)));
    }

    for (const shadow_root of node.shadowRoots ?? []) {
      results.push(...(await this._find_iframe_by_url(shadow_root, url)));
    }

    return results;
  }

  private _urls_match(url1: string, url2: string): boolean {
    try {
      const parsed1 = new URL(url1);
      const parsed2 = new URL(url2);
      return parsed1.host === parsed2.host && parsed1.pathname === parsed2.pathname;
    } catch {
      return false;
    }
  }

  private async _search_iframe_content(iframe_backend_id: number, selector: string): Promise<Element | null> {
    try {
      const result = await this._cdp.send("DOM.resolveNode", {
        backendNodeId: iframe_backend_id,
      });

      const iframe_object_id = result.object?.objectId;
      if (!iframe_object_id) {
        return null;
      }

      const content_doc_result = await this._cdp.send("Runtime.callFunctionOn", {
        objectId: iframe_object_id,
        functionDeclaration: `
          function() {
              try {
                  return this.contentDocument;
              } catch (e) {
                  return null;
              }
          }
        `,
        returnByValue: false,
      });

      const content_doc_id = content_doc_result.result?.objectId;
      if (!content_doc_id) {
        return await this._search_cross_origin_iframe(iframe_backend_id, selector);
      }

      const query_result = await this._cdp.send("Runtime.callFunctionOn", {
        objectId: content_doc_id,
        functionDeclaration: `
          function() {
              return this.querySelector(${JSON.stringify(selector)});
          }
        `,
        returnByValue: false,
      });

      const element_object_id = query_result.result?.objectId;
      if (!element_object_id) {
        return null;
      }

      const node_result = await this._cdp.send("DOM.requestNode", {
        objectId: element_object_id,
      });

      const node_id = Number(node_result.nodeId ?? 0);
      return node_id ? new Element(this._cdp, node_id, selector) : null;
    } catch (error) {
      if (error instanceof CDPError) {
        return null;
      }
      throw error;
    }
  }

  private async _search_cross_origin_iframe(iframe_backend_id: number, selector: string): Promise<Element | null> {
    try {
      const described = await this._cdp.send("DOM.describeNode", {
        backendNodeId: iframe_backend_id,
        depth: -1,
        pierce: true,
      });

      const frame_id = described.node?.frameId;
      if (!frame_id) {
        return null;
      }

      const world_result = await this._cdp.send("Page.createIsolatedWorld", {
        frameId: frame_id,
        worldName: this._world_name,
      });

      const context_id = Number(world_result.executionContextId ?? 0);
      if (!context_id) {
        return null;
      }

      const direct_result = await this._cdp.send("Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        contextId: context_id,
        returnByValue: false,
      });

      const direct_object_id = direct_result.result?.objectId;
      if (direct_object_id) {
        try {
          const node_result = await this._cdp.send("DOM.requestNode", {
            objectId: direct_object_id,
          });

          const node_id = Number(node_result.nodeId ?? 0);
          if (node_id) {
            return new Element(this._cdp, node_id, selector);
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
        }
      }

      const shadow_search_js = `
        (() => {
          const selector = ${JSON.stringify(selector)};
          function findInShadowRoots(root) {
            let result = root.querySelector(selector);
            if (result) return result;

            const allElements = root.querySelectorAll('*');
            for (const el of allElements) {
              if (el.shadowRoot) {
                result = findInShadowRoots(el.shadowRoot);
                if (result) return result;
              }
            }
            return null;
          }
          return findInShadowRoots(document);
        })()
      `;

      const shadow_result = await this._cdp.send("Runtime.evaluate", {
        expression: shadow_search_js,
        contextId: context_id,
        returnByValue: false,
      });

      const shadow_object_id = shadow_result.result?.objectId;
      if (shadow_object_id) {
        try {
          const node_result = await this._cdp.send("DOM.requestNode", {
            objectId: shadow_object_id,
          });

          const node_id = Number(node_result.nodeId ?? 0);
          if (node_id) {
            return new Element(this._cdp, node_id, selector);
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
        }
      }

      const doc_result = await this._cdp.send("Runtime.evaluate", {
        expression: "document",
        contextId: context_id,
        returnByValue: false,
      });

      const doc_object_id = doc_result.result?.objectId;
      if (!doc_object_id) {
        return null;
      }

      const described_doc = await this._cdp.send("DOM.describeNode", {
        objectId: doc_object_id,
        depth: -1,
        pierce: true,
      });

      const closed_shadow_roots = this._collect_all_shadow_roots(described_doc.node ?? {});
      for (const shadow_info of closed_shadow_roots) {
        if (shadow_info.type !== "closed") {
          continue;
        }

        const backend_id = Number(shadow_info.backendNodeId ?? 0);
        try {
          const resolved = await this._cdp.send("DOM.resolveNode", {
            backendNodeId: backend_id,
            executionContextId: context_id,
          });

          const current_shadow_object_id = resolved.object?.objectId;
          if (!current_shadow_object_id) {
            continue;
          }

          const query_result = await this._cdp.send("Runtime.callFunctionOn", {
            objectId: current_shadow_object_id,
            functionDeclaration: `
              function() {
                  return this.querySelector(${JSON.stringify(selector)});
              }
            `,
            returnByValue: false,
          });

          const element_object_id = query_result.result?.objectId;
          if (!element_object_id) {
            continue;
          }

          const node_result = await this._cdp.send("DOM.requestNode", {
            objectId: element_object_id,
          });

          const node_id = Number(node_result.nodeId ?? 0);
          if (node_id) {
            return new Element(this._cdp, node_id, selector);
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
        }
      }
    } catch (error) {
      if (error instanceof CDPError) {
        return null;
      }
      throw error;
    }

    return null;
  }

  private async _unified_query_selector(root_node: Record<string, any>, selector: string): Promise<Element | null> {
    const root_id = Number(root_node.nodeId ?? 0);
    if (root_id) {
      try {
        const result = await this._cdp.send("DOM.querySelector", {
          nodeId: root_id,
          selector,
        });

        const node_id = Number(result.nodeId ?? 0);
        if (node_id) {
          return new Element(this._cdp, node_id, selector);
        }
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }
    }

    const all_shadow_roots = this._collect_all_shadow_roots(root_node);
    for (const shadow_info of all_shadow_roots) {
      const backend_id = Number(shadow_info.backendNodeId ?? 0);

      try {
        const result = await this._cdp.send("DOM.resolveNode", {
          backendNodeId: backend_id,
        });

        const object_id = result.object?.objectId;
        if (!object_id) {
          continue;
        }

        const query_result = await this._cdp.send("Runtime.callFunctionOn", {
          objectId: object_id,
          functionDeclaration: `
            function() {
                return this.querySelector(${JSON.stringify(selector)});
            }
          `,
          returnByValue: false,
        });

        const element_object_id = query_result.result?.objectId;
        if (!element_object_id) {
          continue;
        }

        const node_result = await this._cdp.send("DOM.requestNode", {
          objectId: element_object_id,
        });

        const node_id = Number(node_result.nodeId ?? 0);
        if (node_id) {
          return new Element(this._cdp, node_id, selector);
        }
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }
    }

    return null;
  }

  async findAll({ selector }: { selector: string }): Promise<Element[]> {
    const elements: Element[] = [];
    const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const root_id = Number(doc.root?.nodeId ?? 0);

    try {
      const result = await this._cdp.send("DOM.querySelectorAll", {
        nodeId: root_id,
        selector,
      });

      for (const node_id of result.nodeIds ?? []) {
        if (node_id) {
          elements.push(new Element(this._cdp, Number(node_id), selector));
        }
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }

    const all_shadow_roots = this._collect_all_shadow_roots(doc.root ?? {});
    for (const shadow_info of all_shadow_roots) {
      const backend_id = Number(shadow_info.backendNodeId ?? 0);

      try {
        const result = await this._cdp.send("DOM.resolveNode", {
          backendNodeId: backend_id,
        });

        const object_id = result.object?.objectId;
        if (!object_id) {
          continue;
        }

        const query_result = await this._cdp.send("Runtime.callFunctionOn", {
          objectId: object_id,
          functionDeclaration: `
            function() {
                return Array.from(this.querySelectorAll(${JSON.stringify(selector)}));
            }
          `,
          returnByValue: false,
        });

        const array_object_id = query_result.result?.objectId;
        if (!array_object_id) {
          continue;
        }

        const props = await this._cdp.send("Runtime.getProperties", {
          objectId: array_object_id,
          ownProperties: true,
        });

        for (const prop of props.result ?? []) {
          if (!/^\d+$/.test(String(prop.name ?? ""))) {
            continue;
          }

          const element_object_id = prop.value?.objectId;
          if (!element_object_id) {
            continue;
          }

          const node_result = await this._cdp.send("DOM.requestNode", {
            objectId: element_object_id,
          });

          const node_id = Number(node_result.nodeId ?? 0);
          if (node_id) {
            elements.push(new Element(this._cdp, node_id, selector));
          }
        }
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }
    }

    return elements;
  }

  private _collect_all_shadow_roots(node: Record<string, any>, results: Array<{ backendNodeId: number; type: string }> = []): Array<{ backendNodeId: number; type: string }> {
    for (const shadow_root of node.shadowRoots ?? []) {
      const backend_id = Number(shadow_root.backendNodeId ?? 0);
      const shadow_root_type = String(shadow_root.shadowRootType ?? "open");
      if (backend_id) {
        results.push({
          backendNodeId: backend_id,
          type: shadow_root_type,
        });
      }

      this._collect_all_shadow_roots(shadow_root, results);
    }

    for (const child of node.children ?? []) {
      this._collect_all_shadow_roots(child, results);
    }

    return results;
  }

  // ---------------------------------------------------------------------------
  // AI-ready content: markdown, metadata, accessibility snapshot + refs.
  // All of it reads CDP trees (DOM.getDocument pierce / Accessibility) — no JS
  // is injected into the page — and therefore includes CLOSED shadow roots and,
  // opt-in, cross-origin (OOP) iframes.
  // ---------------------------------------------------------------------------

  // The current document URL (no page JS).
  async url(): Promise<string> {
    const doc = await this._cdp.send("DOM.getDocument", { depth: 0 });
    return String(doc.root?.documentURL ?? this.target_info.url ?? "");
  }

  async title(): Promise<string> {
    const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: false });
    const root = fromCdpNode(doc.root ?? {}, { iframes: false });
    const title = findFirst(root, (el) => el.tag === "title");
    return title ? textOf(title).trim() : "";
  }

  private async _content_tree({ includeIframes }: { includeIframes: boolean }): Promise<{ root: ContentElement; url: string }> {
    const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const frames = new Map<string, Record<string, any>>();

    if (includeIframes) {
      for (const [target_id, session_id] of [...this._oop_frame_sessions]) {
        try {
          const frame_doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true }, session_id);
          if (frame_doc.root) {
            frames.set(target_id, frame_doc.root);
          }
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
          // The frame navigated away / detached since it attached.
          this._oop_frame_sessions.delete(target_id);
        }
      }
    }

    const url = String(doc.root?.documentURL ?? this.target_info.url ?? "");
    return { root: fromCdpNode(doc.root ?? {}, { frames, iframes: includeIframes }), url };
  }

  // Clean, LLM-ready Markdown of the page. By default only the main content is
  // kept (navigation, headers, footers, cookie banners dropped — a heuristic, set
  // mainContent:false for everything). Content inside closed shadow roots is
  // included; set includeIframes:true to also inline iframe documents, including
  // cross-origin ones. `query` keeps only the blocks relevant to it (BM25).
  async markdown(options: MarkdownOptions & { includeIframes?: boolean } = {}): Promise<MarkdownResult & { url: string }> {
    const { includeIframes = false, ...rest } = options;
    const { root, url } = await this._content_tree({ includeIframes });
    return { url, ...treeToMarkdown(root, { baseUrl: url, ...rest }) };
  }

  // Structured page metadata: title, description, canonical, lang, OpenGraph,
  // Twitter card and every JSON-LD (schema.org) block.
  async metadata(): Promise<PageMetadata> {
    const { root, url } = await this._content_tree({ includeIframes: false });
    return treeMetadata(root, url);
  }

  // Accessibility-tree outline of the page with refs on interactive elements,
  // the format LLM agents act on ("- button \"Continue\" [ref=e5]"). The tree is
  // computed on the composed tree, so elements inside CLOSED shadow roots are
  // listed; iframes — including cross-origin ones — are spliced under their
  // <iframe>. Resolve a ref to a real Element (human-like click/type) with
  // byRef(). Refs are valid until the next snapshot() call.
  async snapshot(options: SnapshotOptions & { includeIframes?: boolean } = {}): Promise<string> {
    const frames: AXFrame[] = [];
    const main = await this._cdp.send("Accessibility.getFullAXTree", {});
    frames.push({ sessionId: null, targetId: null, nodes: main.nodes ?? [], hostBackendNodeId: null });

    if (options.includeIframes ?? true) {
      const frame_owner = async (frame_id: string): Promise<number | null> => {
        try {
          const owner = await this._cdp.send("DOM.getFrameOwner", { frameId: frame_id });
          return Number(owner.backendNodeId ?? 0) || null;
        } catch {
          return null;
        }
      };

      // Same-process child frames live in this session, addressed by frameId.
      try {
        const tree = await this._cdp.send("Page.getFrameTree");
        const stack: Array<Record<string, any>> = [...(tree.frameTree?.childFrames ?? [])];
        while (stack.length > 0) {
          const entry = stack.shift() ?? {};
          stack.push(...(entry.childFrames ?? []));
          const frame_id = String(entry.frame?.id ?? "");
          if (!frame_id || this._oop_frame_sessions.has(frame_id)) {
            continue;
          }
          try {
            const result = await this._cdp.send("Accessibility.getFullAXTree", { frameId: frame_id });
            frames.push({
              sessionId: null,
              targetId: null,
              nodes: result.nodes ?? [],
              hostBackendNodeId: await frame_owner(frame_id),
              url: String(entry.frame?.url ?? ""),
            });
          } catch (error) {
            if (!(error instanceof CDPError)) {
              throw error;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }

      // Out-of-process iframes: their own sessions.
      for (const [target_id, session_id] of [...this._oop_frame_sessions]) {
        try {
          const result = await this._cdp.send("Accessibility.getFullAXTree", {}, session_id);
          frames.push({
            sessionId: session_id,
            targetId: target_id,
            nodes: result.nodes ?? [],
            hostBackendNodeId: await frame_owner(target_id),
          });
        } catch (error) {
          if (!(error instanceof CDPError)) {
            throw error;
          }
          this._oop_frame_sessions.delete(target_id);
        }
      }
    }

    if (this._stable_refs.size > 50_000) {
      // Hours on one endless SPA document: bound the memo.
      this._stable_refs.clear();
    }
    const refFor = (session_id: string | null, backend_node_id: number): string => {
      const key = `${session_id ?? "page"}:${backend_node_id}`;
      let ref = this._stable_refs.get(key);
      if (!ref) {
        ref = `e${++this._ref_counter}`;
        this._stable_refs.set(key, ref);
      }
      return ref;
    };
    const { text, refs } = renderSnapshot(frames, { refFor, ...options });
    this._snapshot_refs = refs;
    return text;
  }

  // Resolves a ref from the last snapshot() ("e5", "ref=e5" or "[ref=e5]") to an
  // Element — click()/type() keep the human-like input engine.
  async byRef({ ref }: { ref: string }): Promise<Element> {
    const key = normalize_ref(ref);
    const entry = this._snapshot_refs.get(key);
    if (!entry) {
      throw new Error(`Unknown ref "${ref}". Refs come from the latest tab.snapshot() — take a fresh snapshot and retry.`);
    }

    await this._cdp.send("DOM.getDocument", { depth: 0 }, entry.sessionId);
    const pushed = await this._cdp.send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [entry.backendNodeId] }, entry.sessionId);
    const node_id = Number(pushed.nodeIds?.[0] ?? 0);
    if (!node_id) {
      throw new Error(`Element for ref "${key}" is gone (the page changed). Take a fresh snapshot().`);
    }

    const offset = entry.targetId ? await this._get_iframe_offset_for_target(entry.targetId) : null;
    return new Element(this._cdp, node_id, `ref=${key}`, entry.sessionId, offset, entry.backendNodeId);
  }

  // Role + accessible name of a ref from the latest snapshot, e.g. for logging
  // what an agent is about to click.
  describeRef({ ref }: { ref: string }): { role: string; name: string } | null {
    const entry = this._snapshot_refs.get(normalize_ref(ref));
    return entry ? { role: entry.role, name: entry.name } : null;
  }

  async screenshot({
    path = null,
    fullPage = false,
  }: {
    path?: string | null;
    fullPage?: boolean;
  } = {}): Promise<Buffer> {
    const params: Record<string, unknown> = { format: "png" };

    if (fullPage) {
      const metrics = await this._cdp.send("Page.getLayoutMetrics");
      const content_size = metrics.contentSize ?? {};
      params.clip = {
        x: 0,
        y: 0,
        width: content_size.width ?? 1920,
        height: content_size.height ?? 1080,
        scale: 1,
      };
    }

    const result = await this._cdp.send("Page.captureScreenshot", params);
    const data = Buffer.from(String(result.data ?? ""), "base64");

    if (path) {
      await writeFile(path, data);
    }

    return data;
  }

  // Injects cookies through Chrome's own cookie store via CDP Network.setCookie.
  // Prefer this over the pre-launch SQLite seeding: Chrome >=80 reads the
  // OSCrypt-encrypted `encrypted_value` and IGNORES a plaintext `value`, so a
  // file-seeded cookie is dropped at load — whereas a CDP-set cookie is encrypted
  // with the live profile key and actually sticks. The supported way to inject a
  // warmed-identity cookie bundle (matched to a sticky residential IP) at the
  // start of a run. Each cookie needs a `domain` (host scope, e.g. ".x.com") or a
  // `url`; see ProfileManager.cookieSeeds() for the default bundle.
  async setCookies({ cookies }: { cookies: Array<Record<string, any>> }): Promise<void> {
    for (const cookie of cookies) {
      const params: Record<string, unknown> = {
        name: cookie.name ?? "",
        value: cookie.value ?? "",
        path: cookie.path ?? "/",
        secure: cookie.secure ?? false,
        httpOnly: cookie.httpOnly ?? false,
      };

      if (cookie.domain !== undefined) {
        params.domain = cookie.domain;
      }
      if (cookie.url !== undefined) {
        params.url = cookie.url;
      }
      if (cookie.expires !== undefined) {
        params.expires = cookie.expires;
      }
      if (cookie.sameSite !== undefined) {
        params.sameSite = cookie.sameSite;
      }

      await this._cdp.send("Network.setCookie", params);
    }
  }

  async getCookies({ urls = null }: { urls?: string[] | null } = {}): Promise<Record<string, any>[]> {
    const params: Record<string, unknown> = {};
    if (urls) {
      params.urls = urls;
    }

    const result = await this._cdp.send("Network.getCookies", params);
    return result.cookies ?? [];
  }

  async clearCookies(): Promise<void> {
    await this._cdp.send("Network.clearBrowserCookies");
  }

  async setLocalStorage({ items }: { items: Record<string, string> }): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      await this.evaluate({ expression: `
        (() => {
          localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});
        })()
      ` });
    }
  }

  async getLocalStorage(): Promise<Record<string, string>> {
    const result = await this.evaluate({ expression: `
      (() => {
        const items = {};
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          items[key] = localStorage.getItem(key);
        }
        return items;
      })()
    ` });

    return (result ?? {}) as Record<string, string>;
  }

  async sleep({ milliseconds }: { milliseconds: number }): Promise<void> {
    await delay(milliseconds * random_between(0.5, 1.5));
  }

  // Injects JS that runs in every new document BEFORE any page script, via
  // Page.addScriptToEvaluateOnNewDocument. Ideal for fingerprint patches that
  // must win the race against the page's own detection code.
  async addInitScript({ source }: { source: string }): Promise<string> {
    const result = await this._cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
    return String(result.identifier ?? "");
  }

  async removeInitScript({ identifier }: { identifier: string }): Promise<void> {
    await this._cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }

  // Ambient cursor drift + a little scroll, to run BEFORE a token-minting call
  // (e.g. grecaptcha.execute()) or a high-value submit. A total absence of prior
  // pointer/scroll activity reads as a "blind execute" and tanks a reCAPTCHA v3
  // score; this gives the page a short, non-periodic burst of human-like motion.
  async ambientActivity({ durationMs = 1200, scroll = true }: { durationMs?: number; scroll?: boolean } = {}): Promise<void> {
    try {
      // Seed an initial position so the first drift isn't stuck in the (0,0)
      // corner when no prior pointer move happened (idle() drifts RELATIVE to the
      // current point).
      const [cx, cy] = this.mouse.position;
      if (cx === 0 && cy === 0) {
        await this.mouse.moveTo({ x: 300 + Math.round(Math.random() * 600), y: 200 + Math.round(Math.random() * 400) });
      }
      await this.mouse.idle({ durationMs });
      if (scroll) {
        await this.mouse.scroll({ deltaY: 120 + Math.round(Math.random() * 160) });
        await this.sleep({ milliseconds: 150 });
        await this.mouse.scroll({ deltaY: -(60 + Math.round(Math.random() * 80)) });
      }
    } catch {
      // Best-effort: ambient motion failing must never abort the real action.
    }
  }

  // Reads the live cf-turnstile-response token from the DOM, or null when it is
  // absent / empty / still the demo "DUMMY" placeholder. Reads the live `.value`
  // (not the static attribute), and works for both an invisible widget (token
  // minted with no click) and the interactive one. The real token lives in
  // Cloudflare's cross-origin iframe for some demos, so a placeholder here does
  // NOT always mean failure — pair it with the widget reaching its success state
  // (see solveTurnstile).
  async turnstileToken(): Promise<string | null> {
    const token = await this.evaluate({
      expression: `
        (() => {
          const el = document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']");
          return el && el.value ? el.value : "";
        })()
      `,
    });

    return typeof token === "string" ? real_turnstile_token(token) : null;
  }

  // True when a Cloudflare Turnstile widget is present on the page — its response
  // input, the `.cf-turnstile` container, or the challenges.cloudflare.com iframe
  // (the <iframe> element's `src` is readable cross-origin; only its contentDocument
  // is not). solveTurnstile uses this to AVOID clicking unrelated checkboxes on a
  // page that has no Turnstile (or an invisible widget that mints a token without a
  // checkbox). Read from the isolated world — all of these are host-page DOM.
  async turnstilePresent(): Promise<boolean> {
    const present = await this.evaluate({
      expression: `
        (() => !!(
          document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response'], .cf-turnstile, #cf-turnstile")
          || Array.from(document.querySelectorAll('iframe')).some((f) => ((f.src || '') + '').includes('challenges.cloudflare.com'))
        ))()
      `,
    });
    return Boolean(present);
  }

  // Solves an INTERACTIVE Cloudflare Turnstile (the managed checkbox) using only
  // this lib's own primitives — no third-party solver. The solve is scoped to ONE
  // widget at a time: pages often render several (responsive duplicates, one of
  // them hidden or positioned off-screen), and a page-wide "is there a checkbox?"
  // both clicks the wrong one and never sees the clicked one succeed. So it lists
  // the widgets (each Turnstile OOP iframe + its own cf-turnstile-response input),
  // picks one that is rendered and in the viewport with a VISIBLE checkbox, warms
  // up with a short ambient cursor burst (a blind instant click reads as a bot to
  // Turnstile's behavioral layer), human-clicks it, then polls THAT widget until
  // its response input is filled and its checkbox is gone.
  //
  // Returns { solved, token }. token is the minted token, or null when it is not a
  // real one: Cloudflare's TEST sitekeys (the "Testing only" widget footer — e.g.
  // nowsecure.nl) mint the literal "XXXX.DUMMY.TOKEN.XXXX", which solves the widget
  // (solved: true) but is not a usable token; and some demos keep the real token
  // inside Cloudflare's cross-origin iframe.
  //
  // SCOPE / LIMITATIONS:
  // - INTERACTIVE checkbox only. A widget that passes with no checkbox (invisible /
  //   non-interactive, or the always-pass test key) is reported solved once its
  //   response input fills; read the token with turnstileToken().
  // - A widget rendered with response-field:false has no input to read, so success
  //   falls back to its checkbox staying gone after the click (a failed widget also
  //   hides its checkbox — verify on the page itself for such sites).
  // - Best run behind a residential proxy: the click cannot rescue a datacenter-IP
  //   / low-reputation session.
  async solveTurnstile({
    timeoutMs = 30_000,
    attempts = 3,
  }: { timeoutMs?: number; attempts?: number } = {}): Promise<{ solved: boolean; token: string | null }> {
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => Math.max(0, deadline - Date.now());

    const existing = await this.turnstileToken();
    if (existing) {
      return { solved: true, token: existing };
    }

    let clicks = 0;
    while (clicks < attempts && remaining() > 0) {
      // Don't click stray checkboxes on a page with no Turnstile (or one whose
      // widget hasn't rendered yet) — wait for the widget to appear first.
      if (!(await this.turnstilePresent())) {
        await this.sleep({ milliseconds: 1_000 });
        continue;
      }

      let target: { widget: TurnstileWidget; checkbox: Element } | null = null;
      for (const widget of await this._turnstile_widgets()) {
        const checkbox = await this._turnstile_checkbox(widget);
        // A widget that already passed (test key / non-interactive) has its
        // response filled and no checkbox left to click.
        if (!checkbox && widget.response) {
          return { solved: true, token: real_turnstile_token(widget.response) };
        }
        if (!checkbox || target) {
          continue;
        }
        if (!widget.inViewport) {
          // Below the fold: bring it into view, then re-measure and re-find the
          // checkbox (its click coordinates include the iframe's offset). A widget
          // parked off-screen (negative offset) stays out of view and is skipped.
          await this._cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: widget.backendNodeId }).catch(() => {});
          const moved = await this._turnstile_widget(widget.backendNodeId, widget.targetId);
          const refound = moved?.inViewport ? await this._turnstile_checkbox(moved) : null;
          if (moved && refound) {
            target = { widget: moved, checkbox: refound };
          }
          continue;
        }
        target = { widget, checkbox };
      }

      if (!target) {
        // Still loading / verifying, or every checkbox is hidden off-screen.
        await this.sleep({ milliseconds: 1_000 });
        continue;
      }

      try {
        // Both steps can throw if the widget re-renders (Turnstile swaps its
        // iframe / checkbox node) — on a transient failure consume the attempt
        // and retry rather than rejecting the whole solve.
        clicks += 1;
        await this.ambientActivity({ durationMs: 800, scroll: false });
        // Widgets often sit in an animated / still-reflowing layout (nowsecure.nl
        // slides its card in for ~10s): the click point is the checkbox's in-frame
        // box plus the iframe's offset, so measuring it while the iframe moves
        // lands the click beside the checkbox. Wait for the iframe to settle,
        // re-find the checkbox for fresh coordinates, and treat a click during
        // which the iframe moved as a miss (no point waiting out the attempt).
        await this._wait_turnstile_settled(target.widget.backendNodeId, Math.min(8_000, remaining()));
        const before = await this._turnstile_offset(target.widget.backendNodeId);
        const checkbox = (await this._turnstile_checkbox(target.widget)) ?? target.checkbox;
        await checkbox.click();
        const after = await this._turnstile_offset(target.widget.backendNodeId);
        if (before && after && Math.hypot(after[0] - before[0], after[1] - before[1]) > 2) {
          clicks -= 1;
          continue;
        }
      } catch {
        await this.sleep({ milliseconds: 1_000 });
        continue;
      }

      // Bound each attempt so a stuck widget frees the remaining attempts to
      // re-click instead of one attempt consuming the whole timeout.
      const attempt_deadline = Math.min(deadline, Date.now() + 10_000);
      let gone_polls = 0;
      while (Date.now() < attempt_deadline) {
        await this.sleep({ milliseconds: 1_000 });

        const token = await this.turnstileToken();
        if (token) {
          return { solved: true, token };
        }

        const widget = await this._turnstile_widget(target.widget.backendNodeId, target.widget.targetId);
        if (!widget) {
          break; // the widget re-rendered (new iframe) — re-scan and retry
        }
        if (await this._turnstile_checkbox(widget)) {
          gone_polls = 0;
          continue;
        }
        if (widget.response) {
          return { solved: true, token: real_turnstile_token(widget.response) };
        }
        gone_polls += 1;
        if (!widget.hasResponseField && gone_polls >= 3) {
          return { solved: true, token: null };
        }
      }
    }

    return { solved: false, token: await this.turnstileToken() };
  }

  // Lists the Turnstile widgets on the page: every OOP iframe whose owner <iframe>
  // is a challenges.cloudflare.com frame or sits next to a cf-turnstile-response
  // input, with the owner's layout and THAT widget's own response value. Only
  // rendered widgets are returned, in-viewport ones first.
  private async _turnstile_widgets(): Promise<TurnstileWidget[]> {
    const widgets: TurnstileWidget[] = [];
    try {
      const targets_result = await this._cdp.send("Target.getTargets");
      const iframe_targets = new Set(
        (targets_result.targetInfos ?? [])
          .filter((target: Record<string, any>) => target.type === "iframe")
          .map((target: Record<string, any>) => String(target.targetId)),
      );
      const doc = await this._cdp.send("DOM.getDocument", { depth: -1, pierce: true });
      for (const iframe of this._find_all_iframes(doc.root ?? {})) {
        const frame_id = String(iframe.frameId ?? "");
        const backend_id = Number(iframe.backendNodeId ?? 0);
        if (!backend_id || !iframe_targets.has(frame_id)) {
          continue;
        }
        const widget = await this._turnstile_widget(backend_id, frame_id);
        if (widget) {
          widgets.push(widget);
        }
      }
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
    }
    return widgets.sort((a, b) => Number(b.inViewport) - Number(a.inViewport));
  }

  // Reads one widget's owner-iframe state from the isolated world; null when the
  // node is gone, is not a Turnstile frame, or is not rendered. The widget's own
  // response input is found by walking up from the iframe — through its closed
  // shadow root — to the nearest ancestor holding exactly one response input.
  private async _turnstile_widget(backend_node_id: number, target_id: string): Promise<TurnstileWidget | null> {
    try {
      const context_id = await this._ensure_execution_context();
      const resolved = await this._cdp.send("DOM.resolveNode", { backendNodeId: backend_node_id, executionContextId: context_id });
      const object_id = resolved.object?.objectId;
      if (!object_id) {
        return null;
      }
      const result = await this._cdp.send("Runtime.callFunctionOn", {
        objectId: object_id,
        returnByValue: true,
        functionDeclaration: `
          function() {
            const FIELD = "input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']";
            let field = null;
            for (let node = this; node && !field; ) {
              const parent = node.parentNode || node.host || null;
              if (parent && parent.querySelectorAll) {
                const found = parent.querySelectorAll(FIELD);
                if (found.length > 1) break;
                if (found.length === 1) field = found[0];
              }
              node = parent;
            }
            const turnstile = !!field || String(this.src || '').includes('challenges.cloudflare.com');
            const rect = this.getBoundingClientRect();
            const rendered = rect.width > 0 && rect.height > 0 && (!this.checkVisibility || this.checkVisibility({ visibilityProperty: true }));
            const in_viewport = rendered && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
            return { turnstile, rendered, in_viewport, has_field: !!field, response: field && field.value ? String(field.value) : '' };
          }
        `,
      });
      const value = result.result?.value as
        | { turnstile: boolean; rendered: boolean; in_viewport: boolean; has_field: boolean; response: string }
        | undefined;
      if (!value || !value.turnstile || !value.rendered) {
        return null;
      }
      return {
        targetId: target_id,
        backendNodeId: backend_node_id,
        inViewport: value.in_viewport,
        hasResponseField: value.has_field,
        response: value.response.trim() || null,
      };
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
      this._invalidate_execution_context();
      return null;
    }
  }

  // Top-left of a widget's owner <iframe> in the viewport, or null when unrendered.
  private async _turnstile_offset(backend_node_id: number): Promise<[number, number] | null> {
    try {
      const result = await this._cdp.send("DOM.getContentQuads", { backendNodeId: backend_node_id });
      const quad = result.quads?.[0];
      return quad && quad.length >= 2 ? [quad[0], quad[1]] : null;
    } catch (error) {
      if (!(error instanceof CDPError)) {
        throw error;
      }
      return null;
    }
  }

  // Waits (up to budgetMs) until the widget's iframe holds still: three samples
  // 200ms apart within 1px of each other.
  private async _wait_turnstile_settled(backend_node_id: number, budget_ms: number): Promise<void> {
    const until = Date.now() + budget_ms;
    let last = await this._turnstile_offset(backend_node_id);
    let still = 0;
    while (still < 2 && Date.now() < until) {
      await delay(200);
      const now = await this._turnstile_offset(backend_node_id);
      const moved = !last || !now || Math.abs(now[0] - last[0]) > 1 || Math.abs(now[1] - last[1]) > 1;
      still = moved ? 0 : still + 1;
      last = now;
    }
  }

  // The widget's checkbox when it is actually displayed (Turnstile keeps the node
  // around, hidden, while verifying and after success), else null.
  private async _turnstile_checkbox(widget: TurnstileWidget): Promise<Element | null> {
    const checkbox = await this._search_in_oop_iframe(widget.targetId, "input[type='checkbox']");
    if (!checkbox) {
      return null;
    }
    return (await checkbox.isVisible().catch(() => false)) ? checkbox : null;
  }

  async setExtraHeaders({ headers }: { headers: Record<string, string> }): Promise<void> {
    await this._cdp.send("Network.setExtraHTTPHeaders", { headers });
  }

  // Overrides the User-Agent and keeps the client-hint metadata consistent so
  // navigator.userAgentData and sec-ch-ua-* agree with the new string.
  async setUserAgent({ userAgent }: { userAgent: string }): Promise<void> {
    const previous_platform = this._user_agent ? platformFromUA(this._user_agent) : null;
    this._user_agent = userAgent;
    await this._cdp.send("Network.setUserAgentOverride", {
      userAgent,
      userAgentMetadata: buildUserAgentMetadata(userAgent, this._full_version, this._grease),
    });

    // If the WebGL identity was OS-derived (spoofWebGL) and this UA changes the
    // OS, re-pin it — otherwise the page sees the old-OS GPU under the new-OS UA,
    // an impossible pair DataDome Picasso hard-blocks. Affects the NEXT
    // navigation (init scripts run per document), which is the normal call order.
    const next_platform = platformFromUA(userAgent);
    if (this._webgl_auto && previous_platform !== next_platform) {
      const next = defaultWebglForPlatform(next_platform);
      this._webgl = next;
      // If the connect-time probe found no WebGL context, keep the spoof OFF on
      // re-pin too — installing it now would claim a GPU the renderer can't back
      // (the exact inert/incoherent override the connect path avoided).
      if (this._webgl_skipped) {
        return;
      }
      try {
        if (this._webgl_script_id) {
          await this.removeInitScript({ identifier: this._webgl_script_id });
        }
        this._webgl_script_id = await this.addInitScript({
          source: build_webgl_override_source(next.vendor, next.renderer),
        });
      } catch (error) {
        if (!(error instanceof CDPError)) {
          throw error;
        }
      }
    }
  }

  async setGeolocation({
    latitude,
    longitude,
    accuracy = 100,
  }: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  }): Promise<void> {
    await this._cdp.send("Emulation.setGeolocationOverride", { latitude, longitude, accuracy });
  }

  async setTimezone({ timezoneId }: { timezoneId: string }): Promise<void> {
    await this._cdp.send("Emulation.setTimezoneOverride", { timezoneId });
  }

  async setLocale({ locale }: { locale: string }): Promise<void> {
    await this._cdp.send("Emulation.setLocaleOverride", { locale });
  }

  // Drops geolocation/timezone/locale overrides set at runtime and restores the
  // launch baseline (stealth geo, or Chrome's defaults incl. Accept-Language).
  async resetEmulation(): Promise<void> {
    await this._cdp.send("Emulation.clearGeolocationOverride").catch(() => undefined);
    await this._cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" }).catch(() => undefined);
    await this._cdp.send("Emulation.setLocaleOverride", {}).catch(() => undefined);
    if (this._user_agent) {
      await this._cdp.send("Network.setUserAgentOverride", {
        userAgent: this._user_agent,
        userAgentMetadata: buildUserAgentMetadata(this._user_agent, this._full_version, this._grease),
      });
    }
    // (Without a UA override the header came from setExtraHTTPHeaders, which may
    // carry other caller headers: left as is.)
    await this._apply_geo();
  }

  // Aligns every geo-derived signal in one call so they can't contradict each
  // other (a cross-layer mismatch is a strong bot signal). When proxying through
  // another country, pass that region's locale/timezone. acceptLanguage is set
  // via the UA override, which also keeps navigator.languages consistent.
  async emulateLocale({
    locale,
    timezone,
    acceptLanguage,
  }: {
    locale?: string;
    timezone?: string;
    acceptLanguage?: string;
  }): Promise<void> {
    if (timezone) {
      await this._cdp.send("Emulation.setTimezoneOverride", { timezoneId: timezone });
    }

    if (locale) {
      await this._cdp.send("Emulation.setLocaleOverride", { locale });
    }

    // Plain comma list (no q-values): Chrome derives navigator.languages from
    // this, and a q-value there would be an obvious tell real browsers never show.
    const accept_language = acceptLanguage ?? (locale ? `${locale},${locale.split("-")[0]}` : null);
    if (accept_language && this._user_agent) {
      await this._cdp.send("Network.setUserAgentOverride", {
        userAgent: this._user_agent,
        acceptLanguage: accept_language,
        userAgentMetadata: buildUserAgentMetadata(this._user_agent, this._full_version, this._grease),
      });
    } else if (accept_language) {
      await this._cdp.send("Network.setExtraHTTPHeaders", { headers: { "Accept-Language": accept_language } });
    }
  }

  async setViewport({
    width,
    height,
    deviceScaleFactor = 1,
    mobile = false,
  }: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
  }): Promise<void> {
    await this._cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile,
    });
  }

  async bringToFront(): Promise<void> {
    await this._cdp.send("Page.bringToFront");
  }

  async pdf({ path = null, landscape = false }: { path?: string | null; landscape?: boolean } = {}): Promise<Buffer> {
    const result = await this._cdp.send("Page.printToPDF", { landscape, printBackground: true });
    const data = Buffer.from(String(result.data ?? ""), "base64");

    if (path) {
      await writeFile(path, data);
    }

    return data;
  }

  // Registers a handler for native dialogs (alert/confirm/prompt/beforeunload).
  // The handler decides whether to accept and what prompt text to submit;
  // without one, dialogs would hang the page until the renderer times out.
  onDialog(handler: (dialog: Dialog) => void | Promise<void>): void {
    this._cdp.on("Page.javascriptDialogOpening", (params) => {
      const dialog = new Dialog(this._cdp, params as Record<string, any>);
      void Promise.resolve(handler(dialog)).catch(() => undefined);
    });
  }

  get network(): Network {
    if (!this._network) {
      this._network = new Network(this._cdp);
    }

    return this._network;
  }

  /**
   * Drops bandwidth-heavy resources that never carry scraped data — by default
   * images and media — plus optional URL globs (analytics/trackers). Useful to
   * cut metered-proxy traffic. Aborted requests look like a content blocker
   * (BlockedByClient), and only the listed resource types pause at the CDP
   * level, so scripts, XHR/fetch, documents and any reCAPTCHA / anti-bot
   * requests are never intercepted — EXCEPT behind an authenticated proxy, where
   * CDP must pause every request to answer the auth challenge, so non-blocked
   * requests take a pass-through pause + continue (never modified, just briefly
   * paused). Add "Font"/"Stylesheet" with care: removing
   * stylesheets can break visibility-based waits, and fonts feed some anti-bot
   * fingerprints.
   */
  async blockResources({
    types = ["Image", "Media"],
    urls = [],
  }: { types?: string[]; urls?: string[] } = {}): Promise<void> {
    await this.network.block({ resourceTypes: types, patterns: urls });
  }

  // Shared human-like cursor for this tab; position persists across moves/clicks.
  get mouse(): HumanMouse {
    return getSharedMouse(this._cdp);
  }

  // Keyboard bound to the page; dispatches real keyDown/keyUp events.
  get keyboard(): Keyboard {
    return new Keyboard(this._cdp);
  }

  // Presses a single key at the page level (e.g. "Enter", "Tab", "Escape").
  async pressKey({ key }: { key: string }): Promise<void> {
    await this.keyboard.press(key);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

// Represents a native JS dialog (alert/confirm/prompt/beforeunload) surfaced
// through Page.javascriptDialogOpening. Call accept() or dismiss() exactly once.
export class Dialog {
  type: string;
  message: string;
  defaultPrompt: string;

  private _cdp: CDPClient;
  private _handled = false;

  constructor(cdp: CDPClient, params: Record<string, any>) {
    this._cdp = cdp;
    this.type = String(params.type ?? "alert");
    this.message = String(params.message ?? "");
    this.defaultPrompt = String(params.defaultPrompt ?? "");
  }

  async accept(promptText?: string): Promise<void> {
    if (this._handled) {
      return;
    }
    this._handled = true;
    await this._cdp.send("Page.handleJavaScriptDialog", {
      accept: true,
      ...(promptText !== undefined ? { promptText } : {}),
    });
  }

  async dismiss(): Promise<void> {
    if (this._handled) {
      return;
    }
    this._handled = true;
    await this._cdp.send("Page.handleJavaScriptDialog", { accept: false });
  }
}

function random_between(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

// Generates the main-world init script that overrides the WebGL UNMASKED
// vendor/renderer (params 37445/37446) on both WebGL1 and WebGL2 contexts. Uses
// an apply-trap Proxy so Function.prototype.toString stays native-looking.
function build_webgl_override_source(vendor: string, renderer: string): string {
  return `
    (() => {
      const VENDOR = ${JSON.stringify(vendor)};
      const RENDERER = ${JSON.stringify(renderer)};
      const UNMASKED_VENDOR = 0x9245;
      const UNMASKED_RENDERER = 0x9246;

      const patch = (proto) => {
        if (!proto || !proto.getParameter) return;
        const original = proto.getParameter;
        proto.getParameter = new Proxy(original, {
          apply(target, thisArg, args) {
            if (args[0] === UNMASKED_VENDOR) return VENDOR;
            if (args[0] === UNMASKED_RENDERER) return RENDERER;
            return Reflect.apply(target, thisArg, args);
          },
        });
      };

      if (typeof WebGLRenderingContext !== 'undefined') patch(WebGLRenderingContext.prototype);
      if (typeof WebGL2RenderingContext !== 'undefined') patch(WebGL2RenderingContext.prototype);
    })();
  `;
}

// Removes the "Headless" marker the --headless=new build injects into the UA, so
// a UA recovered via Browser.getVersion is indistinguishable from a headful one.
function strip_headless(user_agent: string): string {
  return user_agent.replace(/HeadlessChrome/g, "Chrome");
}

// A usable Turnstile token, or null for an empty / placeholder value — including
// the "XXXX.DUMMY.TOKEN.XXXX" that Cloudflare's test sitekeys mint on success.
function real_turnstile_token(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length <= 30 || trimmed.toUpperCase().includes("DUMMY")) {
    return null;
  }
  return trimmed;
}

function normalize_ref(ref: string): string {
  return ref.replace(/^\[?(ref=)?/, "").replace(/\]$/, "").trim();
}

// CDP puts the useful part ("Error: boom") in exception.description; `text`
// is only "Uncaught". Stack frames are dropped (they point into the eval).
export function js_exception_message(details: Record<string, any>): string {
  const exception = details?.exception ?? {};
  const description = typeof exception.description === "string" ? exception.description : "";
  const head = description.split("\n").filter((line: string) => !/^\s+at /.test(line)).join("\n").trim();
  if (head) {
    return head.slice(0, 2_000);
  }
  if (exception.value !== undefined) {
    return `Uncaught ${JSON.stringify(exception.value)}`.slice(0, 2_000);
  }
  return String(details?.text ?? "Unknown error");
}
