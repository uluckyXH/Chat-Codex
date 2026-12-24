import { formatApprovalTextForDisplay } from "../../approvals/approval-policy.js";
import { supportedPermissionProfile, type PermissionPath, type SpecialPathKind } from "./permission-profile.js";
import { objectValue } from "./value-parsers.js";

const protocols = new Map([
  ["http", "HTTP"],
  ["https", "HTTPS"],
  ["socks5Tcp", "SOCKS5 TCP"],
  ["socks5Udp", "SOCKS5 UDP"],
]);

/** Codex can omit the command entirely for a managed network approval. */
function networkDetails(value: unknown): string[] | undefined {
  const { host, protocol, port } = objectValue(value);
  const label = typeof protocol === "string" && protocols.get(protocol);
  if (!label || typeof host !== "string" || !host || /[\s\p{Cc}\p{Cf}\/\\@?#]/u.test(host)) return;
  if (port != null && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) return;
  return [`目标主机  ${host}`, `网络协议  ${label}`, ...(port == null ? [] : [`目标端口  ${port}`])];
}

const specialPaths: Record<SpecialPathKind, string> = {
  root: "文件系统根目录",
  minimal: "最小文件系统范围",
  project_roots: "项目根目录",
  tmpdir: "系统临时目录",
  slash_tmp: "/tmp",
};

function permissionPath(path: PermissionPath): string {
  if (path.type === "path") return path.path;
  if (path.type === "glob_pattern") return `匹配模式 ${path.pattern}`;
  const { kind, subpath } = path.value;
  return subpath ? `${specialPaths[kind]} / ${subpath}` : specialPaths[kind];
}

function permissionDetails(value: unknown): string[] | undefined {
  if (!supportedPermissionProfile(value)) return;
  const enabled = value.network?.enabled;
  const files = value.fileSystem;
  const lines = new Set<string>();
  if (enabled != null) lines.add(`网络访问  ${enabled ? "开启" : "禁用"}`);
  const labels = { read: "读取", write: "写入", deny: "禁止访问" };
  // Transitional servers can send both legacy roots and equivalent entries.
  for (const access of ["read", "write"] as const) {
    for (const path of files?.[access] ?? []) lines.add(`${labels[access]}  ${formatApprovalTextForDisplay(path)}`);
  }
  for (const { access, path } of files?.entries ?? []) {
    lines.add(`${labels[access]}  ${formatApprovalTextForDisplay(permissionPath(path))}`);
  }
  if (files?.globScanMaxDepth != null) lines.add(`最大扫描深度  ${files.globScanMaxDepth}`);
  return lines.size ? ["申请的额外权限", ...Array.from(lines, (line) => `· ${line}`)] : [];
}

export function commandApprovalAccess(params: Record<string, unknown>) {
  const target = params.networkApprovalContext == null ? [] : networkDetails(params.networkApprovalContext);
  const extra = params.additionalPermissions == null ? [] : permissionDetails(params.additionalPermissions);
  return {
    complete: !!target && !!extra,
    lines: [
      ...(target ?? ["无法确认网络目标，请在本机 Codex 核实。"]),
      ...(extra ?? ["无法确认额外权限，请在本机 Codex 核实。"]),
    ],
  };
}
