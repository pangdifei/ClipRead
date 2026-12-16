"use strict";
// ============================================================================
// ClipRead Stage 2+ 第二批第二步：import.js 失败路径幂等验证
// （设计 §9.5 M1–M6，D18 附带；§6.6.1 状态机兼容性结论的测试固化）
// 运行：node app/tests/test-import-fail.js  →  退出码 0 = 全部通过；1 = 有失败
//
// 前提（D18）：import.js 状态机零改动——本测试不改状态机，只证明既有机制
//（onResponse 幂等 / applied 不置位 / trigger 无锁）覆盖净化失败路径。
// M6 的净化步骤按 §9.3 注以 mock 注入（D12 净化器异常在真实输入下不应抛错；
// app.js 的 processIncomingText 依赖 DOM 不可在 node 加载，此处按 §6.6 D18
// 契约复现「失败 → imp.onResponse 结束请求，绝不交 onDelivery」的链结构）。
// ============================================================================
const assert = require("assert");

const { create } = require("../web/js/import.js");

const results = [];
let group = "";

function test(name, fn) {
  try {
    fn();
    results.push({ group: group, name: name, ok: true });
    console.log("  ok   " + name);
  } catch (e) {
    results.push({ group: group, name: name, ok: false });
    console.error("  FAIL " + name);
    console.error("       " + String(e && e.message ? e.message : e).split("\n").join("\n       "));
  }
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      label +
      "\n       expected: " + JSON.stringify(expected) +
      "\n       actual:   " + JSON.stringify(actual)
    );
  }
}

// 页面侧定向交付处理的净化前置段模拟（app.js clipboard.changed 带 requestId
// 分支的 D18 结构复现）：净化失败 → imp.onResponse（reason 映射只在 app.js 的
// onResponse 边界，D28——本链 reason 均为 normalize-failed，原名透传）
// → 从不把未净化文本交给 onDelivery（§6.6：applied[rid] 不置位）。
function makeFailingEntry(imp, state, calls) {
  return function deliver(data) {
    calls.pipeline++;
    const r = { ok: false, reason: "normalize-failed" };   // D12 注入：净化失败
    if (!r.ok) {
      imp.onResponse(data.requestId, { ok: false, reason: r.reason });
      return r;
    }
    // 成功分支（M6 不会到达；保留以复现 app.js 结构：仅 ok:true 才交付）
    calls.onDelivery++;
    const d = imp.onDelivery(
      { requestId: data.requestId, text: r.text, length: r.text.length },
      state.text
    );
    if (d && d.accept && d.apply) {
      state.text = d.text;
      state.textRevision++;
    }
    return r;
  };
}

// ============================================================================
// M1–M3 同一实例（表格逐行递进：M1 首次失败 → M2 同 rid 再次失败 → M3 新触发）
// ============================================================================
group = "M";
const impM1 = create();
let m1Rid = 0;

test("M1 失败记账 + 文案（trigger → ok → normalize-failed）", () => {
  const req = impM1.trigger();
  m1Rid = req.requestId;
  eq(impM1.getFeedback(), "导入中…", "M1 触发后反馈");
  impM1.onResponse(req.requestId, { ok: true });            // clip.read 响应 ok → 等待交付
  impM1.onResponse(req.requestId, { ok: false, reason: "normalize-failed" });
  assert.deepStrictEqual(
    impM1.requestResult(req.requestId),
    { ok: false, reason: "normalize-failed" },
    "M1 requestResult 记账"
  );
  eq(impM1.getFeedback(), "处理失败，未导入", "M1 反馈文案（新 case，非 default）");
});

test("M2 同一 rid 再次 onResponse 幂等（结果单条、反馈不变、不抛错）", () => {
  const before = impM1.requestResult(m1Rid);
  impM1.onResponse(m1Rid, { ok: false, reason: "normalize-failed" });  // sync 重放式重复失败
  const after = impM1.requestResult(m1Rid);
  assert.deepStrictEqual(after, before, "M2 结果单条不重复（同值重设）");
  eq(impM1.getFeedback(), "处理失败，未导入", "M2 反馈不变");
  // 不抛错：若 onResponse 抛错，本 test() 会捕获并记 FAIL
});

test("M3 新 trigger 不被旧请求阻挡（反馈被新触发覆盖）", () => {
  const req1 = impM1.trigger();                           // 同上后的再次触发
  assert.ok(req1.requestId > m1Rid, "M3 新 rid 单调递增");
  assert.strictEqual(impM1.isIssued(req1.requestId), true, "M3 新请求已记账（inflight）");
  eq(impM1.getFeedback(), "导入中…", "M3 反馈行被新触发覆盖");
  assert.strictEqual(
    impM1.requestResult(req1.requestId), null,
    "M3 新请求尚无结果（等待交付）"
  );
});

// ============================================================================
// M4 / M5：失败文案（failFeedback 新增 case；状态机零改动）
// ============================================================================
test("M4 too-long 文案不依赖 chars 字段", () => {
  const imp = create();
  const a = imp.trigger();
  imp.onResponse(a.requestId, { ok: true });
  imp.onResponse(a.requestId, { ok: false, reason: "too-long" });   // 不带 chars
  eq(imp.getFeedback(), "文本过长，未导入", "M4 无 chars 字段 → 既有文案");
  const b = imp.trigger();
  imp.onResponse(b.requestId, { ok: true });
  imp.onResponse(b.requestId, { ok: false, reason: "too-long", chars: 30001 });  // 带 chars
  eq(imp.getFeedback(), "文本过长，未导入", "M4 带 chars 字段 → 同一文案");
});

test("M5 empty-after-normalize 文案（非 default 的「未连接 Host」）", () => {
  const imp = create();
  const req = imp.trigger();
  imp.onResponse(req.requestId, { ok: true });
  imp.onResponse(req.requestId, { ok: false, reason: "empty-after-normalize" });
  eq(imp.getFeedback(), "净化后无内容，未导入", "M5 新 case 文案");
  assert.notStrictEqual(
    imp.getFeedback(), "导入失败：未连接 Host",
    "M5 不落 default 分支"
  );
  assert.deepStrictEqual(
    imp.requestResult(req.requestId),
    { ok: false, reason: "empty-after-normalize" },
    "M5 记账 reason 原名透传"
  );
});

// ============================================================================
// M6：sync 重放端到端链（同一 rid：首次交付 → 净化失败 → 补发同一交付 →
// 再净化失败 → 再次 onResponse → 新 trigger 正常）
// ============================================================================
test("M6 sync 重放端到端链（整链幂等）", () => {
  const imp = create();
  const state = { text: "OLD-TEXT", textRevision: 1 };
  const calls = { pipeline: 0, onDelivery: 0 };
  const deliver = makeFailingEntry(imp, state, calls);

  const req = imp.trigger();
  const ev = { requestId: req.requestId, text: "RAW-CONTENT", length: 11, truncated: false };

  deliver(ev);                    // ① 首次定向交付 → 净化失败 → onResponse 结束请求（D18）
  eq(imp.getFeedback(), "处理失败，未导入", "M6 首次失败反馈");

  deliver(ev);                    // ② sync 对账补发同一交付 → 再净化失败 → 再次 onResponse
  assert.deepStrictEqual(
    imp.requestResult(req.requestId),
    { ok: false, reason: "normalize-failed" },
    "M6 结果单条不重复"
  );
  eq(imp.getFeedback(), "处理失败，未导入", "M6 重放后反馈不变");
  eq(state.text, "OLD-TEXT", "M6 state.text 旧值未被交付覆盖");
  eq(state.textRevision, 1, "M6 textRevision 未递增（失败不交付）");
  eq(calls.pipeline, 2, "M6 重放再次进入净化（applied[rid] 未置位 → 不被去重短路）");
  eq(calls.onDelivery, 0, "M6 失败路径从不调用 onDelivery（绝不交付未净化文本）");

  const req2 = imp.trigger();      // ③ 断言后新请求
  assert.notStrictEqual(req2.requestId, req.requestId, "M6 新 rid 不同");
  assert.strictEqual(imp.isIssued(req2.requestId), true, "M6 新请求已记账（inflight）");
  assert.strictEqual(imp.requestResult(req2.requestId), null, "M6 新请求尚无结果");
  eq(imp.getFeedback(), "导入中…", "M6 新触发覆盖反馈行（不被旧请求阻挡）");
});

// ============================================================================
// 汇总
// ============================================================================
console.log("\n==========================================");
const pass = results.filter((r) => r.ok).length;
console.log("[M] " + pass + "/" + results.length + " PASS");
console.log("IMPORT FAIL-PATH TESTS COMPLETED: " + pass + "/" + results.length + " PASS");
if (pass !== results.length) process.exit(1);
