// ClipRead — TTS Owner Lease 实现（Stage 2.3 第 1 步，设计 §6.2 / §12.1）
// 所有状态变更与 lease.changed 广播都在 lease 锁内完成：
//   保证广播顺序与状态变更顺序一致（页面侧靠 epoch fencing 丢弃乱序/过期事件）。
// 锁序说明见 lease.hpp 头注释。

#include "lease.hpp"
#include "server.hpp"
#include "rpc.hpp"     // nextEventSeq()：lease.changed 与 clipboard.changed 共用事件序号

#include <chrono>
#include <condition_variable>
#include <mutex>

namespace {

struct LeaseState {
    std::mutex              mu;
    std::condition_variable cv;

    long long holder = -1;        // 当前持有者 connId；-1 = FREE（PREEMPTING 期间亦为 -1）
    long long epoch  = 0;         // 单调递增，每次状态变更 +1

    // PREEMPTING 事务（同一时刻至多一个）
    bool        preempting = false;
    long long   preOld = -1;      // 被撤销的旧 holder 连接
    long long   preNew = -1;      // 抢占请求方连接
    long long   preEpoch = 0;     // 进入抢占时的 epoch（E）；ack 必须携带此值
    // 事件序号不再本地维护：lease.changed 与 clipboard.changed 共用
    // rpc.cpp 的 nextEventSeq()（页面 sync 对账要求单一单调计数空间）。
};
LeaseState g_lease;

constexpr int kPreemptTimeoutMs = 300;   // §6.2：等旧持有者 ack 上限 300ms

// 广播 lease.changed。调用方必须已持有 g_lease.mu（保证事件顺序与状态一致）。
// owner 参数显式给出：PREEMPTING 广播 owner=null（设计 §6.2 步骤 1）。
void broadcastLocked(long long owner, const char* reason) {
    mj::Value d = mj::Value::makeObject();
    if (owner >= 0) d.set("owner", mj::Value::makeNumber(static_cast<double>(owner)));
    else             d.set("owner", mj::Value::makeNull());
    d.set("epoch", mj::Value::makeNumber(static_cast<double>(g_lease.epoch)));
    d.set("reason", mj::Value::makeString(reason));
    serverBroadcast("lease.changed", nextEventSeq(), d);
}

// 授予：FREE → HELD（epoch++）。调用方持有锁。
void grantLocked(long long conn, const char* via) {
    g_lease.holder = conn;
    g_lease.epoch++;
    serverLog("LEASE_GRANT epoch=" + std::to_string(g_lease.epoch) +
              " conn=" + std::to_string(conn) + " via=" + via);
    broadcastLocked(conn, "granted");
}

// 抢占完成：PREEMPTING → HELD{preNew, epoch++}（ack / 超时 / 断连三入口共用）。
// 调用方持有锁，且必须处于 preempting 状态。
void finishPreemptLocked(const char* via) {
    long long nw = g_lease.preNew;
    g_lease.holder = nw;
    g_lease.epoch++;
    g_lease.preempting = false;
    g_lease.preOld = g_lease.preNew = -1;
    g_lease.preEpoch = 0;
    serverLog("LEASE_GRANT epoch=" + std::to_string(g_lease.epoch) +
              " conn=" + std::to_string(nw) + " via=" + via);
    broadcastLocked(nw, "granted");
    g_lease.cv.notify_all();
}

mj::Value acquireResult(bool held, long long owner) {
    mj::Value r = mj::Value::makeObject();
    r.set("held", mj::Value::makeBool(held));
    if (!held) {
        if (owner >= 0) r.set("owner", mj::Value::makeNumber(static_cast<double>(owner)));
        else            r.set("owner", mj::Value::makeNull());
    }
    r.set("epoch", mj::Value::makeNumber(static_cast<double>(g_lease.epoch)));
    return r;
}

} // namespace

// ---------------------------------------------------------------------------
// lease.acquire
// ---------------------------------------------------------------------------
mj::Value leaseAcquire(long long conn, const std::string& priority) {
    std::unique_lock<std::mutex> lk(g_lease.mu);

    if (priority == "auto") {
        // auto 永不抢占：有 holder 或抢占进行中 → 拒绝（页面挂起 pendingRead，§6.3）
        if (g_lease.preempting || (g_lease.holder >= 0 && g_lease.holder != conn))
            return acquireResult(false, g_lease.holder);
        if (g_lease.holder == conn)
            return acquireResult(true, conn);            // 幂等：已持有
        grantLocked(conn, "auto-free");                  // 无主 → 授予
        return acquireResult(true, conn);
    }

    // priority == "manual"：正常不被拒（§10.2）——有 holder 则走抢占完成协议
    // 1. 若已有另一个 manual 抢占在途 → 等其完成再重估（至多串行化，不拒绝）
    g_lease.cv.wait(lk, [] { return !g_lease.preempting; });

    if (g_lease.holder == -1) {
        grantLocked(conn, "manual-free");                // 无主 → 授予
        return acquireResult(true, conn);
    }
    if (g_lease.holder == conn)
        return acquireResult(true, conn);                // 幂等：已持有

    // 2. 抢占：状态 → PREEMPTING，epoch++（E），广播 owner:null
    g_lease.epoch++;
    g_lease.preempting = true;
    g_lease.preOld = g_lease.holder;
    g_lease.preNew = conn;
    g_lease.preEpoch = g_lease.epoch;
    g_lease.holder = -1;
    serverLog("LEASE_PREEMPT epoch=" + std::to_string(g_lease.preEpoch) +
              " old=" + std::to_string(g_lease.preOld) +
              " new=" + std::to_string(g_lease.preNew));
    broadcastLocked(-1, "preempting");

    // 3. 等旧持有者 preempt_ack（双重校验通过才由 leaseRelease 完成授予）/
    //    旧连接断连（leaseOnDisconnect 完成授予）/ 300ms 超时
    bool resolved = g_lease.cv.wait_for(lk, std::chrono::milliseconds(kPreemptTimeoutMs),
                                        [] { return !g_lease.preempting; });
    if (!resolved || g_lease.preempting) {
        // 3b. 超时强制移交（旧页冻结/崩溃不阻塞，设计 §6.2 步骤 3b）
        serverLog("LEASE_FORCE_GRANT epoch=" + std::to_string(g_lease.epoch + 1) +
                  " conn=" + std::to_string(g_lease.preNew) + " reason=timeout");
        finishPreemptLocked("force-timeout");
    }
    // 4. 已授予（ack/断连/超时三入口之一），返回 HELD{conn, epoch}
    return acquireResult(true, conn);
}

// ---------------------------------------------------------------------------
// lease.release（G2/F5：两分支都校验发送连接身份）
// ---------------------------------------------------------------------------
mj::Value leaseRelease(long long conn, long long epoch, const std::string& reason) {
    std::unique_lock<std::mutex> lk(g_lease.mu);
    const long long cur = g_lease.epoch;

    if (reason == "preempt_ack") {
        if (g_lease.preempting && conn == g_lease.preOld && epoch == g_lease.preEpoch) {
            // 合法 ack（连接 + 事务 epoch 双匹配）→ 立即完成授予
            finishPreemptLocked("ack");
            mj::Value r = mj::Value::makeObject();
            r.set("ok", mj::Value::makeBool(true));
            r.set("epoch", mj::Value::makeNumber(static_cast<double>(g_lease.epoch)));
            return r;
        }
        if (g_lease.preempting) {
            // T38 非法 ACK：其他连接伪造 / epoch ≠ 本事务 → 不推进事务，warn 日志
            serverLog("LEASE_ACK_INVALID epoch=" + std::to_string(epoch) +
                      " conn=" + std::to_string(conn) +
                      " expectConn=" + std::to_string(g_lease.preOld) +
                      " expectEpoch=" + std::to_string(g_lease.preEpoch));
        }
        // !preempting → 迟到/重复 ack（T34）：幂等 ok、状态零变化
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(true));
        r.set("epoch", mj::Value::makeNumber(static_cast<double>(cur)));
        return r;
    }

    // reason == "voluntary"（G2：发送连接 = 当前 holder 且 epoch 匹配）
    if (g_lease.holder == conn && epoch == g_lease.epoch) {
        g_lease.holder = -1;
        g_lease.epoch++;
        serverLog("LEASE_REVOKE epoch=" + std::to_string(g_lease.epoch) +
                  " conn=" + std::to_string(conn) + " reason=voluntary");
        broadcastLocked(-1, "released");
        g_lease.cv.notify_all();
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(true));
        r.set("epoch", mj::Value::makeNumber(static_cast<double>(g_lease.epoch)));
        return r;
    }

    // 不满足校验（T39 伪造释放：连接 ≠ holder；或 epoch 过期/不匹配）→
    // 幂等 ok、**不得改变 Lease 状态、epoch 或抢占事务进度**
    serverLog("LEASE_RELEASE_NOOP epoch=" + std::to_string(epoch) +
              " conn=" + std::to_string(conn) +
              " holder=" + std::to_string(g_lease.holder) +
              " cur=" + std::to_string(cur));
    mj::Value r = mj::Value::makeObject();
    r.set("ok", mj::Value::makeBool(true));
    r.set("epoch", mj::Value::makeNumber(static_cast<double>(cur)));
    return r;
}

// ---------------------------------------------------------------------------
// wsUnregister 钩子：断连即撤销（设计 §6.2 规则表）
// ---------------------------------------------------------------------------
void leaseOnDisconnect(long long conn) {
    std::unique_lock<std::mutex> lk(g_lease.mu);

    if (g_lease.preempting && conn == g_lease.preOld) {
        // PREEMPTING 中旧连接断连 → 直接授予新持有者（无 ack 等待）
        serverLog("LEASE_FORCE_GRANT epoch=" + std::to_string(g_lease.epoch + 1) +
                  " conn=" + std::to_string(g_lease.preNew) + " reason=disconnect");
        finishPreemptLocked("force-disconnect");
        return;
    }
    if (!g_lease.preempting && g_lease.holder == conn) {
        // 持有者断连 → 立即撤销，epoch++，广播 disconnected（F4：唤醒等待中的 auto pending）
        g_lease.holder = -1;
        g_lease.epoch++;
        serverLog("LEASE_REVOKE epoch=" + std::to_string(g_lease.epoch) +
                  " conn=" + std::to_string(conn) + " reason=disconnected");
        broadcastLocked(-1, "disconnected");
        g_lease.cv.notify_all();
    }
    // 其他连接（旁观者/等待中的 auto 请求方）断连：与 Lease 状态无关
}

// ---------------------------------------------------------------------------
// sync 快照
// ---------------------------------------------------------------------------
mj::Value leaseSnapshot(long long conn) {
    std::lock_guard<std::mutex> lk(g_lease.mu);
    mj::Value r = mj::Value::makeObject();
    if (g_lease.holder >= 0)
        r.set("owner", mj::Value::makeNumber(static_cast<double>(g_lease.holder)));
    else
        r.set("owner", mj::Value::makeNull());
    r.set("self", mj::Value::makeBool(g_lease.holder == conn));
    r.set("epoch", mj::Value::makeNumber(static_cast<double>(g_lease.epoch)));
    return r;
}
