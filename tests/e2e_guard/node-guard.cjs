// 전체 시험의 하위 Node 프로세스에 NODE_OPTIONS 로 실린다. 루프백 밖 연결과 claude CLI 를 막고 기록한다.
const fs = require("node:fs");
const net = require("node:net");
const childProcess = require("node:child_process");
const LOG = process.env.CLINIC_E2E_VIOLATIONS || "";
const record = (what) => {
  if (LOG) fs.appendFileSync(LOG, `node:${what}\n`);
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", undefined, null, ""]);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patched(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === "object" ? first.host : typeof args[1] === "string" ? args[1] : undefined;
  const isPipe = first && typeof first === "object" && first.path;
  if (!isPipe && !LOOPBACK.has(host)) {
    record(`connect ${host}`);
    throw new Error(`E2E: 외부 연결 차단 ${host}`);
  }
  return connect.apply(this, args);
};
const spawn = childProcess.spawn;
childProcess.spawn = function patched(command, ...rest) {
  if (String(command).split("/").pop() === "claude") {
    record("claude cli");
    throw new Error("E2E: claude CLI 차단");
  }
  return spawn.call(this, command, ...rest);
};
