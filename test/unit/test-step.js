/**
单步执行（agent/step.js）单测

用假 Agent 驱动，不碰浏览器、不碰真实 runtime：
覆盖「正常一轮 / 终止语义 / 发送失败重试 / 解析失败 / 动作失败」五条出口，
这五条正是 run() 主循环唯一需要区分的分支。
*/

const { runStep } = require("../../agent/step");
const { getDonePrompt } = require("../../prompts/done-prompt");
const { getJsonErrorPrompt } = require("../../prompts/json-error-prompt");

const INVALID_JSON_REPLY = "这不是 JSON";
const PARSE_ERROR_MESSAGE =
    'JSON action must be an object with string "action" and object "params"';

let pass = 0;
let total = 0;

function check(name, ok, detail) {
    total += 1;
    if (ok) {
        pass += 1;
    }
    console.log((ok ? "PASS" : "FAIL") + " - " + name + (detail ? "  [" + detail + "]" : ""));
}

function hasLegacyActionMarkup(text) {
    return /<\/?[a-zA-Z][^>]*>|<!\[CDATA\[/.test(String(text || ""));
}

/** 假 Agent：只实现 step.js 文档里约定的字段。 */
function makeAgent(overrides = {}) {
    const events = [];
    const agent = {
        step: 1,
        status: "running",
        stopRequested: false,
        // 本文件围绕 JSON 协议写死；生产默认协议是 xml，这里显式声明以固定行为。
        protocol: "json",
        answer: null,
        history: [],
        events,
        emitEvent(type, data = {}) {
            events.push({ type, data });
        },
        syncConversationId() {
            return null;
        },
        async uploadArtifacts(result) {
            return result;
        },
        resolveActionDefinition(name) {
            if (name === "answer") {
                return { meta: { terminal: "answer" } };
            }
            if (name === "done") {
                return { meta: { terminal: "end" } };
            }
            return { meta: { terminal: null } };
        },
        runtime: {
            async run() {
                return { ok: true, action: "read", content: "hello" };
            },
        },
        provider: {
            async send() {
                return '{"action":"read","params":{"path":"a.txt"}}';
            },
        },
        ...overrides,
    };
    return agent;
}

async function main() {
    // ------------------------------------------------------------
    // 1. 正常一轮：解析成功 → 执行成功 → 准备下一轮提示词
    // ------------------------------------------------------------
    {
        const agent = makeAgent();
        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("正常一轮不终止", result.stop === false);
        check(
            "正常一轮给出下一轮提示词",
            typeof result.prompt === "string" && result.prompt.length > 0
        );
        check("历史被记录", agent.history.length === 1, "len=" + agent.history.length);
        check(
            "历史保留 action/params 信封",
            agent.history[0].action.action === "read" &&
                agent.history[0].action.params.path === "a.txt"
        );
        check(
            "下一轮提示词要求 JSON 动作",
            result.prompt.includes("JSON") && result.prompt.includes('{"action":"')
        );
        check("下一轮提示词不含 XML/CDATA 动作", !hasLegacyActionMarkup(result.prompt));
        check(
            "事件顺序完整",
            agent.events.map((item) => item.type).join(",") ===
                "provider.request,provider.response,action.parsed,runtime.result",
            agent.events.map((item) => item.type).join(",")
        );
    }

    // ------------------------------------------------------------
    // 2. 终止语义 answer：写入 answer 并给出收尾提示词
    // ------------------------------------------------------------
    {
        const agent = makeAgent({
            runtime: {
                async run() {
                    return { ok: true, action: "answer", content: "最终答案" };
                },
            },
            provider: {
                async send() {
                    return '{"action":"answer","params":{"content":"最终答案"}}';
                },
            },
        });

        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("answer 不终止循环", result.stop === false);
        check("answer 被写入", agent.answer === "最终答案", String(agent.answer));
        check(
            "发出 answer 事件",
            agent.events.some((item) => item.type === "answer")
        );
        check(
            "answer 后给出 done JSON 提示词",
            result.prompt === getDonePrompt() &&
                result.prompt.includes('{"action":"done","params":{}}')
        );
    }

    // ------------------------------------------------------------
    // 3. 终止语义 end：直接停止
    // ------------------------------------------------------------
    {
        const agent = makeAgent({
            runtime: {
                async run() {
                    return { ok: true, action: "done" };
                },
            },
            provider: {
                async send() {
                    return '{"action":"done","params":{}}';
                },
            },
        });

        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("end 直接终止", result.stop === true);
        check("end 不再给提示词", result.prompt === null);
    }

    // ------------------------------------------------------------
    // 4. 发送失败：计数 +1，未达上限时继续
    // ------------------------------------------------------------
    {
        const state = { count: 0, max: 3 };
        const agent = makeAgent({
            provider: {
                async send() {
                    throw new Error("boom");
                },
            },
        });

        const result = await runStep(agent, { prompt: "PROMPT", providerErrorState: state });

        check("发送失败计数递增", state.count === 1, "count=" + state.count);
        check("未达上限不终止", result.stop === false);
        check("给出错误提示词", typeof result.prompt === "string" && result.prompt.length > 0);
        check(
            "发送失败提示词要求 JSON 动作对象",
            result.prompt.includes("JSON") && result.prompt.includes("动作对象")
        );
        check("发送失败提示词不含 XML/CDATA 动作", !hasLegacyActionMarkup(result.prompt));
        check(
            "发出重试事件",
            agent.events.some((item) => item.type === "provider.retry")
        );
    }

    // ------------------------------------------------------------
    // 5. 发送失败达到上限：抛出，交由 run() 收尾
    // ------------------------------------------------------------
    {
        const state = { count: 2, max: 3 };
        const agent = makeAgent({
            provider: {
                async send() {
                    throw new Error("boom");
                },
            },
        });

        let thrown = null;
        try {
            await runStep(agent, { prompt: "PROMPT", providerErrorState: state });
        } catch (error) {
            thrown = error;
        }

        check("达到上限抛错", thrown !== null);
        check(
            "错误信息包含失败次数",
            thrown && thrown.message.indexOf("3 consecutive times") !== -1,
            thrown && thrown.message
        );
    }

    // ------------------------------------------------------------
    // 5b. 最后一次失败不再白等退避 / 限流冷却
    // ------------------------------------------------------------
    {
        const state = { count: 2, max: 3 };
        // 限流冷却设大，若仍然先 sleep 会明显拖慢测试，用耗时证明它被跳过。
        const agent = makeAgent({
            throttleCooldownMs: 3000,
            retryJitter: 0,
            provider: {
                async send() {
                    const error = new Error("EMPTY_RESPONSE");
                    error.code = "EMPTY_RESPONSE";
                    throw error;
                },
            },
        });

        const start = Date.now();
        let thrown = null;
        try {
            await runStep(agent, { prompt: "PROMPT", providerErrorState: state });
        } catch (error) {
            thrown = error;
        }
        const elapsed = Date.now() - start;

        check("达到上限仍抛错", thrown !== null);
        check("最后一次失败不等待冷却", elapsed < 1000, "elapsed=" + elapsed + "ms");
        check(
            "重试事件仍记录了冷却值（只是不执行）",
            agent.events.some(
                (item) => item.type === "provider.retry" && item.data.delay >= 3000
            )
        );
    }

    // ------------------------------------------------------------
    // 6. 已停止：不再发送，直接返回终止
    // ------------------------------------------------------------
    {
        let sent = false;
        const agent = makeAgent({
            stopRequested: true,
            provider: {
                async send() {
                    sent = true;
                    return '{"action":"read","params":{"path":"a.txt"}}';
                },
            },
        });

        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("停止后仍发送（发送前判定在响应后）", sent === true);
        check("停止后返回终止", result.stop === true);
    }

    // ------------------------------------------------------------
    // 7. 解析失败：给出 JSON 纠错提示词
    // ------------------------------------------------------------
    {
        const agent = makeAgent({
            provider: {
                async send() {
                    return INVALID_JSON_REPLY;
                },
            },
        });

        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("解析失败不终止", result.stop === false);
        check(
            "解析失败给出纠错提示词",
            typeof result.prompt === "string" && result.prompt.length > 0
        );
        check(
            "解析失败使用 JSON 纠错模板",
            result.prompt === getJsonErrorPrompt(new Error(PARSE_ERROR_MESSAGE))
        );
        check(
            "纠错提示词要求 action/params 结构",
            result.prompt.includes('{"action":"read","params":{"path":"."}}')
        );
        check("纠错提示词不含 XML/CDATA 动作", !hasLegacyActionMarkup(result.prompt));
        check(
            "发出解析错误事件",
            agent.events.some((item) => item.type === "action.parse_error")
        );
    }

    // ------------------------------------------------------------
    // 8. 动作执行抛错：折算为失败结果，仍走下一轮
    // ------------------------------------------------------------
    {
        const agent = makeAgent({
            runtime: {
                async run() {
                    throw new Error("runtime boom");
                },
            },
        });

        const result = await runStep(agent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 3 },
        });

        check("动作抛错不终止", result.stop === false);
        check(
            "历史记录为 runtime_error",
            agent.history.length === 1 && agent.history[0].result.action === "runtime_error",
            JSON.stringify(
                agent.history[0] && agent.history[0].result && agent.history[0].result.action
            )
        );
    }

    // ------------------------------------------------------------
    // 9. 补发提示词跟随会话变体（step 必须把 agent.promptVariant 透传下去）
    //
    // 旧版这两段是单一固定文本，同样的字句反复发送，是"脚本在批量调用"的
    // 典型特征。变体在 agent-core 抽签后存在 agent.promptVariant 上，若 step
    // 忘了透传，抽签就形同虚设，这里把它变成红灯。
    // ------------------------------------------------------------
    {
        const { getSendErrorPrompt } = require("../../prompts/send-error-prompt");

        const variantAgent = makeAgent({
            promptVariant: 2,
            provider: {
                async send() {
                    throw new Error("boom");
                },
            },
        });
        const sendResult = await runStep(variantAgent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 5 },
        });
        const expectedSend = getSendErrorPrompt(new Error("boom"), { variant: 2 });
        check(
            "发送失败提示词跟随会话变体",
            sendResult.prompt === expectedSend,
            "got=" + JSON.stringify(String(sendResult.prompt).trim().slice(0, 20))
        );
        check(
            "发送失败提示词与索引 0 不同",
            sendResult.prompt !== getSendErrorPrompt(new Error("boom"), { variant: 0 })
        );

        const jsonVariantAgent = makeAgent({
            promptVariant: 2,
            provider: {
                async send() {
                    return INVALID_JSON_REPLY;
                },
            },
        });
        const jsonResult = await runStep(jsonVariantAgent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 5 },
        });
        const parseError = new Error(PARSE_ERROR_MESSAGE);
        const expectedJson = getJsonErrorPrompt(parseError, { variant: 2 });
        check("格式错误提示词跟随会话变体", jsonResult.prompt === expectedJson);
        check(
            "格式错误提示词与索引 0 不同",
            jsonResult.prompt !== getJsonErrorPrompt(parseError, { variant: 0 })
        );

        // 未设置 promptVariant（老调用方 / 直接构造的 Agent）必须退回索引 0
        const noVariantAgent = makeAgent({
            provider: {
                async send() {
                    throw new Error("boom");
                },
            },
        });
        const fallback = await runStep(noVariantAgent, {
            prompt: "PROMPT",
            providerErrorState: { count: 0, max: 5 },
        });
        check(
            "未设置变体时退回索引 0",
            fallback.prompt === getSendErrorPrompt(new Error("boom"), { variant: 0 })
        );
    }

    console.log("");
    console.log("Total: " + pass + "/" + total);

    if (pass !== total) {
        process.exit(1);
    }
}

main().catch((error) => {
    console.error("FAILED: " + error.message);
    process.exit(1);
});
