// ClipRead — TTS Owner Lease：Host 侧确定性状态机（Stage 2.3 第 1 步，设计 §6.2）
//   FREE ──acquire(grant)──→ HELD(conn,epoch)
//   HELD ──release(voluntary)/断连──→ epoch++ → FREE
//   HELD ──acquire(manual 抢占)──→ PREEMPTING{old,new,deadline=300ms,epoch++}
//   PREEMPTING ──preempt_ack(双重校验)/300ms 超时/旧连接断连──→ HELD{new,epoch++}
//
// 连接标识 connId = WS SOCKET 值（进程内唯一、连接生命周期内稳定）。
// epoch：Host 进程内单调递增，每次状态变更（授予/撤销/进入抢占）+1；
//        一切状态变更必须携带当前 epoch 才生效（fencing，T34）。
//
// 校验规则（G2/F5，缺一不可）：
//   voluntary   → 发送连接 = 当前 holder 且 epoch 匹配
//   preempt_ack → 发送连接 = 本 PREEMPTING 事务旧 holder 且事务 epoch 匹配
//   不满足 → 返回幂等 ok、**状态/epoch/抢占事务进度零变化**（T38/T39）。
//
// 锁序（硬性）：本模块持 lease 锁时允许调用 serverBroadcast（→clientsMu→sendMu，单向）；
//   反向绝不存在——rpc 分发调用本模块时不持任何锁，wsUnregister 的断连钩子
//   必须在释放 clientsMu **之后**调用 leaseOnDisconnect（server.cpp 已按此实现）。
#pragma once
#include "minjson.hpp"
#include <string>

// lease.acquire：{ params: { priority: "manual" | "auto" } }
//   → { held: true, epoch }                       获得（manual 无主直授 / 抢占完成后）
//   → { held: false, owner, epoch }               被拒（仅 auto：有 holder 或抢占进行中）
// manual 正常不被拒：有 holder 走抢占协议（§6.2 步骤 1–5），仅协议异常才可能失败。
mj::Value leaseAcquire(long long connId, const std::string& priority);

// lease.release：{ params: { epoch, reason: "voluntary" | "preempt_ack" } }
//   → { ok: true, epoch }（恒成功；不满足校验时为幂等零状态变化）
mj::Value leaseRelease(long long connId, long long epoch, const std::string& reason);

// wsUnregister 钩子（须在 clientsMu 之外调用）：
//   持有者断连 → 立即撤销 + 广播 reason:"disconnected"（epoch++，无 ack 等待）；
//   PREEMPTING 事务中旧持有者断连 → 直接授予新持有者（LEASE_FORCE_GRANT）。
void leaseOnDisconnect(long long connId);

// sync 扩展用快照：{ owner: <connId|null>, self: bool, epoch }
mj::Value leaseSnapshot(long long connId);
