export type StaffNavigationRole = "manager" | "mechanic" | "owner";

const HOME: Record<StaffNavigationRole, string> = {
  manager: "/manager",
  mechanic: "/mechanic",
  owner: "/owner",
};

const ALLOWED_PREFIXES: Record<StaffNavigationRole, string[]> = {
  // Склад — отдельная страница менеджера и владельца: без неё в списке возврат
  // на /storage после повторного входа уводил на главную роли.
  manager: ["/manager", "/mechanic", "/vin-lookup", "/storage"],
  mechanic: ["/mechanic"],
  owner: ["/owner", "/manager", "/mechanic", "/vin-lookup", "/storage"],
};

function sanitizedInternalPath(value: string | null) {
  if (!value || value.length > 2_048 || !value.startsWith("/") || value.startsWith("//")) return null;
  // Reject encoded separators as well as backslashes and controls. URLSearchParams
  // already decodes once, so rejecting '%' also closes double-encoded bypasses.
  if (/[\\%\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value, "https://nnn-service.invalid");
    if (parsed.origin !== "https://nnn-service.invalid" || parsed.hash) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function matchesPrefix(path: string, prefix: string) {
  const pathname = path.split("?", 1)[0];
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function safeStaffNextPath(value: string | null, role: StaffNavigationRole) {
  const path = sanitizedInternalPath(value);
  if (!path || !ALLOWED_PREFIXES[role].some((prefix) => matchesPrefix(path, prefix))) return HOME[role];
  return path;
}

export function inferStaffRoleFromNext(value: string | null): StaffNavigationRole {
  const path = sanitizedInternalPath(value);
  if (!path) return "manager";
  if (matchesPrefix(path, "/owner")) return "owner";
  if (matchesPrefix(path, "/mechanic")) return "mechanic";
  return "manager";
}
