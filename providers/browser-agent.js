const { chromium } = require("playwright");
const { spawn } = require("child_process");
const { promises: fs } = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const {
    DEFAULT_CDP_URL,
    normalizeBrowserType,
    browserPathFromEnv,
    cdpUrlFromEnv,
} = require("./browser-env");
// 按浏览器类型返回候选可执行文件路径（与 electron/chrome-finder.js 保持一致语义，
// 但这里不依赖 Electron，供纯 Node / WebUI 运行时使用）。
function detectBrowserTypeFromPath(filePath) {
    const base = path.basename(String(filePath || "")).toLowerCase();
    if (base.indexOf("msedge") !== -1 || base === "microsoft edge") {
        return "edge";
    }
    return "chrome";
}
/**
Provider 被外部关闭（Agent 看门狗超时 / 用户停止）后的错误码。

此前 close() 只把 page/browser 置空，在途的等待循环把它解释成"页面意外关闭"，
于是走自愈重连甚至重发整条消息 —— 这正是真机里超时后又跑 8 分钟的原因。
现在 close() 同步置 closed 标志，所有长循环通过 assertUsable() 立即抛出本错误码，
上层（step.js）看到 status 已不是 running 就收敛，不再自愈、不再重发。
*/
const PROVIDER_CLOSED_CODE = "PROVIDER_CLOSED";

function getBrowserCandidates(browserType) {
    const type = normalizeBrowserType(browserType);
    if (type === "edge") {
        if (process.platform === "win32") {
            const programFiles = process.env.ProgramFiles || "C:\Program Files";
            const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\Program Files (x86)";
            const localAppData = process.env.LOCALAPPDATA || "";
            return [
                path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
                path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
                path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
                path.join(programFiles, "Microsoft", "Edge Beta", "Application", "msedge.exe"),
                path.join(programFiles, "Microsoft", "Edge Dev", "Application", "msedge.exe"),
            ];
        }
        if (process.platform === "darwin") {
            return [
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
                "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
            ];
        }
        return [
            "/usr/bin/microsoft-edge",
            "/usr/bin/microsoft-edge-stable",
            "/usr/bin/microsoft-edge-beta",
            "/usr/bin/microsoft-edge-dev",
            "/opt/microsoft/msedge/msedge",
        ];
    }
    if (process.platform === "win32") {
        const programFiles = process.env.ProgramFiles || "C:\Program Files";
        const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\Program Files (x86)";
        const localAppData = process.env.LOCALAPPDATA || "";
        return [
            path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
            path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
            path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
            path.join(programFiles, "Google", "Chrome Beta", "Application", "chrome.exe"),
            path.join(programFiles, "Google", "Chrome SxS", "Application", "chrome.exe"),
        ];
    }
    if (process.platform === "darwin") {
        return [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ];
    }
    return [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
    ];
}
/**
规范化 CDP 地址：去掉尾部的斜杠。

Playwright 的 `connectOverCDP` 会把 `/json/version` 拼到传入的地址后面，
地址若以 `/` 结尾就变成了 `/json/version/`，Chromium 的 DevTools 端点对
这个尾斜杠直接 404（真机日志：`Unexpected status 404 when connecting to
http://127.0.0.1:9223/json/version/`）。配置里多一个斜杠不该让整轮任务失败。
*/
function normalizeCdpUrl(url) {
    const text = String(url || "").trim();

    if (!text) {
        return text;
    }

    return text.replace(/\/+$/, "");
}

class BrowserAgent {
    constructor(options = {}) {
        this.cdpUrl = normalizeCdpUrl(options.cdpUrl || cdpUrlFromEnv() || DEFAULT_CDP_URL);
        this.context = null;
        this.page = null;
        this.browser = null;
        this.chromeProcess = null;
        this.autoStart = options.autoStart !== undefined ? options.autoStart : true;
        this.startTimeout = options.startTimeout || 30000;
        this.retryInterval = options.retryInterval || 1000;
        // 浏览器类型：chrome（默认）| edge
        this.browserType = normalizeBrowserType(
            options.browserType !== undefined
                ? options.browserType
                : process.env.BROWSER_TYPE || process.env.XML_AGENT_BROWSER_TYPE
        );
        this.chromePath = options.chromePath || browserPathFromEnv(this.browserType) || "";
        this.focusCdpPage =
            options.focusCdpPage !== undefined
                ? options.focusCdpPage
                : process.env.BROWSER_FOCUS_CDP_PAGE !== "false";
        // 是否在启动浏览器时显示浏览器窗口（有界面模式）。
        // 默认 true，用户可看到 Agent 正在使用的浏览器。
        this.headless =
            options.headless !== undefined
                ? options.headless === true
                : process.env.BROWSER_HEADLESS === "true";

        // ------------------------------------------------------------
        // 拟人化节流参数（默认值见 config/schema 的 browser.* 字段）
        // ------------------------------------------------------------
        // 随机源可注入：单测据此固定序列，生产环境用 Math.random。
        this.random = typeof options.random === "function" ? options.random : Math.random;
        this.humanize =
            options.humanize !== undefined
                ? options.humanize !== false
                : process.env.BROWSER_HUMANIZE !== "false";
        this.humanizeMaxChars = this.getCountOption(
            options.humanizeMaxChars,
            process.env.BROWSER_HUMANIZE_MAX_CHARS,
            800
        );
        this.typingDelayMin = this.getNumberOption(
            options.typingDelayMinMs,
            process.env.BROWSER_TYPING_DELAY_MIN_MS,
            15
        );
        this.typingDelayMax = this.getNumberOption(
            options.typingDelayMaxMs,
            process.env.BROWSER_TYPING_DELAY_MAX_MS,
            60
        );
        if (this.typingDelayMax < this.typingDelayMin) {
            this.typingDelayMax = this.typingDelayMin;
        }
        this.stableTimeJitter = this.getRatioOption(
            options.stableTimeJitter,
            process.env.BROWSER_STABLE_TIME_JITTER,
            0.35
        );
        this.responseTimeout = this.getNumberOption(
            options.responseTimeout,
            process.env.XML_AGENT_RESPONSE_TIMEOUT_MS,
            3 * 60 * 1000
        );
        this.responseStableTime = this.getNumberOption(
            options.responseStableTime,
            process.env.XML_AGENT_RESPONSE_STABLE_TIME_MS,
            4000
        );
        this.responsePollInterval = this.getNumberOption(
            options.responsePollInterval,
            process.env.XML_AGENT_RESPONSE_POLL_INTERVAL_MS,
            1000
        );
        this.responseInitialTimeout = this.getNumberOption(
            options.responseInitialTimeout,
            process.env.XML_AGENT_RESPONSE_INITIAL_TIMEOUT_MS,
            60 * 1000
        );
        // 新回复"已经出现但一直没有可读内容"的最长容忍时间。
        // 平台偶尔会残留一个空占位（例如 GLM 的"正在思考"），
        // 若不设这个上限，调用方会一直等到 responseTimeout（默认 3 分钟）。
        // 必须显著小于 responseTimeout，否则空占位会退化成等满总超时才报错。
        this.responseContentGrace = this.getNumberOption(
            options.responseContentGrace,
            process.env.XML_AGENT_RESPONSE_CONTENT_GRACE_MS,
            60 * 1000
        );
        // 两个内部守门窗口必须严格小于总超时，否则对应分支永远不可达：
        // - responseInitialTimeout >= responseTimeout：等首字的报错被总超时抢先；
        // - responseContentGrace >= responseTimeout：空占位的 EMPTY_RESPONSE 错误码丢失，
        //   agent/step.js 的限流冷却拿不到信号，会高速重试撞平台。
        // responseTimeoutMs 现在可在设置面板调到很小（最低 1s），这里统一收敛。
        const graceCeiling = Math.max(1, Math.floor(this.responseTimeout / 2));
        this.responseInitialTimeout = Math.min(this.responseInitialTimeout, graceCeiling);
        this.responseContentGrace = Math.min(this.responseContentGrace, graceCeiling);
        this.inputSelectors = options.inputSelectors || [];
        this.targetUrl =
            options.targetUrl !== undefined ? options.targetUrl : "https://chatgpt.com";
        this.conversationId = options.conversationId || null;
        this.currentConversationId = this.conversationId;
        this.reuseExistingPage =
            options.reuseExistingPage !== undefined ? options.reuseExistingPage : true;
        if (this.conversationId) {
            this.reuseExistingPage = false;
        }
        this.navigationTimeout = this.getNumberOption(
            options.navigationTimeout,
            process.env.XML_AGENT_NAVIGATION_TIMEOUT_MS,
            45000
        );
        this.inputTimeout = this.getNumberOption(
            options.inputTimeout,
            process.env.XML_AGENT_INPUT_TIMEOUT_MS,
            120000
        );
        this.diagnosticsEnabled =
            options.diagnosticsEnabled !== undefined ? options.diagnosticsEnabled : true;
        this.diagnosticsIntervalMs = this.getNumberOption(
            options.diagnosticsIntervalMs,
            process.env.XML_AGENT_DIAGNOSTICS_INTERVAL_MS,
            10000
        );
        this.continueOnNavigationTimeout =
            options.continueOnNavigationTimeout !== undefined
                ? options.continueOnNavigationTimeout
                : true;
        this._cachedInput = null;
        this._cachedInputTimestamp = 0;
        this._inputCacheTTL = 5000;
        this._recoveringPromise = null;
        // 浏览器 stderr 的环形缓冲。此前 stdio 全部 ignore，页面崩溃时
        // 没有任何线索，只能反复猜。保留尾部若干字符，自愈/失败时打出来。
        this._browserLogTail = "";
        this._browserExitInfo = null;
        // 生命周期：close() 同步置位，所有等待循环在每轮 polling 开头检查，
        // 让 Agent 的 stop/timeout 能在一个 poll 周期内收敛，而不是继续自愈重发。
        this._closed = false;
    }
    getNumberOption(optionValue, envValue, defaultValue) {
        const value = optionValue ?? envValue;
        if (value === undefined || value === null || value === "") {
            return defaultValue;
        }
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) {
            return defaultValue;
        }
        return number;
    }
    /**
     * 允许 0 的计数/长度选项：0 有明确语义（"关闭"），不能像 getNumberOption 那样回退默认值。
     */
    getCountOption(optionValue, envValue, defaultValue) {
        const value = optionValue ?? envValue;
        if (value === undefined || value === null || value === "") {
            return defaultValue;
        }
        const number = Number(value);
        if (!Number.isFinite(number) || number < 0) {
            return defaultValue;
        }
        return Math.floor(number);
    }
    /**
     * 比例选项（抖动幅度），归一化到 [0, 1]。
     */
    getRatioOption(optionValue, envValue, defaultValue) {
        const value = optionValue ?? envValue;
        if (value === undefined || value === null || value === "") {
            return defaultValue;
        }
        const number = Number(value);
        if (!Number.isFinite(number) || number < 0) {
            return defaultValue;
        }
        return Math.min(1, number);
    }
    /**
     * [min, max] 闭区间内的随机整数（min > max 时自动交换，避免配置写反就抛错）。
     */
    randomInRange(min, max) {
        const lower = Math.round(Math.min(min, max));
        const upper = Math.round(Math.max(min, max));
        if (upper <= lower) {
            return lower;
        }
        return lower + Math.floor(this.random() * (upper - lower + 1));
    }
    /**
     * 计算本次使用的稳定窗口：基础值 ± jitter，下限 500ms。
     * 抽成独立方法以便单测直接断言抖动范围。
     */
    randomStableTime(stableTime) {
        const base = Math.max(500, Number(stableTime) || 0);
        const jitterRatio = Math.min(0.9, Math.max(0, this.stableTimeJitter || 0));
        if (!jitterRatio) {
            return base;
        }
        const lower = base * (1 - jitterRatio);
        const upper = base * (1 + jitterRatio);
        return Math.max(500, Math.round(lower + this.random() * (upper - lower)));
    }
    get name() {
        return "BrowserAgent";
    }
    /**
当前浏览器类型的人类可读名称。
*/
    getBrowserLabel() {
        return this.browserType === "edge" ? "Edge" : "Chrome";
    }
    /**
自动探测浏览器可执行文件路径。
优先使用显式传入/环境变量中的路径；否则按平台常见安装路径查找。
*/
    resolveBrowserPath() {
        if (this.chromePath && this.chromePath.trim()) {
            return this.chromePath.trim();
        }
        const candidates = getBrowserCandidates(this.browserType);
        // 环境变量里的路径优先于平台默认安装位置
        const envPath = browserPathFromEnv(this.browserType);
        if (envPath) candidates.unshift(envPath);
        const fsSync = require("fs");
        for (const candidate of candidates) {
            try {
                if (candidate && fsSync.statSync(candidate).isFile()) {
                    return candidate;
                }
            } catch (error) {
                continue;
            }
        }
        return "";
    }
    matchPage(page) {
        throw new Error("matchPage() must be implemented");
    }
    getConversationIdFromUrl(url) {
        return null;
    }
    buildTargetUrl() {
        return this.targetUrl;
    }
    async checkCdpServer(cdpUrl) {
        try {
            const url = new URL(cdpUrl);
            const host = url.hostname || "127.0.0.1";
            const port = parseInt(url.port) || 9222;
            const healthUrl = "http://" + host + ":" + port + "/json/version";
            return new Promise((resolve) => {
                const request = http.get(healthUrl, { timeout: 3000 }, (response) => {
                    response.resume();
                    resolve(response.statusCode === 200);
                });
                request.on("timeout", () => {
                    request.destroy();
                    resolve(false);
                });
                request.on("error", () => {
                    resolve(false);
                });
            });
        } catch (error) {
            return false;
        }
    }
    /**
构造启动参数。Chrome 与 Edge 均基于 Chromium。
注意：不要加 --no-startup-window，否则浏览器只在后台运行、不显示任何窗口，
用户会以为浏览器没有启动。默认使用有界面模式（headless=false）启动，
让用户可以看到 Agent 正在操作的浏览器窗口。
*/
    buildLaunchArgs(port, userDataDir) {
        const args = [
            "--remote-debugging-port=" + port,
            "--user-data-dir=" + userDataDir,
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-default-apps",
            "--disable-extensions",
            "--disable-component-update",
            "--disable-client-side-phishing-detection",
            "--disable-crash-reporter",
            "--disable-breakpad",
            // Gemini 这类重度 Angular 页面会撑爆 Chromium 默认的 /dev/shm（通常仅 64MB），
            // 表现就是渲染进程崩溃、页面在等待回复期间突然 isClosed()。
            // 让它改用磁盘共享内存，代价是略慢，换来页面不再随机消失。
            "--disable-dev-shm-usage",
            // 显式带一个空白页，确保有可见窗口
            "about:blank",
        ];
        if (this.browserType === "edge") {
            args.push("--disable-features=msEdgeSidebarV2,msEdgeIdentityFeatures,EdgeCollections");
            args.push("--disable-edge-shopping");
        }
        if (this.headless) {
            // 仅在用户明确要求无界面模式时才添加
            args.push("--headless=new");
            args.push("--disable-gpu");
        }
        // 有些平台（如 Gemini）按出口 IP 判定地区可用性。自定义 profile 的
        // Chromium 不一定读系统代理，导致开 VPN 后浏览器仍在直连。显式指定
        // 代理可解；不设置环境变量时行为完全不变。
        // 例：BROWSER_PROXY=http://127.0.0.1:7897
        const proxy = process.env.BROWSER_PROXY || process.env.XML_AGENT_BROWSER_PROXY || "";
        if (proxy.trim()) {
            args.push("--proxy-server=" + proxy.trim());
            // 本地 CDP 与回环地址不走代理，避免代理异常时页面连不上本地服务。
            args.push("--proxy-bypass-list=127.0.0.1;localhost;<local>");
        }
        return args;
    }
    async startChromeCdpServer() {
        const browserPath = this.resolveBrowserPath();
        const label = this.getBrowserLabel();
        if (!browserPath) {
            throw new Error(
                "Could not find " +
                    label +
                    " executable. Please install " +
                    label +
                    " or set " +
                    (this.browserType === "edge" ? "BROWSER_EDGE_PATH" : "CHROME_PATH") +
                    " environment variable or browser path in config."
            );
        }
        const url = new URL(this.cdpUrl);
        const port = parseInt(url.port) || 9222;
        const profilePrefix =
            this.browserType === "edge" ? "edge-agent-profile-" : "chrome-agent-profile-";
        const userDataDir = path.join(os.tmpdir(), profilePrefix + port);
        console.log(
            "[" +
                this.name +
                "] Starting " +
                label +
                " with remote debugging on port " +
                port +
                "..."
        );
        console.log("[" + this.name + "] " + label + " path: " + browserPath);
        const args = this.buildLaunchArgs(port, userDataDir);
        this.chromeProcess = spawn(browserPath, args, {
            // 捕获 stderr：页面/渲染进程崩溃时 Chromium 会在这里留下原因。
            // 此前全 ignore，Gemini 反复崩溃却查不到任何线索。
            stdio: ["ignore", "ignore", "pipe"],
            detached: true,
            // 有界面模式必须让窗口可见；windowsHide 会隐藏控制台/窗口句柄，
            // 这里设为 headless 时才隐藏。
            windowsHide: this.headless === true,
        });
        if (!this.chromeProcess) {
            throw new Error("Failed to spawn " + label + " process");
        }
        this._browserLogTail = "";
        this._browserExitInfo = null;
        this.chromeProcess.stderr &&
            this.chromeProcess.stderr.on("data", (chunk) => {
                const text = String(chunk);
                this._browserLogTail = (this._browserLogTail + text).slice(-4000);
            });
        this.chromeProcess.on("error", (error) => {
            this._browserExitInfo = { code: null, signal: null, error: error.message };
        });
        this.chromeProcess.on("exit", (code, signal) => {
            this._browserExitInfo = { code, signal, error: null };
            console.warn(
                "[" +
                    this.name +
                    "] " +
                    label +
                    " process exited (code=" +
                    code +
                    ", signal=" +
                    signal +
                    ") tail: " +
                    (this._browserLogTail || "(empty)")
            );
        });
        this.chromeProcess.unref();
        console.log(
            "[" + this.name + "] " + label + " process started with PID: " + this.chromeProcess.pid
        );
        const startTime = Date.now();
        while (Date.now() - startTime < this.startTimeout) {
            const isReady = await this.checkCdpServer(this.cdpUrl);
            if (isReady) {
                console.log("[" + this.name + "] CDP server is ready at " + this.cdpUrl);
                return true;
            }
            await this.sleep(this.retryInterval);
        }
        throw new Error(label + " CDP server did not start within " + this.startTimeout + "ms");
    }
    /**
    给页面挂上崩溃/关闭监听，记录原因。Gemini 的 Angular 页面会在等待回复时
    突然 isClosed()，此前完全没有线索。crash 通常意味着渲染进程 OOM（已通过
    --disable-dev-shm-usage 缓解），close 则可能是站点或被外部进程关掉。
    */
    attachPageDiagnostics(page) {
        if (!page || typeof page.on !== "function") {
            return;
        }
        page.on("crash", () => {
            console.warn(
                "[" + this.name + "] PAGE CRASHED: " + this.getBrowserDiagnostics()
            );
        });
        page.on("close", () => {
            console.warn(
                "[" + this.name + "] PAGE CLOSED: " + this.getBrowserDiagnostics()
            );
        });
    }

    /** 汇总浏览器 stderr 尾部与进程退出信息，供崩溃/自愈日志使用。 */
    getBrowserDiagnostics() {
        const exit = this._browserExitInfo
            ? "exit(code=" +
              this._browserExitInfo.code +
              ", signal=" +
              this._browserExitInfo.signal +
              ", error=" +
              (this._browserExitInfo.error || "none") +
              ")"
            : "exit(still running)";
        return exit + "; stderr tail: " + (this._browserLogTail || "(empty)");
    }

    async openNewPageForTarget() {
        const url = this.buildTargetUrl();
        console.log("[" + this.name + "] Creating new page for target: " + url);
        this.page = await this.context.newPage();
        this.attachPageDiagnostics(this.page);
        if (url) {
            try {
                await this.page.goto(url, {
                    waitUntil: "domcontentloaded",
                    timeout: this.navigationTimeout,
                });
            } catch (error) {
                const msg =
                    "[" +
                    this.name +
                    "] Navigation to " +
                    url +
                    " timed out after " +
                    this.navigationTimeout +
                    "ms, continuing...";
                if (this.continueOnNavigationTimeout) {
                    console.warn(msg);
                } else {
                    throw new Error(msg);
                }
            }
        }
        return this.page;
    }
    getPageConversationId(page) {
        if (!page) {
            return null;
        }
        try {
            return this.getConversationIdFromUrl(page.url());
        } catch (error) {
            return null;
        }
    }
    async ensurePage() {
        if (!this.browser) {
            throw new Error("Browser not connected");
        }
        const contexts = this.browser.contexts();
        if (!contexts || contexts.length === 0) {
            console.log("[" + this.name + "] No context found, creating new context...");
            this.context = await this.browser.newContext();
        } else {
            this.context = contexts[0];
        }
        const pages = this.context.pages();
        if (this.conversationId) {
            for (const page of pages) {
                const pageCid = this.getPageConversationId(page);
                if (pageCid && pageCid === this.conversationId) {
                    console.log(
                        "[" +
                            this.name +
                            "] Found existing page for conversation " +
                            this.conversationId
                    );
                    this.page = page;
                    break;
                }
            }
            if (!this.page) {
                console.log(
                    "[" +
                        this.name +
                        "] No page found for conversation " +
                        this.conversationId +
                        ", creating new one"
                );
                await this.openNewPageForTarget();
            }
        } else if (!this.reuseExistingPage) {
            console.log("[" + this.name + "] Creating an isolated page for this session...");
            await this.openNewPageForTarget();
        } else if (!pages || pages.length === 0) {
            console.log("[" + this.name + "] No page found, creating new page...");
            await this.openNewPageForTarget();
        } else {
            this.page = null;
            for (const page of pages) {
                try {
                    if (await this.matchPage(page)) {
                        this.page = page;
                        break;
                    }
                } catch (error) {
                    console.warn("[" + this.name + "] Failed to inspect page: " + error.message);
                }
            }
            if (!this.page) {
                const availableUrls = pages.map((page) => {
                    try {
                        return page.url();
                    } catch (error) {
                        return "unknown";
                    }
                });
                console.log(
                    "[" +
                        this.name +
                        "] No matching page found for " +
                        this.targetUrl +
                        ", creating a new page. Available pages: " +
                        availableUrls.join(", ")
                );
                await this.openNewPageForTarget();
            }
        }
        if (!this.page) {
            throw new Error("Failed to get or create a page");
        }
        if (this.focusCdpPage) {
            try {
                await this.page.bringToFront();
            } catch (error) {
                console.warn("[" + this.name + "] Could not bring page to front: " + error.message);
            }
        } else {
            console.log("[" + this.name + "] focusCdpPage disabled, skipping bringToFront");
        }
        this._cachedInput = null;
        return this.page;
    }
    refreshConversationId() {
        if (!this.isPageAlive()) {
            return this.currentConversationId;
        }
        try {
            const url = this.page.url();
            const cid = this.getConversationIdFromUrl(url);
            if (cid) {
                this.currentConversationId = cid;
            }
            return this.currentConversationId;
        } catch (error) {
            return this.currentConversationId;
        }
    }
    /**
     * 只断开旧的 CDP 连接，不动 chromeProcess —— 自愈时浏览器进程本身可能还活着，
     * 不能像 close() 那样把进程引用一起清掉。close() 失败不影响后续重连。
     */
    async closeStaleBrowserConnection() {
        if (!this.browser) {
            return;
        }
        const stale = this.browser;
        this.browser = null;
        try {
            await stale.close();
        } catch (error) {
            console.warn(
                "[" + this.name + "] Error closing stale browser connection: " + error.message
            );
        }
    }

    async ensurePageAlive() {
        // 已被 Agent 关闭/停止：绝不再自愈重连，否则超时后浏览器会被救回来继续发消息。
        if (this._closed) {
            return false;
        }
        if (this.isPageAlive()) {
            return true;
        }
        if (this._recoveringPromise) {
            return this._recoveringPromise;
        }
        const self = this;
        this._recoveringPromise = (async function () {
            console.log(
                "[" +
                    self.name +
                    "] Page is not alive, attempting to recover... " +
                    self.getBrowserDiagnostics()
            );
            self.page = null;
            self.context = null;
            self._cachedInput = null;
            try {
                if (self.currentConversationId) {
                    self.conversationId = self.currentConversationId;
                    self.reuseExistingPage = false;
                }
                const isRunning = await self.checkCdpServer(self.cdpUrl);
                if (!isRunning) {
                    if (self.autoStart) {
                        await self.startChromeCdpServer();
                    } else {
                        console.warn(
                            "[" + self.name + "] CDP server not running and autoStart disabled"
                        );
                        return false;
                    }
                }
                // 页面已关闭时旧连接只是空壳，先断开再重连，避免每次自愈都遗留一个
                // 未关闭的 CDP WebSocket 与事件监听器。
                await self.closeStaleBrowserConnection();
                self.browser = await self.connectCdp();
                // 重连过程中若 Agent 已关闭，立刻收摊，不再 ensurePage/waitForInput，
                // 否则会沿着 120s 的 waitForInput 把超时尾巴拖长。
                self.assertUsable("recover-after-connect");
                await self.ensurePage();
                self.assertUsable("recover-after-page");
                await self.waitForInput();
                const cid = self.refreshConversationId();
                if (cid && !self.conversationId) {
                    self.conversationId = cid;
                }
                const url = self.page ? self.page.url() : "(none)";
                console.log("[" + self.name + "] Page recovered: " + url);
                return self.isPageAlive();
            } catch (error) {
                console.error("[" + self.name + "] Failed to recover page: " + error.message);
                self.page = null;
                self.context = null;
                self.browser = null;
                return false;
            }
        })();
        try {
            return await this._recoveringPromise;
        } finally {
            this._recoveringPromise = null;
        }
    }
    /**
    连接 CDP，失败时小退避重试。

    浏览器刚被拉起、或正在重启的那一两秒里 `/json/version` 会短暂不可用，
    单次失败就放弃会把 README 里承诺的"页面自愈"变成"直接判死"（真机实测过）。
    */
    async connectCdp(attempts = 3) {
        let lastError = null;

        for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
                return await chromium.connectOverCDP(this.cdpUrl);
            } catch (error) {
                lastError = error;

                if (attempt < attempts - 1) {
                    console.warn(
                        "[" +
                            this.name +
                            "] connectOverCDP failed (" +
                            error.message +
                            "), retry " +
                            (attempt + 1) +
                            "/" +
                            (attempts - 1)
                    );
                    await this.sleep(this.retryInterval);
                }
            }
        }

        throw lastError;
    }
    async start() {
        try {
            const isRunning = await this.checkCdpServer(this.cdpUrl);
            if (isRunning) {
                console.log("[" + this.name + "] CDP server already running at " + this.cdpUrl);
            } else if (this.autoStart) {
                console.log("[" + this.name + "] CDP server not running, attempting to start...");
                await this.startChromeCdpServer();
            } else {
                throw new Error(
                    "CDP server not running at " + this.cdpUrl + " and autoStart is disabled"
                );
            }
            await this.closeStaleBrowserConnection();
            this.browser = await this.connectCdp();
            console.log(
                "[" + this.name + "] Connected to CDP server (" + this.getBrowserLabel() + ")"
            );
            await this.ensurePage();
            const pageUrl = this.isPageAlive() ? this.page.url() : "(none)";
            console.log("[" + this.name + "] Page URL: " + pageUrl);
            await this.waitForInput();
            const cid = this.refreshConversationId();
            if (cid && !this.conversationId) {
                this.conversationId = cid;
            }
            console.log("[" + this.name + "] Connected successfully");
        } catch (error) {
            this.page = null;
            this.context = null;
            this.browser = null;
            throw new Error("[" + this.name + "] Failed to start browser agent: " + error.message);
        }
    }
    /**
    是否被外部关闭。等待循环用它做快速收敛判据：
    一旦 close() 被调用，即使浏览器进程还活着、CDP 还可连，也不再自愈。
    */
    isClosed() {
        return this._closed === true;
    }

    /** 在长循环每轮开头调用：关闭后立刻抛带 code 的错误，避免空转/自愈/重发。 */
    assertUsable(where) {
        if (this._closed) {
            const error = new Error(
                "[" + this.name + "] provider was closed (" + (where || "loop") + ")"
            );
            error.code = PROVIDER_CLOSED_CODE;
            throw error;
        }
    }

    isPageAlive() {
        return !this._closed && !!this.page && !this.page.isClosed();
    }
    async getInput(useCache = true) {
        if (!this.isPageAlive()) {
            throw new Error("[" + this.name + "] page is not available");
        }
        if (useCache && this._cachedInput) {
            try {
                const isVisible = await this._cachedInput.isVisible().catch(() => false);
                const isEnabled = !(await this._cachedInput.isDisabled().catch(() => false));
                if (isVisible && isEnabled) {
                    return this._cachedInput;
                }
            } catch (error) {
                // 缓存失效，继续查找
            }
            this._cachedInput = null;
        }
        for (const selector of this.inputSelectors) {
            try {
                const locator = this.page.locator(selector).first();
                if (!(await locator.count())) continue;
                if (!(await locator.isVisible())) continue;
                if (await locator.isDisabled()) continue;
                console.log("[" + this.name + "] Found input using selector: " + selector);
                this._cachedInput = locator;
                this._cachedInputTimestamp = Date.now();
                return locator;
            } catch (error) {
                continue;
            }
        }
        return null;
    }
    /**
     * 输入框找不到时用的现场快照。
     * 这里每个字段都单独 try：页面在半切换状态时，一部分 API 会抛而另一部分还能用，
     * 整段包一个 try 会让"到底哪一项查不到"完全看不出来。
     * 抛错统一收进 errors，打印时一并输出——诊断信息本身不该再静默失败。
     */
    async collectDiagnostics() {
        const info = {
            url: "(unknown)",
            title: "(unknown)",
            contentEditables: 0,
            textareas: 0,
            roleTextboxes: 0,
            buttons: 0,
            errors: [],
        };
        if (!this.isPageAlive()) {
            return info;
        }
        const probe = async (label, read) => {
            try {
                return await read();
            } catch (error) {
                info.errors.push(label + ": " + error.message);
                return undefined;
            }
        };
        const url = await probe("url", () => this.page.url());
        if (url !== undefined) info.url = url;
        const title = await probe("title", () => this.page.title());
        if (title !== undefined) info.title = title;
        const contentEditables = await probe("contenteditable", () =>
            this.page.locator('[contenteditable="true"]').count()
        );
        if (contentEditables !== undefined) info.contentEditables = contentEditables;
        const textareas = await probe("textarea", () => this.page.locator("textarea").count());
        if (textareas !== undefined) info.textareas = textareas;
        const roleTextboxes = await probe("role=textbox", () =>
            this.page.locator("[role='textbox']").count()
        );
        if (roleTextboxes !== undefined) info.roleTextboxes = roleTextboxes;
        const buttons = await probe("button", () => this.page.locator("button").count());
        if (buttons !== undefined) info.buttons = buttons;
        return info;
    }
    async waitForInput(timeout) {
        const effectiveTimeout = timeout || this.inputTimeout;
        const start = Date.now();
        let lastDiagnosticsAt = 0;
        // 轮询期间抛错是正常的（页面正在切换），但一直找不到时必须能说清最后一次是什么错
        let lastError = null;
        while (Date.now() - start < effectiveTimeout) {
            this.assertUsable("waitForInput");
            if (!this.isPageAlive()) {
                throw new Error("[" + this.name + "] page was closed while waiting for input");
            }
            try {
                const input = await this.getInput();
                if (input) {
                    return input;
                }
            } catch (error) {
                lastError = error;
            }
            const now = Date.now();
            if (this.diagnosticsEnabled && now - lastDiagnosticsAt >= this.diagnosticsIntervalMs) {
                lastDiagnosticsAt = now;
                try {
                    const diag = await this.collectDiagnostics();
                    console.log(
                        "[" +
                            this.name +
                            "] Waiting for input " +
                            Math.round((now - start) / 1000) +
                            "s" +
                            " | url=" +
                            diag.url +
                            " | title=" +
                            diag.title +
                            " | contenteditable=" +
                            diag.contentEditables +
                            " | textarea=" +
                            diag.textareas +
                            " | role=textbox=" +
                            diag.roleTextboxes +
                            " | buttons=" +
                            diag.buttons +
                            (diag.errors.length ? " | probe errors=" + diag.errors.join("; ") : "")
                    );
                } catch (error) {
                    // 连诊断都跑不动时只提示一次，不做重试——诊断失败不该掩盖主流程的错误
                    console.warn("[" + this.name + "] diagnostics failed: " + error.message);
                }
            }
            await this.sleep(500);
        }
        throw new Error(
            "[" +
                this.name +
                "] input not found within " +
                effectiveTimeout +
                "ms" +
                (lastError ? " (last error: " + lastError.message + ")" : "")
        );
    }
    async getInputValue(input) {
        if (!input) return "";
        try {
            const tagName = await input.evaluate(function (element) {
                return element.tagName.toLowerCase();
            });
            if (tagName === "input" || tagName === "textarea") {
                return await input.inputValue();
            }
            return await input.innerText();
        } catch (error) {
            try {
                return await input.textContent();
            } catch (error2) {
                return "";
            }
        }
    }
    /**
    通用的图片上传：点击上传按钮，在弹出的文件选择器中设置文件。
    - imagePaths: 本地图片绝对路径数组
    - buttonSelectors: 上传按钮候选选择器（按顺序尝试）
    返回 { ok, count, reason }
    */
    async uploadImages(imagePaths, buttonSelectors) {
        const paths = Array.isArray(imagePaths) ? imagePaths.filter(Boolean) : [];
        if (!paths.length) {
            return { ok: true, count: 0 };
        }
        if (!this.isPageAlive()) {
            return { ok: false, count: 0, reason: "page is not available" };
        }
        const selectors = Array.isArray(buttonSelectors) ? buttonSelectors : [];
        let button = null;
        for (const selector of selectors) {
            try {
                const locator = this.page.locator(selector);
                const count = await locator.count();
                for (let index = 0; index < count; index += 1) {
                    const candidate = locator.nth(index);
                    if (!(await candidate.isVisible().catch(() => false))) {
                        continue;
                    }
                    button = candidate;
                    break;
                }
            } catch (error) {
                // 继续尝试下一个选择器
            }
            if (button) {
                break;
            }
        }
        if (!button) {
            return { ok: false, count: 0, reason: "upload button not found" };
        }
        try {
            const [chooser] = await Promise.all([
                this.page.waitForEvent("filechooser", { timeout: 10000 }),
                button.click({ timeout: 5000 }),
            ]);
            await chooser.setFiles(paths);
            await this.sleep(this.humanize ? this.randomInRange(600, 1200) : 800);
            return { ok: true, count: paths.length };
        } catch (error) {
            // 主路径（filechooser）失败后尝试隐藏的 input[type=file]；
            // 兜底也失败时要把两边的原因都带出去，否则只剩主路径的错误，
            // 排查时看不出兜底到底试过没有。
            let fallbackError = null;
            try {
                const input = this.page.locator('input[type="file"]').last();
                if ((await input.count()) > 0) {
                    await input.setInputFiles(paths);
                    await this.sleep(this.humanize ? this.randomInRange(600, 1200) : 800);
                    return { ok: true, count: paths.length };
                }
            } catch (innerError) {
                fallbackError = innerError;
            }
            return {
                ok: false,
                count: 0,
                reason:
                    error.message +
                    (fallbackError
                        ? " (file input fallback failed: " + fallbackError.message + ")"
                        : ""),
            };
        }
    }

    /**
     * 拟人化输入：把整段文本拆成随机小片段逐段插入。
     *
     * 为什么不用 fill()：fill 会把上千字在 1 帧内写入，这是最典型的自动化指纹。
     * 逐段键入有两个必须处理的坑：
     * 1) 换行：contenteditable 里按 Enter 等于"发送"，所以换行只能走 Shift+Enter；
     * 2) 超长文本：首轮 prompt 有几 KB，逐字键入要几十分钟，超过 humanizeMaxChars 直接放弃。
     * 返回 false 表示"没走这条路"，调用方会回退到 fill() 链，功能不退化。
     */
    async typeMessageHumanized(input, message) {
        if (!this.humanize || !input || !message) {
            return false;
        }
        if (this.humanizeMaxChars <= 0 || String(message).length > this.humanizeMaxChars) {
            return false;
        }
        await input.focus({ timeout: 5000 });
        await this.sleep(this.randomInRange(120, 320));
        const parts = String(message).split("\n");
        for (let index = 0; index < parts.length; index += 1) {
            if (index > 0) {
                // 软换行：直接键入 \n 会被网页当成"按下 Enter 发送"
                await this.page.keyboard.press("Shift+Enter");
                await this.sleep(this.randomInRange(this.typingDelayMin, this.typingDelayMax));
            }
            const part = parts[index];
            let cursor = 0;
            while (cursor < part.length) {
                const size = this.randomInRange(1, 5);
                await this.page.keyboard.insertText(part.slice(cursor, cursor + size));
                cursor += size;
                await this.sleep(this.randomInRange(this.typingDelayMin, this.typingDelayMax));
            }
        }
        const actual = await this.getInputValue(input);
        const normalize = (value) =>
            String(value || "")
                .replace(/\s+/g, " ")
                .trim();
        if (normalize(actual) !== normalize(message)) {
            return false;
        }
        // 输入完到按下发送之间的"检查一下"停顿
        await this.sleep(this.randomInRange(150, 450));
        return true;
    }
    async insertMessage(message) {
        console.log("[" + this.name + "] Inserting message: " + JSON.stringify(message));
        if (!this.isPageAlive()) {
            throw new Error("[" + this.name + "] page is not available");
        }
        const input = await this.getInput(true);
        if (!input) {
            throw new Error("[" + this.name + "] input not found");
        }
        try {
            await input.focus({ timeout: 5000 });
            await this.sleep(200);
        } catch (focusError) {
            try {
                await input.click({ timeout: 5000 });
                await this.sleep(200);
            } catch (clickError) {
                await input.evaluate((el) => {
                    el.focus();
                    if (el.isContentEditable) {
                        const range = document.createRange();
                        const sel = window.getSelection();
                        if (el.childNodes.length > 0) {
                            range.setStartAfter(el.childNodes[el.childNodes.length - 1]);
                        } else {
                            range.setStart(el, 0);
                        }
                        range.collapse(false);
                        sel.removeAllRanges();
                        sel.addRange(range);
                    }
                });
                await this.sleep(200);
            }
        }
        let fillSuccess = false;
        // 先尝试逐段输入（真人打字节奏）；超长或校验不一致时回退到下面的 fill 链。
        try {
            if (await this.typeMessageHumanized(input, message)) {
                return true;
            }
        } catch (humanizeError) {
            console.warn("[" + this.name + "] Humanized typing failed: " + humanizeError.message);
        }
        try {
            await input.fill(message);
            await this.sleep(300);
            fillSuccess = true;
        } catch (fillError) {
            console.warn("[" + this.name + "] Fill failed: " + fillError.message);
            try {
                await input.evaluate((el, msg) => {
                    if (el.isContentEditable) {
                        el.innerHTML = "";
                        el.textContent = msg;
                    } else {
                        el.value = msg;
                    }
                    const event = new Event("input", { bubbles: true });
                    el.dispatchEvent(event);
                }, message);
                await this.sleep(300);
                fillSuccess = true;
            } catch (evaluateError) {
                console.warn("[" + this.name + "] Evaluate fill failed: " + evaluateError.message);
            }
        }
        const actualValue = await this.getInputValue(input);
        if (!actualValue || !actualValue.trim()) {
            try {
                await input.click({ timeout: 3000 });
                await this.sleep(200);
                await this.page.keyboard.type(message);
                await this.sleep(300);
                const finalValue = await this.getInputValue(input);
                if (finalValue && finalValue.trim()) {
                    fillSuccess = true;
                }
            } catch (e) {
                throw new Error("[" + this.name + "] failed to insert message: all methods failed");
            }
            if (!fillSuccess) {
                throw new Error(
                    "[" + this.name + "] failed to insert message: input value is empty after fill"
                );
            }
        }
        return true;
    }
    async waitForInputClear(timeout) {
        timeout = timeout || 10 * 1000;
        const start = Date.now();
        // 返回 false 时调用方只会得到"没清空"这个结论，最后一次错误必须留下痕迹
        let lastError = null;
        while (Date.now() - start < timeout) {
            this.assertUsable("waitForInputClear");
            if (!this.isPageAlive()) {
                throw new Error(
                    "[" + this.name + "] page was closed while waiting for input clear"
                );
            }
            try {
                const input = await this.getInput(true);
                if (!input) {
                    await this.sleep(300);
                    continue;
                }
                const value = await this.getInputValue(input);
                if (!value || !value.trim()) {
                    this._cachedInput = null;
                    return true;
                }
            } catch (error) {
                lastError = error;
            }
            await this.sleep(300);
        }
        if (lastError) {
            console.warn(
                "[" +
                    this.name +
                    "] input not cleared within " +
                    timeout +
                    "ms: " +
                    lastError.message
            );
        }
        return false;
    }
    async waitForStableResponse(getResponse, options) {
        options = options || {};
        const timeout = options.timeout || this.responseTimeout;
        const stableTime = options.stableTime || this.responseStableTime;
        const pollInterval = options.pollInterval || this.responsePollInterval;
        const initialTimeout = options.initialTimeout || this.responseInitialTimeout;
        // 稳定窗口加抖动：每次判定重新随机，避免"每步都精确 4s"这种机械节奏。
        const effectiveStableTime = this.randomStableTime(stableTime);
        const startTime = Date.now();
        let firstResponseTime = null;
        let lastResponse = "";
        let lastChangeTime = null;
        while (true) {
            this.assertUsable("waitForStableResponse");
            if (!this.isPageAlive()) {
                // BrowserChat 子类有统一的"自愈 + 重发"钩子；裸 BrowserAgent 只做暴露错误。
                if (typeof this.handlePageClosedWhileWaiting === "function") {
                    await this.handlePageClosedWhileWaiting("waitForStableResponse");
                } else {
                    throw new Error(
                        "[" + this.name + "] page was closed while waiting for response"
                    );
                }
            }
            const now = Date.now();
            if (now - startTime >= timeout) {
                throw new Error("[" + this.name + "] response timeout after " + timeout + "ms");
            }
            let response = "";
            try {
                response = await getResponse();
            } catch (error) {
                await this.sleep(pollInterval);
                continue;
            }
            response = typeof response === "string" ? response.trim() : "";
            if (!response) {
                if (now - startTime >= initialTimeout) {
                    throw new Error(
                        "[" +
                            this.name +
                            "] did not receive any response within " +
                            initialTimeout +
                            "ms"
                    );
                }
                await this.sleep(pollInterval);
                continue;
            }
            if (firstResponseTime === null) {
                firstResponseTime = now;
                lastResponse = response;
                lastChangeTime = now;
                await this.sleep(pollInterval);
                continue;
            }
            if (response !== lastResponse) {
                lastResponse = response;
                lastChangeTime = now;
                await this.sleep(pollInterval);
                continue;
            }
            const stableDuration = now - lastChangeTime;
            if (stableDuration >= effectiveStableTime) {
                return response;
            }
            await this.sleep(pollInterval);
        }
    }
    async sleep(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }
    async close() {
        // 必须同步置位：close() 内部 await browser.close() 期间，在途的等待循环
        // 就要已经能感知"被关闭"，否则会抢先走自愈重连。
        this._closed = true;
        if (this.browser) {
            try {
                // 这里连接的是外部 CDP 浏览器。close() 会清理 Playwright 创建的上下文并断开连接，
                // 但不会把通过 CDP 连接的外部浏览器进程作为本地 Playwright browser 关闭。
                await this.browser.close();
            } catch (error) {
                console.warn(
                    "[" + this.name + "] Error closing browser connection: " + error.message
                );
            }
        }
        if (this.chromeProcess && !this.chromeProcess.killed) {
            try {
                console.log(
                    "[" + this.name + "] Browser process remains running: " + this.chromeProcess.pid
                );
            } catch (error) {
                console.warn(
                    "[" + this.name + "] Error handling browser process: " + error.message
                );
            }
        }
        this.page = null;
        this.context = null;
        this.browser = null;
        this._cachedInput = null;
        this.chromeProcess = null;
    }
}
module.exports = {
    BrowserAgent,
    PROVIDER_CLOSED_CODE,
    normalizeCdpUrl,
    normalizeBrowserType,
    detectBrowserTypeFromPath,
    getBrowserCandidates,
};
