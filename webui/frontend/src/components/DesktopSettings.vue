<template>
    <div class="settings-mask" @click.self="$emit('close')">
        <section
            class="settings-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-title"
        >
            <header class="settings-header">
                <div class="settings-heading">
                    <div class="settings-icon">⚙</div>
                    <div>
                        <strong id="settings-title">
                            {{ isElectron ? t("titleDesktop") : t("titleBrowser") }}
                        </strong>
                        <span>{{ t("subtitle") }}</span>
                    </div>
                </div>
                <div class="settings-header-actions">
                    <div class="lang-switch" role="group" :aria-label="t('language')">
                        <button
                            type="button"
                            class="lang-option"
                            :class="{ active: lang === 'zh' }"
                            @click="setLang('zh')"
                        >
                            中文
                        </button>
                        <button
                            type="button"
                            class="lang-option"
                            :class="{ active: lang === 'en' }"
                            @click="setLang('en')"
                        >
                            EN
                        </button>
                    </div>
                    <button
                        class="icon-button"
                        type="button"
                        :aria-label="t('close')"
                        @click="$emit('close')"
                    >
                        ×
                    </button>
                </div>
            </header>
            <div v-if="loading" class="settings-loading">{{ t("loading") }}</div>
            <div v-else class="settings-layout">
                <!-- 左侧菜单栏 -->
                <nav class="settings-sidebar">
                    <button
                        v-for="item in menuItems"
                        :key="item.key"
                        type="button"
                        class="sidebar-item"
                        :class="{ active: activeTab === item.key }"
                        @click="activeTab = item.key"
                    >
                        <span class="sidebar-icon">{{ item.icon }}</span>
                        <span class="sidebar-label">{{ t(item.labelKey) }}</span>
                    </button>
                </nav>
                <!-- 右侧配置内容 -->
                <div class="settings-content">
                    <!-- 浏览器配置 -->
                    <div v-if="activeTab === 'browser'" class="tab-panel">
                        <div class="settings-field">
                            <label>{{ t("browser") }}</label>
                            <div
                                class="settings-segmented"
                                role="radiogroup"
                                :aria-label="t('browser')"
                            >
                                <button
                                    type="button"
                                    class="segmented-option"
                                    :class="{ active: browserType === 'chrome' }"
                                    role="radio"
                                    :aria-checked="browserType === 'chrome'"
                                    @click="selectBrowserType('chrome')"
                                >
                                    <span class="segmented-title">Google Chrome</span>
                                    <span class="segmented-sub">
                                        {{ chromeAvailable ? t("detected") : t("notFound") }}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    class="segmented-option"
                                    :class="{ active: browserType === 'edge' }"
                                    role="radio"
                                    :aria-checked="browserType === 'edge'"
                                    @click="selectBrowserType('edge')"
                                >
                                    <span class="segmented-title">Microsoft Edge</span>
                                    <span class="segmented-sub">
                                        {{ edgeAvailable ? t("detected") : t("notFound") }}
                                    </span>
                                </button>
                            </div>
                            <div class="settings-hint">{{ t("browserHint") }}</div>
                        </div>
                        <div class="settings-field">
                            <label>{{ browserLabel }} {{ t("executablePath") }}</label>
                            <div class="settings-row">
                                <input
                                    v-model="chromePath"
                                    type="text"
                                    :placeholder="t('pathPlaceholder') + ' ' + browserLabel"
                                />
                                <button
                                    v-if="isElectron"
                                    type="button"
                                    class="btn"
                                    @click="pickBrowser"
                                >
                                    {{ t("browse") }}
                                </button>
                            </div>
                            <div class="settings-hint">
                                <span v-if="chromePath">
                                    {{ t("usingCustomPath") }} <code>{{ chromePath }}</code>
                                </span>
                                <span v-else-if="detectedBrowser">
                                    {{ t("autoDetected") }} <code>{{ detectedBrowser }}</code>
                                </span>
                                <span v-else>{{ t("notFoundManually") }}</span>
                            </div>
                        </div>
                        <div class="settings-field">
                            <label>{{ browserLabel }} {{ t("cdpUrl") }}</label>
                            <input
                                v-model="currentCdpUrl"
                                type="text"
                                :placeholder="cdpPlaceholder"
                            />
                            <div class="settings-hint">{{ browserLabel }} {{ t("cdpHint") }}</div>
                        </div>
                        <div class="settings-field settings-field-inline">
                            <label>
                                <input v-model="autoStartChrome" type="checkbox" />
                                {{ t("autoStart") }}
                            </label>
                        </div>
                        <div class="settings-field settings-field-inline">
                            <label>
                                <input v-model="headless" type="checkbox" />
                                {{ t("headless") }}
                            </label>
                            <div class="settings-hint">{{ t("headlessHint") }}</div>
                        </div>
                        <div v-if="isElectron" class="settings-field settings-field-inline">
                            <label>
                                <input v-model="focusCdpPage" type="checkbox" />
                                {{ t("focusCdp") }}
                            </label>
                            <div class="settings-hint">{{ t("focusCdpHint") }}</div>
                        </div>
                        <!-- 代理服务：协议 + 地址 + 端口，供浏览器访问境外平台使用 -->
                        <div class="settings-field settings-field-inline">
                            <label>
                                <input v-model="proxyEnabled" type="checkbox" />
                                {{ t("proxyEnabled") }}
                            </label>
                            <div class="settings-hint">{{ t("proxyHint") }}</div>
                        </div>
                        <div v-if="proxyEnabled" class="settings-field proxy-fields">
                            <div class="proxy-row">
                                <div class="proxy-item">
                                    <label>{{ t("proxyProtocol") }}</label>
                                    <select v-model="proxyProtocol">
                                        <option
                                            v-for="p in proxyProtocols"
                                            :key="p"
                                            :value="p"
                                        >
                                            {{ p.toUpperCase() }}
                                        </option>
                                    </select>
                                </div>
                                <div class="proxy-item proxy-host">
                                    <label>{{ t("proxyHost") }}</label>
                                    <input
                                        v-model="proxyHost"
                                        type="text"
                                        :placeholder="t('proxyHostPlaceholder')"
                                    />
                                </div>
                                <div class="proxy-item proxy-port">
                                    <label>{{ t("proxyPort") }}</label>
                                    <input v-model.number="proxyPort" type="number" min="1" max="65535" />
                                </div>
                            </div>
                            <div class="settings-hint">{{ t("proxyPreview") }} <code>{{ proxyUrlPreview }}</code></div>
                        </div>
                        <div class="settings-status">
                            <div>
                                <strong>{{ t("selectedBrowser") }}</strong> {{ browserLabel }}
                            </div>
                            <div>
                                <strong>{{ t("cdpRunning") }}</strong>
                                {{ cdpRunning ? t("yes") : t("no") }}
                            </div>
                            <div>
                                <strong>{{ t("connectedBrowser") }}</strong>
                                {{ connectedBrowser || (cdpRunning ? t("unknown") : t("none")) }}
                                <span
                                    v-if="cdpRunning && typeMatches === false"
                                    class="settings-warn"
                                >
                                    {{ t("differentFromSelected") }}
                                </span>
                            </div>
                            <div>
                                <strong>{{ browserLabel }} {{ t("path") }}</strong>
                                {{ chromePath || detectedBrowser || t("auto") }}
                            </div>
                            <div v-if="settingsPath">
                                <strong>{{ t("settingsFile") }}</strong>
                                <code>{{ settingsPath }}</code>
                            </div>
                        </div>
                    </div>
                    <!-- Agent配置 -->
                    <div v-if="activeTab === 'agent'" class="tab-panel">
                        <h3 class="tab-section-title">{{ t("agentConfig") }}</h3>
                        <div class="settings-field">
                            <label>{{ t("actionProtocol") }}</label>
                            <div
                                class="settings-segmented"
                                role="radiogroup"
                                :aria-label="t('actionProtocol')"
                            >
                                <button
                                    type="button"
                                    class="segmented-option"
                                    :class="{ active: agentProtocol === 'xml' }"
                                    role="radio"
                                    :aria-checked="agentProtocol === 'xml'"
                                    @click="agentProtocol = 'xml'"
                                >
                                    <span class="segmented-title">XML</span>
                                    <span class="segmented-sub">{{ t("protocolXmlSub") }}</span>
                                </button>
                                <button
                                    type="button"
                                    class="segmented-option"
                                    :class="{ active: agentProtocol === 'json' }"
                                    role="radio"
                                    :aria-checked="agentProtocol === 'json'"
                                    @click="agentProtocol = 'json'"
                                >
                                    <span class="segmented-title">JSON</span>
                                    <span class="segmented-sub">{{ t("protocolJsonSub") }}</span>
                                </button>
                                <button
                                    type="button"
                                    class="segmented-option"
                                    :class="{ active: agentProtocol === 'wenyan' }"
                                    role="radio"
                                    :aria-checked="agentProtocol === 'wenyan'"
                                    @click="agentProtocol = 'wenyan'"
                                >
                                    <span class="segmented-title">{{ t("protocolWenyan") }}</span>
                                    <span class="segmented-sub">{{ t("protocolWenyanSub") }}</span>
                                </button>
                            </div>
                            <div class="settings-hint">{{ t("actionProtocolHint") }}</div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxSteps") }}</label>
                            <input v-model.number="agentMaxSteps" type="number" min="1" />
                            <div class="settings-hint">{{ t("maxStepsHint") }}</div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxProviderErrors") }}</label>
                            <input v-model.number="agentMaxProviderErrors" type="number" min="1" />
                            <div class="settings-hint">{{ t("maxProviderErrorsHint") }}</div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("responseTimeoutMs") }}</label>
                            <input
                                v-model.number="agentResponseTimeoutMs"
                                type="number"
                                min="1000"
                                step="1000"
                            />
                            <div class="settings-hint">
                                {{ (agentResponseTimeoutMs / 1000).toFixed(0) }}s -
                                {{ t("responseTimeoutMsHint") }}
                            </div>
                        </div>
                        <h3 class="tab-section-title">{{ t("runtimeConfig") }}</h3>
                        <div class="settings-field">
                            <label>{{ t("maxFileSize") }}</label>
                            <input v-model.number="runtimeMaxFileSize" type="number" min="1" />
                            <div class="settings-hint">
                                {{ formatBytes(runtimeMaxFileSize) }} - {{ t("maxFileSizeHint") }}
                            </div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxReadSize") }}</label>
                            <input v-model.number="runtimeMaxReadSize" type="number" min="1" />
                            <div class="settings-hint">
                                {{ formatBytes(runtimeMaxReadSize) }} - {{ t("maxReadSizeHint") }}
                            </div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxExecTimeout") }}</label>
                            <input
                                v-model.number="runtimeMaxExecTimeout"
                                type="number"
                                min="1000"
                                step="1000"
                            />
                            <div class="settings-hint">
                                {{ (runtimeMaxExecTimeout / 1000).toFixed(0) }}s -
                                {{ t("maxExecTimeoutHint") }}
                            </div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxExecOutputSize") }}</label>
                            <input
                                v-model.number="runtimeMaxExecOutputSize"
                                type="number"
                                min="1"
                            />
                            <div class="settings-hint">
                                {{ formatBytes(runtimeMaxExecOutputSize) }} -
                                {{ t("maxExecOutputSizeHint") }}
                            </div>
                        </div>
                        <h3 class="tab-section-title">{{ t("sessionConfig") }}</h3>
                        <div class="settings-field">
                            <label>{{ t("maxSessions") }}</label>
                            <input v-model.number="sessionMaxSessions" type="number" min="1" />
                            <div class="settings-hint">{{ t("maxSessionsHint") }}</div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("maxDiskBytes") }}</label>
                            <input v-model.number="sessionMaxDiskBytes" type="number" min="1" />
                            <div class="settings-hint">
                                {{ formatBytes(sessionMaxDiskBytes) }} - {{ t("maxDiskBytesHint") }}
                            </div>
                        </div>
                        <div class="settings-field">
                            <label>{{ t("warnThreshold") }}</label>
                            <input
                                v-model.number="sessionWarnThreshold"
                                type="number"
                                min="0.1"
                                max="1"
                                step="0.1"
                            />
                            <div class="settings-hint">
                                {{ (sessionWarnThreshold * 100).toFixed(0) }}% -
                                {{ t("warnThresholdHint") }}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
            <footer class="settings-footer">
                <button
                    v-if="activeTab === 'browser'"
                    type="button"
                    class="btn"
                    @click="refreshStatus"
                >
                    {{ t("refreshStatus") }}
                </button>
                <button
                    v-if="activeTab === 'browser'"
                    type="button"
                    class="btn"
                    :disabled="switching"
                    @click="switchBrowserNow"
                >
                    {{ switching ? t("switching") : t("switchNow") + " " + browserLabel }}
                </button>
                <button type="button" class="btn btn-primary" :disabled="saving" @click="save">
                    {{ saving ? t("saving") : t("save") }}
                </button>
            </footer>
            <div v-if="message" class="settings-message">{{ message }}</div>
        </section>
    </div>
</template>
<script setup>
    import { computed, onMounted, ref } from "vue";
    import {
        getBrowserSettings,
        saveBrowserSettings,
        detectBrowser,
        getBrowserStatus,
        switchBrowser as apiSwitchBrowser,
        getAgentConfig,
        saveAgentConfig,
    } from "../services/agent-api.js";
    const emit = defineEmits(["close", "saved"]);
    const desktop = typeof window !== "undefined" ? window.xmlAgentDesktop : null;
    const isElectron = !!(desktop && desktop.isElectron);
    const DEFAULT_CDP_URLS = {
        chrome: "http://127.0.0.1:9222",
        edge: "http://127.0.0.1:9223",
    };
    // ---------- 国际化（中英双语）----------
    const LANG_STORAGE_KEY = "xml-agent:settings-lang";
    const MESSAGES = {
        zh: {
            titleDesktop: "桌面设置",
            titleBrowser: "浏览器设置",
            subtitle: "配置浏览器和Agent参数",
            language: "语言",
            close: "关闭",
            loading: "加载中…",
            browser: "浏览器",
            detected: "已检测到",
            notFound: "未找到",
            browserHint:
                "Chrome 与 Edge 同为 Chromium 内核，暴露相同的 CDP 端点。Agent 将使用你在此选择的浏览器。",
            executablePath: "可执行文件路径",
            pathPlaceholder: "留空则自动探测",
            browse: "浏览",
            usingCustomPath: "使用自定义路径：",
            autoDetected: "自动检测到：",
            notFoundManually: "未自动找到，请手动填写路径。",
            cdpUrl: "CDP 地址",
            cdpHint: "DevTools 协议端点。每个浏览器使用独立端口，切换 Chrome 与 Edge 时不会冲突。",
            autoStart: "启动时自动以远程调试模式启动浏览器",
            headless: "以无界面（headless）模式运行浏览器",
            headlessHint:
                "不勾选可看到浏览器窗口。无界面模式适合无人值守运行，但登录第三方平台会更麻烦。",
            focusCdp: "将启动的 CDP 标签页切换到前台",
            focusCdpHint: "开启后 Agent 会把焦点切到它使用的标签页；取消则保持当前窗口焦点。",
            proxyEnabled: "启用代理服务",
            proxyHint: "部分平台（如 Gemini）按出口 IP 判定地区可用性，需要代理才能访问。留空地址即不启用。",
            proxyProtocol: "协议",
            proxyHost: "地址",
            proxyHostPlaceholder: "127.0.0.1 或域名",
            proxyPort: "端口",
            proxyPreview: "将使用代理：",
            selectedBrowser: "当前浏览器：",
            cdpRunning: "CDP 运行中：",
            connectedBrowser: "已连接浏览器：",
            differentFromSelected: "（与所选不一致）",
            path: "路径：",
            settingsFile: "设置文件：",
            refreshStatus: "刷新状态",
            switchNow: "立即切换到",
            switching: "切换中…",
            save: "保存",
            saving: "保存中…",
            yes: "是",
            no: "否",
            unknown: "未知",
            none: "无",
            auto: "自动",
            statusRefreshed: "状态已刷新。",
            savedNewSessions: "已保存。新会话将使用 {browser}。",
            savedSwitchHint:
                "已保存。当前运行的 CDP 浏览器仍为 {current}。要使用 {target}，请点击\u201c立即切换到 {target}\u201d。",
            selectedNeedSwitch:
                "已选择 {target}。请点击\u201c立即切换到 {target}\u201d以关闭当前浏览器并启动所选浏览器。",
            selected: "已选择 {browser}。",
            switchNotSupported: "当前构建不支持浏览器切换。",
            switched: "已切换。",
            menuBrowser: "浏览器配置",
            menuAgent: "Agent配置",
            agentConfig: "Agent 配置",
            runtimeConfig: "运行时配置",
            sessionConfig: "会话存储配置",
            actionProtocol: "动作协议",
            actionProtocolHint:
                "XML 为默认协议；JSON 为可选协议；文言是实验协议，token 更省但需模型遵循纯文言指令。切换后对新任务生效。",
            protocolXmlSub: "默认 · 提示词精简",
            protocolJsonSub: "可选 · Schema 校验",
            protocolWenyan: "文言（实验）",
            protocolWenyanSub: "实验 · 最省 token",
            maxSteps: "最大步骤数",
            maxStepsHint: "Agent 单次任务允许执行的最大步骤数",
            maxProviderErrors: "最大 Provider 错误次数",
            maxProviderErrorsHint: "连续失败多少次后停止重试",
            responseTimeoutMs: "回复会话超时时间",
            responseTimeoutMsHint: "等待模型单次回复的最长时间（毫秒），超时即停止等待并报错",
            maxFileSize: "最大文件大小",
            maxFileSizeHint: "单个文件读取的最大大小限制",
            maxReadSize: "最大读取大小",
            maxReadSizeHint: "单次读取操作的最大数据量",
            maxExecTimeout: "执行超时时间",
            maxExecTimeoutHint: "命令执行的最大等待时间（毫秒）",
            maxExecOutputSize: "执行输出大小限制",
            maxExecOutputSizeHint: "命令输出的最大捕获大小",
            maxSessions: "最大会话数",
            maxSessionsHint: "允许保存的最大会话数量",
            maxDiskBytes: "最大磁盘占用",
            maxDiskBytesHint: "会话存储目录允许占用的最大磁盘空间",
            warnThreshold: "告警阈值",
            warnThresholdHint: "达到该比例时提示用户清理（0-1）",
        },
        en: {
            titleDesktop: "Desktop Settings",
            titleBrowser: "Browser Settings",
            subtitle: "Configure browser and agent parameters",
            language: "Language",
            close: "Close",
            loading: "Loading...",
            browser: "Browser",
            detected: "detected",
            notFound: "not found",
            browserHint:
                "Both Chrome and Edge are Chromium-based and expose the same CDP endpoint. The agent will drive the browser you select here.",
            executablePath: "executable path",
            pathPlaceholder: "Leave empty to auto-detect",
            browse: "Browse",
            usingCustomPath: "Using custom path:",
            autoDetected: "Auto-detected:",
            notFoundManually: "Not found automatically. Please set the path manually.",
            cdpUrl: "CDP URL",
            cdpHint:
                "DevTools Protocol endpoint. Each browser uses its own port so switching between Chrome and Edge won't conflict.",
            autoStart: "Auto-start the browser with remote debugging on launch",
            headless: "Run the browser in headless mode (no visible window)",
            headlessHint:
                "Leave unchecked to see the browser window. Headless mode is useful for unattended runs but makes it harder to log in to providers.",
            focusCdp: "Bring the launched CDP tab to the foreground",
            focusCdpHint:
                "When enabled, the agent will switch focus to the provider tab it uses. Uncheck to keep the current window focus.",
            proxyEnabled: "Enable proxy server",
            proxyHint:
                "Some platforms (e.g. Gemini) gate access by exit IP and need a proxy. Leave host empty to disable.",
            proxyProtocol: "Protocol",
            proxyHost: "Host",
            proxyHostPlaceholder: "127.0.0.1 or a domain",
            proxyPort: "Port",
            proxyPreview: "Will use proxy:",
            selectedBrowser: "Selected browser:",
            cdpRunning: "CDP running:",
            connectedBrowser: "Connected browser:",
            differentFromSelected: "(different from selected)",
            path: "path:",
            settingsFile: "Settings file:",
            refreshStatus: "Refresh status",
            switchNow: "Switch to",
            switching: "Switching...",
            save: "Save",
            saving: "Saving...",
            yes: "yes",
            no: "no",
            unknown: "unknown",
            none: "none",
            auto: "auto",
            statusRefreshed: "Status refreshed.",
            savedNewSessions: "Saved. New sessions will use {browser}.",
            savedSwitchHint:
                'Saved. The running CDP browser is still {current}. To use {target}, click "Switch to {target} now".',
            selectedNeedSwitch:
                'Selected {target}. Click "Switch to {target} now" to close the current browser and start the selected one.',
            selected: "Selected {browser}.",
            switchNotSupported: "Browser switching is not supported in this build.",
            switched: "Switched.",
            menuBrowser: "Browser",
            menuAgent: "Agent",
            agentConfig: "Agent Configuration",
            runtimeConfig: "Runtime Configuration",
            sessionConfig: "Session Storage",
            actionProtocol: "Action Protocol",
            actionProtocolHint:
                "XML is the default; JSON is optional. Wenyan is experimental: it saves more tokens but requires the model to follow classical-Chinese instructions. Applies to new tasks.",
            protocolXmlSub: "Default · compact prompt",
            protocolJsonSub: "Optional · schema validated",
            protocolWenyan: "Wenyan (exp.)",
            protocolWenyanSub: "Experimental · fewest tokens",
            maxSteps: "Max Steps",
            maxStepsHint: "Maximum number of steps per agent task",
            maxProviderErrors: "Max Provider Errors",
            maxProviderErrorsHint: "Stop retrying after this many consecutive failures",
            responseTimeoutMs: "Response Timeout",
            responseTimeoutMsHint: "Max wait for a single model reply (ms); times out with an error",
            maxFileSize: "Max File Size",
            maxFileSizeHint: "Maximum size for reading a single file",
            maxReadSize: "Max Read Size",
            maxReadSizeHint: "Maximum data size per read operation",
            maxExecTimeout: "Execution Timeout",
            maxExecTimeoutHint: "Maximum wait time for command execution (ms)",
            maxExecOutputSize: "Max Exec Output Size",
            maxExecOutputSizeHint: "Maximum captured output size for commands",
            maxSessions: "Max Sessions",
            maxSessionsHint: "Maximum number of saved sessions",
            maxDiskBytes: "Max Disk Usage",
            maxDiskBytesHint: "Maximum disk space for session storage",
            warnThreshold: "Warning Threshold",
            warnThresholdHint: "Alert user when usage reaches this ratio (0-1)",
        },
    };
    function detectInitialLang() {
        try {
            const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
            if (saved === "zh" || saved === "en") {
                return saved;
            }
        } catch (error) {
            // ignore
        }
        const nav = typeof navigator !== "undefined" ? String(navigator.language || "") : "";
        return nav.toLowerCase().indexOf("zh") === 0 ? "zh" : "en";
    }
    const lang = ref(detectInitialLang());
    function setLang(next) {
        if (next !== "zh" && next !== "en") {
            return;
        }
        lang.value = next;
        try {
            window.localStorage.setItem(LANG_STORAGE_KEY, next);
        } catch (error) {
            // ignore
        }
    }
    function format(template, params) {
        const data = params || {};
        return String(template).replace(/{(\w+)}/g, (match, key) => {
            return Object.prototype.hasOwnProperty.call(data, key) ? String(data[key]) : match;
        });
    }
    function t(key, params) {
        const table = MESSAGES[lang.value] || MESSAGES.en;
        const text = table[key] !== undefined ? table[key] : MESSAGES.en[key];
        if (text === undefined) {
            return key;
        }
        return params ? format(text, params) : text;
    }
    // ---------- 菜单配置 ----------
    const menuItems = [
        { key: "browser", icon: "\uD83C\uDF10", labelKey: "menuBrowser" },
        { key: "agent", icon: "\uD83E\uDD16", labelKey: "menuAgent" },
    ];
    const activeTab = ref("browser");
    // ---------- 状态 ----------
    const loading = ref(true);
    const saving = ref(false);
    const switching = ref(false);
    const browserType = ref("chrome");
    const chromePath = ref("");
    const cdpUrls = ref({
        chrome: DEFAULT_CDP_URLS.chrome,
        edge: DEFAULT_CDP_URLS.edge,
    });
    const autoStartChrome = ref(true);
    const headless = ref(false);
    const focusCdpPage = ref(true);
    // 代理服务配置
    const proxyProtocols = ["http", "https", "socks5"];
    const proxyEnabled = ref(false);
    const proxyProtocol = ref("http");
    const proxyHost = ref("");
    const proxyPort = ref(7890);
    const detectedBrowser = ref("");
    const chromeAvailable = ref(false);
    const edgeAvailable = ref(false);
    const cdpRunning = ref(false);
    const connectedBrowser = ref("");
    const typeMatches = ref(null);
    const settingsPath = ref("");
    const message = ref("");
    // Agent配置状态
    const agentProtocol = ref("xml");
    const agentMaxSteps = ref(100);
    const agentMaxProviderErrors = ref(3);
    const agentResponseTimeoutMs = ref(3 * 60 * 1000);
    const runtimeMaxFileSize = ref(5 * 1024 * 1024);
    const runtimeMaxReadSize = ref(2 * 1024 * 1024);
    const runtimeMaxExecTimeout = ref(300000);
    const runtimeMaxExecOutputSize = ref(1024 * 1024);
    const sessionMaxSessions = ref(100);
    const sessionMaxDiskBytes = ref(200 * 1024 * 1024);
    const sessionWarnThreshold = ref(0.8);
    const browserLabel = computed(() => (browserType.value === "edge" ? "Edge" : "Chrome"));
    const cdpPlaceholder = computed(() => DEFAULT_CDP_URLS[browserType.value]);
    const proxyUrlPreview = computed(() => {
        const host = String(proxyHost.value || "").trim();
        if (!host) return "—";
        const port = Number(proxyPort.value);
        const validPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7890;
        return proxyProtocol.value + "://" + host + ":" + validPort;
    });
    const currentCdpUrl = computed({
        get() {
            return cdpUrls.value[browserType.value] || DEFAULT_CDP_URLS[browserType.value];
        },
        set(value) {
            cdpUrls.value = Object.assign({}, cdpUrls.value, {
                [browserType.value]: value,
            });
        },
    });
    function normalizeBrowserType(value) {
        const text = String(value || "")
            .trim()
            .toLowerCase();
        return text === "edge" ? "edge" : "chrome";
    }
    function formatBytes(bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + " KB";
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    }
    // ---- 统一后端适配：Electron 用 IPC，Web 用 HTTP ----
    const backend = {
        async readSettings() {
            if (isElectron) {
                return desktop.settings.read();
            }
            return getBrowserSettings();
        },
        async writeSettings(payload) {
            if (isElectron) {
                return desktop.settings.write(payload);
            }
            return saveBrowserSettings(payload);
        },
        async detect(browserTypeValue) {
            if (isElectron) {
                const api = desktop.browser || desktop.chrome;
                return api.detect(browserTypeValue);
            }
            return detectBrowser(browserTypeValue);
        },
        async status() {
            if (isElectron) {
                const api = desktop.browser || desktop.chrome;
                return api.status();
            }
            return getBrowserStatus();
        },
        async switchBrowser(browserTypeValue) {
            if (isElectron) {
                const api = desktop.browser || desktop.chrome;
                if (api && typeof api.switch === "function") {
                    return api.switch(browserTypeValue);
                }
                return { message: t("switchNotSupported") };
            }
            return apiSwitchBrowser(browserTypeValue);
        },
        async pickFile() {
            if (isElectron && desktop.browser && desktop.browser.pickFile) {
                return desktop.browser.pickFile();
            }
            return "";
        },
    };
    async function detectAvailability() {
        try {
            const [chromeResult, edgeResult] = await Promise.all([
                backend.detect("chrome"),
                backend.detect("edge"),
            ]);
            chromeAvailable.value = !!(chromeResult && chromeResult.found);
            edgeAvailable.value = !!(edgeResult && edgeResult.found);
        } catch (error) {
            // 忽略探测失败，仅影响界面提示
        }
    }
    async function loadAgentConfig() {
        try {
            const config = await getAgentConfig();
        if (config.agent) {
            agentProtocol.value = config.agent.protocol ?? "xml";
            agentMaxSteps.value = config.agent.maxSteps || 100;
            agentMaxProviderErrors.value = config.agent.maxProviderErrors || 3;
            agentResponseTimeoutMs.value = config.agent.responseTimeoutMs || 3 * 60 * 1000;
        }
            if (config.runtime) {
                runtimeMaxFileSize.value = config.runtime.maxFileSize || 5 * 1024 * 1024;
                runtimeMaxReadSize.value = config.runtime.maxReadSize || 2 * 1024 * 1024;
                runtimeMaxExecTimeout.value = config.runtime.maxExecTimeout || 300000;
                runtimeMaxExecOutputSize.value = config.runtime.maxExecOutputSize || 1024 * 1024;
            }
            if (config.session) {
                sessionMaxSessions.value = config.session.maxSessions || 100;
                sessionMaxDiskBytes.value = config.session.maxDiskBytes || 200 * 1024 * 1024;
                sessionWarnThreshold.value = config.session.warnThreshold || 0.8;
            }
        } catch (error) {
            console.warn("Failed to load agent config:", error.message);
        }
    }
    async function load() {
        try {
            const settings = await backend.readSettings();
            browserType.value = normalizeBrowserType(settings.browserType);
            chromePath.value = settings.chromePath || "";
            const incomingUrls = settings.cdpUrls || {};
            cdpUrls.value = {
                chrome: incomingUrls.chrome || settings.cdpUrl || DEFAULT_CDP_URLS.chrome,
                edge: incomingUrls.edge || DEFAULT_CDP_URLS.edge,
            };
            autoStartChrome.value = settings.autoStartChrome !== false;
            headless.value = settings.headless === true;
            if (typeof settings.focusCdpPage !== "undefined") {
                focusCdpPage.value = settings.focusCdpPage !== false;
            }
            const incomingProxy = settings.proxy || {};
            proxyEnabled.value = incomingProxy.enabled === true;
            proxyProtocol.value = ["http", "https", "socks5"].indexOf(incomingProxy.protocol) >= 0
                ? incomingProxy.protocol
                : "http";
            proxyHost.value = typeof incomingProxy.host === "string" ? incomingProxy.host : "";
            proxyPort.value = Number.isInteger(incomingProxy.port) ? incomingProxy.port : 7890;
            if (isElectron && desktop.settings && desktop.settings.path) {
                try {
                    settingsPath.value = (await desktop.settings.path()) || "";
                } catch (error) {
                    settingsPath.value = "";
                }
            }
            await detectAvailability();
            try {
                const status = await backend.status();
                applyStatus(status);
            } catch (error) {
                // 状态获取失败不影响设置读取
            }
            await loadAgentConfig();
        } catch (error) {
            message.value = error.message;
        } finally {
            loading.value = false;
        }
    }
    function applyStatus(status) {
        if (!status) {
            return;
        }
        cdpRunning.value = status.cdpRunning === true;
        connectedBrowser.value = status.connectedBrowser || "";
        if (typeof status.typeMatches === "boolean") {
            typeMatches.value = status.typeMatches;
        }
        const path = status.browserPath || status.chromePath || "";
        detectedBrowser.value = path;
    }
    function buildSettingsPayload() {
        const urls = {
            chrome: (cdpUrls.value.chrome || DEFAULT_CDP_URLS.chrome).trim(),
            edge: (cdpUrls.value.edge || DEFAULT_CDP_URLS.edge).trim(),
        };
        return {
            browserType: browserType.value,
            chromePath: chromePath.value.trim(),
            cdpUrls: urls,
            cdpUrl: urls[browserType.value],
            autoStartChrome: autoStartChrome.value === true,
            headless: headless.value === true,
            focusCdpPage: focusCdpPage.value === true,
            proxy: {
                enabled: proxyEnabled.value === true,
                protocol: proxyProtocol.value,
                host: String(proxyHost.value || "").trim(),
                port: Number(proxyPort.value),
            },
        };
    }
    function buildAgentConfigPayload() {
        return {
        agent: {
            protocol: agentProtocol.value,
            maxSteps: agentMaxSteps.value,
            maxProviderErrors: agentMaxProviderErrors.value,
            responseTimeoutMs: agentResponseTimeoutMs.value,
        },
            runtime: {
                maxFileSize: runtimeMaxFileSize.value,
                maxReadSize: runtimeMaxReadSize.value,
                maxExecTimeout: runtimeMaxExecTimeout.value,
                maxExecOutputSize: runtimeMaxExecOutputSize.value,
            },
            session: {
                maxSessions: sessionMaxSessions.value,
                maxDiskBytes: sessionMaxDiskBytes.value,
                warnThreshold: sessionWarnThreshold.value,
            },
        };
    }
    async function selectBrowserType(nextType) {
        const next = normalizeBrowserType(nextType);
        if (browserType.value === next) {
            return;
        }
        browserType.value = next;
        const targetLabel = next === "edge" ? "Edge" : "Chrome";
        try {
            const result = await backend.detect(next);
            detectedBrowser.value = (result && result.found) || "";
            chromePath.value = "";
            if (cdpRunning.value && typeMatches.value === false) {
                message.value = t("selectedNeedSwitch", { target: targetLabel });
            } else {
                message.value = t("selected", { browser: targetLabel });
            }
        } catch (error) {
            message.value = error.message;
        }
    }
    async function refreshStatus() {
        try {
            const status = await backend.status();
            applyStatus(status);
            message.value = t("statusRefreshed");
        } catch (error) {
            message.value = error.message;
        }
    }
    async function pickBrowser() {
        try {
            const picked = await backend.pickFile();
            if (picked) {
                chromePath.value = picked;
            }
        } catch (error) {
            message.value = error.message;
        }
    }
    async function switchBrowserNow() {
        switching.value = true;
        message.value = t("switching");
        try {
            const saved = await backend.writeSettings(buildSettingsPayload());
            if (saved && saved.browserType) {
                browserType.value = normalizeBrowserType(saved.browserType);
            }
            const result = await backend.switchBrowser(browserType.value);
            message.value = (result && result.message) || t("switched");
            try {
                const status = await backend.status();
                applyStatus(status);
            } catch (error) {
                // ignore
            }
            emit("saved");
        } catch (error) {
            message.value = error.message;
        } finally {
            switching.value = false;
        }
    }
    async function save() {
        saving.value = true;
        message.value = "";
        try {
            // 保存浏览器配置
            if (activeTab.value === "browser") {
                const previous = await backend.readSettings();
                const previousType = normalizeBrowserType(previous.browserType);
                await backend.writeSettings(buildSettingsPayload());
                const nextType = browserType.value;
                if (cdpRunning.value && previousType !== nextType) {
                    message.value = t("savedSwitchHint", {
                        current: connectedBrowser.value || "Chrome",
                        target: browserLabel.value,
                    });
                } else {
                    message.value = t("savedNewSessions", { browser: browserLabel.value });
                }
            }
            // 保存Agent配置
            if (activeTab.value === "agent") {
                await saveAgentConfig(buildAgentConfigPayload());
                message.value = t("savedNewSessions", { browser: "Agent" });
            }
            emit("saved");
        } catch (error) {
            message.value = error.message;
        } finally {
            saving.value = false;
        }
    }
    onMounted(load);
</script>
<style scoped>
    .settings-mask {
        position: fixed;
        z-index: 1100;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: var(--c-backdrop);
        backdrop-filter: blur(5px);
    }
    .settings-panel {
        display: flex;
        width: min(900px, 100%);
        max-height: min(760px, calc(100vh - 48px));
        flex-direction: column;
        overflow: hidden;
        border: 1px solid var(--c-border-strong);
        border-radius: 14px;
        background: var(--c-card-bg);
        box-shadow:
            0 24px 70px var(--c-shadow-strong),
            0 0 0 1px rgb(255 255 255 / 2%);
    }
    .settings-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 16px 18px;
        border-bottom: 1px solid var(--c-border);
        background: var(--c-elevated-bg);
    }
    .settings-heading {
        display: flex;
        min-width: 0;
        align-items: center;
        gap: 12px;
    }
    .settings-icon {
        display: grid;
        width: 38px;
        height: 38px;
        flex: 0 0 38px;
        place-items: center;
        border: 1px solid var(--c-border-strong);
        border-radius: 9px;
        background: var(--c-raised-bg);
        font-size: 17px;
    }
    .settings-heading strong {
        display: block;
        color: var(--c-text-strong);
        font-size: 14px;
        font-weight: 650;
    }
    .settings-heading span {
        display: block;
        margin-top: 3px;
        color: var(--c-text-muted);
        font-size: 11px;
    }
    .settings-header-actions {
        display: flex;
        align-items: center;
        gap: 10px;
    }
    .lang-switch {
        display: inline-flex;
        overflow: hidden;
        border: 1px solid var(--c-border-strong);
        border-radius: 7px;
    }
    .lang-option {
        padding: 4px 9px;
        border: 0;
        background: transparent;
        color: var(--c-text-muted);
        font-size: 11px;
        line-height: 1.4;
    }
    .lang-option + .lang-option {
        border-left: 1px solid var(--c-border-strong);
    }
    .lang-option.active {
        background: var(--c-elevated-bg);
        color: var(--c-text-strong);
        font-weight: 650;
    }
    .settings-layout {
        display: flex;
        flex: 1;
        overflow: hidden;
    }
    .settings-sidebar {
        display: flex;
        flex-direction: column;
        width: 180px;
        flex-shrink: 0;
        border-right: 1px solid var(--c-border);
        background: var(--c-panel-bg);
        padding: 12px 0;
    }
    .sidebar-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        padding: 10px 16px;
        border: 0;
        background: transparent;
        color: var(--c-text-muted);
        text-align: left;
        cursor: pointer;
        transition: all 0.15s ease;
    }
    .sidebar-item:hover {
        background: var(--c-hover-bg);
        color: var(--c-text-body);
    }
    .sidebar-item.active {
        background: var(--c-elevated-bg);
        color: var(--c-text-strong);
        font-weight: 600;
        border-right: 3px solid var(--c-accent-2);
    }
    .sidebar-icon {
        font-size: 16px;
        line-height: 1;
    }
    .sidebar-label {
        font-size: 13px;
    }
    .settings-content {
        flex: 1;
        overflow-y: auto;
        padding: 16px 18px 8px;
    }
    .tab-panel {
        animation: fadeIn 0.2s ease;
    }
    @keyframes fadeIn {
        from {
            opacity: 0;
            transform: translateY(4px);
        }
        to {
            opacity: 1;
            transform: translateY(0);
        }
    }
    .tab-section-title {
        margin: 20px 0 12px;
        padding-bottom: 6px;
        border-bottom: 1px solid var(--c-border-soft);
        color: var(--c-text-strong);
        font-size: 14px;
        font-weight: 650;
    }
    .tab-section-title:first-child {
        margin-top: 0;
    }
    .settings-loading {
        padding: 24px;
        color: var(--c-text-muted);
        text-align: center;
    }
    .settings-field {
        margin-bottom: 18px;
    }
    .settings-field label {
        display: block;
        margin-bottom: 6px;
        color: var(--c-text-body);
        font-size: 12px;
        font-weight: 600;
    }
    .settings-field input[type="text"],
    .settings-field input[type="number"] {
        width: 100%;
        padding: 9px 11px;
        border: 1px solid var(--c-border-input);
        border-radius: 8px;
        background: var(--c-input-bg);
        color: var(--c-text);
        font-family: "Cascadia Code", Consolas, monospace;
        font-size: 12px;
        outline: none;
    }
    .settings-field input[type="text"]:focus,
    .settings-field input[type="number"]:focus {
        border-color: var(--c-accent-2);
    }
    .proxy-row {
        display: flex;
        gap: 10px;
        align-items: flex-end;
    }
    .proxy-item {
        display: flex;
        flex-direction: column;
        gap: 5px;
    }
    .proxy-item.proxy-host {
        flex: 1;
    }
    .proxy-item.proxy-port {
        width: 110px;
    }
    .settings-field select {
        padding: 9px 11px;
        border: 1px solid var(--c-border-input);
        border-radius: 8px;
        background: var(--c-input-bg);
        color: var(--c-text);
        font-family: "Cascadia Code", Consolas, monospace;
        font-size: 12px;
        outline: none;
        min-width: 110px;
    }
    .settings-field select:focus {
        border-color: var(--c-accent-2);
    }
    .settings-segmented {
        display: flex;
        gap: 8px;
        margin-bottom: 8px;
    }
    .segmented-option {
        display: flex;
        flex: 1;
        flex-direction: column;
        gap: 3px;
        padding: 9px 11px;
        border: 1px solid var(--c-border-input);
        border-radius: 8px;
        background: var(--c-input-bg);
        color: var(--c-text-muted);
        text-align: left;
        cursor: pointer;
        transition: all 0.15s ease;
    }
    .segmented-option:hover {
        background: var(--c-hover-bg);
    }
    .segmented-option.active {
        border-color: var(--c-accent-2);
        background: var(--c-elevated-bg);
        color: var(--c-text-strong);
        box-shadow: inset 0 0 0 1px var(--c-accent-2);
    }
    .segmented-title {
        font-size: 12px;
        font-weight: 650;
    }
    .segmented-sub {
        color: var(--c-text-faint);
        font-size: 10px;
    }
    .settings-row {
        display: flex;
        gap: 8px;
    }
    .settings-row input {
        flex: 1;
    }
    .settings-hint {
        margin-top: 6px;
        color: var(--c-text-muted);
        font-size: 11px;
    }
    .settings-hint code {
        color: var(--c-code);
        font-family: "Cascadia Code", Consolas, monospace;
    }
    .settings-field-inline label {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--c-text-body);
        font-weight: 500;
    }
    .settings-field-inline .settings-hint {
        margin-left: 24px;
    }
    .settings-status {
        margin-top: 6px;
        padding: 10px 12px;
        border: 1px solid var(--c-border-soft);
        border-radius: 8px;
        background: var(--c-panel-bg);
        color: var(--c-text-muted);
        font-size: 11px;
        line-height: 1.7;
    }
    .settings-status code {
        color: var(--c-code);
        font-family: "Cascadia Code", Consolas, monospace;
    }
    .settings-warn {
        color: var(--c-accent-2);
        font-weight: 600;
    }
    .settings-message {
        margin: 8px 18px 12px;
        padding: 8px 10px;
        border: 1px solid var(--c-border-strong);
        border-radius: 8px;
        background: var(--c-elevated-bg);
        color: var(--c-text-body);
        font-size: 11px;
        white-space: pre-wrap;
    }
    .settings-footer {
        display: flex;
        gap: 8px;
        padding: 12px 18px;
        border-top: 1px solid var(--c-border-soft);
        background: var(--c-panel-bg);
    }
    .settings-footer .btn-primary {
        margin-left: auto;
    }
    .icon-button {
        width: 32px;
        height: 32px;
        border: 1px solid var(--c-border-strong);
        border-radius: 8px;
        background: transparent;
        color: var(--c-text-muted);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
    }
    .icon-button:hover {
        background: var(--c-hover-bg);
    }
</style>
