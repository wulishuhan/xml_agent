const { BrowserAgent, PROVIDER_CLOSED_CODE } = require("./browser-agent");
const { collectFiberCandidates } = require("./dom/fiber");
const { balanceMarkdownFences, extractJsonActionCandidate } = require("./markdown-fence-utils");

const DEFAULT_CONVERSATION_PATTERN = new RegExp("/c/([0-9a-zA-Z-]+)");
const TRAILING_SLASH_PATTERN = new RegExp("/+$");

/**
空回复错误码。

"平台挂出了回复、但一直没有可读内容"和"键检测失败、需要降级重试"是两件事：
前者重试才有意义，不能被 provider 的 catch 分支当成普通失败吞掉再等一轮超时。
*/
const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE";

/**
页面在"等待回复"途中关闭时的两种结果码。

- PAGE_RECOVERED：ensurePageAlive() 已把页面救回来，但这轮的消息/快照基线已作废，
  必须由 send() 重发整条消息才能可靠地区分"这次的新回复"和会话里的旧回复。
- PAGE_CLOSED：连页面都救不回来，直接交给上层重试。

两者都带 code 而不是靠 message 文本判断，避免各平台 collectResponse 的 catch
把"页面没了"当成普通 DOM 抖动吞掉（Gemini 抓旧回复的根因之一）。
*/
const PAGE_RECOVERED_CODE = "PAGE_RECOVERED";
const PAGE_CLOSED_CODE = "PAGE_CLOSED";

/**
平台画像：网页版对话 provider 之间真正的差异只有这几个常量。
子类通过 `super({ ...options, profile: PROFILE })` 注入。
*/
const DEFAULT_CHAT_PROFILE = {
    // 用户没配置 targetUrls 时的默认访问地址
    targetUrl: "",
    // 会话地址前缀，如 /c/、/s/、/a/chat/s/
    conversationPathPrefix: "/c/",
    // 从 URL 里抠会话 id 的正则，与 meta 共用同一个值
    conversationIdPattern: DEFAULT_CONVERSATION_PATTERN,
    // matchPage 的判据：页面 URL 含这个片段即认为属于本平台
    pageUrlIncludes: "",
};

/**
网页版对话 provider 基类。

它只负责"所有平台都长一个样"的部分：
- 用URL/会话id 互推地址（profile 驱动，不再各写一份正则）；
- 判断某个页面标签是否属于本平台；
- 响应轮询与稳定判定的通用骨架；
- `send()` 的固定时序（快照 → 写入 → 提交 → 判定 → 取回复）。

平台差异留给子类覆盖这 4 个钩子：
- `deliverMessage()`：怎么把消息发出去（Enter / 发送按钮 / 坐标点击）
- `afterDelivered()`：发送后如何判定"确实发出去了"
- `captureResponseSnapshot()`：发送前记录哪些状态用于对比新旧回复
- `collectResponse(before)`：怎么等到并取出这次的新回复
*/
class BrowserChatProvider extends BrowserAgent {
    constructor(options = {}) {
        const profile = Object.assign({}, DEFAULT_CHAT_PROFILE, options.profile || {});
        super(
            Object.assign({}, options, {
                targetUrl: options.targetUrl !== undefined ? options.targetUrl : profile.targetUrl,
            })
        );
        this.profile = profile;
        this.conversationIdPattern = profile.conversationIdPattern || DEFAULT_CONVERSATION_PATTERN;
    }

    get name() {
        return "BrowserChat";
    }

    // ------------------------------------------------------------
    // 地址与会话 id：profile 驱动，避免四份手写正则
    // ------------------------------------------------------------

    /**
    当前页面标签是否属于本平台。
    默认按 URL 片段判断，少数平台可覆盖。
    */
    async matchPage(page) {
        if (!this.profile.pageUrlIncludes) {
            return false;
        }
        try {
            return page.url().includes(this.profile.pageUrlIncludes);
        } catch (error) {
            return false;
        }
    }

    /**
    从会话 URL 解析会话 id。正则来自 profile（与 meta.conversationIdPattern 同一个值），
    于是"哪段是会话 id"这件事只有一处定义。
    */
    getConversationIdFromUrl(url) {
        if (!url || typeof url !== "string") {
            return null;
        }
        const match = url.match(this.conversationIdPattern);
        return match ? match[1] : null;
    }

    /**
    会话地址 = 站点根地址 + 会话前缀 + 会话 id。
    前缀是唯一需要子类声明的东西（/c/、/s/、/a/chat/s/）。
    */
    buildTargetUrl() {
        const base = this.targetUrl || this.profile.targetUrl || "";
        if (!this.conversationId) {
            return base;
        }
        return (
            base.replace(TRAILING_SLASH_PATTERN, "") +
            this.profile.conversationPathPrefix +
            this.conversationId
        );
    }

    // ------------------------------------------------------------
    // 响应轮询
    // ------------------------------------------------------------

    /**
    当前回复的"计数 + 文本"快照。子类可加入平台特有的稳定键。
    */
    async getResponseState() {
        return {
            count: await this.getAssistantCount(),
            text: await this.getLastResponse(),
        };
    }

    /**
    等待"这次发送确实触发了新回复"。
    两种成立条件：助手消息条数增加，或最后一条文本从空变非空 / 内容变了。
    */
    async waitForResponseStart(oldCount, oldResponse) {
        const start = Date.now();
        const timeout = this.responseTimeout;
        let lastText = oldResponse || "";

        while (Date.now() - start < timeout) {
            this.assertUsable("waitForResponseStart");
            if (!this.isPageAlive()) {
                await this.handlePageClosedWhileWaiting("waitForResponseStart");
            }

            try {
                const state = await this.getResponseState();

                if (state.count > oldCount) {
                    return true;
                }

                if (state.text && state.text.trim()) {
                    if (!lastText || state.text !== lastText) {
                        return true;
                    }
                }

                lastText = state.text || lastText;
            } catch (error) {
                // DOM 正在抖动，继续轮询
            }

            await this.sleep(this.responsePollInterval);
        }

        throw new Error(this.name + " did not start a response within " + timeout + "ms");
    }

    /**
    以本 provider 的轮询参数等待回复稳定。子类取回复的方式通过 getResponse 传入。
    */
    async waitForFinalResponse(getResponse) {
        return this.waitForStableResponse(getResponse, {
            timeout: this.responseTimeout,
            stableTime: this.responseStableTime,
            pollInterval: this.responsePollInterval,
        });
    }

    // ------------------------------------------------------------
    // 发送：固定时序 + 四个平台钩子
    // ------------------------------------------------------------

    /**
    发送一条消息并等待完整回复。

    时序是四个平台共同的部分，读这一段就能知道一次发送发生了什么；
    平台差异被折叠进钩子，不再散落在四份几乎相同的 send() 里。
    */
    async send(message) {
        this.assertMessage(message);
        await this.ensureReady();

        // 等待期间若页面关闭并自愈成功，消息本身已经发出但快照基线作废，
        // 需要重发一次并重建基线，否则会把会话里的旧回复当成这次的结果。
        // 代价：页面上可能出现两条相同消息；相比"把历史回复当结果"这个错误可轻得多。
        const attempts = this.sendRecoveryAttempts || 2;
        for (let attempt = 0; attempt < attempts; attempt++) {
            this.assertUsable("send");
            // 先记录"发送前"的状态，之后靠它区分新回复与历史回复
            const before = await this.captureResponseSnapshot();

            await this.insertMessage(message);
            await this.deliverMessage();
            await this.afterDelivered();

            this.refreshConversationId();

            let response;
            try {
                response = await this.collectResponse(before);
            } catch (error) {
                const recovered = this.isPageRecoveredError(error);
                // 关闭优先：看门狗/stop 已经收摊时绝不再重发，
                // 否则旧消息会在 Agent 结束后继续发到平台。
                if (this.isClosed() || !recovered || attempt === attempts - 1) {
                    throw error;
                }
                console.warn(
                    "[" +
                        this.name +
                        "] page recovered while waiting for response; resending message (" +
                        (attempt + 1) +
                        "/" +
                        (attempts - 1) +
                        ")"
                );
                await this.ensureReady();
                continue;
            }

            if (!response || !response.trim()) {
                throw new Error(this.name + " returned an empty response");
            }

            this.refreshConversationId();

            return response;
        }

        throw new Error(this.name + " could not complete send after page recovery");
    }

    /**
    等待回复期间发现页面没了：先尝试自愈。
    救回来不代表这轮还能继续 —— 旧快照已经失效，抛带 code 的错误让 send() 重发；
    救不回来就直接判死，交给上层 Agent 重试（下一步会再走 ensureReady）。
    */
    async handlePageClosedWhileWaiting(context) {
        // Provider 已被关闭：不要走自愈，直接抛不可恢复错误让上层收敛。
        this.assertUsable("page-closed-while-waiting:" + context);
        let recovered = false;
        try {
            recovered = await this.ensurePageAlive();
        } catch (error) {
            console.warn(
                "[" + this.name + "] recovery during response wait threw: " + error.message
            );
        }

        if (!recovered || !this.isPageAlive()) {
            const error = new Error(
                this.name + " page was closed while waiting for response (" + context + ")"
            );
            error.code = PAGE_CLOSED_CODE;
            throw error;
        }

        const error = new Error(
            this.name + " page was recovered while waiting for response (" + context + ")"
        );
        error.code = PAGE_RECOVERED_CODE;
        throw error;
    }

    isPageRecoveredError(error) {
        return !!error && error.code === PAGE_RECOVERED_CODE;
    }

    /**
    供各平台 collectResponse 的 catch 判断：这类错误不能被降级逻辑吞掉。
    */
    isPageUnavailableError(error) {
        return (
            !!error &&
            (error.code === PAGE_RECOVERED_CODE ||
                error.code === PAGE_CLOSED_CODE ||
                error.code === PROVIDER_CLOSED_CODE)
        );
    }

    /** Provider 已被 Agent 关闭：不可恢复，不能被任何 catch 降级吞掉。 */
    isProviderClosedError(error) {
        return !!error && error.code === PROVIDER_CLOSED_CODE;
    }

    assertMessage(message) {
        if (!message || !message.trim()) {
            throw new Error(this.name + " message cannot be empty");
        }
    }

    /**
    页面丢了先尝试自动恢复，恢复不了才抛错 —— 避免 agent 直接重试失败。
    */
    async ensureReady() {
        if (this.isPageAlive()) {
            return;
        }
        const recovered = await this.ensurePageAlive();
        if (!recovered || !this.isPageAlive()) {
            throw new Error(this.name + " page is not available");
        }
    }

    /**
    发送前快照。默认只要条数 + 文本；用稳定键识别回复的平台会覆盖它。
    */
    async captureResponseSnapshot() {
        return {
            count: await this.getAssistantCount(),
            text: await this.getLastResponse(),
        };
    }

    /**
    用稳定键识别回复的平台，快照返回体的公共组装：
    键列表 → 条数 → 末尾文本。各平台只负责先把 keys 准备好（是否需要稳定等待、
    是否清 activeKey 由自己决定）。
    */
    async buildKeySnapshot(keys) {
        return {
            keys,
            count: keys.length,
            text: await this.getLastResponse(),
        };
    }

    /**
    默认提交方式：回车。点击式/多级降级的平台覆盖它。
    实现方在"所有方式都失败"时必须抛错，不能静默返回。
    */
    async deliverMessage() {
        await this.page.keyboard.press("Enter");
    }

    /**
    默认发送后校验：输入框是否清空。清空与否只影响日志，不阻断等待。
    DeepSeek 覆盖为"未清空即判定发送未生效"。
    */
    async afterDelivered() {
        const cleared = await this.waitForInputClear(5000);
        if (!cleared) {
            console.warn(
                "[" +
                    this.name +
                    "] Input did not clear within 5000ms; waiting for response without retrying send"
            );
        }
    }

    /**
    默认取回复：等到响应开始，再等到文本稳定。
    需要按稳定键定位回复的平台覆盖它。
    */
    async collectResponse(before) {
        await this.waitForResponseStart(before.count, before.text);
        return this.waitForFinalResponse(() => this.getLastResponse());
    }

    /**
    用稳定键收集回复的模板方法。三平台骨架完全一致，差异只在键检测失败后的
    兜底策略，因此用参数表达，避免三份实现各自漂移：

    - noNewKeyPolicy："throw"（Gemini：拿不到新键一律报错，绝不读旧回复）
    - fallbackToLast：true（GLM：没找到变化键时退回最后一条）
    - emptyFallback：true（DeepSeek：没有键时返回空串，交给上层重试；默认读最后一条）
    - storeKeyOnProvider：true（DeepSeek：把活动键记到 this.activeResponseKey）
    */
    async collectResponseByKey(before, options = {}) {
        const {
            noNewKeyPolicy = "last",
            fallbackToLast = false,
            emptyFallback = false,
            storeKeyOnProvider = false,
            noNewKeyMessage = "",
            rethrowPageUnavailable = false,
            useIncludesForNewKey = false,
        } = options;
        const oldKeys = before.keys || [];
        let activeResponseKey = null;

        try {
            activeResponseKey = await this.waitForNewResponseKey(oldKeys);
        } catch (error) {
            // 空回复 / 页面不可用必须原样抛：再等一轮只会白耗超时，
            // 或把会话里的旧回复当成这次结果。
            // Provider 已关闭时更是无条件抛——所有 provider 都要立刻收敛，
            // 不能因为某平台没开 rethrowPageUnavailable 就继续等两轮超时。
            if (
                this.isProviderClosedError(error) ||
                this.isEmptyResponseError(error) ||
                (rethrowPageUnavailable && this.isPageUnavailableError(error))
            ) {
                throw error;
            }

            await this.waitForResponseStart(before.count, before.text);
            const keys = await this.getAssistantMessageKeys();

            if (useIncludesForNewKey) {
                // 虚拟列表的键是内容摘要，可能整体平移；按值找第一个不在旧列表里的即可。
                for (const key of keys) {
                    if (!oldKeys.includes(key)) {
                        activeResponseKey = key;
                        break;
                    }
                }
            } else {
                for (let i = 0; i < keys.length; i++) {
                    if (i >= oldKeys.length || keys[i] !== oldKeys[i]) {
                        activeResponseKey = keys[i];
                        break;
                    }
                }
            }

            if (!activeResponseKey && fallbackToLast && keys.length > 0) {
                activeResponseKey = keys[keys.length - 1];
            }

            if (!activeResponseKey && noNewKeyPolicy === "throw") {
                const error = new Error(
                    noNewKeyMessage || this.name + " could not identify a new assistant response after send"
                );
                error.code = "NO_NEW_RESPONSE";
                throw error;
            }
        }

        if (storeKeyOnProvider) {
            this.activeResponseKey = activeResponseKey;
        }

        return this.waitForFinalResponse(() => {
            if (!activeResponseKey) {
                return emptyFallback ? "" : this.getLastResponse();
            }

            return this.getResponseByKey(activeResponseKey);
        });
    }

    // ------------------------------------------------------------
    // 稳定键（虚拟列表 / 元素复用场景）
    // ------------------------------------------------------------

    /**
    空占位的"活动签名"：返回一个会随思考过程变化的短字符串。

    为什么要它：GLM 深度思考时，正文一直是空的（思考内容在折叠块里），
    只按空回复时长兜底会把正常的长思考误判成失败。
    只要签名在变，就说明模型还在工作，空回复计时应当重置。
    默认返回空串 —— 不做平台特定判断时，就是纯时长兜底。
    */
    async getPendingSignature(key) {
        return "";
    }

    /**
    Gemini / GLM 共用的活动签名骨架：按稳定键定位节点 → 在节点上执行平台提供的
    页面内回调。回调必须是自包含的（不能引用模块作用域），由 Playwright 序列化送进页面；
    基类只负责"定位 + 调用 + 异常兜底"，签名的具体算法留给各平台。
    */
    async getPendingSignatureByLocator(key, responseSelector, signatureFn) {
        if (!this.isPageAlive()) {
            return "";
        }

        const index = await this.getAssistantIndexByKey(key);

        if (index < 0) {
            return "";
        }

        try {
            return await this.page.locator(responseSelector).nth(index).evaluate(signatureFn);
        } catch (error) {
            return "";
        }
    }

    /**
    等待出现一条新的、内容非空的助手回复，返回它的稳定键。

    这里额外守一个边界：平台有时会先挂出一个**空占位**（GLM 的"正在思考"就是典型），
    占位本身不带任何回答内容。若只按"新键出现"判定，调用方要么拿到空回复，
    要么一直空转到 responseTimeout。所以：
    - 只有取到非空正文才算"新回复成立"；
    - 空占位持续超过 responseContentGrace 就明确报错，让上层重试而不是干等。
    */
    async waitForNewResponseKey(oldKeys) {
        const start = Date.now();
        const timeout = this.responseTimeout;
        const previous = new Set(oldKeys || []);
        // 空占位的计时起点：键变了、或活动签名还在变，都重新计时
        let pendingKey = null;
        let pendingSignature = "";
        let pendingSince = 0;

        while (Date.now() - start < timeout) {
            this.assertUsable("waitForNewResponseKey");
            if (!this.isPageAlive()) {
                await this.handlePageClosedWhileWaiting("waitForNewResponseKey");
            }

            const keys = await this.getAssistantMessageKeys();
            let emptyKey = null;

            for (const key of keys) {
                if (previous.has(key)) {
                    continue;
                }

                const response = await this.getResponseByKey(key);

                if (response && response.trim()) {
                    return key;
                }

                // 新回复已出现，但暂时读不到内容
                emptyKey = key;
            }

            if (emptyKey) {
                // 思考过程还在增长时签名会变，说明模型仍在工作，重新计时
                const signature = await this.getPendingSignature(emptyKey);

                if (pendingKey !== emptyKey || pendingSignature !== signature) {
                    pendingKey = emptyKey;
                    pendingSignature = signature;
                    pendingSince = Date.now();
                } else if (Date.now() - pendingSince >= this.responseContentGrace) {
                    const error = new Error(
                        this.name +
                            " produced an empty response: no readable content within " +
                            this.responseContentGrace +
                            "ms"
                    );

                    error.code = EMPTY_RESPONSE_CODE;
                    throw error;
                }
            } else {
                pendingKey = null;
                pendingSignature = "";
                pendingSince = 0;
            }

            // 元素被复用（条数不变但最后一条换了内容）时，键的变化是唯一线索
            const reusedKey = await this.detectReusedResponseKey(oldKeys || [], keys);

            if (reusedKey) {
                return reusedKey;
            }

            await this.sleep(this.responsePollInterval);
        }

        throw new Error(
            this.name + " did not create a new assistant response within " + timeout + "ms"
        );
    }

    /**
    默认不做元素复用检测。Svelte/Angular 类页面会复用 DOM 节点，覆盖此方法。
    */
    async detectReusedResponseKey(oldKeys, currentKeys) {
        return null;
    }

    /**
    Gemini / GLM 共用的复用检测：条数没变但最后一条键变了，且该条已能读出正文，
    说明旧节点被原地改写成这次的新回复。各平台只保留一行委托。
    */
    async detectReusedByLastKey(oldKeys, currentKeys) {
        if (currentKeys.length !== oldKeys.length) {
            return null;
        }

        const lastOldKey = oldKeys[oldKeys.length - 1];
        const lastNewKey = currentKeys[currentKeys.length - 1];

        if (!lastOldKey || !lastNewKey || lastOldKey === lastNewKey) {
            return null;
        }

        const response = await this.getResponseByKey(lastNewKey);

        return response && response.trim() ? lastNewKey : null;
    }

    /**
    空回复错误要不要继续往上抛。
    provider 的 collectResponse 通常会 catch 键检测失败并降级到"条数/文本"判定，
    但空回复降级只会在超时上再叠一层超时，所以必须原样抛出，交给 agent 重试。
    */
    isEmptyResponseError(error) {
        return !!error && error.code === EMPTY_RESPONSE_CODE;
    }

    /**
    Gemini / GLM 共用的稳定键：前缀 + 下标 + 文本摘要（前 100 字）。
    Angular/Svelte 原地重建节点时文本摘要会变，键随之变化。
    */
    async getTextHashKeys(responseSelector, prefix) {
        if (!this.isPageAlive()) {
            return [];
        }

        try {
            return await this.page.locator(responseSelector).evaluateAll(
                (elements, keyPrefix) =>
                    elements.map((element, index) => {
                        const text = (element.textContent || "").trim();
                        const hash = text.length + ":" + text.substring(0, 100);
                        return keyPrefix + index + ":" + hash;
                    }),
                prefix
            );
        } catch (error) {
            return [];
        }
    }

    /**
    与 getTextHashKeys 配套的键 → 索引解析：校验前缀后取冒号后的下标，
    再确认仍在消息列表范围内。
    */
    async getIndexFromPrefixedKey(key, prefix, responseSelector) {
        if (!key || !key.startsWith(prefix)) {
            return -1;
        }

        try {
            const index = parseInt(key.split(":")[1], 10);

            if (isNaN(index) || index < 0) {
                return -1;
            }

            const count = await this.page.locator(responseSelector).count();

            return index >= count ? -1 : index;
        } catch (error) {
            console.warn("[" + this.name + "] failed to locate assistant message by key: " + error.message);
        }

        return -1;
    }

    /**
    按稳定键取回复正文。键 → 索引的解析留给子类（各平台键格式不同）。
    */
    async getResponseByKey(key) {
        const index = await this.getAssistantIndexByKey(key);
        if (index < 0) {
            return "";
        }
        return this.extractOne(index);
    }

    // ------------------------------------------------------------
    // 输入框
    // ------------------------------------------------------------

    /**
    在"当前真正可见可编辑"的输入框里逐级尝试。
    不能直接用 BrowserAgent.getInput 的缓存 Locator：这些站点的输入框会在
    hydration / 发送 / 虚拟键盘切换时整块替换，缓存句柄会指向已隐藏的旧节点。
    */
    async findVisibleInput(selectors, attempts = 3) {
        if (!this.isPageAlive()) {
            throw new Error("[" + this.name + "] page is not available");
        }
        const candidates = Array.isArray(selectors) ? selectors : this.inputSelectors;

        for (let attempt = 0; attempt < attempts; attempt++) {
            for (const selector of candidates) {
                try {
                    const locator = this.page.locator(selector);
                    const count = await locator.count();

                    for (let index = 0; index < count; index++) {
                        const candidate = locator.nth(index);

                        if (!(await candidate.isVisible().catch(() => false))) {
                            continue;
                        }

                        if (await candidate.isDisabled().catch(() => false)) {
                            continue;
                        }

                        const box = await candidate.boundingBox().catch(() => null);

                        if (!box || box.width <= 0 || box.height <= 0) {
                            continue;
                        }

                        return candidate;
                    }
                } catch (error) {
                    // 页面正在切换 DOM，换下一个选择器
                }
            }

            await this.sleep(150);
        }

        return null;
    }

    // ------------------------------------------------------------
    // 单条回复提取：DOM 优先、fiber 兜底
    // ------------------------------------------------------------

    /**
    Gemini / GLM / DeepSeek 共用的 extractOne 骨架。
    平台差异只有两点，都作为参数/钩子传入：
    - responseSelector：助手回复的 DOM 选择器；
    - buildFromDom(index)：各平台自己的 DOM→正文重建（Gemini/GLM 有短缓存）；
    - extractFromReactFiber：基类默认三向 BFS，Qwen 覆盖为窄遍历。
    */
    async extractOneShared(index, responseSelector) {
        if (!this.isPageAlive()) {
            return "";
        }

        try {
            const messages = this.page.locator(responseSelector);
            const count = await messages.count();

            if (index < 0 || index >= count) {
                return "";
            }

            // 优先 DOM 重建：fiber 上可能还是上一次渲染的数据
            const domText = await this.buildFromDom(index);

            if (domText && domText.trim()) {
                const jsonFromDom = extractJsonActionCandidate(domText);

                if (jsonFromDom) {
                    return balanceMarkdownFences(jsonFromDom);
                }

                return balanceMarkdownFences(domText);
            }

            const message = messages.nth(index);
            const fiberCandidates = await this.extractFromReactFiber(message);

            for (const candidate of fiberCandidates) {
                const json = extractJsonActionCandidate(candidate.value);

                if (json) {
                    return balanceMarkdownFences(json);
                }
            }

            for (const candidate of fiberCandidates) {
                if (candidate.value && candidate.value.length >= 40) {
                    return balanceMarkdownFences(candidate.value);
                }
            }

            return "";
        } catch (error) {
            return "";
        }
    }

    // ------------------------------------------------------------
    // fiber 兜底提取
    // ------------------------------------------------------------

    /**
    DOM 提取失败时的兜底：从 React fiber 上捞候选文本。
    默认用三向 BFS；Qwen 覆盖为只向下的窄遍历。
    */
    async extractFromReactFiber(elementHandle) {
        try {
            return await elementHandle.evaluate(collectFiberCandidates);
        } catch (error) {
            return [];
        }
    }
}

module.exports = {
    BrowserChatProvider,
    DEFAULT_CHAT_PROFILE,
    DEFAULT_CONVERSATION_PATTERN,
    TRAILING_SLASH_PATTERN,
    EMPTY_RESPONSE_CODE,
    PAGE_RECOVERED_CODE,
    PAGE_CLOSED_CODE,
};
