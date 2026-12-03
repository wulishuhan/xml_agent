/**
Provider 基类与共享工具单测（providers/browser-chat.js、action-tag.js、dom/fiber.js）

这一层把四个平台的重复骨架收敛成基类 + 钩子，回归风险集中在这里，
所以用纯对象替身把契约钉住，全程不启动浏览器：

1. 地址/会话 id 全部由 profile 推导，四个平台的差异只是常量；
2. send() 的时序固定为 快照 → 写入 → 提交 → 校验 → 取回复；
3. 页面丢失时先尝试恢复，恢复不了才抛错；
4. fiber 扫描函数必须能脱离模块作用域运行（会被序列化送进页面）。

运行：node test/unit/test-browser-chat.js
*/

const assert = require("assert");

const { ChatGPTProvider } = require("../../providers/chatgpt");
const { QwenProvider } = require("../../providers/qwen");
const { DeepSeekProvider } = require("../../providers/deepseek");
const { GlmProvider } = require("../../providers/glm");
const { GeminiProvider } = require("../../providers/gemini");
const {
    PAGE_RECOVERED_CODE,
    PAGE_CLOSED_CODE,
} = require("../../providers/browser-chat");
const { hasActionEnvelope } = require("../../providers/action-tag");
const { collectFiberCandidates, collectChildFiberCandidate } = require("../../providers/dom/fiber");

let pass = 0;
let total = 0;

function check(name, ok, detail) {
    total += 1;
    if (ok) {
        pass += 1;
    }
    console.log((ok ? "PASS" : "FAIL") + " - " + name + (detail ? "  [" + detail + "]" : ""));
}

function make(ProviderClass, extra = {}) {
    return new ProviderClass(Object.assign({ autoStart: false }, extra));
}

const PROVIDERS = [
    {
        name: "ChatGPT",
        Provider: ChatGPTProvider,
        url: "https://chatgpt.com/c/68ab-12cd",
        cid: "68ab-12cd",
        base: "https://chatgpt.com",
        target: "https://chatgpt.com/c/abc-1",
        other: "https://chat.qwen.ai/c/x",
    },
    {
        name: "Qwen",
        Provider: QwenProvider,
        url: "https://chat.qwen.ai/c/71f3-aa",
        cid: "71f3-aa",
        base: "https://chat.qwen.ai",
        target: "https://chat.qwen.ai/c/abc-1",
        other: "https://chatgpt.com/c/x",
    },
    {
        name: "DeepSeek",
        Provider: DeepSeekProvider,
        url: "https://chat.deepseek.com/a/chat/s/9efa4714-38db",
        cid: "9efa4714-38db",
        base: "https://chat.deepseek.com",
        target: "https://chat.deepseek.com/a/chat/s/abc-1",
        other: "https://chatgpt.com/c/x",
    },
    {
        name: "GLM",
        Provider: GlmProvider,
        url: "https://chat.z.ai/s/zz-99",
        cid: "zz-99",
        base: "https://zchat.z.ai",
        target: "https://zchat.z.ai/s/abc-1",
        other: "https://chatgpt.com/c/x",
        // GLM 的会话 URL 同时存在 /c/ 与 /s/ 两种写法
        altUrl: "https://chat.z.ai/c/yy-11",
        altCid: "yy-11",
    },
];

async function main() {
    // ------------------------------------------------------------
    // 1. profile 驱动的地址推导
    // ------------------------------------------------------------
    for (const item of PROVIDERS) {
        const provider = make(item.Provider);

        check(
            item.name + " 从会话 URL 解析 id",
            provider.getConversationIdFromUrl(item.url) === item.cid,
            provider.getConversationIdFromUrl(item.url)
        );

        check(
            item.name + " 非会话 URL 返回 null",
            provider.getConversationIdFromUrl(item.base) === null &&
                provider.getConversationIdFromUrl("") === null &&
                provider.getConversationIdFromUrl(null) === null
        );

        check(
            item.name + " 无会话 id 时返回站点根地址",
            provider.buildTargetUrl() === item.base,
            provider.buildTargetUrl()
        );

        const withCid = make(item.Provider, {
            targetUrl: item.base + "/",
            conversationId: "abc-1",
        });

        check(
            item.name + " 拼会话地址并去掉多余斜杠",
            withCid.buildTargetUrl() === item.target,
            withCid.buildTargetUrl()
        );

        const matched = await make(item.Provider)
            .matchPage({ url: () => item.url })
            .catch(() => false);
        const mismatched = await make(item.Provider)
            .matchPage({ url: () => item.other })
            .catch(() => true);

        check(item.name + " matchPage 认自己的域名", matched === true);
        check(item.name + " matchPage 排除其他平台", mismatched === false);
    }

    const glmAlt = make(GlmProvider);
    check(
        "GLM 同时接受 /c/ 与会话 id 的正则",
        glmAlt.getConversationIdFromUrl("https://chat.z.ai/c/yy-11") === "yy-11"
    );

    // ------------------------------------------------------------
    // 2. meta 与实例使用同一份正则（防止两套规则漂移）
    // ------------------------------------------------------------
    for (const item of PROVIDERS) {
        const module = require("../../providers/" + item.name.toLowerCase());
        const meta = module.meta;
        const provider = make(item.Provider);
        check(
            item.name + " meta 正则与实例一致",
            String(meta.conversationIdPattern) === String(provider.conversationIdPattern),
            String(meta.conversationIdPattern)
        );
    }

    // ------------------------------------------------------------
    // 3. send() 的时序
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider);
        const order = [];

        provider.isPageAlive = () => true;
        provider.refreshConversationId = () => order.push("refresh");
        provider.captureResponseSnapshot = async () => {
            order.push("snapshot");
            return { count: 0, text: "" };
        };
        provider.insertMessage = async () => order.push("insert");
        provider.deliverMessage = async () => order.push("deliver");
        provider.afterDelivered = async () => order.push("after");
        provider.collectResponse = async () => {
            order.push("collect");
            return "answer";
        };

        const response = await provider.send("hi");

        check("send 返回 collectResponse 的结果", response === "answer", response);
        check(
            "send 时序固定：快照→写入→提交→校验→刷新→取回复→刷新",
            order.join(",") === "snapshot,insert,deliver,after,refresh,collect,refresh",
            order.join(",")
        );
    }

    // ------------------------------------------------------------
    // 4. send() 的前置校验与空回复
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider);
        let threw = null;
        try {
            await provider.send("   ");
        } catch (error) {
            threw = error;
        }
        check(
            "空消息在发车前被拦下",
            threw && threw.message === "ChatGPT message cannot be empty",
            threw && threw.message
        );
    }

    {
        const provider = make(QwenProvider);
        provider.isPageAlive = () => true;
        provider.refreshConversationId = () => {};
        provider.captureResponseSnapshot = async () => ({ count: 0, text: "" });
        provider.insertMessage = async () => {};
        provider.deliverMessage = async () => {};
        provider.afterDelivered = async () => {};
        provider.collectResponse = async () => "   ";

        let threw = null;
        try {
            await provider.send("hi");
        } catch (error) {
            threw = error;
        }
        check(
            "空回复按平台名报错",
            threw && threw.message === "Qwen returned an empty response",
            threw && threw.message
        );
    }

    // ------------------------------------------------------------
    // 5. 页面丢失时的恢复策略
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider);
        provider.isPageAlive = () => false;
        provider.ensurePageAlive = async () => false;

        let threw = null;
        try {
            await provider.ensureReady();
        } catch (error) {
            threw = error;
        }
        check(
            "恢复失败才抛错",
            threw && threw.message === "ChatGPT page is not available",
            threw && threw.message
        );
    }

    {
        const provider = make(ChatGPTProvider);
        let calls = 0;
        provider.isPageAlive = () => calls++ > 0;
        provider.ensurePageAlive = async () => true;

        let threw = null;
        try {
            await provider.ensureReady();
        } catch (error) {
            threw = error;
        }
        check("恢复成功不抛错", threw === null);
    }

    // ------------------------------------------------------------
    // 6. waitForResponseStart 的三种结局
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider, { responseTimeout: 200, responsePollInterval: 5 });
        provider.isPageAlive = () => true;

        // 助手消息条数增加
        let round = 0;
        provider.getResponseState = async () => {
            round += 1;
            return { count: round > 2 ? 2 : 1, text: "same" };
        };
        const increased = await provider.waitForResponseStart(1, "same").catch(() => false);
        check("条数增加即判定响应开始", increased === true);

        // 文本从空变为非空
        const provider2 = make(ChatGPTProvider, { responseTimeout: 200, responsePollInterval: 5 });
        provider2.isPageAlive = () => true;
        let round2 = 0;
        provider2.getResponseState = async () => {
            round2 += 1;
            return { count: 1, text: round2 > 1 ? "新内容" : "" };
        };
        const started = await provider2.waitForResponseStart(1, "").catch(() => false);
        check("文本由空转非空即判定响应开始", started === true);

        // 一直没动静 → 超时报错
        const provider3 = make(ChatGPTProvider, { responseTimeout: 40, responsePollInterval: 5 });
        provider3.isPageAlive = () => true;
        provider3.getResponseState = async () => ({ count: 1, text: "same" });
        let timeoutError = null;
        try {
            await provider3.waitForResponseStart(1, "same");
        } catch (error) {
            timeoutError = error;
        }
        check(
            "无新响应时超时报错",
            timeoutError && timeoutError.message === "ChatGPT did not start a response within 40ms",
            timeoutError && timeoutError.message
        );
    }

    // ------------------------------------------------------------
    // 7. JSON Action envelope 识别（开放动作名，XML 不再属于协议）
    // ------------------------------------------------------------
    const readAction = JSON.stringify({ action: "read", params: { path: "." } });
    const screenshotAction = JSON.stringify({ action: "screenshot", params: { source: "window" } });
    const pluginAction = JSON.stringify({ action: "browse-nav", params: { url: "https://example.com" } });
    const fence = String.fromCharCode(96, 96, 96);

    check(
        "hasActionEnvelope 识别内置与插件 JSON 动作",
        [readAction, screenshotAction, pluginAction].every((value) => hasActionEnvelope(value))
    );
    check(
        "hasActionEnvelope 识别 ```json 围栏与说明文字",
        hasActionEnvelope("先执行：\n" + fence + "json\n" + readAction + "\n" + fence)
    );
    check(
        "hasActionEnvelope 拒绝普通文本、XML 与空值",
        hasActionEnvelope("这是一个普通回答") === false &&
            hasActionEnvelope('<read path="."/>') === false &&
            hasActionEnvelope("<answer>x</answer>") === false &&
            hasActionEnvelope("") === false &&
            hasActionEnvelope(null) === false
    );
    check(
        "hasActionEnvelope 拒绝多个 envelope",
        hasActionEnvelope(readAction + "\n" + screenshotAction) === false
    );

    // ------------------------------------------------------------
    // 8. fiber 扫描函数可脱离模块作用域运行
    // ------------------------------------------------------------
    {
        // Playwright 会把函数 toString 后送进页面执行，所以这里用 new Function 还原，
        // 若函数引用了模块作用域变量，这一步就会失败。
        const revived = new Function("return (" + collectFiberCandidates.toString() + ")")();

        const action = JSON.stringify({ action: "read", params: { path: "." } });
        const element = {};
        element.__reactProps$abc123 = {
            memoizedValue: { children: action },
        };

        const candidates = revived(element);
        check(
            "三向 BFS 能从 props 里捞到 JSON 动作候选",
            Array.isArray(candidates) && candidates.length > 0,
            Array.isArray(candidates) ? String(candidates.length) : typeof candidates
        );
        check(
            "序列化后的候选带 hasAction=true",
            Array.isArray(candidates) && candidates[0] && candidates[0].hasAction === true,
            JSON.stringify(candidates[0] && candidates[0].hasAction)
        );
    }

    {
        const revived = new Function("return (" + collectChildFiberCandidate.toString() + ")")();

        const action = JSON.stringify({ action: "answer", params: { text: "a".repeat(150) } });
        const element = {};
        element.__reactFiber$abc123 = {
            memoizedProps: { content: action },
            child: null,
        };

        const result = revived(element);
        check(
            "child-only 扫描返回 top/candidates 结构",
            result && result.top && Array.isArray(result.candidates),
            result ? JSON.stringify(result.totalCandidates) : "null"
        );
        check(
            "child-only 扫描识别 JSON Action 文本",
            result && result.top && result.top.isAction === true,
            result && result.top ? String(result.top.isAction) : "null"
        );
    }

    // ------------------------------------------------------------
    // 9. Qwen 长回复分段合并、重复节点去重与空回复
    // ------------------------------------------------------------
    {
        function makeSegmentedProvider(segments) {
            const provider = make(QwenProvider);
            const seen = [];
            provider.isPageAlive = () => true;
            provider.page = {
                locator: () => ({ count: async () => segments.length }),
            };
            provider.extractOne = async (index) => {
                seen.push(index);
                const value = segments[index] || "";
                return {
                    text: value,
                    fromFiber: false,
                    hasAction: hasActionEnvelope(value),
                };
            };
            return { provider, seen };
        }

        const longAction = JSON.stringify(
            {
                action: "write",
                params: { path: "long.txt", content: "abcdefghij".repeat(30) },
            },
            null,
            2
        );
        const lines = longAction.split("\n");
        const firstLineCut = Math.floor(lines.length / 3);
        const secondLineCut = Math.floor((lines.length * 2) / 3);
        // 按行分段，模拟 DOM 消息边界；段间接回车不会把换行塞进 JSON 字符串。
        const chunks = [
            lines.slice(0, firstLineCut).join("\n"),
            lines.slice(firstLineCut, secondLineCut).join("\n"),
            lines.slice(secondLineCut).join("\n"),
        ];

        const segmented = makeSegmentedProvider(chunks);
        const merged = await segmented.provider.getLastResponse();
        check(
            "Qwen 合并长回复分段后返回完整 JSON envelope",
            merged === longAction,
            merged.slice(0, 80)
        );
        check(
            "Qwen 合并时覆盖最近的分段而不只读最后一段",
            segmented.seen.indexOf(0) !== -1 && segmented.seen.indexOf(1) !== -1,
            JSON.stringify(segmented.seen)
        );

        const deduped = makeSegmentedProvider([chunks[0], chunks[0], chunks[1], chunks[2]]);
        const dedupedResult = await deduped.provider.getLastResponse();
        check(
            "Qwen 合并前去除重复渲染的分段，避免拼出两个 envelope",
            dedupedResult === longAction,
            dedupedResult.slice(0, 80)
        );

        const noMessages = makeSegmentedProvider([]);
        check("Qwen 没有助手消息时返回空回复", (await noMessages.provider.getLastResponse()) === "");

        const emptySegments = makeSegmentedProvider(["", "   "]);
        check(
            "Qwen 分段均为空时返回空回复",
            (await emptySegments.provider.getLastResponse()).trim() === ""
        );
    }

    // ------------------------------------------------------------
    // 10. 平台特有方法仍然在位（钩子没把差异吃掉）
    // ------------------------------------------------------------
    {
        const deepseek = make(DeepSeekProvider);
        check(
            "DeepSeek 保留上传校验链路",
            typeof deepseek.countImageThumbs === "function" &&
                typeof deepseek.clearPendingAttachments === "function" &&
                typeof deepseek.uploadImages === "function"
        );

        const glm = make(GlmProvider);
        check("GLM 保留元素复用检测", typeof glm.detectReusedResponseKey === "function");

        const qwen = make(QwenProvider);
        check(
            "Qwen 保留生成状态判定",
            typeof qwen.getGenerationState === "function" &&
                typeof qwen.waitForGenerationComplete === "function"
        );

        check(
            "四个平台都实现了契约方法",
            [ChatGPTProvider, QwenProvider, DeepSeekProvider, GlmProvider].every((Provider) => {
                const instance = make(Provider);
                return ["start", "send", "close"].every(
                    (name) => typeof instance[name] === "function"
                );
            })
        );
    }

    // ------------------------------------------------------------
    // 11. GLM 的 fiber 兜底必须只向下遍历，不能爬到用户消息
    // ------------------------------------------------------------
    {
        const glm = make(GlmProvider);
        let capturedFn = null;
        let capturedArg = null;
        const action = JSON.stringify({ action: "read", params: { path: "a.js" } });
        const fakeHandle = {
            evaluate: async (fn, arg) => {
                capturedFn = fn;
                capturedArg = arg;
                return {
                    top: { value: action },
                    candidates: [{ value: action }, { value: "正文文本".repeat(12) }],
                    totalCandidates: 2,
                };
            },
        };
        const out = await glm.extractFromReactFiber(fakeHandle);

        check(
            "GLM fiber 兜底用只向下的 collectChildFiberCandidate",
            capturedFn === collectChildFiberCandidate,
            capturedFn === collectFiberCandidates ? "仍是三向 BFS" : ""
        );
        check(
            "GLM fiber 兜底不再依赖 action 标签清单参数",
            capturedArg === undefined,
            JSON.stringify(capturedArg)
        );
        check(
            "GLM fiber 兜底返回数组且保留 JSON 动作与正文",
            Array.isArray(out) && out.length === 2 && out[0].value === action
        );

        // evaluate 抛错时要降级为空数组，不能让兜底把整轮取回复带崩
        const throwingHandle = {
            evaluate: async () => {
                throw new Error("detached");
            },
        };
        const degraded = await glm.extractFromReactFiber(throwingHandle);
        check("GLM fiber 兜底异常时返回空数组", Array.isArray(degraded) && degraded.length === 0);

        // z.ai 会把 loading 动画的内联 CSS 作为 children prop 挂在消息上，
        // 必须过滤掉，否则 extractOne 会把 CSS 当正文返回。
        const cssNoise =
            ".thinking-pulse { animation: thinking-pulse 1.6s ease-in-out; --uib-size: 28px; } @keyframes thinking-pulse { 0% { opacity: 0.3; } 50% { opacity: 1; } }";
        const readAction = JSON.stringify({ action: "read", params: { path: "b.js" } });
        const body = "正常正文内容一段".repeat(4);
        const noisyHandle = {
            evaluate: async () => ({
                top: { value: cssNoise },
                candidates: [
                    { value: cssNoise },
                    { value: readAction },
                    { value: body },
                ],
                totalCandidates: 3,
            }),
        };
        const filtered = await glm.extractFromReactFiber(noisyHandle);
        check(
            "GLM fiber 兜底过滤掉 CSS 噪声",
            filtered.length === 2 && !filtered.some((c) => c.value === cssNoise),
            JSON.stringify(filtered.map((c) => c.value.slice(0, 20)))
        );
        check(
            "GLM fiber 兜底保留 JSON 动作与正文",
            filtered.some((c) => c.value === readAction) &&
                filtered.some((c) => c.value === body)
        );

        const actionWithCss = cssNoise + "\n" + readAction;
        const cssActionHandle = {
            evaluate: async () => ({
                top: { value: actionWithCss },
                candidates: [{ value: actionWithCss }],
                totalCandidates: 1,
            }),
        };
        const keptAction = await glm.extractFromReactFiber(cssActionHandle);
        check(
            "GLM fiber 兜底不把带 JSON envelope 的候选当 CSS 噪声",
            keptAction.length === 1 && keptAction[0].value === actionWithCss
        );

        // 其他平台不应被这次覆盖影响：基类仍用三向 collectFiberCandidates
        const deepseek = make(DeepSeekProvider);
        let baseFn = null;
        await deepseek.extractFromReactFiber({
            evaluate: async (fn) => {
                baseFn = fn;
                return [];
            },
        });
        check("DeepSeek 仍用基类三向扫描（未被 GLM 覆盖污染）", baseFn === collectFiberCandidates);
    }

    // ------------------------------------------------------------
    // 12. ChatGPT 复用页面落在旧会话时，新任务自动开一条全新会话
    //     （失声会话对长短消息都不出正文，重试无法自救）
    // ------------------------------------------------------------
    {
        function makeFakePage(url, gotoError) {
            const state = {
                currentUrl: url,
                gotos: [],
                url() {
                    return state.currentUrl;
                },
                async goto(target) {
                    state.gotos.push(target);
                    if (gotoError) {
                        throw gotoError;
                    }
                    state.currentUrl = target;
                },
                isClosed() {
                    return false;
                },
                async bringToFront() {},
            };
            return state;
        }

        async function startWith(opts) {
            const provider = new ChatGPTProvider(
                Object.assign({ autoStart: false }, opts.providerOpts || {})
            );
            const page = makeFakePage(opts.pageUrl, opts.gotoError);
            provider.checkCdpServer = async () => true;
            provider.connectCdp = async () => ({ contexts: () => [{}] });
            provider.ensurePage = async () => {
                provider.page = page;
            };
            provider.waitForInput = async () => {};
            await provider.start();
            return { provider, page };
        }

        const OLD = "https://chatgpt.com/c/6b050548-4140-83ec-986e-1d69ec04548a";

        const fresh = await startWith({ pageUrl: OLD });
        check(
            "新任务复用旧会话页时自动 goto 首页开新会话",
            fresh.page.gotos.length === 1 && fresh.page.gotos[0] === "https://chatgpt.com",
            JSON.stringify(fresh.page.gotos)
        );
        check(
            "开新会话后清掉被基类回写的旧会话 id",
            fresh.provider.conversationId === null &&
                fresh.provider.currentConversationId === null,
            JSON.stringify({
                conversationId: fresh.provider.conversationId,
                currentConversationId: fresh.provider.currentConversationId,
            })
        );

        const explicit = await startWith({
            pageUrl: OLD,
            providerOpts: { conversationId: "6b050548-4140-83ec-986e-1d69ec04548a" },
        });
        check(
            "显式续接会话时不重置（仍留在指定会话）",
            explicit.page.gotos.length === 0 &&
                explicit.provider.conversationId === "6b050548-4140-83ec-986e-1d69ec04548a"
        );

        const homepage = await startWith({ pageUrl: "https://chatgpt.com/" });
        check(
            "复用页面本来就在首页时不做多余跳转",
            homepage.page.gotos.length === 0
        );

        const disabled = await startWith({
            pageUrl: OLD,
            providerOpts: { freshChatOnStart: false },
        });
        check(
            "freshChatOnStart=false 时保留旧行为（不自动跳转）",
            disabled.page.gotos.length === 0
        );

        // 跳转失败不能把整轮任务带崩：最坏退回在现有页面上重试
        let failingThrew = null;
        let failingResult = null;
        try {
            failingResult = await startWith({
                pageUrl: OLD,
                gotoError: new Error("navigation blocked"),
            });
        } catch (error) {
            failingThrew = error;
        }
        check(
            "首页跳转失败时 start() 不抛错、退回原页面",
            failingThrew === null && !!failingResult && failingResult.page.gotos.length === 1,
            failingThrew ? failingThrew.message : ""
        );
    }

    // ------------------------------------------------------------
    // 13. ChatGPT 提交必须以「输入框真的清空」为准，不能以「按键没抛错」为准
    //
    // 真机踩到的坑：新会话里 Enter 按下去了，但编辑器未就绪、没提交，
    // 1821 字符一直留在输入框，user 消息 0 条，然后一路静等到整轮超时。
    // 正确行为是逐级降级，每级都用输入清空来验收，全失败就抛错交给重试。
    // ------------------------------------------------------------
    {
        const SEND_SEL = 'button[aria-label="发送"]';

        function makeSender(opts) {
            const log = [];
            const clears = (opts.clears || []).slice();
            let clearCalls = 0;
            const provider = new ChatGPTProvider({ autoStart: false });

            provider.page = {
                keyboard: {
                    press: async (key) => {
                        log.push("keyboard:" + key);
                    },
                },
                locator: (selector) => {
                    const handle = {
                        count: async () => (selector === SEND_SEL && opts.button ? 1 : 0),
                        first() {
                            return handle;
                        },
                        isVisible: async () => Boolean(opts.button),
                        click: async () => {
                            log.push("click:" + selector);
                        },
                    };
                    return handle;
                },
            };
            provider.findVisibleInput = async () => ({
                press: async () => {
                    log.push("input-enter");
                },
            });
            provider.waitForInputClear = async () => {
                clearCalls += 1;
                return clears.length ? clears.shift() === true : false;
            };

            return { provider, log, clearCalls: () => clearCalls };
        }

        // A. 回车即清空：只发一次键盘回车，不去点按钮
        const okSender = makeSender({ clears: [true], button: true });
        let okThrew = null;
        try {
            await okSender.provider.deliverMessage();
        } catch (error) {
            okThrew = error;
        }
        check(
            "回车生效时只按一次键盘回车、不点发送按钮",
            okThrew === null &&
                okSender.log.length === 1 &&
                okSender.log[0] === "keyboard:Enter",
            JSON.stringify(okSender.log)
        );

        // B. 回车没清空，降级点发送按钮后清空：必须点中，且只点一次
        const btnSender = makeSender({ clears: [false, true], button: true });
        let btnThrew = null;
        try {
            await btnSender.provider.deliverMessage();
        } catch (error) {
            btnThrew = error;
        }
        const clicks = btnSender.log.filter((item) => item.indexOf("click:") === 0);
        check(
            "回车未清空时降级点发送按钮并成功",
            btnThrew === null && clicks.length === 1 && clicks[0] === "click:" + SEND_SEL,
            JSON.stringify(btnSender.log)
        );
        check(
            "降级后仍以输入清空作为验收（共检测两次）",
            btnSender.clearCalls() === 2,
            "calls=" + btnSender.clearCalls()
        );

        // C. 全都不清空：必须抛错，不能静默返回（否则就是 420s 空等）
        const deadSender = makeSender({ clears: [false, false], button: false });
        let deadThrew = null;
        try {
            await deadSender.provider.deliverMessage();
        } catch (error) {
            deadThrew = error;
        }
        check("所有提交方式都失效时抛错而不是静默返回", deadThrew !== null);
        check(
            "抛错信息含 did not take effect（step.js 据此走限流冷却）",
            Boolean(deadThrew) && /did not take effect/.test(deadThrew.message),
            deadThrew ? deadThrew.message.slice(0, 80) : ""
        );
        check(
            "失败前仍尝试过输入元素回车这一级",
            deadSender.log.indexOf("input-enter") !== -1,
            JSON.stringify(deadSender.log)
        );
    }

    // ------------------------------------------------------------
    // 等待回复期间页面关闭：自愈 + 重发
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider);
        let alive = false;
        provider.isPageAlive = () => alive;
        provider.ensurePageAlive = async () => {
            alive = true;
            return true;
        };

        let threw = null;
        try {
            await provider.handlePageClosedWhileWaiting("unit-test");
        } catch (error) {
            threw = error;
        }
        check(
            "页面救回来后抛 PAGE_RECOVERED，交给 send 重发",
            threw && threw.code === PAGE_RECOVERED_CODE,
            threw && threw.code
        );
        check(
            "PAGE_RECOVERED 同时被两个判定函数识别",
            provider.isPageRecoveredError(threw) && provider.isPageUnavailableError(threw)
        );
    }

    {
        const provider = make(ChatGPTProvider);
        provider.isPageAlive = () => false;
        provider.ensurePageAlive = async () => false;

        let threw = null;
        try {
            await provider.handlePageClosedWhileWaiting("unit-test");
        } catch (error) {
            threw = error;
        }
        check(
            "页面救不回来抛 PAGE_CLOSED",
            threw && threw.code === PAGE_CLOSED_CODE,
            threw && threw.code
        );
        check(
            "PAGE_CLOSED 只被 isPageUnavailableError 识别",
            provider.isPageUnavailableError(threw) && !provider.isPageRecoveredError(threw)
        );
    }

    {
        // 自愈后 send 重发整条消息，并重建快照基线（否则会拿旧回复当结果）
        const provider = make(ChatGPTProvider);
        const order = [];
        let snapshots = 0;
        let collects = 0;
        provider.isPageAlive = () => true;
        provider.refreshConversationId = () => order.push("refresh");
        provider.captureResponseSnapshot = async () => {
            snapshots += 1;
            order.push("snapshot" + snapshots);
            return { count: snapshots, text: "" };
        };
        provider.insertMessage = async () => order.push("insert");
        provider.deliverMessage = async () => order.push("deliver");
        provider.afterDelivered = async () => order.push("after");
        provider.collectResponse = async (before) => {
            collects += 1;
            order.push("collect" + collects);
            if (collects === 1) {
                const error = new Error("page recovered while waiting for response");
                error.code = PAGE_RECOVERED_CODE;
                throw error;
            }
            check("重发后快照基线已重建", before.count === 2, "count=" + before.count);
            return "answer-2";
        };

        const response = await provider.send("hi");
        check("自愈后重发并返回新回复", response === "answer-2", response);
        check(
            "重发执行两轮完整发送时序",
            order.join(",") ===
                "snapshot1,insert,deliver,after,refresh,collect1,snapshot2,insert,deliver,after,refresh,collect2,refresh",
            order.join(",")
        );
    }

    {
        // 连续自愈有上限，不能无限重发
        const provider = make(ChatGPTProvider);
        provider.isPageAlive = () => true;
        provider.refreshConversationId = () => {};
        provider.captureResponseSnapshot = async () => ({ count: 0, text: "" });
        provider.insertMessage = async () => {};
        provider.deliverMessage = async () => {};
        provider.afterDelivered = async () => {};
        let collects = 0;
        provider.collectResponse = async () => {
            collects += 1;
            const error = new Error("page recovered");
            error.code = PAGE_RECOVERED_CODE;
            throw error;
        };

        let threw = null;
        try {
            await provider.send("hi");
        } catch (error) {
            threw = error;
        }
        check(
            "连续自愈到上限后停止重发",
            threw !== null && collects === 2,
            "collects=" + collects
        );
    }

    {
        // Gemini：页面不可用错误不能被 collectResponse 降级吞掉
        const provider = make(GeminiProvider);
        provider.isPageAlive = () => true;
        let startCalled = false;
        provider.waitForNewResponseKey = async () => {
            const error = new Error("page was closed while waiting for response");
            error.code = PAGE_RECOVERED_CODE;
            throw error;
        };
        provider.waitForResponseStart = async () => {
            startCalled = true;
            return true;
        };
        provider.waitForFinalResponse = async () => "stale";

        let threw = null;
        try {
            await provider.collectResponse({ keys: [], count: 0, text: "" });
        } catch (error) {
            threw = error;
        }
        check(
            "Gemini 不吞掉页面恢复错误、不降级抓旧回复",
            threw && threw.code === PAGE_RECOVERED_CODE && !startCalled,
            threw && threw.code
        );
    }

    {
        // Gemini：键没变化时不能再取最后一条历史回复
        const provider = make(GeminiProvider);
        provider.isPageAlive = () => true;
        provider.waitForNewResponseKey = async () => {
            throw new Error("key detection failed");
        };
        provider.waitForResponseStart = async () => true;
        provider.getAssistantMessageKeys = async () => ["gemini:0:3:old"];

        let threw = null;
        try {
            await provider.collectResponse({
                keys: ["gemini:0:3:old"],
                count: 1,
                text: "old answer",
            });
        } catch (error) {
            threw = error;
        }
        check(
            "Gemini 无新键时抛 NO_NEW_RESPONSE，不取最后一条旧回复",
            threw && threw.code === "NO_NEW_RESPONSE",
            threw && threw.code
        );
    }

    {
        // Gemini 快照要等消息列表稳定，不能把加载中的历史回复当成基线
        const provider = make(GeminiProvider);
        const reads = [[], ["gemini:0:3:old"], ["gemini:0:3:old"], ["gemini:0:3:old"]];
        let index = 0;
        provider.getAssistantMessageKeys = async () =>
            reads[Math.min(index++, reads.length - 1)];
        provider.getLastResponse = async () => "old answer";
        provider.sleep = async () => {};

        const snapshot = await provider.captureResponseSnapshot();
        check(
            "Gemini 快照等键列表稳定后才返回",
            snapshot.keys.length === 1 && index >= 4 && snapshot.text === "old answer",
            "reads=" + index
        );
    }

    // ------------------------------------------------------------
    // collectResponseByKey：三平台兜底策略差异
    // ------------------------------------------------------------
    {
        // GLM：键检测失败但列表里有键时，退回最后一条
        const provider = make(GlmProvider);
        provider.isPageAlive = () => true;
        provider.waitForNewResponseKey = async () => {
            throw new Error("key detection failed");
        };
        provider.waitForResponseStart = async () => {};
        provider.getAssistantMessageKeys = async () => ["glm:0:a", "glm:1:b"];
        provider.waitForFinalResponse = async (getResponse) => getResponse();
        provider.getResponseByKey = async (key) => "answer for " + key;

        const value = await provider.collectResponse({ keys: ["glm:0:a"], count: 1, text: "old" });
        check("GLM 键检测失败后退回最后一条", value === "answer for glm:1:b", value);
    }

    {
        // DeepSeek：没找到新键时返回空串并把活动键记到 provider
        const provider = make(DeepSeekProvider);
        provider.isPageAlive = () => true;
        provider.waitForNewResponseKey = async () => {
            throw new Error("key detection failed");
        };
        provider.waitForResponseStart = async () => {};
        provider.getAssistantMessageKeys = async () => ["k0", "k1"];
        provider.waitForFinalResponse = async (getResponse) => getResponse();
        provider.getResponseByKey = async (key) => "answer for " + key;

        // 降级时按"值不在旧列表里"找到 k1，并记录到 provider 供后续分段续读使用
        const value = await provider.collectResponse({ keys: ["k0"], count: 1, text: "old" });
        check("DeepSeek 降级时按值找到新键", provider.activeResponseKey === "k1");
        check("DeepSeek 找到新键时取到该键的回复", value === "answer for k1", value);

        // 真的一个键都没找到时返回空串（不做 fallbackToLast，避免读到旧回复）
        const provider2 = make(DeepSeekProvider);
        provider2.isPageAlive = () => true;
        provider2.waitForNewResponseKey = async () => {
            throw new Error("key detection failed");
        };
        provider2.waitForResponseStart = async () => {};
        provider2.getAssistantMessageKeys = async () => ["k0"];
        provider2.waitForFinalResponse = async (getResponse) => getResponse();
        const value2 = await provider2.collectResponse({ keys: ["k0"], count: 1, text: "old" });
        check("DeepSeek 完全没有新键时返回空串", value2 === "");
    }

    // ------------------------------------------------------------
    // 上提的公共 helper：文本摘要键 / 前缀索引 / 复用检测 / 快照组装
    // ------------------------------------------------------------
    {
        const provider = make(GeminiProvider);
        provider.isPageAlive = () => true;
        provider.page = {
            locator: (selector) => ({
                evaluateAll: async (fn, prefix) =>
                    fn(
                        [
                            { textContent: "  hello  " },
                            { textContent: "world" },
                        ],
                        prefix
                    ),
                count: async () => 2,
            }),
        };

        const keys = await provider.getTextHashKeys("x", "gemini:");
        check("文本摘要键带平台前缀", keys.length === 2 && keys[0].startsWith("gemini:0:"));
        check("文本摘要键压缩空白", keys[0].indexOf("hello") !== -1);
        check("合法前缀键解析出索引", (await provider.getIndexFromPrefixedKey(keys[1], "gemini:", "x")) === 1);
        check("错误前缀返回 -1", (await provider.getIndexFromPrefixedKey("glm:0:x", "gemini:", "x")) === -1);
        check("越界索引返回 -1", (await provider.getIndexFromPrefixedKey("gemini:9:x", "gemini:", "x")) === -1);
    }

    {
        const provider = make(GeminiProvider);
        provider.isPageAlive = () => true;
        provider.getResponseByKey = async () => "new answer";
        check(
            "复用检测：条数不变但末键变化则判定复用",
            (await provider.detectReusedByLastKey(["gemini:0:a"], ["gemini:0:b"])) === "gemini:0:b"
        );
        check(
            "复用检测：条数变化不判定复用",
            (await provider.detectReusedByLastKey(["gemini:0:a"], ["gemini:0:a", "gemini:1:b"])) === null
        );
        provider.getResponseByKey = async () => "";
        check(
            "复用检测：末键内容为空不判定复用",
            (await provider.detectReusedByLastKey(["gemini:0:a"], ["gemini:0:b"])) === null
        );
        provider.getResponseByKey = async () => "new answer";

        provider.getLastResponse = async () => "tail";
        const snapshot = await provider.buildKeySnapshot(["k0", "k1"]);
        check(
            "快照组装：键/条数/文本一致",
            snapshot.keys.length === 2 && snapshot.count === 2 && snapshot.text === "tail"
        );
    }

    // ------------------------------------------------------------
    // extractOneShared：DOM 优先、fiber 兜底的三条路径
    // ------------------------------------------------------------
    {
        function sharedProvider(domText, fiberCandidates) {
            const provider = make(GeminiProvider);
            provider.isPageAlive = () => true;
            provider.page = {
                locator: () => ({ count: async () => 3, nth: () => ({}) }),
            };
            provider.buildFromDom = async () => domText;
            provider.extractFromReactFiber = async () => fiberCandidates || [];
            return provider;
        }

        check(
            "共享提取：DOM 里的 JSON 候选优先返回",
            (await sharedProvider('```json\n{"action":"read","params":{}}\n```').extractOneShared(0, "x"))
                .indexOf('"action"') !== -1
        );
        check(
            "共享提取：DOM 纯文本原样返回",
            (await sharedProvider("hello world").extractOneShared(1, "x")) === "hello world"
        );
        check(
            "共享提取：DOM 为空时从 fiber 捞 JSON",
            (await sharedProvider("", [
                { value: '{"action":"done","params":{}}' },
            ]).extractOneShared(1, "x")).indexOf('"action"') !== -1
        );

        const outOfRange = sharedProvider("hello");
        outOfRange.page = { locator: () => ({ count: async () => 1 }) };
        check("共享提取：越界索引返回空", (await outOfRange.extractOneShared(5, "x")) === "");

        check(
            "三平台 extractOne 都委托到共享实现",
            [GeminiProvider, GlmProvider, DeepSeekProvider].every((Provider) => {
                const source = Provider.prototype.extractOne.toString();
                return source.indexOf("extractOneShared") !== -1;
            })
        );
    }

    // ------------------------------------------------------------
    // Qwen 生成结束：两种按钮状态都走一次（且仅一次）稳定等待
    // ------------------------------------------------------------
    {
        async function runFinish(state) {
            const provider = make(QwenProvider);
            provider.isPageAlive = () => true;
            let stableCalls = 0;
            provider.waitForStableResponse = async () => {
                stableCalls += 1;
                return "done";
            };
            provider.getGenerationState = async () => state;
            provider.sleep = async () => {};
            const value = await provider.waitForGenerationComplete(async () => "", {
                startTimeout: 50,
                finishTimeout: 50,
                pollInterval: 1,
            });
            return { value, stableCalls };
        }

        // 明确结束：stop 消失、send 出现
        const finished = await runFinish({ stopVisible: false, sendVisible: true });
        check("按钮明确结束时返回稳定等待结果", finished.value === "done");
        check("按钮明确结束时只调用一次稳定等待", finished.stableCalls === 1);

        // 超时/仍在生成：stop 仍可见
        const unfinished = await runFinish({ stopVisible: true, sendVisible: false });
        check("仍在生成时也走稳定等待", unfinished.value === "done");
        check("仍在生成时只调用一次稳定等待", unfinished.stableCalls === 1);
    }

    // ------------------------------------------------------------
    // Gemini readComposer：read 提前完成后要清掉 10s 定时器
    // ------------------------------------------------------------
    {
        const provider = make(GeminiProvider);
        provider.isPageAlive = () => true;
        provider.page = {
            evaluate: async () => "hello",
        };

        const realSetTimeout = global.setTimeout;
        const realClearTimeout = global.clearTimeout;
        let created = 0;
        let cleared = 0;
        let createdId = null;
        let clearedId = null;
        global.setTimeout = (fn, ms) => {
            created += 1;
            createdId = { fn, ms };
            return createdId;
        };
        global.clearTimeout = (id) => {
            cleared += 1;
            clearedId = id;
        };

        let value = null;
        try {
            value = await provider.readComposer();
        } finally {
            global.setTimeout = realSetTimeout;
            global.clearTimeout = realClearTimeout;
        }

        check("readComposer 返回输入框文本", value === "hello", JSON.stringify(value));
        check("创建了一个 10s 超时定时器", created === 1 && createdId.ms === 10000);
        check("read 提前完成后清理定时器", cleared === 1 && clearedId === createdId);
    }

    // ------------------------------------------------------------
    // DeepSeek 键定位：一次 evaluateAll，不再逐条 nth().evaluate() 往返
    // ------------------------------------------------------------
    {
        const provider = make(DeepSeekProvider);
        provider.isPageAlive = () => true;
        let evaluateAllCalls = 0;
        const elements = [
            { closest: () => ({ getAttribute: () => "k-0" }) },
            { closest: () => ({ getAttribute: () => "k-1" }) },
            { closest: () => ({ getAttribute: () => "k-2" }) },
        ];
        provider.page = {
            locator: () => ({
                evaluateAll: async (fn, wanted) => {
                    evaluateAllCalls += 1;
                    return fn(elements, wanted);
                },
            }),
        };

        const found = await provider.getAssistantIndexByKey("k-2");
        check("按稳定键定位到正确索引", found === 2, "index=" + found);
        check("只做一次 CDP 往返", evaluateAllCalls === 1, "calls=" + evaluateAllCalls);

        const missing = await provider.getAssistantIndexByKey("k-99");
        check("键不存在返回 -1", missing === -1, "index=" + missing);

        const empty = await provider.getAssistantIndexByKey("");
        check("空键短路，不查 DOM", empty === -1 && evaluateAllCalls === 2);
    }

    {
        // 无虚拟键的元素返回 null，不应匹配字符串键
        const provider = make(DeepSeekProvider);
        provider.isPageAlive = () => true;
        provider.page = {
            locator: () => ({
                evaluateAll: async (fn, wanted) =>
                    fn([{ closest: () => null }], wanted),
            }),
        };
        const found = await provider.getAssistantIndexByKey("index:0");
        check("无虚拟键元素不被 index: 键误匹配", found === -1, "index=" + found);
    }

    {
        // 选择器失效时降级返回 -1，不抛异常
        const provider = make(DeepSeekProvider);
        provider.isPageAlive = () => true;
        provider.page = {
            locator: () => ({
                evaluateAll: async () => {
                    throw new Error("selector gone");
                },
            }),
        };
        const found = await provider.getAssistantIndexByKey("k-1");
        check("键定位异常时安全降级为 -1", found === -1, "index=" + found);
    }

    // ------------------------------------------------------------
    // 自愈重连：旧 CDP 连接必须先断开，且不误清 chromeProcess
    // ------------------------------------------------------------
    {
        const provider = make(ChatGPTProvider);
        let closed = 0;
        const stale = {
            async close() {
                closed += 1;
            },
        };
        provider.browser = stale;
        let alive = false;
        provider.isPageAlive = () => alive;
        provider.connectCdp = async () => {
            alive = true;
            return { fresh: true };
        };
        provider.checkCdpServer = async () => true;
        provider.ensurePage = async () => {};
        provider.waitForInput = async () => {};
        provider.refreshConversationId = () => null;
        provider.currentConversationId = null;

        const recovered = await provider.ensurePageAlive();
        check("自愈成功后返回 true", recovered === true);
        check("重连前关闭旧 CDP 连接", closed === 1, "closed=" + closed);
        check("新连接已就位", provider.browser && provider.browser.fresh === true);
    }

    {
        // 关闭旧连接失败不能阻断重连（连接可能已随页面崩溃断开）
        const provider = make(ChatGPTProvider);
        provider.browser = {
            async close() {
                throw new Error("already disconnected");
            },
        };
        provider.isPageAlive = () => false;
        provider.checkCdpServer = async () => true;
        let alive = false;
        provider.connectCdp = async () => {
            alive = true;
            return { fresh: true };
        };
        provider.isPageAlive = () => alive;
        provider.ensurePage = async () => {};
        provider.waitForInput = async () => {};
        provider.refreshConversationId = () => null;
        provider.currentConversationId = null;

        const recovered = await provider.ensurePageAlive();
        check("旧连接 close 失败仍继续重连", recovered === true);
        check(
            "close 失败后新连接仍就位",
            provider.browser && provider.browser.fresh === true
        );
    }

    {
        // closeStaleBrowserConnection 不能像 close() 那样清掉 chromeProcess
        const provider = make(ChatGPTProvider);
        provider.browser = { async close() {} };
        provider.chromeProcess = { pid: 42 };
        await provider.closeStaleBrowserConnection();
        check(
            "关闭旧连接保留 chromeProcess 引用",
            provider.chromeProcess && provider.chromeProcess.pid === 42
        );
        check("关闭后 browser 引用清空", provider.browser === null);
    }

    // ------------------------------------------------------------------
    // Provider 关闭收敛：看门狗/stop 关闭 provider 后，在途等待循环必须
    // 在一个 poll 周期内抛 PROVIDER_CLOSED，不再自愈重连、不再重发。
    // 真机曾因缺少此机制，在 150s 超时后又自愈重发跑了 8 分钟。
    // ------------------------------------------------------------------
    {
        const provider = make(GeminiProvider);
        provider.page = { isClosed: () => false };
        provider.assertUsable("test"); // 未关闭时不抛
        await provider.close();
        let err = null;
        try {
            provider.assertUsable("test-after-close");
        } catch (error) {
            err = error;
        }
        check(
            "close 后 assertUsable 抛 PROVIDER_CLOSED",
            !!err && err.code === "PROVIDER_CLOSED"
        );
        check("close 后 isPageAlive 为 false", provider.isPageAlive() === false);
        check("close 同步置位（await 前即可见）", provider.isClosed() === true);
    }

    {
        const provider = make(GeminiProvider);
        provider.page = { isClosed: () => false };
        provider.browser = { contexts: () => [], async close() {} };
        await provider.close();
        // 关闭后即使 CDP 还活着，也绝不自愈重连
        const recovered = await provider.ensurePageAlive();
        check("close 后 ensurePageAlive 直接返回 false", recovered === false);
        check("close 后 browser 未被重新连接", provider.browser === null);
    }

    {
        // send() 的 catch：即使拿到一个陈旧的 PAGE_RECOVERED，
        // 只要 provider 已关闭就不能再重发。
        const provider = make(GeminiProvider);
        provider.page = { isClosed: () => false };
        let insertCount = 0;
        provider.captureResponseSnapshot = async () => ({ keys: [], count: 0, text: "" });
        provider.insertMessage = async () => {
            insertCount += 1;
        };
        provider.deliverMessage = async () => {};
        provider.afterDelivered = async () => {};
        provider.refreshConversationId = () => null;
        provider.collectResponse = async () => {
            await provider.close();
            const error = new Error("stale recovered");
            error.code = "PAGE_RECOVERED";
            throw error;
        };
        let ensureReadyCalls = 0;
        provider.ensureReady = async () => {
            ensureReadyCalls += 1;
            if (provider.isClosed()) {
                throw new Error("ensureReady called after close");
            }
        };
        let threw = false;
        try {
            await provider.send("test");
        } catch (error) {
            threw = true;
        }
        check("close 发生在等待期时 send 直接抛出", threw === true);
        check("close 后不再重发消息", insertCount === 1, "inserts=" + insertCount);
        check("close 后不再调用 ensureReady 重连", ensureReadyCalls === 1, "calls=" + ensureReadyCalls);
    }

    {
        // collectResponseByKey 对所有 provider 都无条件重抛 PROVIDER_CLOSED，
        // 不受 rethrowPageUnavailable 开关影响。
        const provider = make(GeminiProvider);
        provider.waitForNewResponseKey = async () => {
            const error = new Error("closed");
            error.code = "PROVIDER_CLOSED";
            throw error;
        };
        let err = null;
        try {
            await provider.collectResponseByKey({ keys: [] });
        } catch (error) {
            err = error;
        }
        check(
            "collectResponseByKey 不吞掉 PROVIDER_CLOSED",
            !!err && err.code === "PROVIDER_CLOSED"
        );
    }

    console.log("\nTotal: " + pass + "/" + total);
    if (pass !== total) {
        process.exit(1);
    }
}

main().catch((error) => {
    console.error("测试脚本自身出错：" + error.stack);
    process.exit(1);
});
