"use strict";
// ClipRead WebSocket 消息模型客户端（Stage 1 部分 3）
// 消息生命周期定义（严格遵循 P1-2 & 实施定义 2）：
//   请求 client→host: { id, method, params }
//   响应 host→client: { id, result | error }        ← 仅关联 RPC，id 回显
//   事件 host→client: { event, seq, data }           ← 无 id，不占用 RPC id
(function (global) {
  var ws = null;
  var nextId = 0;
  var pending = {};        // id -> { resolve, reject, timer }
  var listeners = {};      // event -> [handler]
  var stateListeners = []; // [handler(state)]
  var currentUrl = "";
  var reconnectTimer = null;
  var isDestroyed = false;

  var State = {
    DISCONNECTED: "disconnected",
    CONNECTING: "connecting",
    CONNECTED: "connected"
  };
  var currentState = State.DISCONNECTED;

  function setState(s) {
    if (currentState === s) return;
    currentState = s;
    for (var i = 0; i < stateListeners.length; i++) {
      try { stateListeners[i](s); } catch (e) { console.error(e); }
    }
  }

  function emit(event, data, seq) {
    var list = listeners[event];
    if (!list || !list.length) return;
    for (var i = 0; i < list.length; i++) {
      try { list[i](data, seq); } catch (e) { console.error(e); }
    }
  }

  function connect(url) {
    if (isDestroyed) return;
    currentUrl = url || currentUrl;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      // 先摘掉旧连接的回调：否则旧 socket 的 onclose 会在 1.5s 后
      // 再排一次重连，把刚建立的新连接拆掉（重连后 RPC 全丢）。
      var old = ws;
      ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.close(); } catch (e) {}
    }

    setState(State.CONNECTING);
    var sock;
    try {
      sock = new WebSocket(currentUrl);
    } catch (e) {
      scheduleReconnect();
      return;
    }
    ws = sock;

    sock.onopen = function () {
      if (ws !== sock) return;   // 迟到回调：已不是当前连接
      setState(State.CONNECTED);
      // 连接建立后发起 sync，获取 Host 端状态快照
      // 状态所有权规则：sync 仅作为信息上报，不得用其覆盖页面较新的内存文本
      call("sync").then(function (res) {
        emit("__sync__", res);
      }).catch(function (err) {
        console.warn("sync failed:", err);
      });
    };

    sock.onmessage = function (ev) {
      if (ws !== sock) return;
      var msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (err) {
        console.warn("RPC JSON parse error:", err, ev.data);
        return;
      }

      // 1. 结构分离：严格按字段分流
      if (typeof msg.id !== "undefined" && msg.id !== null) {
        // RPC 响应
        var p = pending[msg.id];
        if (p) {
          delete pending[msg.id];
          clearTimeout(p.timer);
          if (msg.error) {
            p.reject(msg.error);
          } else {
            p.resolve(msg.result);
          }
        }
      } else if (typeof msg.event === "string") {
        // 2. 服务端推送事件：无 id，绝不影响 pending Map
        emit(msg.event, msg.data, msg.seq);
      }
    };

    sock.onclose = function () {
      if (ws !== sock) return;   // 迟到回调：旧连接关闭不得影响当前连接
      cleanupPendingOnDisconnect();
      setState(State.DISCONNECTED);
      scheduleReconnect();
    };

    sock.onerror = function () {
      // 错误由 onclose 兜底重连
    };
  }

  function scheduleReconnect() {
    if (isDestroyed) return;
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, 1500);
  }

  function cleanupPendingOnDisconnect() {
    for (var id in pending) {
      if (Object.prototype.hasOwnProperty.call(pending, id)) {
        var p = pending[id];
        clearTimeout(p.timer);
        p.reject({ code: -32000, message: "connection closed" });
      }
    }
    pending = {};
  }

  function call(method, params, timeoutMs) {
    timeoutMs = timeoutMs || 10000;
    return new Promise(function (resolve, reject) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return reject({ code: -32000, message: "websocket not open" });
      }
      var id = ++nextId;
      var timer = setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject({ code: -32000, message: "request timeout" });
        }
      }, timeoutMs);

      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      var req = {
        id: id,
        method: method,
        params: params || {}
      };
      ws.send(JSON.stringify(req));
    });
  }

  function on(event, handler) {
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(handler);
  }

  function off(event, handler) {
    var list = listeners[event];
    if (!list) return;
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i] === handler) list.splice(i, 1);
    }
  }

  function onStateChange(handler) {
    stateListeners.push(handler);
  }

  function getState() {
    return currentState;
  }

  function destroy() {
    isDestroyed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupPendingOnDisconnect();
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    listeners = {};
    stateListeners = [];
  }

  global.ClipRPC = {
    State: State,
    connect: connect,
    call: call,
    on: on,
    off: off,
    onStateChange: onStateChange,
    getState: getState,
    destroy: destroy
  };
})(window);
