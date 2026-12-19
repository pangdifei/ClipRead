// ClipRead — 页面侧显式导入协议状态机（Stage 2.3 §4.2 裁定 3/4、§10.3）
//
// 纯逻辑、零依赖：产品 app.js 与 tests/r2 门禁页加载同一份文件。
// 职责边界（设计冻结）：
//   - requestId  ：请求关联（响应/事件配对），页面加载内单调递增
//   - importOrder：文本应用顺序权威（与 requestId 同源递增；Host 不理解它）
//   - 记账与显示分离（§10.3）：requestResults 按 requestId 独立记账；
//     当前反馈行与 state.text 只允许“最新触发”的交付修改（裁定 4）
//   - 内容比较（裁定 2）：相同文本 → 不改文本、不增版本（“不重复朗读”由这里保证）
//
// 全局导出：window.ClipImport（浏览器）/ module.exports（node 单测可选）
(function (root) {
    "use strict";

    function failFeedback(reason) {
        switch (reason) {
            case "empty":                   return "剪贴板为空";
            case "non-text":                return "不是纯文本";
            case "busy":                    return "被占用，请重试";
            case "disconnected-clipboard":  return "剪贴板被占用";
            case "too-long":                return "文本过长，未导入";
            case "empty-after-normalize":   return "净化后无内容，未导入";   // Stage 2+ D18：页面本地 reason（不经 Host）
            case "normalize-failed":        return "处理失败，未导入";       // Stage 2+ D18：净化器异常（页面本地 reason）
            case "reader-fault":            return "朗读器未就绪，未导入";   // C 批：Reader 故障（页面本地 reason）
            case "timeout":                 return "导入失败：未连接 Host";
            default:                        return "导入失败：未连接 Host";
        }
    }

    function create() {
        var nextId = 0;        // requestId 与 importOrder 同源（§4.2 裁定 4）
        var latestOrder = 0;   // 最新触发序号（反馈行/文本应用的唯一权威）
        var issued = {};       // requestId → { order, status, result }
        var applied = {};      // 已应用过文本的 requestId（幂等去重）
        var results = {};      // requestResults：按 requestId 独立记账（§10.3）
        var feedback = "";     // 当前反馈行（仅最新触发可改）

        // 触发一次导入（按钮 / Ctrl+Shift+V 同路）
        function trigger() {
            var id = ++nextId;
            issued[id] = { order: id, status: "inflight", result: null };
            latestOrder = id;
            feedback = "导入中…";
            return { requestId: id, importOrder: id };
        }

        // clip.read RPC 响应到达（ok:true → 等待交付；ok:false → 失败反馈）
        function onResponse(requestId, resp) {
            var rec = issued[requestId];
            if (!rec) return { known: false };
            var isLatest = rec.order === latestOrder;
            if (resp && resp.ok) {
                if (rec.status === "inflight") rec.status = "waiting";
                return { known: true, latest: isLatest, feedback: null };
            }
            rec.status = "failed";
            var reason = (resp && resp.reason) || "error";
            rec.result = { ok: false, reason: reason };
            results[requestId] = rec.result;
            if (isLatest) feedback = failFeedback(reason);
            return { known: true, latest: isLatest,
                     feedback: isLatest ? feedback : null };
        }

        // RPC 3s 超时（页面侧上报；迟到的合法响应会被连接层丢弃）
        function onRpcTimeout(requestId) {
            return onResponse(requestId, { ok: false, reason: "timeout" });
        }

        // 交付事件到达（clipboard.changed 定向事件 / sync 对账补发）
        // currentText = 页面当前 state.text；返回本次交付的处置决定。
        function onDelivery(data, currentText) {
            var rid = data.requestId;
            var rec = issued[rid];
            if (!rec) return { accept: false, reason: "not-issued" };   // 防御：非本页请求
            if (applied[rid]) return { accept: false, reason: "duplicate" };  // 幂等去重
            applied[rid] = true;
            rec.status = "done";
            var n = typeof data.length === "number" ? data.length
                  : (typeof data.text === "string" ? data.text.length : 0);
            rec.result = { ok: true, length: n };
            results[rid] = rec.result;                 // 记账：迟到请求也更新（§10.3）

            var isLatest = rec.order === latestOrder;
            if (!isLatest) {
                // 裁定 4：旧请求的迟到交付只记账——不改文本、不触发朗读、不动反馈行
                return { accept: true, apply: false, accountingOnly: true };
            }
            var same = data.text === currentText;      // 裁定 2：内容比较在页面侧
            if (data.truncated) feedback = "已截断（" + n + " 字）";
            else if (same)      feedback = "已导入 " + n + " 字（内容未变）";
            else                feedback = "已导入 " + n + " 字";
            return { accept: true, apply: !same, sameContent: same,
                     text: data.text, feedback: feedback };
        }

        return {
            trigger: trigger,
            onResponse: onResponse,
            onRpcTimeout: onRpcTimeout,
            onDelivery: onDelivery,
            getFeedback: function () { return feedback; },
            getLatestOrder: function () { return latestOrder; },
            requestResult: function (requestId) { return results[requestId] || null; },
            isIssued: function (requestId) { return !!issued[requestId]; }
        };
    }

    var api = { create: create, failFeedback: failFeedback };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) root.ClipImport = api;
})(typeof window !== "undefined" ? window : null);
